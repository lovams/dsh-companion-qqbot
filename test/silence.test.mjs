/**
 * 沉默（「允许对方不回复」）：概率表、骰子边界、提示词块条件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { SILENCE_LOW_HEAD, SILENCE_NUDGE_TEXT, SILENCE_OPTION_TEXT, SILENCE_SCORE_MAX } from '../lib/defaults.js'
import { buildSilenceBlock, shouldNudge, silenceNudgeProbability, silenceScore } from '../lib/silence.js'

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`)

test('数值夹取：好感 -1…5、情绪 0…3，合计直接相加', () => {
  assert.deepEqual(silenceScore({ affection: 99, emotion: -5 }), { affection: 5, emotion: 0, score: 5 })
  assert.deepEqual(silenceScore({ affection: -9, emotion: 9 }), { affection: -1, emotion: 3, score: 2 })
  assert.deepEqual(silenceScore({}), { affection: 0, emotion: 2, score: 2 })
})

test('概率表：低档组合会掷骰，新增情绪 0 与原有档位保持单调', () => {
  near(silenceNudgeProbability({ affection: -1, emotion: 0 }), 0.8)
  near(silenceNudgeProbability({ affection: -1, emotion: 1 }), 0.7)
  near(silenceNudgeProbability({ affection: -1, emotion: 2 }), 0.45)
  near(silenceNudgeProbability({ affection: 0, emotion: 0 }), 0.3)
  near(silenceNudgeProbability({ affection: 0, emotion: 1 }), 0.2)
  assert.equal(silenceNudgeProbability({ affection: 0, emotion: 2 }), 0)
  assert.equal(silenceNudgeProbability({ affection: 1, emotion: 1 }), 0)
  assert.equal(silenceNudgeProbability({ affection: 3, emotion: 3 }), 0)
  assert.equal(silenceNudgeProbability({ affection: 5, emotion: 3 }), 0)
})

test('阈值大于 1 的组合一律不掷骰（哪怕表里恰好有值）', () => {
  for (const [affection, emotion] of [
    [-1, 2],
    [-1, 3],
    [0, 1],
    [0, 2],
    [1, 1],
    [2, 1],
  ]) {
    const state = { affection, emotion }
    if (affection + emotion > SILENCE_SCORE_MAX) {
      assert.equal(silenceNudgeProbability(state), 0, `(${affection},${emotion}) 不应掷骰`)
    }
  }
})

test('关系破裂：同一档位 +15%', () => {
  near(silenceNudgeProbability({ affection: -1, emotion: 0, broken: true }), 0.95)
  near(silenceNudgeProbability({ affection: -1, emotion: 1, broken: true }), 0.85)
  near(silenceNudgeProbability({ affection: -1, emotion: 2, broken: true }), 0.6)
  near(silenceNudgeProbability({ affection: 0, emotion: 0, broken: true }), 0.45)
})

test('掷骰边界：左闭右开，非法值视为未命中', () => {
  const low = { affection: -1, emotion: 1 } // p = 0.7
  assert.equal(shouldNudge(low, 0), true)
  assert.equal(shouldNudge(low, 0.69), true)
  assert.equal(shouldNudge(low, 0.7), false)
  assert.equal(shouldNudge(low, 0.99), false)
  assert.equal(shouldNudge(low, undefined), false)
  assert.equal(shouldNudge(low, Number.NaN), false)
  assert.equal(shouldNudge(low, -0.1), false)
  assert.equal(shouldNudge({ affection: 3, emotion: 3 }, 0), false, '高档不掷骰')
})

test('沉默块：关闭时是空串（提示词里一个字都不出现）', () => {
  assert.equal(buildSilenceBlock({ state: { affection: 0, emotion: 2 }, enabled: false }), '')
})

test('沉默块：基础块逐字出现，高档不含场景清单', () => {
  const block = buildSilenceBlock({ state: { affection: 2, emotion: 2 } })
  assert.ok(block.startsWith(SILENCE_OPTION_TEXT), '原文必须先出现')
  assert.equal(block.split(SILENCE_OPTION_TEXT).length, 2, '原文只出现一次')
  assert.ok(block.includes('【沉默怎么写】'))
  assert.equal(block.includes(SILENCE_LOW_HEAD), false)
  assert.equal(block.includes('【本轮】'), false)
})

test('沉默块：合计 <= 1 时追加分数行与场景清单', () => {
  const block = buildSilenceBlock({ state: { affection: -1, emotion: 2 } })
  assert.ok(block.includes(SILENCE_LOW_HEAD))
  assert.ok(block.includes('现在好感度 -1 + 今日情绪 2 = 1，不高于 1'))
  assert.ok(block.includes('你已经沉默过，对方还在追同一件事'))
  assert.ok(block.includes('命令式索要'))
  assert.equal(block.includes('正事'), false, '聊天预设不该带「正事例外」')
  assert.equal(block.includes('【本轮】'), false, '没给骰子就不该出现加强句')
})

test('沉默块：骰子命中才追加「【本轮】」', () => {
  const low = { affection: -1, emotion: 1 }
  assert.ok(buildSilenceBlock({ state: low, roll: 0 }).includes(SILENCE_NUDGE_TEXT))
  assert.equal(buildSilenceBlock({ state: low, roll: 0.99 }).includes(SILENCE_NUDGE_TEXT), false)
  assert.equal(buildSilenceBlock({ state: low, roll: null }).includes(SILENCE_NUDGE_TEXT), false)
  assert.equal(buildSilenceBlock({ state: { affection: 2, emotion: 2 }, roll: 0 }).includes('【本轮】'), false)
})