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

function modelIdOf(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  for (const key of ['id', 'modelId', 'model_id', 'key', 'name']) {
    const value = entry[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function toModel(entry) {
  const id = modelIdOf(entry)
  const name = String(entry?.name ?? entry?.displayName ?? entry?.display_name ?? '').trim() || id
  const contextWindow = Number(entry?.maxInputTokens ?? entry?.max_input_tokens ?? entry?.contextWindow ?? 0)
  const description = String(
    entry?.descriptionZh ?? entry?.description_zh ?? entry?.descriptionEn ?? entry?.description_en ?? '',
  ).trim()
  return {
    id,
    name,
    tags: Array.isArray(entry?.tags) ? entry.tags.map(String) : [],
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0,
    credits: entry?.credits ?? entry?.credit ?? entry?.creditsCost ?? null,
    description,
    supportsReasoning: entry?.supportsReasoning === true,
    supportsImages: entry?.supportsImages === true,
    supportsToolCall: entry?.supportsToolCall === true,
    isDefault: entry?.isDefault === true,
  }
}

/**
 * WorkBuddy 的 `credits` 可能是数字，也可能是「0.5 credits」这类字符串。
 * 统一成 `×0.5` / `免费`；解析不出数字就原样返回。
 */
export function creditLabel(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value === 0 ? '免费' : `×${String(value)}`
  }
  const text = String(value).trim()
  if (text === '') return ''
  const match = text.match(/(\d+(?:\.\d+)?)/)
  if (match === null) return text
  return Number(match[1]) === 0 ? '免费' : `×${match[1]}`
}

/** 有些接口把业务数据包在 `data`（或 `result`）里，统一拆一层。 */
function unwrap(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload
  for (const key of ['data', 'result']) {
    const inner = payload[key]
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) return inner
  }
  return payload
}

/** `/v3/config` → 模型清单（按 cli agent 的顺序，过滤媒体模型）。 */
export function parseConfigModels(payload) {
  const data = unwrap(payload)
  const models = (Array.isArray(data?.models) ? data.models : [])
    .filter(model => model !== null && typeof model === 'object' && modelIdOf(model) !== '')
  if (models.length === 0) return []
  const byId = new Map()
  for (const model of models) byId.set(modelIdOf(model), model)
  const cli = (Array.isArray(data?.agents) ? data.agents : []).find(agent => agent?.name === 'cli')
  const ids = []
  const push = id => {
    if (typeof id !== 'string' || id === '' || ids.includes(id)) return
    ids.push(id)
  }
  if (Array.isArray(cli?.models)) for (const id of cli.models) push(String(id))
  // cli 清单和 models 的 key 对不上时（字段改名等），直接用完整清单，避免整组消失。
  if (ids.length === 0 || ids.every(id => !byId.has(id))) {
    for (const model of models) push(modelIdOf(model))
  }
  for (const model of models) {
    if (modelIdOf(model).startsWith('custom:')) push(modelIdOf(model))
  }
  const rows = ids.map(id => byId.get(id)).filter(model => model !== undefined && model !== null)
  return rows.filter(model => !isMedia(model)).map(toModel)
}

/** `/v2/enterprises/personal/models` → 模型清单；`{data:{models}}`、`{models}`、裸数组都接受。 */
export function parseEnterpriseModels(payload) {
  const data = unwrap(payload)
  const list = Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : [])
  return list
    .filter(model => model !== null && typeof model === 'object' && modelIdOf(model) !== '')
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
  logger?.info?.(`[free-trae] WorkBuddy 模型目录：${models.length} 个`)
  return models
}

/** 登录/退出后清缓存，避免拿旧账号的目录。 */
export function clearModelCache() {
  cache.clear()
}

async function probe(account, path, parser, signal) {
  try {
    const response = await request(`${baseOf(account)}${path}`, {
      method: 'GET',
      headers: apiHeaders(account),
      timeoutMs: 20_000,
      signal,
    })
    const json = response.json
    const data = unwrap(json)
    const models = Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : [])
    return {
      status: response.status,
      code: json?.code ?? null,
      msg: String(json?.msg ?? '').slice(0, 160),
      topKeys: json !== null && typeof json === 'object' ? Object.keys(json).slice(0, 12) : [],
      dataKeys: data !== null && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data).slice(0, 12) : [],
      modelCount: models.length,
      sample: models.slice(0, 5).map(item => modelIdOf(item) || '?'),
      sampleCredits: models.slice(0, 5).map(item => (item?.credits ?? null)),
      modelKeys: models.length > 0 && models[0] !== null && typeof models[0] === 'object'
        ? Object.keys(models[0]).slice(0, 20)
        : [],
      agents: Array.isArray(data?.agents) ? data.agents.map(agent => String(agent?.name ?? '')).slice(0, 8) : [],
      parsed: parser(json).length,
      text: response.ok ? '' : String(response.text ?? '').slice(0, 200),
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** 诊断用：分别探两个目录接口，返回结构与条数（不含任何 token）。 */
export async function diagnoseModels(account, { signal } = {}) {
  return {
    account: {
      mode: account?.auth?.source === 'api-key' ? 'api-key' : 'oauth',
      uid: String(account?.uid ?? ''),
      enterpriseId: String(account?.enterpriseId ?? ''),
      domain: String(account?.auth?.domain ?? ''),
      expiresAt: Number(account?.auth?.expiresAt ?? 0),
      canRefresh: typeof account?.auth?.refreshToken === 'string' && account.auth.refreshToken !== '',
    },
    config: await probe(account, EP_CONFIG, parseConfigModels, signal),
    personal: await probe(account, EP_PERSONAL_MODELS, parseEnterpriseModels, signal),
  }
}
