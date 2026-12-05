import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildAnalysisMessages,
  countTranscriptRoles,
  createAnalyzer,
  parseAnalysis,
  shouldAnalyze,
  splitAnalyzedTranscript,
} from '../lib/analyzer.js'
import { createStore } from '../lib/store.js'
import { initialState } from '../lib/state.js'
import { ANALYZE_AFTER_MS } from '../lib/defaults.js'

function fakeStream(responder) {
  const calls = []
  const fn = (options) => {
    calls.push(options)
    const text = responder(options, calls.length - 1)
    return (async function* generate() {
      if (text instanceof Error) throw text
      const value = typeof text === 'function' ? await text(options) : text
      yield { type: 'text-delta', index: 0, text: value }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
  fn.calls = calls
  return fn
}

function setup({ responder, clock = 1_800_000_000_000, timeoutMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-analyzer-'))
  let now = clock
  const store = createStore({ dir, now: () => now })
  const stream = fakeStream(responder ?? (() => '{"affectionDelta":1,"emotionDelta":0,"memories":["对方喜欢猫"],"reason":"聊得开心"}'))
  const analyzer = createAnalyzer({
    store,
    stream,
    defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    now: () => now,
    random: () => 0.5,
    timeoutMs: timeoutMs ?? 30_000,
  })
  return {
    dir,
    store,
    stream,
    analyzer,
    advance(ms) {
      now += ms
      return now
    },
    get now() {
      return now
    },
  }
}

const dueRecord = (overrides = {}) => ({
  sessionId: 's1',
  cardId: 'default',
  transcript: 'user: 在吗\nassistant: 在的',
  lastSeq: 12,
  lastMessageAt: 0,
  ...overrides,
})

test('触发条件：窗口锚点 + 阈值、用户与回复都齐全、缓冲区非空', () => {
  const now = 10 * ANALYZE_AFTER_MS
  const base = {
    windowStartedAt: now - 2 * ANALYZE_AFTER_MS,
    userCount: 1,
    assistantCount: 1,
    transcript: 'x',
    nextAttemptAt: 0,
  }
  assert.equal(shouldAnalyze(base, now, ANALYZE_AFTER_MS), true)
  // 锚点是「第一条用户消息」，不是「最后一条消息」：只要窗口超过阈值就到期。
  assert.equal(shouldAnalyze({ ...base, lastMessageAt: now - 1000 }, now, ANALYZE_AFTER_MS), true)
  assert.equal(shouldAnalyze({ ...base, windowStartedAt: now - 1000 }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, windowStartedAt: 0 }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, windowStartedAt: undefined }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, nextAttemptAt: now + 1 }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, awaitingReply: true }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, assistantCount: 0 }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, userCount: 0 }, now, ANALYZE_AFTER_MS), false)
  assert.equal(shouldAnalyze({ ...base, transcript: '   ' }, now, ANALYZE_AFTER_MS), false)
})

test('切前缀：分析期间新到的消息留给下一个窗口', () => {
  const analyzed = 'user: 早\nassistant: 早呀'
  // 没有新消息
  assert.equal(splitAnalyzedTranscript(analyzed, analyzed), '')
  // 分析期间来了新消息
  assert.equal(splitAnalyzedTranscript(`${analyzed}\nuser: 在吗\nassistant: 在`, analyzed), 'user: 在吗\nassistant: 在')
  // 缓冲区按上限截尾，已分析内容的开头被挤掉：用最后一行定位
  assert.equal(
    splitAnalyzedTranscript(`…前半段被截掉了\n${analyzed}\nuser: 新消息`, analyzed),
    'user: 新消息',
  )
  // 定位不到边界时整段丢弃（与旧行为一致），不能重复送已分析内容
  assert.equal(splitAnalyzedTranscript('完全不相干的文本', analyzed), '')
  assert.equal(splitAnalyzedTranscript('user: x', ''), 'user: x')
  assert.equal(splitAnalyzedTranscript('', analyzed), '')
})

test('数角色：只认行首的拼接约定', () => {
  assert.deepEqual(countTranscriptRoles('user: a\nassistant: b\nuser: c'), { user: 2, assistant: 1 })
  assert.deepEqual(countTranscriptRoles('assistant: 引用 user: 不是真实消息'), { user: 0, assistant: 1 })
  assert.deepEqual(countTranscriptRoles(''), { user: 0, assistant: 0 })
})

test('JSON 契约：严格校验范围与类型；relationship 缺省/非法都按 none', () => {
  assert.deepEqual(parseAnalysis('{"affectionDelta":1,"emotionDelta":-1,"memories":["a"],"reason":"r"}')?.affectionDelta, 1)
  assert.equal(parseAnalysis('{"affectionDelta":2,"emotionDelta":0,"memories":[],"reason":""}'), undefined)
  assert.equal(parseAnalysis('{"affectionDelta":0,"emotionDelta":0}')?.memories.length, 0)
  assert.equal(parseAnalysis('not json'), undefined)
  assert.equal(parseAnalysis('```json\n{"affectionDelta":0,"emotionDelta":1,"memories":[],"reason":""}\n```')?.emotionDelta, 1)
  assert.equal(parseAnalysis('{"affectionDelta":0,"emotionDelta":0,"memories":"x"}'), undefined)
  assert.equal(parseAnalysis('{"affectionDelta":0,"emotionDelta":0}')?.relationship, 'none')
  assert.equal(parseAnalysis('{"affectionDelta":0,"emotionDelta":0,"relationship":"confessed"}')?.relationship, 'confessed')
  assert.equal(parseAnalysis('{"affectionDelta":0,"emotionDelta":0,"relationship":"passionate"}')?.relationship, 'passionate')
  assert.equal(parseAnalysis('{"affectionDelta":0,"emotionDelta":0,"relationship":"乱写"}')?.relationship, 'none')
  const many = parseAnalysis(
    JSON.stringify({ affectionDelta: 0, emotionDelta: 0, memories: Array.from({ length: 9 }, (_, i) => `m${i}`), reason: '' }),
  )
  assert.equal(many.memories.length, 5, '最多取 5 条')
})

test('请求参数：温度 ≤0.3、JSON 系统提示、无工具', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  await ctx.analyzer.analyzeSession(dueRecord())
  const call = ctx.stream.calls[0]
  assert.equal(call.temperature, 0.3)
  assert.equal(call.provider, 'deepseek')
  assert.equal(call.model, 'deepseek-chat')
  assert.equal(call.tools, undefined)
  assert.ok(String(call.system).includes('affectionDelta'))
  const text = call.messages[0].content[0].text
  assert.ok(text.includes('user: 在吗'))
})

test('成功：应用增量、写记忆、推进游标、清空缓冲区、写一条日志', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = { ...initialState(0, () => 0.5), affection: 0, emotion: 2, dayKey: '2026-11-28' }
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  const result = await ctx.analyzer.analyzeSession(dueRecord())
  assert.equal(result.status, 'applied')
  const snapshot = ctx.store.read()
  assert.equal(snapshot.states.default.affection, 1)
  assert.equal(snapshot.memories.default.length, 1)
  assert.equal(snapshot.memories.default[0].content, '对方喜欢猫')
  assert.equal(snapshot.sessions.s1.cursor, 12)
  assert.equal(snapshot.sessions.s1.transcript, '')
  assert.equal(snapshot.sessions.s1.userCount, 0)
  assert.equal(snapshot.sessions.s1.windowStartedAt, 0, '分析完成后窗口关闭，下一条用户消息重新计时')
  assert.equal(snapshot.sessions.s1.nextAttemptAt, 0)
  assert.equal(snapshot.logs.default.length, 1)
  assert.equal(snapshot.logs.default[0].ok, true)
  assert.equal(snapshot.logs.default[0].memoryAdded, 1)
})

test('分析期间新到的消息：只切已分析前缀，新消息留给下一个窗口', async () => {
  const ctx = setup({
    responder: () => async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return '{"affectionDelta":0,"emotionDelta":0,"memories":[],"reason":"ok"}'
    },
  })
  const analyzed = 'user: 在吗\nassistant: 在的'
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = {
      ...dueRecord(),
      cursor: 0,
      pendingSeq: 12,
      userCount: 1,
      assistantCount: 1,
      lastMessageAt: ctx.now,
      windowStartedAt: ctx.now - 30 * 60 * 1000,
    }
    return snapshot
  })
  const pending = ctx.analyzer.analyzeSession(dueRecord())
  await new Promise((resolve) => setTimeout(resolve, 10))
  await ctx.store.mutate((snapshot) => {
    const record = snapshot.sessions.s1
    record.transcript = `${analyzed}\nuser: 还在吗\nassistant: 在的呀`
    record.pendingSeq = 14
    record.userCount = 2
    record.assistantCount = 2
    record.awaitingReply = false
    record.lastMessageAt = ctx.now + 5000
    return snapshot
  })
  const result = await pending
  assert.equal(result.status, 'applied')
  const record = ctx.store.read().sessions.s1
  assert.equal(record.transcript, 'user: 还在吗\nassistant: 在的呀')
  assert.equal(record.userCount, 1)
  assert.equal(record.assistantCount, 1)
  assert.equal(record.cursor, 12, '游标只推进到这次分析过的位置')
  assert.ok(record.windowStartedAt > ctx.now - 30 * 60 * 1000, '新窗口从分析完成时重新计时')
})

test('分析期间只来了 AI 的尾巴：保留文本，但等下一条用户消息再开窗', async () => {
  const ctx = setup({
    responder: () => async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return '{"affectionDelta":0,"emotionDelta":0,"memories":[],"reason":"ok"}'
    },
  })
  const analyzed = 'user: 在吗\nassistant: 在的'
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = {
      ...dueRecord(),
      cursor: 0,
      pendingSeq: 12,
      userCount: 1,
      assistantCount: 1,
      lastMessageAt: ctx.now,
      windowStartedAt: ctx.now - 30 * 60 * 1000,
    }
    return snapshot
  })
  const pending = ctx.analyzer.analyzeSession(dueRecord())
  await new Promise((resolve) => setTimeout(resolve, 10))
  await ctx.store.mutate((snapshot) => {
    const record = snapshot.sessions.s1
    record.transcript = `${analyzed}\nassistant: 还有一句`
    record.pendingSeq = 13
    record.assistantCount = 2
    record.lastMessageAt = ctx.now + 5000
    return snapshot
  })
  assert.equal((await pending).status, 'applied')
  const record = ctx.store.read().sessions.s1
  assert.equal(record.transcript, 'assistant: 还有一句')
  assert.equal(record.userCount, 0)
  assert.equal(record.windowStartedAt, 0, 'AI 的补充不算新对话')
})

test('输出非法：只重试一次；两次都非法 → 不改状态、不推进游标', async () => {
  const ctx = setup({ responder: () => '完全不是 JSON' })
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = { ...initialState(0, () => 0.5), affection: 0, emotion: 2 }
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  const result = await ctx.analyzer.analyzeSession(dueRecord())
  assert.equal(result.status, 'invalid-output')
  assert.equal(ctx.stream.calls.length, 2, '只允许一次重试')
  const snapshot = ctx.store.read()
  assert.equal(snapshot.states.default.affection, 0)
  assert.equal(snapshot.sessions.s1.cursor, 0)
  assert.equal(snapshot.sessions.s1.transcript, 'user: 在吗\nassistant: 在的')
  assert.equal(snapshot.logs.default.length, 1)
  assert.equal(snapshot.logs.default[0].ok, false)
})

test('输出非法后重试成功 → 正常应用', async () => {
  const ctx = setup({
    responder: (_options, index) =>
      index === 0 ? '嗯……' : '{"affectionDelta":0,"emotionDelta":1,"memories":[],"reason":"轻松"}',
  })
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = { ...initialState(0, () => 0.5), emotion: 1 }
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  const result = await ctx.analyzer.analyzeSession(dueRecord())
  assert.equal(result.status, 'applied')
  assert.equal(ctx.store.read().states.default.emotion, 2)
  assert.equal(ctx.stream.calls.length, 2)
})

test('请求失败：不重试、不改状态、不推进游标', async () => {
  const ctx = setup({ responder: () => new Error('network down') })
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  const result = await ctx.analyzer.analyzeSession(dueRecord())
  assert.equal(result.status, 'request-failed')
  assert.equal(ctx.stream.calls.length, 1)
  const snapshot = ctx.store.read()
  assert.equal(snapshot.sessions.s1.cursor, 0)
  assert.equal(snapshot.logs.default[0].ok, false)
})

test('超时：30s 预算生效（用很小的预算验证）', async () => {
  const ctx = setup({
    timeoutMs: 20,
    responder: (options) => async () => {
      await new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted by budget')), { once: true })
      })
      return ''
    },
  })
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  const result = await ctx.analyzer.analyzeSession(dueRecord())
  assert.ok(['request-failed', 'invalid-output'].includes(result.status), `实际状态 ${result.status}`)
  assert.equal(ctx.store.read().sessions.s1.cursor, 0)
})

test('并发：同一会话的分析串行执行', async () => {
  let active = 0
  let maxActive = 0
  const ctx = setup({
    responder: () => async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return '{"affectionDelta":0,"emotionDelta":0,"memories":[],"reason":"ok"}'
    },
  })
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  await Promise.all([ctx.analyzer.analyzeSession(dueRecord()), ctx.analyzer.analyzeSession(dueRecord())])
  assert.equal(maxActive, 1, '同一会话不能并行分析')
})

test('归属：只剩默认桶时写进默认桶；卡片被删后回落默认桶', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { ...dueRecord({ cardId: 'ghost' }), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  await ctx.analyzer.analyzeSession(dueRecord({ cardId: 'ghost' }))
  const snapshot = ctx.store.read()
  assert.equal(snapshot.states.ghost, undefined)
  assert.equal(snapshot.states.default.affection, 1)
})

test('分析关闭：analyzeSession 直接跳过', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.ui.analysis.enabled = false
    return snapshot
  })
  const result = await ctx.analyzer.analyzeSession(dueRecord())
  assert.equal(result.status, 'disabled')
  assert.equal(ctx.stream.calls.length, 0)
})

test('分析消息：卡片正文缺失时写「无」，记忆按注入预算裁剪', () => {
  const messages = buildAnalysisMessages({
    transcript: 'user: hi',
    cardBody: '',
    state: { affection: 0, emotion: 2, broken: false },
    memories: Array.from({ length: 30 }, (_, index) => ({ id: `m${index}`, content: `记忆${index}`, createdAt: index })),
  })
  const text = messages[0].content[0].text
  assert.ok(text.includes('无'))
  assert.ok(text.includes('记忆29'), '应包含最新记忆')
  assert.equal(text.includes('记忆0\n'), false)
})

test('分析提示词：默认极慢、人设例外、明牌 relationship 契约', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
    return snapshot
  })
  await ctx.analyzer.analyzeSession(dueRecord())
  const prompt = ctx.stream.calls[0].system
  assert.ok(prompt.includes('relationship'), '契约里要有明牌字段')
  assert.ok(prompt.includes('默认输出 0'), '默认不涨好感')
  assert.ok(prompt.includes('不慢热') && prompt.includes('一见钟情'), '人设例外要写清楚')
  assert.ok(prompt.includes('大多数对话都不应该加分') || prompt.includes('绝大多数对话'), '要明确收紧')
  assert.ok(prompt.includes('对方（user）明确说出喜欢'), '表白必须是对方主动说的')
  assert.ok(prompt.includes('好感低于 3'), '不到 3 档不直接确定关系')
  assert.ok(prompt.includes('0 = 疲惫/悲伤'))
})

test('好感封顶：普通正向对话到 3 不再上涨，明牌表白才进入 4；热恋进 5', async () => {
  const run = async (affection, payload) => {
    const ctx = setup({ responder: () => JSON.stringify({ ...payload, memories: [], reason: 'r' }) })
    await ctx.store.mutate((snapshot) => {
      snapshot.states.default = { ...initialState(0, () => 0.5), affection, emotion: 2, dayKey: '2026-11-28' }
      snapshot.sessions.s1 = { ...dueRecord(), cursor: 0, pendingSeq: 12, userCount: 1, assistantCount: 1, lastMessageAt: ctx.now }
      return snapshot
    })
    await ctx.analyzer.analyzeSession(dueRecord())
    return { state: ctx.store.read().states.default, log: ctx.store.read().logs.default.at(-1) }
  }

  const capped = await run(3, { affectionDelta: 1, emotionDelta: 0 })
  assert.equal(capped.state.affection, 3, '没有明牌不许越过 3')
  assert.equal(capped.log.relationship, 'none')

  const confessed = await run(3, { affectionDelta: 1, emotionDelta: 0, relationship: 'confessed' })
  assert.equal(confessed.state.affection, 4, '表白/确认关系进入 4（相恋）')
  assert.equal(confessed.log.relationship, 'confessed')

  const earlyConfession = await run(2, { affectionDelta: 1, emotionDelta: 0, relationship: 'confessed' })
  assert.equal(earlyConfession.state.affection, 3, '不到 3 时表白只按普通升温，不直接确定关系')
  assert.equal(earlyConfession.log.relationship, 'confessed', '日志仍如实记录这次明牌')

  const passionate = await run(4, { affectionDelta: 1, emotionDelta: 0, relationship: 'passionate' })
  assert.equal(passionate.state.affection, 5, '明确热恋进入 5（热恋）')

  const hold = await run(4, { affectionDelta: 1, emotionDelta: 0, relationship: 'confessed' })
  assert.equal(hold.state.affection, 4, '确认关系后普通对话不再自动叠到 5')
})