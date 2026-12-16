import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../lib/store.js'
import { createAnalyzer } from '../lib/analyzer.js'
import { dueSessions, knownBuckets, refreshDailyEmotions, runTick } from '../lib/scheduler.js'
import { initialState } from '../lib/state.js'
import { ANALYZE_AFTER_MS, ANALYZE_RETRY_MS } from '../lib/defaults.js'
import { localDayKey } from '../lib/util.js'

function fakeStream(text = '{"affectionDelta":1,"emotionDelta":0,"memories":["新记忆"],"reason":"ok"}') {
  const calls = []
  const fn = (options) => {
    calls.push(options)
    return (async function* generate() {
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
  fn.calls = calls
  return fn
}

function setup({ clock = new Date(2026, 10, 28, 12, 0, 0).getTime() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-scheduler-'))
  let now = clock
  const store = createStore({ dir, now: () => now })
  const stream = fakeStream()
  const analyzer = createAnalyzer({
    store,
    stream,
    defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    now: () => now,
    random: () => 0.5,
  })
  return {
    store,
    stream,
    analyzer,
    get now() {
      return now
    },
    setNow(value) {
      now = value
    },
  }
}

test('knownBuckets：默认桶 + 所有卡 + 会话里出现过的桶', () => {
  const buckets = knownBuckets({
    cards: [{ id: 'c1' }, { id: 'c2' }],
    sessions: { s1: { cardId: 'c3' } },
  })
  assert.deepEqual(buckets.sort(), ['c1', 'c2', 'c3', 'default'])
})

test('每日情绪：跨天重掷一次，当天不再写盘', async () => {
  const ctx = setup()
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  ctx.setNow(day1)
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = { ...initialState(day1, () => 0), emotion: 1, dayKey: localDayKey(day1) }
    return snapshot
  })
  assert.equal(await refreshDailyEmotions(ctx.store, { now: () => day1 + 3_600_000, random: () => 0.99 }), 0)

  const day2 = new Date(2026, 10, 29, 0, 0, 30).getTime()
  assert.equal(await refreshDailyEmotions(ctx.store, { now: () => day2, random: () => 0.99 }), 1)
  assert.equal(ctx.store.read().states.default.emotion, 3)
  assert.equal(ctx.store.read().states.default.dayKey, localDayKey(day2))
  assert.equal(await refreshDailyEmotions(ctx.store, { now: () => day2 + 1000, random: () => 0 }), 0)
})

test('每日情绪：按人设卡的情绪分布重掷', async () => {
  const ctx = setup()
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  const day2 = new Date(2026, 10, 29, 0, 0, 30).getTime()
  await ctx.store.mutate((snapshot) => {
    snapshot.cards.push({
      id: 'c1',
      name: '冷',
      body: '',
      initialAffection: 0,
      emotionWeights: [100, 0, 0, 0],
      createdAt: 1,
      updatedAt: 1,
    })
    snapshot.states.c1 = { ...initialState(day1, () => 0.5), affection: 0, emotion: 3, dayKey: localDayKey(day1) }
    return snapshot
  })
  assert.equal(await refreshDailyEmotions(ctx.store, { now: () => day2, random: () => 0.99 }), 1)
  const c1 = ctx.store.read().states.c1
  assert.equal(c1.emotion, 0, '随机值落在 0.99 时也按 100% 权重取疲惫')
  assert.equal(c1.affection, 0, '每日重掷不改好感')
  assert.equal(ctx.store.read().states.default.affection, 1, '默认桶补建时仍用全局初始好感 1')
})

test('到期筛选：窗口超过阈值且两方都有消息才分析（不看最后一条消息的时间）', async () => {
  const now = 10 * ANALYZE_AFTER_MS
  const snapshot = {
    sessions: {
      // 20 分钟前开始对话，刚刚还在说话 → 到期（锚点是第一条用户消息）
      a: {
        sessionId: 'a',
        cardId: 'default',
        windowStartedAt: now - 2 * ANALYZE_AFTER_MS,
        lastMessageAt: now - 1000,
        userCount: 1,
        assistantCount: 1,
        transcript: 'x',
        pendingSeq: 3,
      },
      // 刚开窗 → 没到期
      b: { sessionId: 'b', cardId: 'default', windowStartedAt: now - 1000, userCount: 1, assistantCount: 1, transcript: 'x' },
      // 只有用户消息，AI 还没回 → 不到期
      c: {
        sessionId: 'c',
        cardId: 'default',
        windowStartedAt: now - 2 * ANALYZE_AFTER_MS,
        userCount: 1,
        assistantCount: 0,
        transcript: 'x',
      },
      // 上次失败，退避中 → 不到期
      d: {
        sessionId: 'd',
        cardId: 'default',
        windowStartedAt: now - 2 * ANALYZE_AFTER_MS,
        nextAttemptAt: now + ANALYZE_RETRY_MS,
        userCount: 1,
        assistantCount: 1,
        transcript: 'x',
      },
    },
  }
  const due = dueSessions(snapshot, now, ANALYZE_AFTER_MS)
  assert.deepEqual(due.map((entry) => entry.sessionId), ['a'])
  assert.equal(due[0].lastSeq, 3)
})

test('tick：分析关闭时不做分析，但每日情绪仍然重掷', async () => {
  const ctx = setup()
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  ctx.setNow(day1)
  await ctx.store.mutate((snapshot) => {
    snapshot.ui.analysis.enabled = false
    snapshot.states.default = { ...initialState(day1, () => 0), emotion: 1, dayKey: '2026-01-01' }
    snapshot.sessions.s1 = {
      sessionId: 's1',
      cardId: 'default',
      lastMessageAt: 0,
      windowStartedAt: 1,
      cursor: 0,
      pendingSeq: 5,
      transcript: 'user: hi\nassistant: hello',
      userCount: 1,
      assistantCount: 1,
    }
    return snapshot
  })
  const outcome = await runTick({ store: ctx.store, analyzer: ctx.analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  assert.equal(outcome.rerolled, 1)
  assert.equal(outcome.due, 0)
  assert.equal(ctx.stream.calls.length, 0)
  assert.equal(ctx.store.read().states.default.dayKey, localDayKey(day1))
})

test('重启补跑：持久化的到期会话立刻被处理', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = { ...initialState(0, () => 0.5), affection: 0 }
    snapshot.sessions.s1 = {
      sessionId: 's1',
      cardId: 'default',
      lastMessageAt: 1,
      windowStartedAt: 1,
      cursor: 0,
      pendingSeq: 7,
      transcript: 'user: 晚安\nassistant: 晚安',
      userCount: 1,
      assistantCount: 1,
    }
    return snapshot
  })
  const outcome = await runTick({ store: ctx.store, analyzer: ctx.analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  assert.equal(outcome.due, 1)
  assert.equal(outcome.applied, 1)
  const snapshot = ctx.store.read()
  assert.equal(snapshot.states.default.affection, 1)
  assert.equal(snapshot.sessions.s1.cursor, 7)
  assert.equal(snapshot.sessions.s1.transcript, '')
})

test('二次 tick：同一段对话不会重复分析', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = {
      sessionId: 's1',
      cardId: 'default',
      lastMessageAt: 1,
      windowStartedAt: 1,
      cursor: 0,
      pendingSeq: 7,
      transcript: 'user: x\nassistant: y',
      userCount: 1,
      assistantCount: 1,
    }
    return snapshot
  })
  await runTick({ store: ctx.store, analyzer: ctx.analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  const second = await runTick({ store: ctx.store, analyzer: ctx.analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  assert.equal(second.due, 0)
  assert.equal(ctx.stream.calls.length, 1)
})

test('失败退避：一次失败后等退避时间再试，而不是每个周期都打模型', async () => {
  const ctx = setup()
  let calls = 0
  const analyzer = {
    async analyzeSession() {
      calls += 1
      return { status: 'invalid-output', error: 'bad json' }
    },
  }
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = {
      sessionId: 's1',
      cardId: 'default',
      lastMessageAt: 1,
      windowStartedAt: 1,
      cursor: 0,
      pendingSeq: 7,
      transcript: 'user: x\nassistant: y',
      userCount: 1,
      assistantCount: 1,
    }
    return snapshot
  })
  const first = await runTick({ store: ctx.store, analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  assert.equal(first.due, 1)
  assert.equal(first.applied, 0)
  assert.equal(calls, 1)
  assert.equal(ctx.store.read().sessions.s1.nextAttemptAt, ctx.now + ANALYZE_RETRY_MS)

  const second = await runTick({ store: ctx.store, analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  assert.equal(second.due, 0)
  assert.equal(calls, 1)

  ctx.setNow(ctx.now + ANALYZE_RETRY_MS)
  const third = await runTick({ store: ctx.store, analyzer, now: () => ctx.now, random: () => 0.5, analyzeAfterMs: ANALYZE_AFTER_MS })
  assert.equal(third.due, 1)
  assert.equal(calls, 2)
})
// ── 多用户 + 复盘（0.4.0） ─────────────────────────────────────────────────

const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
const QQ_B = 'qqbot:1905946485:group:ABCDEF0123456789'

test('knownBuckets：多用户会话为「每个用户 × 每张卡」补齐桶', () => {
  const buckets = knownBuckets({
    cards: [{ id: 'c1' }],
    sessions: {
      a: { cardId: 'c1', userKey: QQ },
      b: { cardId: 'c1', userKey: QQ_B },
    },
  }).sort()
  assert.deepEqual(buckets, [
    'c1',
    'default',
    `${QQ}::c1`,
    `${QQ}::default`,
    `${QQ_B}::c1`,
    `${QQ_B}::default`,
  ])
})

test('每日情绪：QQ 用户的数据桶跨天也会重掷（不只在会话里等分析）', async () => {
  const ctx = setup()
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  ctx.setNow(day1)
  const bucket = `${QQ}::default`
  await ctx.store.mutate((snapshot) => {
    snapshot.states[bucket] = { ...initialState(day1, () => 0), emotion: 1, dayKey: localDayKey(day1) }
    snapshot.sessions.s1 = { sessionId: 's1', cardId: 'default', userKey: QQ, lastMessageAt: day1 }
    return snapshot
  })
  const day2 = new Date(2026, 10, 29, 0, 0, 30).getTime()
  assert.equal(await refreshDailyEmotions(ctx.store, { now: () => day2, random: () => 0.99 }), 1)
  assert.equal(ctx.store.read().states[bucket].emotion, 3)
  assert.equal(ctx.store.read().states[bucket].dayKey, localDayKey(day2))
})

test('runTick：分析之后调用复盘，并把复盘数量带回来', async () => {
  const ctx = setup()
  let reviews = 0
  const analyzer = {
    async analyzeSession() {
      return { status: 'skipped' }
    },
    async reviewDue() {
      reviews += 1
      return { due: 2, applied: 1, skipped: 1 }
    },
  }
  const outcome = await runTick({
    store: ctx.store,
    analyzer,
    now: () => ctx.now,
    random: () => 0.5,
    analyzeAfterMs: ANALYZE_AFTER_MS,
  })
  assert.equal(reviews, 1)
  assert.equal(outcome.reviewDue, 2)
  assert.equal(outcome.reviewApplied, 1)
})

test('runTick：真实 analyzer 的自动复盘在分析之后执行（50 条到期）', async () => {
  const ctx = setup()
  // 用真实分析器时流会先收到复盘请求；返回一份合法复盘结果。
  ctx.stream.calls.length = 0
  const bucket = `${QQ}::default`
  await ctx.store.mutate((snapshot) => {
    snapshot.memories[bucket] = Array.from({ length: 50 }, (_, index) => ({
      id: `m${index}`,
      content: `事实${index}`,
      createdAt: index,
    }))
    snapshot.reviews[bucket] = { sinceReview: 50 }
    return snapshot
  })
  const outcome = await runTick({
    store: ctx.store,
    analyzer: ctx.analyzer,
    now: () => ctx.now,
    random: () => 0.5,
    analyzeAfterMs: ANALYZE_AFTER_MS,
  })
  assert.equal(outcome.reviewDue, 1)
  // 假流返回的是一个没有 drop/merge 的 JSON（等于「都保留」），也算一次成功复盘。
  assert.equal(outcome.reviewApplied, 1)
  const review = ctx.store.read().reviews[bucket]
  assert.equal(review.lastReviewOk, true)
  assert.equal(review.sinceReview, 0)
  assert.equal(review.reviewCount, 1)
  assert.equal(review.nextAttemptAt, 0)
})
