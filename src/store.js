/**
 * 账号库：~/.dsh/free-trae/accounts.json（0600）。
 *
 * 存 TRAE 与 WorkBuddy 两个 provider 的账号。token 全部落在这个文件里，
 * 不上传、不打日志；HTTP 接口只返回掩码后的视图。
 *
 * @module src/store.js
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PROVIDERS = ['trae', 'workbuddy']

export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim())
  return path.join(os.homedir(), '.dsh')
}

function emptyState() {
  return { version: 1, active: { trae: '', workbuddy: '' }, trae: [], workbuddy: [] }
}

function emptyCheckinState() {
  return {
    enabled: false,
    time: '09:00',
    lastDay: '',
    lastRunAt: 0,
    lastTrigger: '',
    lastResults: [],
  }
}

function emptySettings() {
  return { version: 1, checkin: { trae: emptyCheckinState(), workbuddy: emptyCheckinState() } }
}

function normalizeCheckinState(value) {
  const state = emptyCheckinState()
  if (value === null || typeof value !== 'object') return state
  state.enabled = value.enabled === true
  state.time = typeof value.time === 'string' && /^\d{1,2}:\d{2}$/.test(value.time)
    ? value.time
    : '09:00'
  state.lastDay = typeof value.lastDay === 'string' ? value.lastDay : ''
  state.lastRunAt = Number.isFinite(Number(value.lastRunAt)) ? Number(value.lastRunAt) : 0
  state.lastTrigger = typeof value.lastTrigger === 'string' ? value.lastTrigger : ''
  state.lastResults = Array.isArray(value.lastResults)
    ? value.lastResults.filter(row => row !== null && typeof row === 'object')
    : []
  return state
}

function normalizeSettings(value) {
  const settings = emptySettings()
  if (value === null || typeof value !== 'object') return settings
  const checkin = value.checkin
  if (checkin === null || typeof checkin !== 'object') return settings
  // 旧版是单个扁平对象；读到时迁移成 trae 这一份。
  if (!('trae' in checkin) && !('workbuddy' in checkin)) {
    settings.checkin = { trae: normalizeCheckinState(checkin), workbuddy: emptyCheckinState() }
    return settings
  }
  settings.checkin.trae = normalizeCheckinState(checkin.trae)
  settings.checkin.workbuddy = normalizeCheckinState(checkin.workbuddy)
  return settings
}

/** WorkBuddy 账号：auth 里放 token，其余字段保持扁平，便于 adapter 直接读。 */
function normalizeWorkbuddyRow(row) {
  const auth = row.auth !== null && typeof row.auth === 'object' ? row.auth : {}
  return {
    ...row,
    uid: typeof row.uid === 'string' ? row.uid : '',
    name: typeof row.name === 'string' ? row.name : '',
    enterpriseId: typeof row.enterpriseId === 'string' ? row.enterpriseId : '',
    endpoint: typeof row.endpoint === 'string' ? row.endpoint : '',
    auth: {
      accessToken: typeof auth.accessToken === 'string' ? auth.accessToken : '',
      refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
      source: auth.source === 'api-key' ? 'api-key' : 'oauth',
      expiresAt: Number(auth.expiresAt ?? 0) || 0,
      refreshExpiresAt: Number(auth.refreshExpiresAt ?? 0) || 0,
      domain: typeof auth.domain === 'string' ? auth.domain : '',
    },
  }
}

function normalizeState(value) {
  const state = emptyState()
  if (value === null || typeof value !== 'object') return state
  for (const provider of PROVIDERS) {
    const rows = Array.isArray(value[provider]) ? value[provider] : []
    state[provider] = rows.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
  }
  state.workbuddy = state.workbuddy.map(normalizeWorkbuddyRow)
  const active = value.active !== null && typeof value.active === 'object' ? value.active : {}
  for (const provider of PROVIDERS) {
    const id = typeof active[provider] === 'string' ? active[provider] : ''
    state.active[provider] = state[provider].some(row => row.id === id) ? id : (state[provider][0]?.id ?? '')
  }
  return state
}

/** 账号响应里绝不能出现 token / pat / API Key。 */
export function publicAccount(provider, account) {
  const base = {
    id: account.id,
    provider,
    uid: account.uid ?? '',
    name: account.name ?? account.nickname ?? '',
    region: account.region ?? '',
    expiresAt: Number(account.expiresAt ?? account.auth?.expiresAt ?? 0),
    addedAt: Number(account.addedAt ?? 0),
    refreshable: typeof account.refreshToken === 'string' && account.refreshToken !== ''
      || typeof account.jobRefreshToken === 'string' && account.jobRefreshToken !== ''
      || typeof account.pat === 'string' && account.pat !== '',
  }
  if (provider !== 'workbuddy') return base
  const auth = account.auth ?? {}
  const apiKey = auth.source === 'api-key'
  const canRefresh = apiKey === false && typeof auth.refreshToken === 'string' && auth.refreshToken !== ''
  return {
    ...base,
    // API Key 账号的 uid 是「anonymous_ + 密钥后 8 位」，对外不展示密钥片段。
    uid: apiKey ? 'anonymous_****' : base.uid,
    name: account.name ?? 'WorkBuddy',
    mode: apiKey ? 'api-key' : 'oauth',
    enterpriseId: account.enterpriseId ?? '',
    expiresAt: Number(auth.expiresAt ?? 0),
    refreshable: canRefresh,
    canRefresh,
  }
}

export function createStore({ home = resolveDshHome(), dirName = 'free-trae' } = {}) {
  const dir = path.join(home, dirName)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'accounts.json')
  const settingsFile = path.join(dir, 'settings.json')
  let cache = null
  let settingsCache = null

  function read() {
    if (cache !== null) return cache
    try {
      const text = fs.readFileSync(file, 'utf8')
      cache = normalizeState(JSON.parse(text))
    } catch {
      cache = emptyState()
    }
    return cache
  }

  function write(next) {
    cache = normalizeState(next)
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
    try { fs.chmodSync(file, 0o600) } catch { /* Windows 上无 POSIX 权限位 */ }
    return cache
  }

  function list(provider) {
    const state = read()
    return PROVIDERS.includes(provider) ? state[provider].slice() : []
  }

  function current(provider) {
    const state = read()
    const rows = state[provider] ?? []
    return rows.find(row => row.id === state.active[provider]) ?? rows[0] ?? null
  }

  function add(provider, account) {
    if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}"`)
    const state = read()
    const rows = state[provider]
    const now = Date.now()
    const incoming = { ...account, addedAt: Number(account.addedAt ?? now) }
    // 同一账号重复登录时覆盖 token，而不是堆出第二条。
    const index = rows.findIndex(row => row.id === incoming.id)
    if (index >= 0) rows[index] = { ...rows[index], ...incoming, addedAt: rows[index].addedAt ?? now }
    else rows.push(incoming)
    state.active[provider] = incoming.id
    write(state)
    return rows.find(row => row.id === incoming.id)
  }

  function update(provider, id, patch) {
    if (!PROVIDERS.includes(provider)) return null
    const state = read()
    const row = state[provider].find(item => item.id === id)
    if (row === undefined) return null
    Object.assign(row, patch ?? {})
    write(state)
    return row
  }

  function remove(provider, id) {
    if (!PROVIDERS.includes(provider)) return false
    const state = read()
    const before = state[provider].length
    state[provider] = state[provider].filter(row => row.id !== id)
    if (state[provider].length === before) return false
    if (state.active[provider] === id) state.active[provider] = state[provider][0]?.id ?? ''
    write(state)
    return true
  }

  function select(provider, id) {
    if (!PROVIDERS.includes(provider)) return false
    const state = read()
    if (!state[provider].some(row => row.id === id)) return false
    state.active[provider] = id
    write(state)
    return true
  }

  function snapshot() {
    const state = read()
    return {
      active: { ...state.active },
      trae: state.trae.map(row => publicAccount('trae', row)),
      workbuddy: state.workbuddy.map(row => publicAccount('workbuddy', row)),
    }
  }

  function readSettings() {
    if (settingsCache !== null) return settingsCache
    try {
      settingsCache = normalizeSettings(JSON.parse(fs.readFileSync(settingsFile, 'utf8')))
    } catch {
      settingsCache = emptySettings()
    }
    return settingsCache
  }

  function writeSettings(next) {
    settingsCache = normalizeSettings(next)
    const tmp = `${settingsFile}.tmp-${process.pid}`
    fs.writeFileSync(tmp, `${JSON.stringify(settingsCache, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, settingsFile)
    try { fs.chmodSync(settingsFile, 0o600) } catch { /* Windows 上无 POSIX 权限位 */ }
    return settingsCache
  }

  /** 只读快照（深拷贝，调用方改不动缓存）。 */
  function settings() {
    return JSON.parse(JSON.stringify(readSettings()))
  }

  /** 合并写入；`checkin` 按渠道覆盖传入的键。 */
  function updateSettings(patch) {
    const current = readSettings()
    const checkinPatch = patch?.checkin ?? {}
    const checkin = {
      trae: { ...current.checkin.trae, ...(checkinPatch.trae ?? {}) },
      workbuddy: { ...current.checkin.workbuddy, ...(checkinPatch.workbuddy ?? {}) },
    }
    return writeSettings({ ...current, ...patch, checkin })
  }

  return {
    dir, file, settingsFile,
    read, write, list, current, add, update, remove, select, snapshot,
    settings, updateSettings,
  }
}
