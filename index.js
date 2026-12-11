/**
 * dsh-free-trae — Host 半身。
 *
 * 两条渠道：
 *   - TRAE 国服 / 国际服（浏览器授权 + 手动粘贴回调）
 *   - WorkBuddy（浏览器授权 + 轮询，或 API Key）
 *
 * 不包含其它任何渠道、任何中转/免登录池。账号与 token 只落在
 * `~/.dsh/free-trae/accounts.json`（0600），HTTP 接口只返回掩码视图。
 *
 * 设置页的接口有两条挂载路径，二选一都可用：
 *   1. `ctx.connection.fetch`：共享 `/api` 通道上的精确 Fetch 路由。Web 与桌面端
 *      （Electron 走 IPC 桥，不提供 webServer）都走这条。
 *   2. `ctx.webServer`：`/api/free-trae` 前缀路由，作为没有 connection 时的兜底。
 *
 * @module dsh-free-trae
 */

import crypto from 'node:crypto'

import { createAdapter } from './src/adapter.js'
import { createStore, resolveDshHome } from './src/store.js'
import {
  REGIONS as TRAE_REGIONS,
  buildLoginUrl as buildTraeLoginUrl,
  loginWithCallback as traeLoginWithCallback,
  refreshAccount as traeRefreshAccount,
} from './src/trae/auth.js'
import { clearModelCache } from './src/trae/models.js'
import {
  apiKeyAccount as workbuddyApiKeyAccount,
  validateApiKey as validateWorkbuddyApiKey,
  buildLoginUrl as buildWorkbuddyLoginUrl,
  completeLogin as completeWorkbuddyLogin,
  pollAuthToken as pollWorkbuddyToken,
  refreshAccount as workbuddyRefreshAccount,
  requestAuthState as requestWorkbuddyAuthState,
} from './src/workbuddy/auth.js'
import { clearModelCache as clearWorkbuddyModelCache, diagnoseModels as diagnoseWorkbuddyModels } from './src/workbuddy/models.js'
import { publicAccount } from './src/store.js'
import {
  collectCredits,
  createCheckinRunner,
  normalizeTime,
  startCheckinScheduler,
} from './src/checkin.js'
export const name = 'dsh-free-trae'
export const inject = ['llm']

const API_PREFIX = '/api/free-trae'
const MAX_BODY_BYTES = 1 << 20
/** 浏览器授权的 state 只在内存里放这十分钟，登录完就删。 */
const LOGIN_SESSION_MS = 10 * 60_000

/** 设置页用到的全部接口：路径后缀 → 允许的方法。 */
const ENDPOINTS = [
  { path: '/summary', methods: ['GET'] },
  { path: '/trae/login/url', methods: ['POST'] },
  { path: '/trae/login', methods: ['POST'] },
  { path: '/workbuddy/login/url', methods: ['POST'] },
  { path: '/workbuddy/login/poll', methods: ['GET'] },
  { path: '/workbuddy/login/apikey', methods: ['POST'] },
  { path: '/workbuddy/debug', methods: ['GET'] },
  { path: '/accounts/active', methods: ['POST'] },
  { path: '/accounts/remove', methods: ['POST'] },
  { path: '/accounts/refresh', methods: ['POST'] },
  { path: '/models', methods: ['GET'] },
  { path: '/credits', methods: ['GET'] },
  { path: '/checkin/config', methods: ['POST'] },
  { path: '/checkin/run', methods: ['POST'] },
]

function textOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function regionList(regions) {
  return Object.values(regions).map(region => ({ id: region.id, label: region.label }))
}

function parseBody(text) {
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/** 只接受 trae / workbuddy；其它值返回空串。 */
function providerOf(value) {
  return value === 'trae' || value === 'workbuddy' ? value : ''
}

/**
 * 与传输方式无关的路由：输入方法、路径、查询串和已解析的请求体，输出状态码与 JSON。
 * @param {{ store: object, logger: object, adapter: object, checkin: object, sessions?: Map }} deps
 */
export function createRouter({ store, logger, adapter, checkin, sessions = new Map() }) {
  function pruneSessions(now = Date.now()) {
    for (const [id, entry] of sessions) {
      if (now - Number(entry?.at ?? 0) > LOGIN_SESSION_MS) sessions.delete(id)
    }
  }

  function summary() {
    return {
      ok: true,
      providers: {
        trae: { label: 'TRAE', regions: regionList(TRAE_REGIONS) },
        workbuddy: { label: 'WorkBuddy', modes: ['oauth', 'api-key'], regions: [] },
      },
      accounts: store.snapshot(),
      checkin: store.settings().checkin,
      dataDir: store.dir,
    }
  }

  const send = (status, payload) => ({ status, payload })

  async function dispatch(method, pathname, query, body) {
    const routePath = pathname.replace(new RegExp(`^${API_PREFIX}`), '').replace(/\/+$/, '') || '/'
    try {
      if (method === 'GET' && routePath === '/summary') return send(200, summary())

      if (method === 'POST' && routePath === '/trae/login/url') {
        const region = typeof body.region === 'string' ? body.region : 'cn'
        if (!(region in TRAE_REGIONS)) return send(400, { error: `未知区域 ${region}` })
        return send(200, { ok: true, region, url: buildTraeLoginUrl(region) })
      }

      if (method === 'POST' && routePath === '/trae/login') {
        const region = typeof body.region === 'string' ? body.region : 'cn'
        if (!(region in TRAE_REGIONS)) return send(400, { error: `未知区域 ${region}` })
        const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl : ''
        if (callbackUrl.trim() === '') return send(400, { error: '请粘贴登录后跳转的完整地址' })
        const account = await traeLoginWithCallback(callbackUrl, region)
        store.add('trae', account)
        clearModelCache()
        return send(200, { ok: true, account: publicAccount('trae', account), summary: summary() })
      }

      if (method === 'POST' && routePath === '/workbuddy/login/url') {
        const issued = await requestWorkbuddyAuthState()
        pruneSessions()
        const sessionId = crypto.randomBytes(16).toString('hex')
        sessions.set(sessionId, { state: issued.state, at: Date.now() })
        return send(200, { ok: true, sessionId, url: buildWorkbuddyLoginUrl(issued.authUrl) })
      }

      if (method === 'GET' && routePath === '/workbuddy/login/poll') {
        const sessionId = String(query.get('id') ?? '').trim()
        const entry = sessions.get(sessionId)
        if (entry === undefined || Date.now() - Number(entry.at ?? 0) > LOGIN_SESSION_MS) {
          sessions.delete(sessionId)
          return send(404, { error: '登录会话不存在或已过期，请重新生成授权链接' })
        }
        const result = await pollWorkbuddyToken(entry.state)
        if (result.pending === true) return send(200, { ok: true, status: 'pending' })
        const account = await completeWorkbuddyLogin(result.token)
        sessions.delete(sessionId)
        store.add('workbuddy', account)
        clearWorkbuddyModelCache()
        return send(200, { ok: true, status: 'ok', account: publicAccount('workbuddy', account), summary: summary() })
      }

      if (method === 'POST' && routePath === '/workbuddy/login/apikey') {
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
        if (apiKey === '') {
          return send(400, { error: '请粘贴 WorkBuddy API Key（在 https://www.workbuddy.cn/profile/keys 生成）' })
        }
        const account = workbuddyApiKeyAccount(apiKey)
        const check = await validateWorkbuddyApiKey(account)
        if (check.ok !== true) return send(400, { error: check.message ?? 'WorkBuddy API Key 无效' })
        store.add('workbuddy', account)
        clearWorkbuddyModelCache()
        return send(200, { ok: true, account: publicAccount('workbuddy', account), summary: summary() })
      }

      if (method === 'GET' && routePath === '/workbuddy/debug') {
        const account = store.current('workbuddy')
        if (account === null || account === undefined) return send(200, { ok: true, loggedIn: false })
        let listed = []
        try {
          listed = await adapter.listModels('workbuddy')
        } catch (error) {
          return send(200, { ok: true, loggedIn: true, ...(await diagnoseWorkbuddyModels(account)), listedError: textOf(error) })
        }
        return send(200, {
          ok: true,
          loggedIn: true,
          ...(await diagnoseWorkbuddyModels(account)),
          listed: listed.length,
          listedIds: listed.slice(0, 8).map(model => model.id),
        })
      }

      if (method === 'POST' && routePath === '/accounts/active') {
        const provider = providerOf(body.provider)
        if (provider === '') return send(400, { error: 'provider 必须是 trae 或 workbuddy' })
        if (!store.select(provider, String(body.id ?? ''))) return send(404, { error: '账号不存在' })
        return send(200, summary())
      }

      if (method === 'POST' && routePath === '/accounts/remove') {
        const provider = providerOf(body.provider)
        if (provider === '') return send(400, { error: 'provider 必须是 trae 或 workbuddy' })
        const removed = store.remove(provider, String(body.id ?? ''))
        return send(removed ? 200 : 404, removed ? summary() : { error: '账号不存在' })
      }

      if (method === 'POST' && routePath === '/accounts/refresh') {
        const provider = providerOf(body.provider)
        if (provider === '') return send(400, { error: 'provider 必须是 trae 或 workbuddy' })
        const account = store.list(provider).find(row => row.id === String(body.id ?? ''))
        if (account === undefined) return send(404, { error: '账号不存在' })
        const updated = provider === 'workbuddy'
          ? await workbuddyRefreshAccount(account, { store })
          : await traeRefreshAccount(account, { store })
        return send(200, { ok: true, account: publicAccount(provider, updated), summary: summary() })
      }

      if (method === 'GET' && routePath === '/models') {
        const provider = providerOf(query.get('provider') ?? '') || 'trae'
        const models = await adapter.listModels(provider)
        return send(200, {
          ok: true,
          provider,
          models: models.map(model => ({
            id: model.id,
            name: model.name,
            description: model.description,
            badge: model.badge,
            contextWindow: Number(model.context?.contextWindow ?? 0) || undefined,
          })),
        })
      }

      if (method === 'GET' && routePath === '/credits') {
        return send(200, { ok: true, ...(await collectCredits({ store })) })
      }

      if (method === 'POST' && routePath === '/checkin/config') {
        const provider = providerOf(body.provider)
        if (provider === '') return send(400, { error: 'provider 必须是 trae 或 workbuddy' })
        const enabled = body.enabled === true
        const time = normalizeTime(body.time)
        if (time === null) return send(400, { error: '签到时间格式应为 HH:mm' })
        const settings = store.updateSettings({ checkin: { [provider]: { enabled, time } } })
        return send(200, { ok: true, provider, checkin: settings.checkin })
      }

      if (method === 'POST' && routePath === '/checkin/run') {
        const provider = providerOf(body.provider)
        const result = await checkin.run({
          trigger: 'manual',
          ...(provider === '' ? {} : { providers: [provider] }),
        })
        return send(200, result)
      }

      return send(404, { error: `未知接口 ${method} ${routePath}` })
    } catch (error) {
      logger.warn?.(`[dsh-free-trae] ${method} ${routePath} 失败：${textOf(error)}`)
      const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 400
      return send(status, { error: textOf(error) })
    }
  }

  return { dispatch, summary }
}

/** node:http（webServer 的前缀兜底路由）。 */
function httpHandler(router) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const method = String(req.method ?? 'GET').toUpperCase()
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
    const cors = origin === ''
      ? {}
      : {
          'access-control-allow-origin': origin,
          'access-control-allow-credentials': 'true',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'content-type',
          vary: 'origin',
        }
    const send = (status, payload) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...cors,
      })
      res.end(JSON.stringify(payload))
    }
    if (method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }

    let body = {}
    if (method === 'POST') {
      const chunks = []
      let size = 0
      try {
        for await (const chunk of req) {
          size += chunk.length
          if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
          chunks.push(chunk)
        }
        body = parseBody(Buffer.concat(chunks).toString('utf8'))
      } catch (error) {
        send(400, { error: textOf(error) })
        return
      }
    }

    const result = await router.dispatch(method, url.pathname, url.searchParams, body)
    send(result.status, result.payload)
  }
}

/** 共享 `/api` 通道上的精确 Fetch 路由（Web 与桌面端通用）。 */
function fetchHandler(router, pathname) {
  return async function fetch(request) {
    const url = new URL(request.url)
    let body = {}
    if (request.method === 'POST') {
      const text = await request.text()
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
        return new Response(JSON.stringify({ error: '请求体过大' }), {
          status: 400,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
      try {
        body = parseBody(text)
      } catch (error) {
        return new Response(JSON.stringify({ error: textOf(error) }), {
          status: 400,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
    }
    const result = await router.dispatch(request.method, pathname, url.searchParams, body)
    return new Response(JSON.stringify(result.payload), {
      status: result.status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}

/**
 * @param {object} ctx - cordis 插件上下文
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const store = createStore({ home: config.home ?? resolveDshHome() })
  const adapter = createAdapter({ store, logger })
  const checkin = createCheckinRunner({ store, logger })

  const settingsNs = ctx.fiber?.entry?.options?.id ?? name

  // 同一个包可能在组合里出现两次（旧版本残留、安装器额外插了一行等）。
  // registerAdapter / registerConfigurableProviders 都是「全有或全无」：provider 已被
  // 别的实例占着就会抛错，这里跳过即可，让本实例的其它能力照常工作。
  const registrations = []
  try {
    registrations.push(ctx.llm.registerAdapter(['trae', 'workbuddy'], adapter))
  } catch (error) {
    logger.warn?.(`[dsh-free-trae] 适配器 provider「trae / workbuddy」已被占用，跳过：${textOf(error)}`)
  }

  const directoryEntries = [
    { provider: 'trae', displayName: 'TRAE', settingsNs, settingsPath: [] },
    { provider: 'workbuddy', displayName: 'WorkBuddy', settingsNs, settingsPath: [] },
  ]
  try {
    ctx.llm.registerConfigurableProviders?.(directoryEntries)
  } catch (error) {
    logger.warn?.(`[dsh-free-trae] 模型页条目「trae / workbuddy」已被占用，跳过：${textOf(error)}`)
  }

  const router = createRouter({ store, logger, adapter, checkin })
  let mounted = 0

  // 定时签到：只让真正完成了 adapter 注册的那个实例启动，避免重复实例各跑一份。
  if (registrations.length > 0) {
    ctx.effect(
      () => startCheckinScheduler({ store, logger, runCheckin: options => checkin.run(options) }),
      'dsh-free-trae: checkin scheduler',
    )
  }

  // 首选：共享 /api 通道的精确路由。桌面端没有 webServer，只有这条能生效。
  ctx.inject(['connection'], scoped => {
    const connection = scoped.connection
    if (connection?.fetch?.register === undefined) return
    for (const endpoint of ENDPOINTS) {
      const path = `${API_PREFIX}${endpoint.path}`
      const handler = fetchHandler(router, path)
      scoped.effect(() => {
        try {
          return connection.fetch.register({
            path,
            methods: endpoint.methods,
            requestBody: 'buffered',
            fetch: handler,
          })
        } catch (error) {
          logger.warn?.(`[dsh-free-trae] 路由 ${path} 已被占用：${textOf(error)}`)
          return () => {}
        }
      }, `dsh-free-trae: ${path}`)
      mounted += 1
    }
    logger.info?.(`dsh-free-trae: 设置接口挂在共享通道 ${API_PREFIX}`)
  })

  // 兜底：没有 connection 的宿主（例如精简 Web 组合）用 webServer 前缀路由。
  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer
    scoped.effect(() => {
      try {
        return server.register({ kind: 'prefix', path: API_PREFIX, handler: httpHandler(router) })
      } catch (error) {
        logger.warn?.(`[dsh-free-trae] 前缀路由 ${API_PREFIX} 已被占用：${textOf(error)}`)
        return () => {}
      }
    }, 'dsh-free-trae: settings API')
    if (mounted === 0) logger.info?.(`dsh-free-trae: 设置接口挂在 ${API_PREFIX}`)
  })

  ctx.effect(() => () => {
    for (const registration of registrations) {
      try { registration?.() } catch { /* 宿主已在拆卸 */ }
    }
  }, 'dsh-free-trae: adapter routes')
}
