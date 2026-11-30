/**
 * 沉默（「允许对方不回复」）的纯逻辑：状态 → 概率 → 提示词块。
 *
 * 设计要点：
 * - 沉默是「允许」而不是「要求」：基础规则永远只在勾选后注入，且只有一句原文；
 *   场景清单只在 `好感度 + 今日情绪 <= SILENCE_SCORE_MAX` 时追加。
 * - 概率按（好感, 情绪）逐档查表，不用连续公式：低档只有三种组合，逐档写死更直观，
 *   也方便单测与设置页如实展示。
 * - 骰子只「加推力」不「撤推力」：没命中时基础规则与场景清单照常生效，所以真正的
 *   挑衅/半截话不靠运气。
 *
 * 全部函数不碰 IO，随机点由调用方（agent.js）传入，便于单测。
 */
import {
  SILENCE_BROKEN_BONUS,
  SILENCE_FORMAT_TEXT,
  SILENCE_LOW_HEAD,
  SILENCE_LOW_SIGNALS,
  SILENCE_NUDGE_P,
  SILENCE_NUDGE_TEXT,
  SILENCE_OPTION_TEXT,
  SILENCE_SCORE_MAX,
} from './defaults.js'
import { clampInt } from './util.js'

/**
 * 三个数字一起取出，避免各处重复夹取。
 * @returns {{affection: number, emotion: number, score: number}}
 */
export function silenceScore(state) {
  const affection = clampInt(state?.affection ?? 0, -1, 3)
  const emotion = clampInt(state?.emotion ?? 2, 1, 3)
  return { affection, emotion, score: affection + emotion }
}

/**
 * 本轮被「额外要求沉默」的概率。
 * 合计高于阈值、或该档位没配概率时返回 0（不掷骰）。
 */
export function silenceNudgeProbability(state) {
  const { affection, emotion, score } = silenceScore(state)
  if (score > SILENCE_SCORE_MAX) return 0
  const row = SILENCE_NUDGE_P[String(affection)]
  const base = row?.[emotion] ?? 0
  if (base <= 0) return 0
  const bonus = state?.broken === true ? SILENCE_BROKEN_BONUS : 0
  return Math.min(1, base + bonus)
}

/** 掷一次骰子。`roll` 为 [0,1) 的随机数；非法值视为未命中。 */
export function shouldNudge(state, roll) {
  const probability = silenceNudgeProbability(state)
  if (probability <= 0) return false
  const value = Number(roll)
  return Number.isFinite(value) && value >= 0 && value < probability
}

/**
 * 组装沉默块。勾选关闭时返回空串（提示词里一个字都不出现）。
 * @param {object} options
 * @param {object} options.state 当前数据桶的状态
 * @param {boolean} [options.enabled] 是否勾选（默认 true）
 * @param {number} [options.roll] 本轮骰子；不传则不出现「【本轮】」加强句
 */
export function buildSilenceBlock({ state, enabled = true, roll } = {}) {
  if (enabled !== true) return ''
  const { affection, emotion, score } = silenceScore(state)
  const blocks = [SILENCE_OPTION_TEXT, SILENCE_FORMAT_TEXT]
  if (score <= SILENCE_SCORE_MAX) {
    const lines = [
      SILENCE_LOW_HEAD,
      '',
      `现在好感度 ${affection} + 今日情绪 ${emotion} = ${score}，不高于 ${SILENCE_SCORE_MAX}：这条线以下，你比平时更容易不想接话。`,
      '',
      '下面这些情况可以直接结束本轮（只输出一个半角空格）：',
      '',
      ...SILENCE_LOW_SIGNALS.map((line) => `- ${line}`),
    ]
    blocks.push(lines.join('\n'))
    if (roll !== undefined && roll !== null && shouldNudge(state, roll)) blocks.push(SILENCE_NUDGE_TEXT)
  }
  return blocks.join('\n\n')
}