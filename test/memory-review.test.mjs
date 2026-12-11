/**
 * 记忆复盘：纯函数部分。
 *
 * 覆盖：提示词编号、JSON 解析、删除/合并/原样保留、复盘期间新增记忆不丢、
 * 安全阀（一次不能删太多）、到期判断与进度累加。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyMemoryReview,
  buildMemoryReviewMessages,
  bumpReviewProgress,
  defaultReviewState,
  dueReviewBuckets,
  normalizeReviewState,
  parseMemoryReview,
  reviewRetryDelay,
} from '../lib/memory-review.js'
import { MEMORY_REVIEW_EVERY, MEMORY_REVIEW_RETRY_MAX_MS, MEMORY_REVIEW_RETRY_MS } from '../lib/defaults.js'

const mem = (id, content, createdAt = 1) => ({ id, card: 'card_a', content, createdAt })

test('复盘请求：按时间顺序编号 m1…mN，并带人设名称', () => {
  const messages = buildMemoryReviewMessages({
    memories: [mem('a', '对方喜欢猫'), mem('b', '对方住在杭州')],
    cardName: '小满',
  })
  const text = messages[0].content[0].text
  assert.ok(text.includes('名称：小满'))
  assert.ok(text.includes('m1. 对方喜欢猫'))
  assert.ok(text.includes('m2. 对方住在杭州'))
  assert.ok(text.indexOf('m1.') < text.indexOf('m2.'))
  assert.ok(text.includes('共 2 条'))
})

test('解析：drop / merge / reason，非法编号与空内容被忽略', () => {
  const parsed = parseMemoryReview(
    '```json\n{"drop":["m3","m3","x9",3],"merge":[{"ids":["m1","m2"],"content":"  对方喜欢  猫和狗 "},{"ids":[],"content":"x"},{"ids":["m4"],"content":""}],"reason":"去重"}\n```',
  )
  assert.deepEqual(parsed.drop, ['m3'])
  assert.deepEqual(parsed.merge, [{ ids: ['m1', 'm2'], content: '对方喜欢 猫和狗' }])
  assert.equal(parsed.reason, '去重')
  assert.equal(parseMemoryReview('不是 JSON'), undefined)
  assert.equal(parseMemoryReview('{"drop":"m1"}'), undefined)
  assert.equal(parseMemoryReview('{"merge":{}}'), undefined)
  assert.deepEqual(parseMemoryReview('{"drop":[],"merge":[]}'), { drop: [], merge: [], reason: '' })
})

test('应用：删除、合并、未提及的原样保留，合并条目按最早时间落位', () => {
  const memories = [
    mem('a', '对方喜欢猫', 100),
    mem('b', '对方喜欢猫猫', 200),
    mem('c', '对方今天吃了火锅', 300),
    mem('d', '对方住在杭州', 400),
    mem('e', '对方养了橘猫', 500),
  ]
  const result = applyMemoryReview(
    memories,
    {
      drop: ['m3'],
      merge: [{ ids: ['m1', 'm2'], content: '对方喜欢猫' }],
      reason: '合并重复，删除临时行为',
    },
    { now: () => 1_000, random: () => 0.5 },
  )
  assert.equal(result.rejected, false)
  assert.equal(result.before, 5)
  assert.equal(result.after, 3)
  assert.deepEqual(
    result.entries.map((entry) => entry.content),
    ['对方喜欢猫', '对方住在杭州', '对方养了橘猫'],
  )
  assert.equal(result.entries[0].mergedFrom, 2)
  assert.equal(result.entries[0].createdAt, 100, '合并条目用组内最早时间')
  assert.equal(result.entries[1].id, 'd', '未提及的记忆原样保留')
  assert.equal(result.entries[2].id, 'e', '未提及的尾部记忆也保留')
  assert.equal(result.dropped.length, 1)
  assert.equal(result.merged.length, 1)
})

test('应用：复盘期间新写入的记忆不丢（编号只对应请求时看到的列表）', () => {
  const reviewed = [
    mem('a', '对方喜欢猫', 1),
    mem('b', '对方今天加班', 2),
    mem('c', '对方住在杭州', 3),
    mem('d', '对方养了橘猫', 4),
  ]
  const latest = [...reviewed, mem('e', '对方明天要出差', 5)]
  const result = applyMemoryReview(latest, { drop: ['m2'], merge: [] }, { now: () => 1, random: () => 0.5 })
  assert.deepEqual(
    result.entries.map((entry) => entry.id),
    ['a', 'c', 'd', 'e'],
  )
})

test('同一条同时出现在 drop 与 merge：按 merge 处理，不被静默吞掉', () => {
  const memories = [mem('a', '甲', 1), mem('b', '乙', 2), mem('c', '丙', 3), mem('d', '丁', 4)]
  const result = applyMemoryReview(
    memories,
    { drop: ['m1'], merge: [{ ids: ['m1', 'm2'], content: '甲乙合并' }] },
    { now: () => 1, random: () => 0.5 },
  )
  assert.equal(result.after, 3)
  assert.equal(result.entries[0].content, '甲乙合并')
  assert.deepEqual(result.entries.slice(1).map((entry) => entry.content), ['丙', '丁'])
})

test('安全阀：一次移除超过 80% 整次忽略；少于 3 条时一条都不许删', () => {
  const many = Array.from({ length: 10 }, (_, index) => mem(`m${index}`, `事实${index}`, index))
  const rejected = applyMemoryReview(
    many,
    { drop: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'], merge: [] },
    { now: () => 1, random: () => 0.5 },
  )
  assert.equal(rejected.rejected, true)
  assert.equal(rejected.entries.length, 10)
  assert.ok(rejected.reason.includes('整理幅度过大'))

  const tiny = [mem('a', '甲'), mem('b', '乙')]
  const kept = applyMemoryReview(tiny, { drop: ['m1'], merge: [] }, { now: () => 1, random: () => 0.5 })
  assert.equal(kept.rejected, true)
  assert.equal(kept.entries.length, 2)
})

test('复盘状态：默认值、脏数据归一、进度累加', () => {
  assert.deepEqual(normalizeReviewState({}), defaultReviewState())
  const normalized = normalizeReviewState({
    sinceReview: -3,
    lastReviewAt: 5,
    lastReviewOk: false,
    lastDropped: 'x',
    reviewCount: 2,
  })
  assert.equal(normalized.sinceReview, 0)
  assert.equal(normalized.lastReviewAt, 5)
  assert.equal(normalized.lastReviewOk, false)
  assert.equal(normalized.lastDropped, 0)
  assert.equal(normalized.reviewCount, 2)

  const bumped = bumpReviewProgress({ sinceReview: 48 }, 3)
  assert.equal(bumped.sinceReview, 51)
  assert.equal(bumpReviewProgress(undefined, 0).sinceReview, 0)
})

test('到期判断：达到阈值、退避期内不跑、旧数据没有 reviews 记录也跑一次', () => {
  const now = 10_000
  assert.deepEqual(dueReviewBuckets({ reviews: {}, memories: {} }, now), [])
  assert.deepEqual(
    dueReviewBuckets(
      { reviews: { a: { sinceReview: MEMORY_REVIEW_EVERY } }, memories: {} },
      now,
    ),
    ['a'],
  )
  assert.deepEqual(
    dueReviewBuckets(
      { reviews: { a: { sinceReview: 99, nextAttemptAt: now + 1 } }, memories: {} },
      now,
    ),
    [],
  )
  // 旧数据：没有 reviews 记录，但记忆已经攒够阈值。
  const legacyMemories = Array.from({ length: MEMORY_REVIEW_EVERY }, (_, index) =>
    mem(`m${index}`, `事实${index}`, index),
  )
  assert.deepEqual(dueReviewBuckets({ reviews: {}, memories: { a: legacyMemories } }, now), ['a'])
})

test('复盘失败退避：5 分钟起翻倍，封顶 6 小时', () => {
  assert.equal(reviewRetryDelay(1), MEMORY_REVIEW_RETRY_MS)
  assert.equal(reviewRetryDelay(2), MEMORY_REVIEW_RETRY_MS * 2)
  assert.equal(reviewRetryDelay(3), MEMORY_REVIEW_RETRY_MS * 4)
  assert.equal(reviewRetryDelay(99), MEMORY_REVIEW_RETRY_MAX_MS)
  assert.equal(reviewRetryDelay(0), MEMORY_REVIEW_RETRY_MS)
})

test('应用：记忆到上限后旧条目被挤掉，按 id 映射而不是按位置（否则会误删新记忆）', () => {
  const reviewed = [
    mem('a', '甲', 1),
    mem('b', '乙', 2),
    mem('c', '丙', 3),
    mem('d', '丁', 4),
    mem('e', '戊', 5),
    mem('f', '己', 6),
  ]
  // 复盘期间又写入两条，上限把最旧的 a、b 挤掉了。
  const latest = [reviewed[2], reviewed[3], reviewed[4], reviewed[5], mem('n1', '新一', 7), mem('n2', '新二', 8)]
  const result = applyMemoryReview(
    latest,
    { drop: ['m1', 'm3'], merge: [{ ids: ['m4', 'm5'], content: '丁戊合并' }] },
    { reviewed, now: () => 1, random: () => 0.5 },
  )
  assert.equal(result.rejected, false)
  assert.deepEqual(
    result.entries.map((entry) => entry.content),
    ['丁戊合并', '己', '新一', '新二'],
  )
  assert.equal(result.dropped.length, 1, 'a、b 已被上限挤掉，只有 c 算本次删除')
  assert.equal(result.merged.length, 1)
})

test('合并结果与未参与整理的记忆重复：整组计入删除，不再静默消失', () => {
  const memories = [
    mem('a', '对方喜欢猫', 1),
    mem('b', '对方喜欢猫猫', 2),
    mem('c', '对方住在杭州', 3),
    mem('d', '对方养了橘猫', 4),
  ]
  const result = applyMemoryReview(
    memories,
    { merge: [{ ids: ['m2'], content: '对方喜欢猫' }] },
    { now: () => 1, random: () => 0.5 },
  )
  assert.equal(result.rejected, false)
  assert.equal(result.after, 3)
  assert.deepEqual(result.dropped.map((entry) => entry.id), ['b'], '重复的合并组要计入删除')
  assert.equal(result.merged.length, 0)
})

test('安全阀：单条重写太多也整次忽略（防止把记忆原文全部换掉）', () => {
  const memories = Array.from({ length: 6 }, (_, index) => mem(`m${index}`, `事实${index}`, index))
  const result = applyMemoryReview(
    memories,
    {
      merge: [
        { ids: ['m1'], content: '改写一' },
        { ids: ['m2'], content: '改写二' },
        { ids: ['m3'], content: '改写三' },
        { ids: ['m4'], content: '改写四' },
      ],
    },
    { now: () => 1, random: () => 0.5 },
  )
  assert.equal(result.rejected, true)
  assert.ok(result.reason.includes('单条改写过多'))
  assert.equal(result.entries.length, 6)
})

test('手动复盘可以传更低的 minKeep（小桶仍能删）', () => {
  const memories = [mem('a', '甲', 1), mem('b', '乙', 2), mem('c', '丙', 3)]
  const auto = applyMemoryReview(memories, { drop: ['m1'], merge: [] }, { now: () => 1, random: () => 0.5 })
  assert.equal(auto.rejected, true, '自动复盘至少留 3 条')
  const manual = applyMemoryReview(memories, { drop: ['m1'], merge: [] }, { minKeep: 1, now: () => 1, random: () => 0.5 })
  assert.equal(manual.rejected, false)
  assert.deepEqual(manual.entries.map((entry) => entry.id), ['b', 'c'])
})

test('安全阀：多条合并把几乎所有条目都重写时也整次忽略（两两合并绕过单条上限）', () => {
  const memories = Array.from({ length: 6 }, (_, index) => mem(`m${index}`, `事实${index}`, index))
  const merge = [
    { ids: ['m1', 'm2'], content: '改写一' },
    { ids: ['m3', 'm4'], content: '改写二' },
    { ids: ['m5', 'm6'], content: '改写三' },
  ]
  const result = applyMemoryReview(memories, { merge }, { now: () => 1, random: () => 0.5 })
  assert.equal(result.rejected, true)
  assert.ok(result.reason.includes('参与合并的记忆过多'))
  assert.equal(result.entries.length, 6)
})
