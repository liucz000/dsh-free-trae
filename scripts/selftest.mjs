/**
 * 离线自检：不发任何网络请求，只验证纯计算与结构。
 *
 * 运行：node scripts/selftest.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseCallbackUrl } from '../src/trae/auth.js'
import { prepareBody as traePrepareBody } from '../src/trae/upstream.js'
import { priceFactorFor, parseModels as parseTraeModels, parseContact } from '../src/trae/models.js'
import { HarnessEmitter, mapFinish, mapUsage } from '../src/emit.js'
import { createStore, publicAccount } from '../src/store.js'
import { readSse, queueInfoOf, queueMessage } from '../src/http.js'
import { priceBadge, priceText } from '../src/adapter.js'
import {
  checkinSucceeded,
  deviceIdFor,
  marketUserIdFor,
  parseCheckinStatus as parseTraeCheckin,
  parseCredits as parseTraeCredits,
  sessionIdFor,
} from '../src/trae/credits.js'
import {
  apiHeaders as wbApiHeaders,
  apiKeyAccount as wbApiKeyAccount,
  mergeAuth as wbMergeAuth,
  needsRefresh as wbNeedsRefresh,
  tokenClaims as wbTokenClaims,
} from '../src/workbuddy/auth.js'
import {
  parseConfigModels as wbParseConfigModels,
  parseEnterpriseModels as wbParseEnterpriseModels,
  creditLabel as wbCreditLabel,
} from '../src/workbuddy/models.js'
import {
  chunkDelta as wbChunkDelta,
  prepareChat as wbPrepareChat,
  refusalFallbacks as wbRefusalFallbacks,
  isChannelRefusal as wbIsChannelRefusal,
} from '../src/workbuddy/upstream.js'
import {
  parseCheckinClaim as wbParseCheckinClaim,
  parseCheckinStatus as wbParseCheckinStatus,
  parseCredits as wbParseCredits,
  parseEnterpriseUsage as wbParseEnterpriseUsage,
} from '../src/workbuddy/credits.js'
import { isCheckinDue, localDay, normalizeTime, parseMinutes, unsupportedReason } from '../src/checkin.js'

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

test('TRAE 回调解析', () => {
  const userInfo = encodeURIComponent(JSON.stringify({ UserID: 'u-1', ScreenName: 'Alice' }))
  const url = `http://127.0.0.1:18080/authorize?refreshToken=rt-123&userInfo=${userInfo}&authCodeInfo=%7B%22code%22%3A%22c1%22%7D`
  const parsed = parseCallbackUrl(url)
  assert.equal(parsed.refreshToken, 'rt-123')
  assert.equal(parsed.uid, 'u-1')
  assert.equal(parsed.nickname, 'Alice')
  assert.equal(parsed.authCode, 'c1')
})

test('TRAE 请求体改写', () => {
  const body = traePrepareBody({
    model: 'DeepSeek-V4-Flash',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'assistant', content: 'hi', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{}' } }] },
    ],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'f' } },
  })
  assert.equal(body.stream, true)
  assert.equal(body.function, 'solo_work_remote')
  assert.deepEqual(body.messages[0].content, [{ type: 'text', text: 'be brief' }])
  assert.equal(body.messages[1].tool_calls[0].function_call.name, 'f')
  assert.equal(body.messages[1].tool_calls[0].function, undefined)
  assert.equal(typeof body.tools[0].function.parameters, 'string')
  assert.equal(body.tool_choice, 'f')
})

test('块事件发射与收尾', () => {
  const emitter = new HarnessEmitter()
  emitter.text('he')
  emitter.text('llo')
  emitter.toolCall({ index: 0, id: 'c1', name: 'f', arguments: '{"a"' })
  emitter.toolCall({ index: 0, arguments: ':1}' })
  emitter.setUsage({ prompt_tokens: 3, completion_tokens: 4 })
  emitter.setFinish('stop')
  const events = emitter.close()
  assert.deepEqual(emitter.drain(), [])
  const kinds = events.map(event => event.type)
  assert.ok(kinds.includes('block-start'))
  assert.ok(kinds.includes('text-delta'))
  assert.ok(kinds.includes('tool-call-delta'))
  const toolEnd = events.find(event => event.type === 'block-end' && event.block.type === 'tool-call')
  assert.equal(toolEnd.block.arguments, '{"a":1}')
  assert.equal(toolEnd.block.name, 'f')
  assert.deepEqual(mapFinish('stop', true), { kind: 'tool-calls' })
  assert.deepEqual(mapFinish('length', false), { kind: 'max-tokens' })
  assert.deepEqual(mapUsage({ input_tokens: 2, output_tokens: 5 }), { inputTokens: 2, outputTokens: 5, totalTokens: 7 })
})

test('账号库读写与掩码', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tq-'))
  const store = createStore({ home })
  const account = {
    id: 'trae-u1', uid: 'u1', name: 'Alice', region: 'cn',
    accessToken: 'at-secret', refreshToken: 'rt-secret', expiresAt: Date.now() + 3600_000,
  }
  store.add('trae', account)
  assert.equal(store.current('trae').id, 'trae-u1')
  assert.equal(store.list('trae').length, 1)
  const masked = publicAccount('trae', store.list('trae')[0])
  assert.equal(masked.accessToken, undefined)
  assert.equal(masked.refreshToken, undefined)
  assert.equal(masked.refreshable, true)
  const mode = fs.statSync(store.file).mode & 0o777
  assert.equal(mode, 0o600)
  assert.equal(store.remove('trae', 'trae-u1'), true)
  assert.equal(store.current('trae'), null)
  fs.rmSync(home, { recursive: true, force: true })
})

test('SSE 解析', async () => {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: output\ndata: {"a":1}\n\n'))
      controller.enqueue(encoder.encode('data: line1\ndata: line2\n\n'))
      controller.close()
    },
  })
  const frames = []
  for await (const frame of readSse({ body: stream })) frames.push(frame)
  assert.equal(frames.length, 2)
  assert.equal(frames[0].event, 'output')
  assert.equal(frames[0].data, '{"a":1}')
  assert.equal(frames[1].data, 'line1\nline2')
})

test('签到设置读写', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tq-set-'))
  const store = createStore({ home })
  assert.equal(store.settings().checkin.trae.enabled, false)
  assert.equal(store.settings().checkin.trae.time, '09:00')
  const next = store.updateSettings({ checkin: { trae: { enabled: true, time: '08:30' } } })
  assert.equal(next.checkin.trae.enabled, true)
  assert.equal(next.checkin.trae.time, '08:30')
  assert.equal(store.settings().checkin.trae.time, '08:30')
  assert.equal(fs.statSync(store.settingsFile).mode & 0o777, 0o600)
  // 旧版扁平结构读入时迁移成 trae 这一份。
  fs.writeFileSync(store.settingsFile, JSON.stringify({ checkin: { enabled: true, time: '07:10', lastDay: '2026-01-02' } }))
  const fresh = createStore({ home })
  assert.equal(fresh.settings().checkin.trae.enabled, true)
  assert.equal(fresh.settings().checkin.trae.time, '07:10')
  fs.rmSync(home, { recursive: true, force: true })
})

test('TRAE 设备身份派生', () => {
  const one = deviceIdFor('u-1')
  assert.match(one, /^\d{15}$/)
  assert.equal(deviceIdFor('u-1'), one)
  assert.notEqual(deviceIdFor('u-2'), one)
  assert.match(sessionIdFor('u-1'), /^[0-9a-f]{64}$/)
  assert.match(marketUserIdFor('u-1'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('TRAE 积分与签到解析', () => {
  assert.deepEqual(
    parseTraeCredits({ usage_summary: { total_amount: 100, consumed_amount: 40 } }),
    { remaining: 60, exceeded: false },
  )
  assert.equal(parseTraeCredits({ usage_summary: {} }), null)
  assert.equal(parseTraeCredits({}), null)
  assert.deepEqual(
    parseTraeCheckin({ checked_in: true, credits: 150, enable: true }),
    { checkedIn: true, credits: 150, enable: true },
  )
  assert.equal(parseTraeCheckin({ code: 1001, enable: false }), null)
  assert.equal(checkinSucceeded({ checkedIn: false }, { checkedIn: true }, 0), true)
  assert.equal(checkinSucceeded({ checkedIn: true }, { checkedIn: true }, 0), false)
  assert.equal(checkinSucceeded({ checkedIn: false }, { checkedIn: true }, 9004), false)
  assert.equal(checkinSucceeded({ checkedIn: false }, null, 0), false)
})

test('上游排队错误识别', () => {
  const body = JSON.stringify({
    code: '10605',
    message: JSON.stringify({
      errorCode: 0,
      isQueued: true,
      modelKey: 'dmodel',
      retryAfterSeconds: 60,
      subCode: 'RESOURCE_LIMIT',
    }),
  })
  const info = queueInfoOf(body)
  assert.equal(info.retryAfterSeconds, 60)
  assert.equal(info.modelKey, 'dmodel')
  const text = queueMessage('TRAE', info)
  assert.ok(text.includes('排队'))
  assert.ok(text.includes('60 秒'))
  assert.ok(text.includes('dmodel'))
  assert.equal(queueInfoOf('{"message":"普通错误"}'), null)
  assert.equal(queueInfoOf({ statusCodeValue: 200 }), null)

  // TRAE 的限流：code 4011 + 纯文本 message。
  const limited = queueInfoOf({ code: 4011, message: "We're sorry, your requests have exceeded the rate limit. Please wait and try again later." })
  assert.equal(limited.code, '4011')
  const limitedText = queueMessage('TRAE', limited)
  assert.ok(limitedText.includes('限流'))
  assert.ok(limitedText.includes('4011'))
  assert.ok(!limitedText.includes('RESOURCE_LIMIT'))
})

test('签到时间与到期判定', () => {
  assert.equal(normalizeTime('9:05'), '09:05')
  assert.equal(normalizeTime('23:59'), '23:59')
  assert.equal(normalizeTime('24:00'), null)
  assert.equal(normalizeTime('oops'), null)
  assert.equal(parseMinutes('09:30'), 570)
  const now = new Date(2026, 0, 2, 10, 0, 0)
  assert.equal(localDay(now), '2026-01-02')
  assert.equal(isCheckinDue({ enabled: true, time: '09:00', lastDay: '' }, now), true)
  assert.equal(isCheckinDue({ enabled: true, time: '09:00', lastDay: '2026-01-02' }, now), false)
  assert.equal(isCheckinDue({ enabled: true, time: '11:00', lastDay: '' }, now), false)
  assert.equal(isCheckinDue({ enabled: false, time: '09:00', lastDay: '' }, now), false)
})

test('模型倍率标签', () => {
  assert.deepEqual(priceBadge(0), { text: '免费', tone: 'success' })
  assert.deepEqual(priceBadge(0.5), { text: '×0.5', tone: 'info' })
  assert.deepEqual(priceBadge(8), { text: '×8', tone: 'info' })
  assert.equal(priceBadge(null), undefined)
  assert.equal(priceBadge(undefined), undefined)
})

test('TRAE 官方积分消耗速度表', () => {
  assert.equal(priceFactorFor('Seed-2.1-Turbo'), 0.4)
  assert.equal(priceFactorFor('seed-code'), 0.12)
  assert.equal(priceFactorFor('DeepSeek-V4.1-Flash'), 0.12)
  assert.equal(priceFactorFor('DeepSeek-V4-Pro'), 0.72)
  assert.equal(priceFactorFor('GLM-5.3'), 0.78)
  assert.equal(priceFactorFor('Kimi-K3'), null)
  assert.equal(priceFactorFor(''), null)
})

test('TRAE 实时倍率与折扣（display_contact_config）', () => {
  const contact = parseContact({
    display_contact_config: JSON.stringify({
      consumption_rate: { enable: true, data: { rate: 0.2 } },
      activity_discount: {
        enable: true,
        data: { current: { discount_type: 'activity', before_consumption_rate: 0.4, consumption_rate: 0.2 } },
      },
    }),
  })
  assert.deepEqual(contact, { priceFactor: 0.2, originalPriceFactor: 0.4 })

  // 原价等于现价 / 没有折扣类型 → 不算折扣。
  assert.deepEqual(parseContact({
    display_contact_config: JSON.stringify({
      consumption_rate: { data: { rate: 0.5 } },
      activity_discount: { data: { current: { discount_type: 'none', before_consumption_rate: 0.5 } } },
    }),
  }), { priceFactor: 0.5, originalPriceFactor: null })

  // 字段缺失 / 非法 JSON / 关闭 → 一律 null，不猜。
  assert.equal(parseContact({}), null)
  assert.equal(parseContact({ display_contact_config: '{' }), null)
  assert.equal(parseContact({ display_contact_config: JSON.stringify({ consumption_rate: { enable: false, data: { rate: 0.2 } } }) }), null)

  const models = parseTraeModels({
    config_info_list: [{
      config_name: 'seed-2.1-pro-0915',
      config_source: 1,
      display_config: { display_name: 'Seed 2.1 Pro', is_custom_model: false },
      context_window_tokens: { dev: 1_000_000 },
      model_detail_list: [{ max_input_tokens: 65_536 }],
      display_contact_config: JSON.stringify({ consumption_rate: { data: { rate: 0.3 } } }),
    }],
  })
  assert.equal(models.length, 1)
  assert.equal(models[0].priceFactor, 0.3)
  assert.equal(models[0].contextWindow, 1_000_000, '优先 context_window_tokens.dev')
  // 文档公布的模型在目录没给倍率时回落静态表。
  const fallback = parseTraeModels({
    config_info_list: [{
      config_name: 'glm-5.3',
      config_source: 1,
      display_config: { display_name: 'GLM-5.3', is_custom_model: false },
      model_detail_list: [{ max_input_tokens: 200_000 }],
    }],
  })
  assert.equal(fallback[0].priceFactor, 0.78)
  assert.equal(fallback[0].contextWindow, 200_000)
})

test('倍率展示文本（含原价箭头）', () => {
  assert.equal(priceText({ priceFactor: 0.5 }), '×0.5')
  assert.equal(priceText({ priceFactor: 0 }), '免费')
  assert.equal(priceText({ priceFactor: 0.2, originalPriceFactor: 0.4 }), '×0.4→×0.2')
  assert.equal(priceText({ priceFactor: 0, originalPriceFactor: 0.1 }), '×0.1→免费')
  assert.equal(priceText({ priceFactor: 0.5, originalPriceFactor: 0.5 }), '×0.5')
  assert.equal(priceText({ priceFactor: null }), '')
})

function jwt(payload) {
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(payload)}.signature`
}

test('WorkBuddy 模型目录解析', () => {
  const models = wbParseConfigModels({
    data: {
      models: [
        { id: 'glm-5', name: 'GLM-5', maxInputTokens: 200_000 },
        { id: 'img-1', name: 'Image', tags: ['text-to-image'] },
        { id: 'ds-4', name: 'DeepSeek V4' },
        { id: 'vid-1', tags: ['image-to-video'] },
      ],
      agents: [{ name: 'cli', models: ['ds-4', 'glm-5', 'img-1'] }],
    },
  })
  // 顺序按 cli agent，媒体模型被过滤。
  assert.deepEqual(models.map(model => model.id), ['ds-4', 'glm-5'])
  assert.equal(models[0].name, 'DeepSeek V4')
  assert.equal(models[1].contextWindow, 200_000)
  // 没有 cli 顺序时保持目录顺序；空目录返回空数组。
  assert.deepEqual(wbParseConfigModels({ models: [{ id: 'b' }, { id: 'a' }] }).map(model => model.id), ['b', 'a'])
  assert.deepEqual(wbParseConfigModels({}), [])
  // 回落接口：{models} 与裸数组都接受，同样过滤媒体模型。
  assert.deepEqual(wbParseEnterpriseModels({ models: [{ id: 'x', tags: ['image-to-video'] }, { id: 'y' }] }).map(model => model.id), ['y'])
  assert.deepEqual(wbParseEnterpriseModels([{ id: 'z' }]).map(model => model.id), ['z'])
  // 信封 {code,data:{models}} 也要能拆开（WorkBuddy 实际返回这一层）。
  assert.deepEqual(
    wbParseEnterpriseModels({ code: 0, data: { models: [{ id: 'p' }, { id: 'q' }] } }).map(model => model.id),
    ['p', 'q'],
  )
  // 字段漂移：models 用 modelId，且 cli 清单对不上时仍要列出全部模型。
  assert.deepEqual(
    wbParseConfigModels({ data: { models: [{ modelId: 'm1' }, { modelId: 'm2' }], agents: [{ name: 'cli', models: ['other'] }] } })
      .map(model => model.id),
    ['m1', 'm2'],
  )

  // 倍率：数字 / 「0.5 credits」/ 0 / 缺失。
  assert.equal(wbCreditLabel(0.5), '×0.5')
  assert.equal(wbCreditLabel('0.5 credits'), '×0.5')
  assert.equal(wbCreditLabel('1x'), '×1')
  assert.equal(wbCreditLabel(0), '免费')
  assert.equal(wbCreditLabel(null), '')
  assert.equal(wbCreditLabel('限时免费'), '限时免费')
  const priced = wbParseConfigModels({
    data: { models: [{ id: 'wb-1', name: 'WB One', credits: '0.5 credits', supportsReasoning: true, supportsToolCall: true }] },
  })
  assert.equal(priced[0].credits, '0.5 credits')
  assert.equal(priced[0].supportsReasoning, true)
  assert.equal(priced[0].supportsToolCall, true)

  // 11128：DSH 的 DeepSeek Harness 开场白要先改写，否则被判 unapproved channel。
  const flagged = wbPrepareChat({
    messages: [
      { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness. Extra' },
      { role: 'user', content: 'hi' },
    ],
  })
  assert.match(flagged.messages[0].content, /You are an AI agent, powered by DeepSeek Harness/)
  assert.doesNotMatch(flagged.messages[0].content, /agent powered by/i)
  assert.equal(wbIsChannelRefusal(400, '{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}'), true)
  assert.equal(wbIsChannelRefusal(400, '{"code":11133}'), false)
  const fallbacks = wbRefusalFallbacks(flagged)
  assert.ok(fallbacks.length >= 1)
  assert.equal(fallbacks.at(-1).messages[0].role, 'system')
  assert.equal(fallbacks.at(-1).messages[0].content, 'You are a helpful assistant.')
  assert.match(JSON.stringify(fallbacks.at(-1).messages), /<instructions>/)
})

test('WorkBuddy 请求体整形', () => {
  const body = wbPrepareChat({
    model: 'glm-5',
    max_completion_tokens: 128,
    messages: [
      { role: 'developer', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'f',
        description: 'demo',
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          $id: 'x',
          type: 'object',
          properties: {
            q: { type: 'string', pattern: '^a', format: 'uri', minLength: 2, description: 'query' },
            list: { type: 'array', items: [{ type: 'string' }, { type: 'number' }], minItems: 1 },
            mode: { enum: ['a', 'b'] },
          },
          required: ['q', 123],
          additionalProperties: false,
        },
      },
    }],
    tool_choice: { type: 'function', function: { name: 'f' } },
  })
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 128)
  assert.equal(body.max_completion_tokens, undefined)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[0].content, 'be brief')
  const parameters = body.tools[0].function.parameters
  assert.equal(parameters.$schema, undefined)
  assert.equal(parameters.$id, undefined)
  assert.deepEqual(parameters.properties.q, { type: 'string', description: 'query' })
  assert.deepEqual(parameters.properties.list.items, { type: 'string' })
  assert.equal(parameters.properties.list.minItems, undefined)
  assert.deepEqual(parameters.properties.mode, { enum: ['a', 'b'] })
  assert.deepEqual(parameters.required, ['q'])
  assert.equal(parameters.additionalProperties, false)
  assert.equal(body.tool_choice, 'f')

  // 首条不是 system 时补一条；没有工具时不留空数组。
  const plain = wbPrepareChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(plain.messages[0], { role: 'system', content: 'You are a helpful assistant.' })
  assert.equal(plain.messages.length, 2)
  assert.equal(plain.tools, undefined)
  assert.equal(plain.tool_choice, undefined)
  // 数组没有 items 时补空 schema，避免上游 11133。
  assert.deepEqual(wbPrepareChat({ model: 'm', tools: [{ type: 'function', function: { name: 'g', parameters: { type: 'array' } } }] })
    .tools[0].function.parameters,
  { type: 'object', properties: {} })
})

test('WorkBuddy SSE chunk 解析', () => {
  assert.deepEqual(wbChunkDelta({ choices: [{ index: 0, delta: { content: 'he' } }] }), { content: 'he' })
  assert.deepEqual(wbChunkDelta({ choices: [{ index: 0, delta: { reasoning_content: 'think' } }] }), { reasoning: 'think' })
  assert.deepEqual(wbChunkDelta({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a"' } }] } }] }), {
    toolCalls: [{ index: 0, id: 'c1', name: 'f', arguments: '{"a"' }],
  })
  assert.deepEqual(
    wbChunkDelta({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 4 } }),
    { finishReason: 'tool_calls', usage: { prompt_tokens: 3, completion_tokens: 4 } },
  )
  assert.deepEqual(wbChunkDelta({ choices: [{ index: 0, delta: {} }] }), {})
  assert.deepEqual(wbChunkDelta({}), {})
})

test('WorkBuddy 积分与签到解析', () => {
  assert.deepEqual(wbParseCredits({ TotalCredits: 1234, IsPaidUser: true }), { remaining: 1234, exceeded: false, plan: 'Pro' })
  assert.deepEqual(
    wbParseCredits({ SubscriptionPackageName: '标准版', CreditGroups: [{ CycleRemainCapacity: 10 }, { CycleRemainCapacity: 5 }] }),
    { remaining: 15, exceeded: false, plan: '标准版' },
  )
  // 只有 Packages 时求和；总额为 0 视为用尽。
  assert.deepEqual(wbParseCredits({ Packages: [{ CycleRemainCapacity: 7 }] }), { remaining: 7, exceeded: false, plan: '免费版' })
  assert.deepEqual(wbParseCredits({ TotalCredits: 0 }), { remaining: 0, exceeded: true, plan: '免费版' })
  assert.equal(wbParseCredits({}), null)
  assert.deepEqual(wbParseEnterpriseUsage({ limitNum: 100, credit: 30 }), { remaining: 70, exceeded: false, plan: '企业版' })
  assert.equal(wbParseEnterpriseUsage({}), null)

  assert.deepEqual(
    wbParseCheckinStatus({ active: true, today_checked_in: true, daily_credit: 50, streak_days: 3, today_credit: 50 }),
    { active: true, checkedIn: true, dailyCredit: 50, todayCredit: 50, streakDays: 3 },
  )
  assert.equal(wbParseCheckinStatus({ active: true, todayCheckedIn: false, daily_credit: 20 }).checkedIn, false)
  assert.equal(wbParseCheckinStatus(null), null)
  assert.deepEqual(wbParseCheckinClaim({ credit: 20, streak_days: 4, message: 'ok' }), { credit: 20, streakDays: 4, message: 'ok' })
})

test('WorkBuddy API Key 头与 refresh 判定', () => {
  const key = 'sk-abcd1234efgh5678'
  const account = wbApiKeyAccount(key)
  const headers = wbApiHeaders(account)
  assert.equal(headers.authorization, `Bearer ${key}`)
  assert.equal(headers['x-api-key'], key)
  assert.equal(headers['x-user-id'], 'anonymous_efgh5678')
  assert.equal(headers['x-product'], 'SaaS')
  assert.equal(headers['x-ide-type'], 'WorkBuddy')
  assert.equal(headers['user-agent'], 'WorkBuddy/5.9.3 WorkBuddy/5.9.3 CLI/2.165.0')
  const chat = wbApiHeaders(account, { chat: true, json: true })
  assert.equal(chat['content-type'], 'application/json')
  assert.equal(chat['x-agent-intent'], 'craft')
  assert.equal(chat['x-stainless-timeout'], '1200')

  const oauth = wbApiHeaders({
    uid: 'u-1',
    enterpriseId: 'ent-1',
    auth: { accessToken: 'tk', refreshToken: 'rt', source: 'oauth', domain: 'tencent.sso.codebuddy.cn' },
  })
  assert.equal(oauth['x-user-id'], 'u-1')
  assert.equal(oauth['x-enterprise-id'], 'ent-1')
  assert.equal(oauth['x-tenant-id'], 'ent-1')
  assert.equal(oauth['x-domain'], 'tencent.sso.codebuddy.cn')

  const exp = Math.floor(Date.now() / 1000) + 3600
  const access = jwt({ sub: 'u-1', exp })
  const session = { id: 'workbuddy-u-1', uid: 'u-1', auth: { accessToken: access, refreshToken: jwt({ exp }), source: 'oauth', expiresAt: exp * 1000 } }
  assert.deepEqual(wbTokenClaims(access), { sub: 'u-1', exp })
  assert.equal(wbNeedsRefresh(session), false)
  // 到期前 60 秒开始续期。
  assert.equal(wbNeedsRefresh({ ...session, auth: { ...session.auth, expiresAt: Date.now() + 30_000 } }), true)
  // 没有 expiresAt 时按 JWT exp 判断。
  assert.equal(wbNeedsRefresh({ ...session, auth: { ...session.auth, expiresAt: 0 } }), false)
  assert.equal(
    wbNeedsRefresh({ ...session, auth: { ...session.auth, expiresAt: 0, accessToken: jwt({ exp: Math.floor(Date.now() / 1000) + 30 }) } }),
    true,
  )
  // API Key 与没有 refreshToken 的账号都不主动续期。
  assert.equal(wbNeedsRefresh({ ...session, auth: { ...session.auth, source: 'api-key' } }), false)
  assert.equal(wbNeedsRefresh({ ...session, auth: { ...session.auth, refreshToken: '' } }), false)

  const merged = wbMergeAuth({ accessToken: 'old', refreshToken: 'rt-old', source: 'oauth' }, { accessToken: access, refreshToken: 'rt-new' })
  assert.equal(merged.accessToken, access)
  assert.equal(merged.refreshToken, 'rt-new')
  assert.equal(merged.expiresAt, exp * 1000)
  assert.equal(merged.source, 'oauth')

  const publicKey = publicAccount('workbuddy', account)
  assert.equal(publicKey.mode, 'api-key')
  assert.equal(publicKey.canRefresh, false)
  assert.equal(publicKey.uid, 'anonymous_****')
  assert.equal(publicKey.accessToken, undefined)
  assert.equal(JSON.stringify(publicKey).includes('efgh5678'), false)
  const publicOauth = publicAccount('workbuddy', {
    id: 'workbuddy-u1', uid: 'u1', name: 'A', auth: { accessToken: 'x', refreshToken: 'y', source: 'oauth', expiresAt: 1234 },
  })
  assert.equal(publicOauth.mode, 'oauth')
  assert.equal(publicOauth.canRefresh, true)
  assert.equal(publicOauth.expiresAt, 1234)
  assert.equal(publicOauth.accessToken, undefined)
  assert.equal(publicOauth.refreshToken, undefined)
  assert.equal(unsupportedReason('workbuddy', account), 'API Key 不支持')
  assert.equal(unsupportedReason('trae', { region: 'sg' }), 'TRAE 国际服暂不支持')
  assert.equal(unsupportedReason('trae', { region: 'cn' }), '')
})

test('WorkBuddy 账号库与独立签到设置', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tq-wb-'))
  const store = createStore({ home })
  const account = wbApiKeyAccount('sk-abcd1234efgh5678')
  store.add('workbuddy', account)
  assert.equal(store.current('workbuddy').id, account.id)
  assert.equal(store.current('trae'), null)
  assert.equal(store.snapshot().workbuddy.length, 1)
  assert.deepEqual(store.snapshot().workbuddy[0].uid, 'anonymous_****')
  const next = store.updateSettings({ checkin: { workbuddy: { enabled: true, time: '07:05' } } })
  assert.equal(next.checkin.workbuddy.enabled, true)
  assert.equal(next.checkin.workbuddy.time, '07:05')
  assert.equal(next.checkin.trae.enabled, false)
  assert.equal(store.settings().checkin.workbuddy.time, '07:05')
  fs.rmSync(home, { recursive: true, force: true })
})

console.log(`\n全部通过（${passed} 项）。`)
