/**
 * 好感度、关系破裂、每日情绪的纯状态机。
 *
 * 全部函数不碰 IO，只接收/返回普通对象，方便单测注入时钟与随机源。
 */
import {
  AFFECTION_INITIAL,
  DEFAULT_TIER_TEXTS,
  EMOTION_INITIAL,
  EMOTION_LABELS,
  EMOTION_TEXTS,
  AFFECTION_LABELS,
} from './defaults.js'
import { clampInt, localDayKey } from './util.js'

/** 新建状态。 */
export function initialState(now, random = Math.random) {
  return {
    affection: AFFECTION_INITIAL,
    broken: false,
    emotion: initialEmotion(random),
    dayKey: localDayKey(now),
    tiers: null,
    updatedAt: now,
    lastAnalysisAt: 0,
    lastAnalysisReason: '',
  }
}

/** 随机情绪（1..3）。 */
export function initialEmotion(random = Math.random) {
  const value = Math.floor(Number(random()) * 3)
  return clampInt(1 + (Number.isFinite(value) ? value : 0), 1, 3)
}

/** 生效中的五档文案（用户覆盖优先）。 */
export function tierTexts(state) {
  return { ...DEFAULT_TIER_TEXTS, ...(state?.tiers ?? {}) }
}

/** 当前好感档位文案。 */
export function currentTierText(state) {
  const texts = tierTexts(state)
  return texts[String(clampInt(state?.affection ?? 0, -1, 3))] ?? ''
}

/** 当前情绪文案。 */
export function currentEmotionText(state) {
  return EMOTION_TEXTS[clampInt(state?.emotion ?? EMOTION_INITIAL, 1, 3)] ?? ''
}

/** 好感档位标签。 */
export function affectionLabel(affection) {
  return AFFECTION_LABELS[String(affection)] ?? ''
}

/** 情绪标签。 */
export function emotionLabel(emotion) {
  return EMOTION_LABELS[clampInt(emotion, 1, 3)] ?? ''
}

/** 保证「破裂 ⇒ 好感为 -1」这条不变量。 */
export function normalizeInvariant(state) {
  const next = { ...state }
  next.affection = clampInt(next.affection, -1, 3)
  next.emotion = clampInt(next.emotion, 1, 3)
  if (next.broken && next.affection !== -1) next.affection = -1
  if (!next.broken && next.affection < -1) next.affection = -1
  return next
}

/**
 * 应用一次好感变化。
 * @returns {{state: object, changed: boolean, enteredBroken: boolean, healed: boolean, note: string}}
 */
export function applyAffectionDelta(state, delta, now = 0) {
  const current = normalizeInvariant(state)
  const step = Math.sign(clampInt(delta, -1, 1))
  if (step === 0) {
    return { state: current, changed: false, enteredBroken: false, healed: false, note: 'no-delta' }
  }
  let affection = current.affection
  let broken = current.broken
  let enteredBroken = false
  let healed = false
  let note = ''

  if (step > 0) {
    if (broken) {
      // 破裂中的第一次 +1 只解除破裂，好感仍是 -1。
      broken = false
      healed = true
      note = 'broken-cleared'
    } else if (affection < 3) {
      affection += 1
      note = 'affection-up'
    } else {
      return { state: current, changed: false, enteredBroken: false, healed: false, note: 'at-max' }
    }
  } else if (affection <= -1) {
    // 已经是 -1 还继续 -1：进入（或维持）破裂。
    enteredBroken = !broken
    broken = true
    note = enteredBroken ? 'broken-enter' : 'broken-hold'
  } else {
    affection -= 1
    note = 'affection-down'
    if (affection === -1) note = 'at-min'
  }

  const next = normalizeInvariant({ ...current, affection, broken, updatedAt: now })
  const changed = next.affection !== current.affection || next.broken !== current.broken
  return { state: next, changed, enteredBroken, healed, note }
}

/** 手动解除破裂（好感保持 -1）。 */
export function clearBroken(state, now = 0) {
  if (!state?.broken) return { state: normalizeInvariant(state ?? {}), changed: false }
  return {
    state: normalizeInvariant({ ...state, broken: false, updatedAt: now }),
    changed: true,
  }
}

/** 应用情绪变化（夹在 1..3）。 */
export function applyEmotionDelta(state, delta, now = 0) {
  const current = normalizeInvariant(state)
  const step = Math.sign(clampInt(delta, -1, 1))
  if (step === 0) return { state: current, changed: false }
  const next = normalizeInvariant({ ...current, emotion: current.emotion + step, updatedAt: now })
  return { state: next, changed: next.emotion !== current.emotion }
}

/**
 * 每日情绪重掷：日期键变化时重新随机一次。
 * @returns {{state: object, rerolled: boolean}}
 */
export function ensureDailyEmotion(state, now, random = Math.random) {
  const current = normalizeInvariant(state)
  const today = localDayKey(now)
  if (current.dayKey === today) return { state: current, rerolled: false }
  return {
    state: normalizeInvariant({ ...current, emotion: initialEmotion(random), dayKey: today, updatedAt: now }),
    rerolled: true,
  }
}

/** 设置五档文案（缺项回落到默认）。 */
export function setTierTexts(state, tiers, now = 0) {
  const next = {}
  for (const key of ['-1', '0', '1', '2', '3']) {
    const value = typeof tiers?.[key] === 'string' ? tiers[key].trim() : ''
    next[key] = value || DEFAULT_TIER_TEXTS[key]
  }
  return { ...normalizeInvariant(state), tiers: next, updatedAt: now }
}

/** 恢复默认五档文案。 */
export function resetTierTexts(state, now = 0) {
  return { ...normalizeInvariant(state), tiers: null, updatedAt: now }
}

/** 带破裂行的状态块（提示词用）。 */
export function stateLines(state) {
  const affection = clampInt(state?.affection ?? 0, -1, 3)
  const emotion = clampInt(state?.emotion ?? EMOTION_INITIAL, 1, 3)
  const lines = [
    `好感度：${affection}（${affectionLabel(affection)}）—— ${currentTierText(state)}`,
    `情绪：${emotion}（${emotionLabel(emotion)}）—— ${currentEmotionText(state)}`,
  ]
  if (state?.broken === true) lines.push('关系：已破裂')
  return lines
}