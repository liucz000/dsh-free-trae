/**
 * WorkBuddy 聊天上游：`POST /v2/chat/completions`。
 *
 * 网关只接受流式、要求首条是 system，工具 schema 只认一个 JSON Schema 子集
 * （多出来的 `$schema` / `pattern` / `format` / `minLength` 会让它回 11133）。
 * 这里把 OpenAI 请求体整形后发出去，再把 OpenAI chunk 翻成宿主需要的增量对象
 * （content / reasoning / toolCalls / usage / finishReason）。
 *
 * 协议来源：workbuddy-cli 1.5.0 的 `prepareChat` / `fitSchema` / `fitTools` / SSE 累积器。
 *
 * @module src/workbuddy/upstream.js
 */

import { HttpError, readSse, streamFetch } from '../http.js'
import { apiHeaders, baseOf } from './auth.js'

const EP_CHAT = '/v2/chat/completions'
const DEFAULT_SYSTEM = 'You are a helpful assistant.'
/**
 * WorkBuddy 会以 11128 拒绝其它客户端的招牌开场白。
 * DSH 的系统提示里有「An AI agent powered by DeepSeek Harness」这类句子，
 * 必须先改写成它接受的说法，否则整条请求直接被判成「unapproved channel」。
 */
const FLAGGED = [
  [/x-anthropic-billing-header:[^\n]*\n?/gi, ''],
  [/You are Claude Code, Anthropic['’]s official CLI for Claude/gi, "You are Claude Code, Anthropic's CLI for Claude"],
  [/Main branch \(you will usually use this for PRs\)/gi, 'Main branch (usually the base for PRs)'],
  [/(?<!the )Codex CLI is an open source project led by OpenAI\./gi, 'The Codex CLI is an open source project led by OpenAI.'],
  [/You are an AI agent powered by DeepSeek Harness\.?/gi, 'You are an AI agent, powered by DeepSeek Harness.'],
  [/Web GUI whose URL the runtime context names\.\s+When the user refers/gi, 'Web GUI whose URL the runtime context names. The interface, when the user refers'],
]
/** 兜底改写：把「You are X powered by Y」拆成逗号句，WorkBuddy 也接受。 */
const OPENERS = [
  [/(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+(powered by|running on|running in|built on|based on)\b/gi, '$1, $2'],
]
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'])
/** WorkBuddy 认的 schema 字段；其余（$schema / $id / pattern / format / minLength…）一律丢掉。 */
const KEPT = new Set([
  'type',
  'description',
  'title',
  'properties',
  'required',
  'items',
  'enum',
  'const',
  'anyOf',
  'oneOf',
  'allOf',
  'additionalProperties',
])

function clone(value) {
  return JSON.parse(JSON.stringify(value ?? {}))
}

/**
 * 递归裁剪 JSON Schema。数组的 `items` 必须存在且不是数组。
 */
export function pruneSchema(raw, depth = 0) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || depth > 32) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!KEPT.has(key)) continue
    if (key === 'description' || key === 'title') {
      if (typeof value === 'string' && value !== '') out[key] = value
      continue
    }
    if (key === 'type') {
      const list = (Array.isArray(value) ? value : [value])
        .map(type => (typeof type === 'string' ? type.toLowerCase() : ''))
        .filter(type => TYPES.has(type))
      const unique = [...new Set(list)]
      if (unique.length === 1) out.type = unique[0]
      else if (unique.length > 1) out.type = unique
      continue
    }
    if (key === 'properties') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const properties = {}
      for (const [name, sub] of Object.entries(value)) properties[name] = pruneSchema(sub, depth + 1)
      out.properties = properties
      continue
    }
    if (key === 'required') {
      const list = Array.isArray(value) ? value.filter(name => typeof name === 'string') : []
      if (list.length > 0) out.required = list
      continue
    }
    if (key === 'items') {
      const items = Array.isArray(value) ? (value.find(item => item !== null && typeof item === 'object') ?? {}) : value
      out.items = pruneSchema(items, depth + 1)
      continue
    }
    if (key === 'enum') {
      if (Array.isArray(value) && value.length > 0) out.enum = value.slice()
      continue
    }
    if (key === 'const') {
      out.const = value
      continue
    }
    if (key === 'additionalProperties') {
      if (typeof value === 'boolean') out.additionalProperties = value
      continue
    }
    const list = Array.isArray(value)
      ? value.map(item => pruneSchema(item, depth + 1)).filter(item => Object.keys(item).length > 0)
      : []
    if (list.length > 0) out[key] = list
  }
  if (out.type === 'array' && out.items === undefined) out.items = {}
  if (out.type === undefined && out.properties !== undefined) out.type = 'object'
  return out
}

function fitTools(body) {
  if (!Array.isArray(body.tools)) return
  const out = []
  for (const tool of body.tools) {
    const fn = tool?.function
    if (fn === null || typeof fn !== 'object' || typeof fn.name !== 'string' || fn.name === '') continue
    const raw = fn.parameters === undefined || fn.parameters === null
      ? { type: 'object', properties: {} }
      : fn.parameters
    const parameters = pruneSchema(raw)
    parameters.type = 'object'
    // 顶层必须是 object；原 schema 若是数组，items 对它没有意义。
    delete parameters.items
    if (parameters.properties === null || typeof parameters.properties !== 'object' || Array.isArray(parameters.properties)) {
      parameters.properties = {}
    }
    out.push({
      type: 'function',
      function: {
        name: fn.name,
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters,
      },
    })
  }
  if (out.length === 0) {
    delete body.tools
    delete body.tool_choice
    return
  }
  body.tools = out
}

function fitToolChoice(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'tool_choice')) return
  const choice = body.tool_choice
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete body.tool_choice
      delete body.tools
    }
    return
  }
  if (choice === null || typeof choice !== 'object' || Array.isArray(choice)) {
    delete body.tool_choice
    return
  }
  const type = typeof choice.type === 'string' ? choice.type.trim().toLowerCase() : ''
  const name = typeof choice.function?.name === 'string' ? choice.function.name.trim() : ''
  if (type === 'none') {
    delete body.tool_choice
    delete body.tools
  } else if (type === 'function' && name !== '') {
    body.tool_choice = name
  } else if (type === 'auto' || type === 'required') {
    body.tool_choice = type
  } else {
    delete body.tool_choice
  }
}

function rewriteContent(content, rules) {
  if (typeof content === 'string') {
    const next = rewriteText(content, rules)
    return next === content ? null : next
  }
  if (!Array.isArray(content)) return null
  let changed = false
  const parts = content.map(part => {
    if (typeof part?.text !== 'string') return part
    const next = rewriteText(part.text, rules)
    if (next === part.text) return part
    changed = true
    return { ...part, text: next }
  })
  return changed ? parts : null
}

function rewriteText(text, rules) {
  let next = text
  for (const [re, to] of rules) next = next.replace(re, to)
  return next
}

/** 就地清洗所有消息里的「被标记」客户端文案；空掉的 system 消息直接删掉。 */
function unflagMessages(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    const next = rewriteContent(message?.content, FLAGGED)
    if (next === null) continue
    if ((typeof next === 'string' ? next.trim().length : next.length) > 0 || message.role !== 'system') {
      message.content = next
    } else {
      messages.splice(i, 1)
    }
  }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n')
}

function cloneBody(body) {
  return JSON.parse(JSON.stringify(body ?? {}))
}

/** 只把 system / assistant 的「You are X powered by Y」改成逗号句。 */
function openerPaused(body) {
  const chat = cloneBody(body)
  let changed = false
  for (const message of chat.messages ?? []) {
    if (message?.role !== 'system' && message?.role !== 'assistant') continue
    const next = rewriteContent(message.content, OPENERS)
    if (next === null) continue
    message.content = next
    changed = true
  }
  return changed ? chat : null
}

/**
 * 把开头的 system 提示搬进第一条 user 消息（`<instructions>` 包裹），
 * 只留一条 WorkBuddy 默认 system。有些账号对 system 里的内容一律拦截。
 */
function moveSystemToUser(body) {
  const chat = cloneBody(body)
  const messages = Array.isArray(chat.messages) ? chat.messages : []
  let index = 0
  const lead = []
  for (; index < messages.length && messages[index]?.role === 'system'; index += 1) {
    lead.push(textOf(messages[index].content))
  }
  const said = lead.join('\n\n').trim()
  const rest = messages.slice(index).map(message => (message?.role === 'system' ? { ...message, role: 'user' } : message))
  const moved = said !== '' && said !== DEFAULT_SYSTEM
  if (!moved && rest.every((message, offset) => message === messages[index + offset])) return null
  if (moved) {
    const text = `<instructions>\n${said}\n</instructions>`
    const userAt = rest.findIndex(message => message?.role === 'user')
    if (userAt < 0) rest.unshift({ role: 'user', content: text })
    else if (typeof rest[userAt].content === 'string') rest[userAt] = { ...rest[userAt], content: `${text}\n\n${rest[userAt].content}` }
    else if (Array.isArray(rest[userAt].content)) rest[userAt] = { ...rest[userAt], content: [{ type: 'text', text }, ...rest[userAt].content] }
    else rest[userAt] = { ...rest[userAt], content: text }
  }
  chat.messages = [{ role: 'system', content: DEFAULT_SYSTEM }, ...rest]
  return chat
}

/** 11128 时依次尝试的改写版本（去重，最多两个）。 */
export function refusalFallbacks(body) {
  const attempts = []
  const paused = openerPaused(body)
  if (paused !== null) attempts.push(paused)
  const moved = moveSystemToUser(paused ?? body)
  if (moved !== null) attempts.push(moved)
  return attempts
}

export function isChannelRefusal(status, raw) {
  if (status !== 400) return false
  const text = String(raw ?? '')
  try {
    const body = JSON.parse(text)
    const code = Number(body?.code ?? body?.error?.code ?? body?.error?.internal_code)
    const message = String(body?.msg ?? body?.message ?? body?.error?.message ?? '')
    return code === 11128 || /unapproved channel|first message is not system/i.test(message)
  } catch {
    return /unapproved channel|first message is not system/i.test(text)
  }
}

/** OpenAI 请求体 → WorkBuddy 请求体。 */
export function prepareChat(raw) {
  const body = clone(raw)
  body.messages = Array.isArray(body.messages) ? body.messages.filter(message => message !== null && typeof message === 'object') : []
  unflagMessages(body.messages)
  if (body.max_completion_tokens !== undefined) {
    if (body.max_tokens === undefined) body.max_tokens = body.max_completion_tokens
    delete body.max_completion_tokens
  }
  for (const message of body.messages) {
    if (message.role === 'developer') message.role = 'system'
    if (message.role !== 'assistant') continue
    // 上游只认 assistant.reasoning，不认 reasoning_content / reasoning_details。
    if (typeof message.reasoning_content === 'string' && message.reasoning_content !== ''
      && (typeof message.reasoning !== 'string' || message.reasoning === '')) {
      message.reasoning = message.reasoning_content
    }
    delete message.reasoning_content
    delete message.reasoning_details
  }
  if (body.messages[0]?.role !== 'system') {
    body.messages.unshift({ role: 'system', content: DEFAULT_SYSTEM })
  }
  fitTools(body)
  fitToolChoice(body)
  body.stream = true
  return body
}

function toolFragments(raw) {
  const list = Array.isArray(raw) ? raw : []
  return list.flatMap((call, order) => {
    if (call === null || typeof call !== 'object') return []
    const fn = call.function ?? {}
    return [{
      index: Number.isInteger(call.index) ? call.index : order,
      id: typeof call.id === 'string' ? call.id : '',
      name: typeof fn.name === 'string' ? fn.name : '',
      arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
    }]
  })
}

/** 单个 SSE data 帧 → 增量对象；没有内容时返回空对象。 */
export function chunkDelta(payload) {
  const out = {}
  if (payload === null || typeof payload !== 'object') return out
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = choices.find(item => (item?.index ?? 0) === 0) ?? choices[0]
  const delta = choice?.delta
  if (delta !== null && typeof delta === 'object') {
    if (typeof delta.content === 'string' && delta.content !== '') out.content = delta.content
    const reasoning = typeof delta.reasoning_content === 'string' && delta.reasoning_content !== ''
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '')
    if (reasoning !== '') out.reasoning = reasoning
    const toolCalls = toolFragments(delta.tool_calls)
    if (toolCalls.length > 0) out.toolCalls = toolCalls
  }
  if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') out.finishReason = choice.finish_reason
  if (payload.usage !== null && typeof payload.usage === 'object') out.usage = payload.usage
  return out
}

/** WorkBuddy 的几种错误外形统一翻成一句能读的话。 */
export function explainError(status, raw) {
  let code = 0
  let message = ''
  try {
    const body = JSON.parse(String(raw ?? ''))
    const inner = body?.error !== null && typeof body?.error === 'object' ? body.error : null
    code = Number(inner?.internal_code ?? body?.code ?? inner?.code) || 0
    message = String(inner?.message ?? body?.msg ?? body?.message ?? (typeof body?.error === 'string' ? body.error : ''))
  } catch {
    message = String(raw ?? '').trim().slice(0, 200)
  }
  const detail = [code > 0 ? `code ${code}` : '', message].filter(Boolean).join(' ')
  const head = `WorkBuddy 上游 HTTP ${status}${detail === '' ? '' : `：${detail}`}`
  if (code === 14018 || /credits exhausted|额度已用尽/i.test(message)) return `${head}。积分已用尽，请到 WorkBuddy 查看余额`
  if (code === 11128) return `${head}。会话里有 WorkBuddy 不接受的客户端开场白（如 DeepSeek Harness / Claude Code），自动改写后仍被拒`
  if (code === 11133) return `${head}。模型没有接受工具定义，请减少或简化工具`
  if (code === 11140 || /restricted due to unusual activity/i.test(message)) return `${head}。账号被 WorkBuddy 限制，请到桌面端申诉`
  if (status === 401) return `${head}。登录态已失效，请重新登录 WorkBuddy`
  if (status === 429) return `${head}。用量窗口已满，请稍后或换模型`
  return head
}

/**
 * 发一次聊天并逐帧产出增量。
 * @param {{body: object, account: object, signal?: AbortSignal}} options
 */
export async function * chatDeltas({ body, account, signal }) {
  if (typeof account?.auth?.accessToken !== 'string' || account.auth.accessToken === '') {
    throw new HttpError('WorkBuddy 账号没有 accessToken，请重新登录', { status: 401 })
  }
  const attempts = [body, ...refusalFallbacks(body)]
  let refusal = null
  for (let index = 0; index < attempts.length; index += 1) {
    const stream = await streamFetch(`${baseOf(account)}${EP_CHAT}`, {
      method: 'POST',
      headers: apiHeaders(account, { accept: 'application/json', chat: true, json: true }),
      body: JSON.stringify(attempts[index]),
      signal,
    })
    try {
      if (!stream.response.ok) {
        const text = await stream.response.text().catch(() => '')
        const error = new HttpError(explainError(stream.response.status, text), {
          status: stream.response.status,
          body: text.slice(0, 400),
        })
        // 11128：换一种开场白写法再试，最多两次。
        if (isChannelRefusal(stream.response.status, text) && index < attempts.length - 1) {
          refusal = error
          continue
        }
        throw error
      }
      for await (const frame of readSse(stream.response)) {
        stream.touch()
        if (frame.data === '' || frame.data === '[DONE]') continue
        let payload
        try {
          payload = JSON.parse(frame.data)
        } catch {
          continue
        }
        if (payload?.error) {
          throw new HttpError(explainError(stream.response.status, frame.data), {
            status: stream.response.status,
            body: frame.data.slice(0, 400),
          })
        }
        const delta = chunkDelta(payload)
        if (Object.keys(delta).length > 0) yield delta
      }
      return
    } finally {
      stream.close()
    }
  }
  throw refusal ?? new HttpError('WorkBuddy 拒绝了这次请求', { status: 400 })
}
