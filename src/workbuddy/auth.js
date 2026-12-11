/**
 * WorkBuddy 登录 / 鉴权（www.workbuddy.cn）。
 *
 * 两种登录：
 *  1. 浏览器授权：`POST /v2/plugin/auth/state` 拿 state + authUrl，用户浏览器打开，
 *     插件轮询 `GET /v2/plugin/auth/token`；成功后用 Bearer 读 `/v2/plugin/accounts`。
 *  2. API Key：用户在 `https://www.workbuddy.cn/profile/keys` 生成后粘贴，
 *     请求头带 `X-API-Key` + `X-User-Id: anonymous_<key后8位>`；不支持积分/签到。
 *
 * 协议来源：workbuddy-cli 1.5.0 的 `bin/session-auth.mjs`、`bin/workbuddy.mjs`（实测）。
 *
 * @module src/workbuddy/auth.js
 */

import crypto from 'node:crypto'

import { HttpError, request } from '../http.js'

export const BASE = 'https://www.workbuddy.cn'
export const APP_VERSION = '5.9.3'
export const TOKEN_PENDING_CODE = 11217

const CLI_VERSION = '2.165.0'
const AUTH_PREFIX = '/v2/plugin'
const AUTH_PLATFORM = 'workbuddy'
const EP_STATE = `${AUTH_PREFIX}/auth/state?platform=${AUTH_PLATFORM}`
const EP_TOKEN = `${AUTH_PREFIX}/auth/token`
const EP_REFRESH = `${AUTH_PREFIX}/auth/token/refresh`
const EP_ACCOUNTS = `${AUTH_PREFIX}/accounts`

export const USER_AGENT = `WorkBuddy/${APP_VERSION} WorkBuddy/${APP_VERSION} CLI/${CLI_VERSION}`

/** 登录态查询用：显式声明不带鉴权，避免网关按空 token 拒绝。 */
const NO_AUTH_HEADERS = {
  'content-type': 'application/json',
  'x-domain': 'www.workbuddy.cn',
  'x-no-authorization': 'true',
  'x-no-user-id': 'true',
  'x-no-enterprise-id': 'true',
  'x-no-department-info': 'true',
}

/** 桌面端 CLI 在模型请求上额外带的一组头（使用端 / OpenAI SDK 指纹）。 */
const CHAT_HEADERS = {
  'x-requested-with': 'XMLHttpRequest',
  'x-agent-intent': 'craft',
  'x-agent-purpose': 'conversation',
  'x-ide-name': 'WorkBuddy',
  'x-ide-version': APP_VERSION,
  'x-agent-type': 'main',
  'x-agent-runtime': 'local-agent',
  'x-stainless-retry-count': '0',
  'x-stainless-timeout': '1200',
}

const ENTERPRISE_HOST = /^(?:[a-z0-9-]+\.sso\.copilot\.tencent\.com|[a-z0-9-]+\.copilot\.qq\.com|[a-z0-9-]+\.sso\.codebuddy\.cn)$/i

/** API Key 账号没有 refreshToken，所有续期路径都要跳过。 */
export function isApiKey(account) {
  return account?.auth?.source === 'api-key'
}

/** 企业账号会切到自己的 SSO 域名。 */
export function baseOf(account) {
  const domain = String(account?.auth?.domain ?? '').trim().toLowerCase()
  if (domain !== '' && ENTERPRISE_HOST.test(domain)) return `https://${domain}`
  const endpoint = String(account?.endpoint ?? '').trim()
  return (endpoint !== '' ? endpoint : BASE).replace(/\/+$/, '')
}

/** accessToken 是 RS256 JWT；不是 JWT 时返回 null。 */
export function tokenClaims(token) {
  const segment = String(token ?? '').split('.')[1]
  if (segment === undefined || segment === '') return null
  try {
    const claims = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return claims !== null && typeof claims === 'object' ? claims : null
  } catch {
    return null
  }
}

/**
 * 通用请求头。
 * @param {object} account
 * @param {{ accept?: string, chat?: boolean, json?: boolean }} [options]
 */
export function apiHeaders(account, { accept = 'application/json', chat = false, json = false } = {}) {
  const token = String(account?.auth?.accessToken ?? '')
  const headers = { 'user-agent': USER_AGENT, accept }
  if (json) headers['content-type'] = 'application/json'
  if (token === '') return headers
  headers.authorization = `Bearer ${token}`
  headers['x-product'] = 'SaaS'
  headers['x-ide-type'] = 'WorkBuddy'
  if (isApiKey(account)) {
    headers['x-api-key'] = token
    const uid = String(account?.uid ?? '')
    headers['x-user-id'] = uid !== '' ? uid : `anonymous_${token.slice(-8)}`
  } else {
    const domain = String(account?.auth?.domain ?? '').trim()
    headers['x-domain'] = domain !== '' ? domain : new URL(baseOf(account)).host
    if (typeof account?.uid === 'string' && account.uid !== '') headers['x-user-id'] = account.uid
    if (typeof account?.enterpriseId === 'string' && account.enterpriseId !== '') {
      headers['x-enterprise-id'] = account.enterpriseId
      headers['x-tenant-id'] = account.enterpriseId
    }
  }
  if (chat) Object.assign(headers, CHAT_HEADERS)
  return headers
}

function expiryOf(data, token, now) {
  const at = Number(data?.expiresAt)
  if (Number.isFinite(at) && at > 0) return at > 1e12 ? Math.round(at) : Math.round(at * 1000)
  const seconds = Number(data?.expiresIn)
  if (Number.isFinite(seconds) && seconds > 0) return now + Math.round(seconds * 1000)
  const exp = Number(tokenClaims(token)?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function refreshExpiryOf(data, token, now) {
  const at = Number(data?.refreshExpiresAt)
  if (Number.isFinite(at) && at > 0) return at > 1e12 ? Math.round(at) : Math.round(at * 1000)
  const seconds = Number(data?.refreshExpiresIn)
  if (Number.isFinite(seconds) && seconds > 0) return now + Math.round(seconds * 1000)
  const exp = Number(tokenClaims(token ?? data?.refreshToken)?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

/** 刷新响应 → 新 auth；响应没给的字段保留旧值。 */
export function mergeAuth(previous, data, now = Date.now()) {
  const auth = { ...(previous ?? {}) }
  if (typeof data?.accessToken === 'string' && data.accessToken !== '') auth.accessToken = data.accessToken
  if (typeof data?.refreshToken === 'string' && data.refreshToken !== '') auth.refreshToken = data.refreshToken
  const accessExpiry = expiryOf(data, auth.accessToken, now)
  if (accessExpiry > 0) auth.expiresAt = accessExpiry
  const refreshExpiry = refreshExpiryOf(data, auth.refreshToken, now)
  if (refreshExpiry > 0) auth.refreshExpiresAt = refreshExpiry
  if (typeof data?.domain === 'string' && data.domain !== '') auth.domain = data.domain
  auth.source = auth.source === 'api-key' ? 'api-key' : 'oauth'
  return auth
}

/**
 * 是否该续期：JWT 的 exp 前 60 秒。API Key 与没有 refreshToken 的账号一律不续。
 */
export function needsRefresh(account, { now = Date.now(), skewMs = 60_000 } = {}) {
  if (isApiKey(account)) return false
  if (typeof account?.auth?.refreshToken !== 'string' || account.auth.refreshToken === '') return false
  const stored = Number(account?.auth?.expiresAt ?? 0)
  const exp = Number(tokenClaims(account?.auth?.accessToken)?.exp)
  const at = stored > 0 ? stored : (Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0)
  if (at === 0) return false
  return now >= at - skewMs
}

/** 第 1 步：申请一次性 state 与授权页地址。 */
export async function requestAuthState({ signal } = {}) {
  const response = await request(`${BASE}${EP_STATE}`, {
    method: 'POST',
    headers: { ...NO_AUTH_HEADERS, 'user-agent': USER_AGENT },
    body: '{}',
    timeoutMs: 20_000,
    signal,
  })
  const data = response.json?.data
  if (!response.ok || typeof data?.state !== 'string' || data.state === ''
    || typeof data?.authUrl !== 'string' || data.authUrl === '') {
    const detail = response.json?.msg ?? response.text.slice(0, 200)
    throw new HttpError(`WorkBuddy 获取登录链接失败（HTTP ${response.status}）：${detail}`, {
      status: response.status,
      body: response.text.slice(0, 300),
    })
  }
  return { state: data.state, authUrl: data.authUrl }
}

/** 授权页要带客户端版本与一个本次登录专用的 session id。 */
export function buildLoginUrl(authUrl) {
  const url = new URL(String(authUrl))
  url.searchParams.set('version', APP_VERSION)
  url.searchParams.set('loginSessionId', crypto.randomBytes(16).toString('hex'))
  return url.toString()
}

/**
 * 第 2 步：轮询登录结果。
 * @returns {{pending: true} | {pending: false, token: object}}
 */
export async function pollAuthToken(state, { signal } = {}) {
  const response = await request(`${BASE}${EP_TOKEN}?state=${encodeURIComponent(String(state))}`, {
    method: 'GET',
    headers: { ...NO_AUTH_HEADERS, 'user-agent': USER_AGENT },
    timeoutMs: 20_000,
    signal,
  })
  const body = response.json
  const data = body?.data
  if (typeof data?.accessToken === 'string' && data.accessToken !== '') return { pending: false, token: data }
  if (Number(body?.code) === TOKEN_PENDING_CODE) return { pending: true }
  if (!response.ok) {
    const detail = body?.msg ?? response.text.slice(0, 200)
    throw new HttpError(`WorkBuddy 登录轮询失败（HTTP ${response.status}）：${detail}`, {
      status: response.status,
      body: response.text.slice(0, 300),
    })
  }
  if (body?.code !== undefined && body?.code !== null && body?.code !== '' && Number(body.code) !== 0) {
    throw new HttpError(`WorkBuddy 登录未完成（code=${body.code}）：${body?.msg ?? ''}`)
  }
  return { pending: true }
}

function accountOfToken(token, extra) {
  const now = Date.now()
  const uid = typeof extra?.uid === 'string' ? extra.uid : ''
  return {
    id: `workbuddy-${uid !== '' ? uid : 'account'}`,
    uid,
    name: typeof extra?.name === 'string' ? extra.name : '',
    enterpriseId: typeof extra?.enterpriseId === 'string' ? extra.enterpriseId : '',
    endpoint: BASE,
    auth: mergeAuth({ source: 'oauth' }, token, now),
    addedAt: now,
  }
}

async function readAccounts(account, { signal } = {}) {
  const response = await request(`${BASE}${EP_ACCOUNTS}`, {
    method: 'GET',
    headers: {
      ...apiHeaders(account),
      'x-no-user-id': 'true',
      'x-no-enterprise-id': 'true',
      'x-no-department-info': 'true',
    },
    timeoutMs: 15_000,
    signal,
  })
  if (!response.ok) return null
  const accounts = response.json?.data?.accounts
  if (!Array.isArray(accounts) || accounts.length === 0) return null
  const picked = accounts.find(row => row?.lastLogin) ?? accounts[0]
  if (picked === null || typeof picked !== 'object') return null
  return {
    uid: typeof picked.uid === 'string' ? picked.uid : '',
    name: String(picked.nickname ?? picked.name ?? picked.username ?? ''),
    enterpriseId: typeof picked.enterpriseId === 'string' ? picked.enterpriseId : '',
  }
}

/** 第 3 步：token 换账号信息（拿不到就用 JWT 的 sub/uid）。 */
export async function completeLogin(token, { signal } = {}) {
  const provisional = accountOfToken(token)
  let info = null
  try {
    info = await readAccounts(provisional, { signal })
  } catch { /* 账号接口是可选增强，失败不影响登录 */ }
  const claims = tokenClaims(token?.accessToken) ?? {}
  const uid = String(info?.uid ?? '') || String(claims.sub ?? claims.uid ?? '') || 'workbuddy'
  const name = String(info?.name ?? '') || uid
  const account = accountOfToken(token, {
    uid,
    name,
    enterpriseId: info?.enterpriseId ?? '',
  })
  account.id = `workbuddy-${uid}`
  if (typeof token?.domain === 'string' && token.domain !== '') account.auth.domain = token.domain
  return account
}

/** API Key 账号：uid 按协议取后 8 位，id 用哈希避免把密钥片段写进账号列表。 */
export function apiKeyAccount(apiKey) {
  const key = String(apiKey ?? '').trim()
  if (key === '') throw new HttpError('请粘贴 WorkBuddy API Key', { status: 400 })
  const tail = key.slice(-8)
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)
  return {
    id: `workbuddy-key-${digest}`,
    uid: `anonymous_${tail}`,
    name: 'WorkBuddy API Key',
    enterpriseId: '',
    endpoint: BASE,
    auth: {
      accessToken: key,
      refreshToken: '',
      source: 'api-key',
      expiresAt: 0,
      refreshExpiresAt: 0,
      domain: '',
    },
    addedAt: Date.now(),
  }
}

/**
 * 校验 API Key 是否可用：`/v3/config` 回 401/403 视为无效，其它错误（网络、5xx）
 * 不阻塞保存，留给后续请求重试。
 * @returns {Promise<{ok: boolean, message?: string}>}
 */
export async function validateApiKey(account, { signal } = {}) {
  try {
    const response = await request(`${BASE}/v3/config`, {
      method: 'GET',
      headers: apiHeaders(account),
      timeoutMs: 15_000,
      signal,
    })
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: `API Key 无效或已失效（HTTP ${response.status}）` }
    }
    return { ok: true }
  } catch {
    // 网络问题不该阻止保存：装好后仍可重试。
    return { ok: true }
  }
}

/** 用 refreshToken 换新 accessToken；失败时旧 token 保持原样。 */export async function refreshAccount(account, { store, signal } = {}) {
  if (isApiKey(account)) {
    throw new HttpError('API Key 不会自动续期，请到 WorkBuddy 密钥页核对后重新填入', { status: 400 })
  }
  const refreshToken = String(account?.auth?.refreshToken ?? '')
  if (refreshToken === '') {
    throw new HttpError('WorkBuddy 凭据缺少 refreshToken，请重新登录', { status: 401 })
  }
  const response = await request(`${baseOf(account)}${EP_REFRESH}`, {
    method: 'POST',
    headers: {
      ...apiHeaders(account, { json: true }),
      'x-refresh-token': refreshToken,
      'x-auth-refresh-source': 'plugin',
    },
    body: '{}',
    timeoutMs: 30_000,
    signal,
  })
  const data = response.json?.data
  if (!response.ok || typeof data?.accessToken !== 'string' || data.accessToken === '') {
    const detail = response.json?.msg ?? response.text.slice(0, 200)
    throw new HttpError(`WorkBuddy 刷新登录态失败（HTTP ${response.status}）：${detail}`, {
      status: response.status,
      body: response.text.slice(0, 300),
    })
  }
  const patch = { auth: mergeAuth(account.auth, data) }
  const updated = store !== undefined ? store.update('workbuddy', account.id, patch) : { ...account, ...patch }
  return updated ?? { ...account, ...patch }
}

/** 临期续期；刷新失败但旧 token 还没真正过期时继续用它。 */
export async function ensureFresh(account, { store, signal, now = Date.now() } = {}) {
  if (account === null || typeof account !== 'object') return account
  if (!needsRefresh(account, { now })) return account
  try {
    return await refreshAccount(account, { store, signal })
  } catch (error) {
    const at = Number(account?.auth?.expiresAt ?? 0)
    if (at > now + 1000) return account
    throw error
  }
}
