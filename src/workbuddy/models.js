/**
 * WorkBuddy 模型目录。
 *
 * 优先 `GET /v3/config`：`data.models` 是模型清单，`data.agents` 里 `name==='cli'`
 * 的 `models` 决定顺序（CLI 自己也用这份顺序）。失败回落
 * `GET /v2/enterprises/personal/models`。
 *
 * 两个接口都拿不到就返回空数组并记日志：宿主会丢掉空分组，前端负责提示
 * 「WorkBuddy 未登录 / 目录拉取失败」。
 *
 * 协议来源：workbuddy-cli 1.5.0 的 `modelsFromProductConfig` / `scanAvailableModels`。
 *
 * @module src/workbuddy/models.js
 */

import { HttpError, request } from '../http.js'
import { apiHeaders, baseOf } from './auth.js'

const EP_CONFIG = '/v3/config'
const EP_PERSONAL_MODELS = '/v2/enterprises/personal/models'
const MEDIA_TAG = /^(?:text|image)-to-(?:image|video)$/
const CACHE_MS = 10 * 60_000

const cache = new Map()

function isMedia(model) {
  const tags = Array.isArray(model?.tags) ? model.tags.map(String) : []
  return tags.some(tag => tag === 'text-to-image' || MEDIA_TAG.test(tag))
}

function toModel(entry) {
  const id = String(entry?.id ?? '').trim()
  const name = String(entry?.name ?? '').trim() || id
  const contextWindow = Number(entry?.maxInputTokens ?? entry?.max_input_tokens ?? entry?.contextWindow ?? 0)
  return {
    id,
    name,
    tags: Array.isArray(entry?.tags) ? entry.tags.map(String) : [],
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0,
  }
}

/** `/v3/config` → 模型清单（按 cli agent 的顺序，过滤媒体模型）。 */
export function parseConfigModels(payload) {
  const data = payload?.data !== null && typeof payload?.data === 'object' && Array.isArray(payload.data.models)
    ? payload.data
    : payload
  const models = (Array.isArray(data?.models) ? data.models : [])
    .filter(model => model !== null && typeof model === 'object' && typeof model.id === 'string' && model.id !== '')
  if (models.length === 0) return []
  const byId = new Map(models.map(model => [model.id, model]))
  const cli = (Array.isArray(data?.agents) ? data.agents : []).find(agent => agent?.name === 'cli')
  const ids = []
  const push = id => {
    if (typeof id !== 'string' || id === '' || ids.includes(id) || !byId.has(id)) return
    ids.push(id)
  }
  if (Array.isArray(cli?.models)) for (const id of cli.models) push(id)
  else for (const model of models) push(model.id)
  for (const model of models) {
    if (model.id.startsWith('custom:')) push(model.id)
  }
  return ids.map(id => byId.get(id)).filter(model => !isMedia(model)).map(toModel)
}

/** `/v2/enterprises/personal/models` → 模型清单；返回 `{models}` 或裸数组都接受。 */
export function parseEnterpriseModels(payload) {
  const list = Array.isArray(payload?.models) ? payload.models : (Array.isArray(payload) ? payload : [])
  return list
    .filter(model => model !== null && typeof model === 'object' && typeof model.id === 'string' && model.id !== '')
    .filter(model => !isMedia(model))
    .map(toModel)
}

async function read(account, path, { signal } = {}) {
  const response = await request(`${baseOf(account)}${path}`, {
    method: 'GET',
    headers: apiHeaders(account),
    timeoutMs: 20_000,
    signal,
  })
  if (!response.ok) {
    throw new HttpError(`WorkBuddy 模型目录 HTTP ${response.status}`, {
      status: response.status,
      body: response.text.slice(0, 200),
    })
  }
  return response.json
}

/**
 * 拉模型目录；两个接口都失败时记日志并返回空数组。
 * @returns {Promise<Array<{id: string, name: string, tags: string[], contextWindow: number}>>}
 */
export async function fetchModels(account, { signal, force = false, logger } = {}) {
  if (typeof account?.auth?.accessToken !== 'string' || account.auth.accessToken === '') return []
  const key = String(account.id ?? '')
  const hit = cache.get(key)
  if (!force && hit !== undefined && Date.now() - hit.at < CACHE_MS) return hit.models

  let models = []
  let lastError = null
  try {
    models = parseConfigModels(await read(account, EP_CONFIG, { signal }))
  } catch (error) {
    lastError = error
  }
  if (models.length === 0) {
    try {
      models = parseEnterpriseModels(await read(account, EP_PERSONAL_MODELS, { signal }))
    } catch (error) {
      lastError = error
    }
  }
  if (models.length === 0) {
    logger?.warn?.(`[free-trae] WorkBuddy 模型目录为空${lastError === null ? '' : `：${lastError.message}`}`)
    return []
  }
  cache.set(key, { at: Date.now(), models })
  return models
}

/** 登录/退出后清缓存，避免拿旧账号的目录。 */
export function clearModelCache() {
  cache.clear()
}
