/**
 * 积分查询 / 每日签到的编排与定时调度（Host 侧）。
 *
 *  - {@link collectCredits}：把每个渠道全部账号的可用积分各查一遍，单账号失败只影响它自己。
 *  - {@link createCheckinRunner}：手动 / 定时共用的签到执行器（同一时刻只跑一轮）。
 *  - {@link startCheckinScheduler}：定时看表，到了设定时刻且今天还没跑过就补跑。
 *
 * TRAE 与 WorkBuddy 的开关、结果完全独立：同一份 settings.json 里各占一个键。
 *
 * @module src/checkin.js
 */

import { ensureFresh as traeEnsureFresh } from './trae/auth.js'
import {
  fetchCredits as traeFetchCredits,
  runCheckin as traeRunCheckin,
} from './trae/credits.js'
import { ensureFresh as workbuddyEnsureFresh, isApiKey as workbuddyIsApiKey } from './workbuddy/auth.js'
import {
  fetchCredits as workbuddyFetchCredits,
  runCheckin as workbuddyRunCheckin,
} from './workbuddy/credits.js'

export const PROVIDERS = ['trae', 'workbuddy']
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/

function textOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** `H:mm` / `HH:mm` → `HH:mm`；非法返回 null。 */
export function normalizeTime(value, fallback = null) {
  const text = String(value ?? '').trim()
  const match = TIME_RE.exec(text)
  if (match === null) return fallback
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

export function parseMinutes(value) {
  const normalized = normalizeTime(value)
  if (normalized === null) return null
  const [hour, minute] = normalized.split(':').map(Number)
  return hour * 60 + minute
}

export function minutesOfDay(date = new Date()) {
  return date.getHours() * 60 + date.getMinutes()
}

export function localDay(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 今天是否该跑：开关开着、今天没跑过、且已到设定时刻（晚了也补跑）。 */
export function isCheckinDue(checkin, now = new Date()) {
  if (checkin?.enabled !== true) return false
  const target = parseMinutes(checkin.time)
  if (target === null) return false
  if (checkin.lastDay === localDay(now)) return false
  return minutesOfDay(now) >= target
}

function freshFor(provider, account, store, signal) {
  return provider === 'workbuddy'
    ? workbuddyEnsureFresh(account, { store, signal })
    : traeEnsureFresh(account, { store, signal })
}

function checkinFor(provider, account, store, signal) {
  return provider === 'workbuddy'
    ? workbuddyRunCheckin(account, { store, signal })
    : traeRunCheckin(account, { signal })
}

function creditsFor(provider, account, store, signal) {
  return provider === 'workbuddy'
    ? workbuddyFetchCredits(account, { store, signal })
    : traeFetchCredits(account, { signal })
}

/**
 * 该账号是否根本不支持积分/签到；支持返回空串。
 * TRAE 只有国服实测过；WorkBuddy 的 API Key 读不到积分也不能签到。
 */
export function unsupportedReason(provider, account) {
  if (provider === 'trae' && account?.region !== 'cn') return 'TRAE 国际服暂不支持'
  if (provider === 'workbuddy' && workbuddyIsApiKey(account)) return 'API Key 不支持'
  return ''
}

/**
 * 查询全部账号的积分。
 * @returns {{at:number, trae:Array, workbuddy:Array}}
 */
export async function collectCredits({ store, signal } = {}) {
  const out = { at: Date.now(), trae: [], workbuddy: [] }
  for (const provider of PROVIDERS) {
    for (const row of store.list(provider)) {
      const reason = unsupportedReason(provider, row)
      if (reason !== '') {
        out[provider].push({
          id: row.id, name: row.name ?? '', remaining: null, exceeded: false,
          error: `${reason}积分查询`, at: Date.now(),
        })
        continue
      }
      try {
        const account = await freshFor(provider, row, store, signal)
        const value = await creditsFor(provider, account, store, signal)
        out[provider].push({
          id: row.id, name: row.name ?? '',
          remaining: value.remaining, exceeded: value.exceeded === true,
          error: '', at: Date.now(),
        })
      } catch (error) {
        out[provider].push({
          id: row.id, name: row.name ?? '', remaining: null, exceeded: false,
          error: textOf(error), at: Date.now(),
        })
      }
    }
  }
  out.at = Date.now()
  return out
}

/** 对每个渠道的全部账号各跑一次签到；单个账号失败不影响其它。 */
export async function runAllCheckins({ store, logger, signal, providers = PROVIDERS } = {}) {
  const results = []
  for (const provider of providers) {
    if (!PROVIDERS.includes(provider)) continue
    for (const row of store.list(provider)) {
      const base = { provider, id: row.id, name: row.name ?? row.uid ?? row.id }
      const reason = unsupportedReason(provider, row)
      if (reason !== '') {
        results.push({ ...base, status: 'unsupported', amount: 0, message: `${reason}签到` })
        continue
      }
      try {
        const account = await freshFor(provider, row, store, signal)
        const result = await checkinFor(provider, account, store, signal)
        results.push({ ...base, ...result })
      } catch (error) {
        logger?.warn?.(`[free-trae] ${provider} 签到失败（${base.name}）：${textOf(error)}`)
        results.push({ ...base, status: 'fail', amount: 0, message: textOf(error) })
      }
    }
  }
  return results
}

/**
 * 签到执行器：手动与定时共用，同一时刻只允许一轮。
 * 跑完把 lastRunAt / lastDay / lastResults 写进 settings.json。
 */
export function createCheckinRunner({ store, logger }) {
  let pending = null

  async function run({ trigger = 'manual', providers = PROVIDERS } = {}) {
    if (pending !== null) return pending
    const wanted = [...new Set(providers)].filter(provider => PROVIDERS.includes(provider))
    pending = (async () => {
      const results = await runAllCheckins({ store, logger, providers: wanted })
      const at = Date.now()
      const current = store.settings().checkin
      const checkin = {}
      for (const provider of wanted) {
        // 该渠道没有账号时不动它的记录（免得把「今天已签」标在一个空渠道上）。
        if (store.list(provider).length === 0) continue
        const own = results.filter(row => row.provider === provider)
        checkin[provider] = {
          lastRunAt: at,
          lastTrigger: trigger,
          lastResults: own,
          lastDay: own.length > 0 ? localDay(new Date(at)) : current[provider]?.lastDay ?? '',
        }
      }
      const next = store.updateSettings({ checkin })
      return { ok: true, at, trigger, results, checkin: next.checkin }
    })()
    try {
      return await pending
    } finally {
      pending = null
    }
  }

  return { run, isBusy: () => pending !== null }
}

/**
 * 定时调度：每 `intervalMs` 看一次表，满足 {@link isCheckinDue} 就跑一轮。
 * 返回停止函数（供 ctx.effect 回收）。
 */
export function startCheckinScheduler({ store, logger, runCheckin, intervalMs = 30_000 }) {
  let ticking = false

  async function tick(trigger) {
    if (ticking) return
    const settings = store.settings().checkin
    // 只跑到了点且今天还没跑过的那一边。
    const due = PROVIDERS.filter(provider => isCheckinDue(settings[provider]))
    if (due.length === 0) return
    ticking = true
    try {
      logger?.info?.(`[free-trae] 定时签到开始：${due.join(', ')}`)
      await runCheckin({ trigger, providers: due })
    } catch (error) {
      logger?.warn?.(`[free-trae] 定时签到失败：${textOf(error)}`)
    } finally {
      ticking = false
    }
  }

  const timer = setInterval(() => { void tick('schedule') }, intervalMs)
  timer.unref?.()
  // 启动时补一次：DSH 重启后如果今天还没签，不用等到下一个整点。
  void tick('startup')

  return () => clearInterval(timer)
}
