import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyAffectionDelta,
  applyEmotionDelta,
  clearBroken,
  ensureDailyEmotion,
  initialState,
  normalizeInvariant,
  resetTierTexts,
  setTierTexts,
  stateLines,
} from '../lib/state.js'
import { DEFAULT_TIER_TEXTS } from '../lib/defaults.js'
import { localDayKey } from '../lib/util.js'

const fixedRandom = (value) => () => value

test('好感度：初始为 0，边界夹在 -1..3', () => {
  const state = initialState(1_700_000_000_000, fixedRandom(0.5))
  assert.equal(state.affection, 0)
  let current = state
  for (let i = 0; i < 5; i += 1) current = applyAffectionDelta(current, 1, i).state
  assert.equal(current.affection, 3)
  const atMax = applyAffectionDelta(current, 1, 9)
  assert.equal(atMax.changed, false)
  assert.equal(atMax.note, 'at-max')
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

test('情绪：三值采样与夹取', () => {
  for (const [random, expected] of [
    [0, 1],
    [0.34, 2],
    [0.99, 3],
  ]) {
    assert.equal(initialState(0, fixedRandom(random)).emotion, expected)
  }
  let state = { ...initialState(0, fixedRandom(0.5)), emotion: 3 }
  assert.equal(applyEmotionDelta(state, 1, 1).state.emotion, 3)
  state = applyEmotionDelta(state, -1, 2).state
  assert.equal(state.emotion, 2)
})

test('每日情绪：同一天不重掷，跨天重掷一次', () => {
  const day1 = new Date(2026, 10, 28, 9, 0, 0).getTime()
  const day1Later = new Date(2026, 10, 28, 23, 59, 0).getTime()
  const day2 = new Date(2026, 10, 29, 0, 1, 0).getTime()
  const state = { ...initialState(day1, fixedRandom(0)), dayKey: localDayKey(day1), emotion: 1 }
  assert.equal(ensureDailyEmotion(state, day1Later, fixedRandom(0.99)).rerolled, false)
  const next = ensureDailyEmotion(state, day2, fixedRandom(0.99))
  assert.equal(next.rerolled, true)
  assert.equal(next.state.emotion, 3)
  assert.equal(next.state.dayKey, localDayKey(day2))
  // 同一天再算一次不再重掷（重启后也一致）
  assert.equal(ensureDailyEmotion(next.state, day2 + 1000, fixedRandom(0)).rerolled, false)
})

test('档位文案：设置与恢复默认', () => {
  const state = initialState(0, fixedRandom(0.5))
  const custom = { '-1': 'a', 0: 'b', 1: 'c', 2: 'd', 3: 'e' }
  const withTiers = setTierTexts(state, custom, 1)
  assert.deepEqual(withTiers.tiers, custom)
  assert.deepEqual(resetTierTexts(withTiers, 2).tiers, null)
  assert.deepEqual(setTierTexts(state, { '-1': 'x' }, 3).tiers, {
    ...DEFAULT_TIER_TEXTS,
    '-1': 'x',
  })
})

test('状态块：正常时不出现「已破裂」，破裂时出现', () => {
  const normal = stateLines({ ...initialState(0, fixedRandom(0.5)), broken: false })
  assert.equal(normal.some((line) => line.includes('已破裂')), false)
  const broken = stateLines({ ...initialState(0, fixedRandom(0.5)), affection: -1, broken: true })
  assert.equal(broken.some((line) => line === '关系：已破裂'), true)
})