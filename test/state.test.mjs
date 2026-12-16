import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyAffectionDelta,
  applyEmotionDelta,
  cardProfile,
  clearBroken,
  ensureDailyEmotion,
  ensureDailyEmotionFor,
  initialState,
  initialStateForBucket,
  normalizeEmotionWeights,
  normalizeInitialAffection,
  normalizeInvariant,
  resetTierTexts,
  setTierTexts,
  stateLines,
} from '../lib/state.js'
import { DEFAULT_TIER_TEXTS } from '../lib/defaults.js'
import { localDayKey } from '../lib/util.js'

const fixedRandom = (value) => () => value

test('好感度：初始为 1（友善），普通对话到 3 封顶', () => {
  const state = initialState(1_700_000_000_000, fixedRandom(0.5))
  assert.equal(state.affection, 1)
  let current = state
  for (let i = 0; i < 5; i += 1) current = applyAffectionDelta(current, 1, i).state
  assert.equal(current.affection, 3, '没有明牌关系时最多到 3')
  const capped = applyAffectionDelta(current, 1, 9)
  assert.equal(capped.changed, false)
  assert.equal(capped.note, 'tier-cap')
  assert.equal(capped.state.affection, 3)
  // 手动操作不受对话上限约束：3 → 4 → 5。
  const manual4 = applyAffectionDelta(current, 1, 10, { manual: true })
  assert.equal(manual4.state.affection, 4)
  assert.equal(manual4.note, 'affection-up-manual')
  const manual5 = applyAffectionDelta(manual4.state, 1, 11, { manual: true })
  assert.equal(manual5.state.affection, 5)
  const atMax = applyAffectionDelta(manual5.state, 1, 12, { manual: true })
  assert.equal(atMax.changed, false)
  assert.equal(atMax.note, 'at-max')
})

test('好感度：只有明牌表白/确认关系才放行 4 档，热恋才放行 5 档', () => {
  const at3 = { ...initialState(0, fixedRandom(0.5)), affection: 3 }
  // 普通对话 +1：不越过 3。
  assert.equal(applyAffectionDelta(at3, 1, 1, { relationship: 'none' }).note, 'tier-cap')
  // 已经到 3：明确表白/确认关系才进入 4（相恋）。
  const confessed = applyAffectionDelta(at3, 1, 2, { relationship: 'confessed' })
  assert.equal(confessed.state.affection, 4)
  assert.equal(confessed.note, 'tier-confessed')
  // 不到 3：表白只按普通升温，不能确定关系（0%，最多到 3）。
  const confessedAt2 = applyAffectionDelta({ ...at3, affection: 2 }, 1, 8, { relationship: 'confessed' })
  assert.equal(confessedAt2.state.affection, 3)
  assert.equal(confessedAt2.note, 'affection-up')
  const confessedAt1 = applyAffectionDelta({ ...at3, affection: 1 }, 1, 9, { relationship: 'confessed' })
  assert.equal(confessedAt1.state.affection, 2)
  assert.equal(confessedAt1.note, 'affection-up')
  // 4 档的普通正向对话不再往上走。
  const hold = applyAffectionDelta({ ...at3, affection: 4 }, 1, 3, { relationship: 'confessed' })
  assert.equal(hold.state.affection, 4)
  assert.equal(hold.note, 'tier-cap')
  // 热恋表达：4 档进入 5。
  const passionate = applyAffectionDelta({ ...at3, affection: 4 }, 1, 4, { relationship: 'passionate' })
  assert.equal(passionate.state.affection, 5)
  assert.equal(passionate.note, 'tier-passionate')
  // 3 档收到热恋表达也是一次一步：先到 4，不能直接跳 5。
  const passionateFrom3 = applyAffectionDelta(at3, 1, 7, { relationship: 'passionate' })
  assert.equal(passionateFrom3.state.affection, 4)
  assert.equal(passionateFrom3.note, 'tier-confessed')
  // 负向变化不受门控影响。
  assert.equal(applyAffectionDelta({ ...at3, affection: 5 }, -1, 5).state.affection, 4)
  // 还在疏远（-1、未破裂）时，表白也先按普通回暖处理，不直接跳到相恋。
  const coldConfession = applyAffectionDelta({ ...at3, affection: -1 }, 1, 6, { relationship: 'confessed' })
  assert.equal(coldConfession.state.affection, 0)
  assert.equal(coldConfession.note, 'affection-up')
})

test('好感度：降到 -1 再 -1 才进入破裂', () => {
  let state = { ...initialState(0, fixedRandom(0.5)), affection: 0 }
  const down1 = applyAffectionDelta(state, -1, 1)
  assert.equal(down1.state.affection, -1)
  assert.equal(down1.state.broken, false)
  const down2 = applyAffectionDelta(down1.state, -1, 2)
  assert.equal(down2.state.affection, -1)
  assert.equal(down2.state.broken, true)
  assert.equal(down2.enteredBroken, true)
  // 破裂中继续 -1：只维持，不越界
  const down3 = applyAffectionDelta(down2.state, -1, 3)
  assert.equal(down3.state.affection, -1)
  assert.equal(down3.state.broken, true)
  assert.equal(down3.changed, false)
  assert.equal(down3.note, 'broken-hold')
})

test('初始状态配置：默认 1，可按默认桶 / 自定义卡 / 内置模板覆盖', () => {
  const snapshot = {
    ui: {
      defaultInitialAffection: 2,
      defaultEmotionWeights: [0, 0, 100, 0],
      templateProfiles: { tpl_cold: { initialAffection: 0, emotionWeights: [100, 0, 0, 0] } },
    },
    cards: [{ id: 'c1', initialAffection: 3, emotionWeights: [0, 0, 0, 100] }],
  }
  assert.deepEqual(cardProfile(snapshot, 'default'), { initialAffection: 2, emotionWeights: [0, 0, 100, 0] })
  assert.deepEqual(cardProfile(snapshot, 'tpl_cold'), { initialAffection: 0, emotionWeights: [100, 0, 0, 0] })
  assert.deepEqual(cardProfile(snapshot, 'tpl_genki'), { initialAffection: 1, emotionWeights: [10, 30, 40, 20] })
  assert.deepEqual(cardProfile(snapshot, 'c1'), { initialAffection: 3, emotionWeights: [0, 0, 0, 100] })
  assert.deepEqual(cardProfile({}, 'missing'), { initialAffection: 1, emotionWeights: [10, 30, 40, 20] })
  assert.equal(normalizeInitialAffection(9), null)
  assert.deepEqual(normalizeEmotionWeights({ 0: 1, 1: 2, 2: 3, 3: 4 }), [1, 2, 3, 4])
  assert.equal(normalizeEmotionWeights([0, 0, 0, 0]), null)
})

test('初始好感与每日情绪重掷使用人设卡配置', () => {
  const profile = { initialAffection: 0, emotionWeights: [100, 0, 0, 0] }
  const state = initialState(0, fixedRandom(0.99), profile)
  assert.equal(state.affection, 0)
  assert.equal(state.emotion, 0, '权重全在 0 档时随机到 0.99 也只会是疲惫')
  assert.equal(initialState(0, fixedRandom(0.5), { emotionWeights: [0, 0, 0, 100] }).emotion, 3)
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  const day2 = new Date(2026, 10, 29, 9, 0, 0).getTime()
  const previous = ensureDailyEmotion(
    { ...initialState(day1, fixedRandom(0.5)), dayKey: localDayKey(day1) },
    day2,
    fixedRandom(0.99),
    profile,
  )
  assert.equal(previous.state.emotion, 0, '跨天重掷按人设卡权重')
  const snapshot = { ui: { defaultInitialAffection: 2, defaultEmotionWeights: [0, 0, 100, 0] } }
  const created = initialStateForBucket(snapshot, 'qq::default', day2, fixedRandom(0.5))
  assert.equal(created.affection, 2)
  assert.equal(created.emotion, 2)
  const rerolled = ensureDailyEmotionFor(snapshot, 'qq::default', created, day2 + 86_400_000, fixedRandom(0.99))
  assert.equal(rerolled.rerolled, true)
  assert.equal(rerolled.state.emotion, 2)
})

test('破裂：两次 +1 才回到 0', () => {
  let state = normalizeInvariant({ ...initialState(0, fixedRandom(0.5)), affection: -1, broken: true })
  const heal = applyAffectionDelta(state, 1, 1)
  assert.equal(heal.state.broken, false)
  assert.equal(heal.state.affection, -1)
  assert.equal(heal.healed, true)
  const up = applyAffectionDelta(heal.state, 1, 2)
  assert.equal(up.state.affection, 0)
  assert.equal(up.state.broken, false)
})

test('破裂：只在 -1 成立（不变量被强制）', () => {
  const state = normalizeInvariant({ ...initialState(0, fixedRandom(0.5)), affection: 2, broken: true })
  assert.equal(state.affection, -1)
  assert.equal(state.broken, true)
})

test('手动解除破裂：好感保持 -1', () => {
  const state = normalizeInvariant({ ...initialState(0, fixedRandom(0.5)), affection: -1, broken: true })
  const healed = clearBroken(state, 5)
  assert.equal(healed.changed, true)
  assert.equal(healed.state.broken, false)
  assert.equal(healed.state.affection, -1)
  const again = clearBroken(healed.state, 6)
  assert.equal(again.changed, false)
})

test('情绪：每日随机包含 0（低权重），范围夹在 0..3', () => {
  for (const [random, expected] of [
    [0, 0],
    [0.05, 0],
    [0.1, 1],
    [0.34, 1],
    [0.5, 2],
    [0.9, 3],
    [0.99, 3],
  ]) {
    assert.equal(initialState(0, fixedRandom(random)).emotion, expected)
  }
  let state = { ...initialState(0, fixedRandom(0.5)), emotion: 3 }
  assert.equal(applyEmotionDelta(state, 1, 1).state.emotion, 3)
  state = applyEmotionDelta(state, -1, 2).state
  assert.equal(state.emotion, 2)
  state = applyEmotionDelta(state, -1, 3).state
  state = applyEmotionDelta(state, -1, 4).state
  assert.equal(state.emotion, 0, '情绪可以降到 0（疲惫/悲伤）')
  assert.equal(applyEmotionDelta(state, -1, 5).changed, false)
  assert.equal(applyEmotionDelta(state, -1, 5).state.emotion, 0)
})

test('每日情绪：同一天不重掷，跨天重掷一次（0 也会出现）', () => {
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  const day1Later = new Date(2026, 10, 28, 23, 59, 0).getTime()
  const day2 = new Date(2026, 10, 29, 0, 1, 0).getTime()
  const state = { ...initialState(day1, fixedRandom(0)), dayKey: localDayKey(day1), emotion: 0 }
  // 当天已经是 0 也不重掷，避免把「疲惫」意外洗掉。
  assert.equal(ensureDailyEmotion(state, day1Later, fixedRandom(0.99)).rerolled, false)
  const next = ensureDailyEmotion(state, day2, fixedRandom(0.99))
  assert.equal(next.rerolled, true)
  assert.equal(next.state.emotion, 3)
  assert.equal(next.state.dayKey, localDayKey(day2))
  // 同一天再算一次不再重掷（重启后也一致）
  assert.equal(ensureDailyEmotion(next.state, day2 + 1000, fixedRandom(0)).rerolled, false)
  // 跨天掷到低权重区间时，0（疲惫）会出现。
  const day3 = new Date(2026, 10, 30, 8, 0, 0).getTime()
  assert.equal(ensureDailyEmotion(next.state, day3, fixedRandom(0.05)).state.emotion, 0)
})

test('档位文案：七档设置与恢复默认', () => {
  const state = initialState(0, fixedRandom(0.5))
  const custom = { '-1': 'a', 0: 'b', 1: 'c', 2: 'd', 3: 'e', 4: 'f', 5: 'g' }
  const withTiers = setTierTexts(state, custom, 1)
  assert.deepEqual(withTiers.tiers, custom)
  assert.deepEqual(resetTierTexts(withTiers, 2).tiers, null)
  assert.deepEqual(setTierTexts(state, { '-1': 'x' }, 3).tiers, {
    ...DEFAULT_TIER_TEXTS,
    '-1': 'x',
  })
  // 老数据只有 5 档：缺的 4/5 回落到默认，不整块作废。
  assert.deepEqual(setTierTexts(state, { '-1': 'x', 0: 'y', 1: 'z', 2: 'w', 3: 'v' }, 4).tiers[4], DEFAULT_TIER_TEXTS[4])
})

test('状态块：正常时不出现「已破裂」，破裂时出现；新档位标签可见', () => {
  const normal = stateLines({ ...initialState(0, fixedRandom(0.5)), broken: false })
  assert.equal(normal.some((line) => line.includes('已破裂')), false)
  const broken = stateLines({ ...initialState(0, fixedRandom(0.5)), affection: -1, broken: true })
  assert.equal(broken.some((line) => line === '关系：已破裂'), true)
  const couple = stateLines({ ...initialState(0, fixedRandom(0.5)), affection: 4, emotion: 0 })
  assert.ok(couple[0].includes('4（相恋）'))
  assert.ok(couple[1].includes('0（疲惫）'))
  assert.ok(couple.includes('关系：已确认恋人'))
  // 不到 3 档：明确禁止正面答应表白；3 档可以接受。
  const below = stateLines({ ...initialState(0, fixedRandom(0.5)), affection: 2 })
  assert.ok(below.some((line) => line.includes('不要正面答应')))
  const near = stateLines({ ...initialState(0, fixedRandom(0.5)), affection: 3 })
  assert.ok(near.some((line) => line.includes('可以接受')))
})
