/**
 * WorkBuddy 积分查询 + 每日签到。
 *
 * 端点（都是 `POST {}` + Bearer）：
 *   - `/billing/meter/get-user-resource-summary`       个人积分摘要
 *   - `/billing/meter/get-enterprise-user-usage`       企业账号已用 / 上限
 *   - `/v2/billing/meter/checkin-activity-status`      签到活动状态
 *   - `/v2/billing/meter/daily-checkin`                领取当日积分
 *
 * 响应形如 `{code, msg, data}`，`code !== 0` 视为错误。签到错误码：
 * 1001 今天已签、1002 没有资格、1003 活动关闭。
 *
 * **API Key 账号读不到积分，也不能签到**（上游 401），这里明确报「不支持」。
 *
 * 协议来源：workbuddy-cli 1.5.0 的 `meter` / `readUsage` / `dailyCheckin`。
 *
 * @module src/workbuddy/credits.js
 */

import { HttpError, request } from '../http.js'
import { apiHeaders, baseOf, isApiKey, refreshAccount } from './auth.js'

const EP_SUMMARY = '/billing/meter/get-user-resource-summary'
const EP_ENTERPRISE = '/billing/meter/get-enterprise-user-usage'
const EP_CHECKIN_STATUS = '/v2/billing/meter/checkin-activity-status'
const EP_CHECKIN_CLAIM = '/v2/billing/meter/daily-checkin'

function envelopeData(body) {
  if (body === null || typeof body !== 'object') return {}
  if (body.data !== null && typeof body.data === 'object') return body.data
  const { code: _code, msg: _msg, message: _message, ...rest } = body
  return rest
}

/** 计费接口：解信封、判 code；401 且能续期就先续一次再重试。 */
async function meter(account, path, { store, signal } = {}) {
  const send = target => request(`${baseOf(target)}${path}`, {
    method: 'POST',
    headers: apiHeaders(target, { json: true }),
    body: '{}',
    timeoutMs: 30_000,
    signal,
  })
  let response = await send(account)
  if (response.status === 401 && isApiKey(account) === false
    && typeof account?.auth?.refreshToken === 'string' && account.auth.refreshToken !== ''
    && store !== undefined) {
    const fresh = await refreshAccount(account, { store, signal })
    response = await send(fresh)
  }
  if (!response.ok) {
    throw new HttpError(`WorkBuddy ${path} HTTP ${response.status}`, {
      status: response.status,
      body: response.text.slice(0, 200),
    })
  }
  const body = response.json
  if (body === null || typeof body !== 'object') throw new HttpError('WorkBuddy 返回内容不是 JSON')
  const code = Number(body.code) || 0
  if (code !== 0) {
    const error = new HttpError(String(body.msg ?? `WorkBuddy 返回错误 code=${code}`), {
      status: 200,
      body: response.text.slice(0, 200),
    })
    error.code = code
    throw error
  }
  return envelopeData(body)
}

/**
 * 个人积分：`TotalCredits` 优先，否则把 `CreditGroups` / `Packages` 的
 * `CycleRemainCapacity` 求和（含没有总额的预付积分包）。
 */
export function parseCredits(data) {
  if (data === null || typeof data !== 'object') return null
  let remaining = null
  const total = data.TotalCredits
  if (total !== null && total !== undefined && total !== '' && Number.isFinite(Number(total))) {
    remaining = Number(total)
  } else {
    const groups = Array.isArray(data.CreditGroups) ? data.CreditGroups : []
    const packages = Array.isArray(data.Packages) ? data.Packages : []
    const rows = groups.length > 0 ? groups : packages
    let sum = 0
    let found = false
    for (const row of rows) {
      const value = Number(row?.CycleRemainCapacity)
      if (!Number.isFinite(value)) continue
      sum += value
      found = true
    }
    // CreditGroups 给了总额时，预付积分包（没有 CycleTotalCapacity）要额外加上。
    if (groups.length > 0) {
      for (const row of packages) {
        const hasTotal = row?.CycleTotalCapacity !== null && row?.CycleTotalCapacity !== undefined && row.CycleTotalCapacity !== ''
        if (hasTotal) continue
        const value = Number(row?.CycleRemainCapacity)
        if (!Number.isFinite(value)) continue
        sum += value
        found = true
      }
    }
    if (found) remaining = sum
  }
  if (remaining === null) return null
  const plan = String(data.SubscriptionPackageName ?? '').trim() || (data.IsPaidUser === true ? 'Pro' : '免费版')
  return { remaining: Math.max(0, remaining), exceeded: remaining <= 0, plan }
}

/** 企业账号：`remaining = limitNum - credit`。 */
export function parseEnterpriseUsage(data) {
  if (data === null || typeof data !== 'object') return null
  const limit = Number(data.limitNum)
  const used = Number(data.credit)
  if (!Number.isFinite(limit) && !Number.isFinite(used)) return null
  const total = Number.isFinite(limit) ? limit : 0
  const spent = Number.isFinite(used) ? used : 0
  const remaining = Math.max(0, total - spent)
  return { remaining, exceeded: remaining <= 0, plan: '企业版' }
}

/** 签到活动状态。 */
export function parseCheckinStatus(data) {
  if (data === null || typeof data !== 'object') return null
  return {
    active: data.active === true,
    checkedIn: (data.today_checked_in ?? data.todayCheckedIn) === true,
    dailyCredit: Number(data.daily_credit) || 0,
    todayCredit: Number(data.today_credit) || 0,
    streakDays: Number(data.streak_days) || 0,
  }
}

/** 领取结果。 */
export function parseCheckinClaim(data) {
  if (data === null || typeof data !== 'object') return { credit: 0, streakDays: 0, message: '' }
  return {
    credit: Number(data.credit) || 0,
    streakDays: Number(data.streak_days) || 0,
    message: typeof data.message === 'string' ? data.message : '',
  }
}

export async function fetchCredits(account, { store, signal } = {}) {
  if (isApiKey(account)) throw new HttpError('API Key 不支持积分查询', { status: 400 })
  if (typeof account?.enterpriseId === 'string' && account.enterpriseId !== '') {
    const parsed = parseEnterpriseUsage(await meter(account, EP_ENTERPRISE, { store, signal }))
    if (parsed === null) throw new HttpError('WorkBuddy 企业积分字段缺失')
    return parsed
  }
  const parsed = parseCredits(await meter(account, EP_SUMMARY, { store, signal }))
  if (parsed === null) throw new HttpError('WorkBuddy 积分字段缺失')
  return parsed
}

function outcomeOf(error) {
  const code = Number(error?.code) || 0
  if (code === 1001) return { status: 'already', amount: 0, message: '今日已签到' }
  if (code === 1002) return { status: 'ineligible', amount: 0, message: error.message }
  if (code === 1003) return { status: 'pending', amount: 0, message: error.message || '当前没有签到活动' }
  return null
}

/**
 * 单账号签到：查状态 → 未签则领。
 * 返回 `{status, amount, message}`，status ∈ ok / already / pending / ineligible / unsupported。
 */
export async function runCheckin(account, { store, signal } = {}) {
  if (isApiKey(account)) return { status: 'unsupported', amount: 0, message: 'API Key 不支持签到' }
  let status
  try {
    status = parseCheckinStatus(await meter(account, EP_CHECKIN_STATUS, { store, signal }))
  } catch (error) {
    const mapped = outcomeOf(error)
    if (mapped !== null) return mapped
    throw error
  }
  if (status === null) throw new HttpError('WorkBuddy 签到状态查询失败')
  if (!status.active) return { status: 'pending', amount: 0, message: '当前没有签到活动' }
  if (status.checkedIn) {
    return { status: 'already', amount: status.todayCredit, message: '今日已签到' }
  }
  try {
    const got = parseCheckinClaim(await meter(account, EP_CHECKIN_CLAIM, { store, signal }))
    return { status: 'ok', amount: got.credit, message: got.message }
  } catch (error) {
    const mapped = outcomeOf(error)
    if (mapped !== null) return mapped
    if (error?.status === 401) {
      // 兑换被拒但积分接口还能用 → 这次签到只有在桌面端才能完成。
      try {
        await fetchCredits(account, { store, signal })
        return { status: 'ineligible', amount: 0, message: '这次签到只能在 WorkBuddy 桌面端完成' }
      } catch {
        throw error
      }
    }
    throw error
  }
}
