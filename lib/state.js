/**
 * 好感度、关系破裂、每日情绪的纯状态机。
 *
 * 全部函数不碰 IO，只接收/返回普通对象，方便单测注入时钟与随机源。
 *
 * 0.4.5：初始好感默认为 1（友善），并支持按人设卡配置初始好感与每日情绪权重。
 * 这些配置只影响之后新建的数据桶及每日情绪重掷，不改写已有状态。
 *
 * 0.3.0 的两处规则变化：
 *   - 好感范围扩到 -1..5。普通对话最多到 3（AFFECTION_CHAT_CAP）；4（相恋）
 *     只有当分析结果里出现「表白/确认关系」的明牌、且当前已经到 3（亲密）时才放行，
 *     5（热恋）还要求这次对话是明确的热恋表达。设置页的手动 +1 是运营手段，可以直接越过上限。
 *   - 情绪范围扩到 0..3。0 = 疲惫/悲伤；每日情绪包含 0，但权重更低（约 10%）。
 */
import {
  AFFECTION_CHAT_CAP,
  AFFECTION_CONFESSION_MIN,
  AFFECTION_INITIAL,
  AFFECTION_LABELS,
  AFFECTION_TIER_KEYS,
  DEFAULT_CARD_ID,
  DEFAULT_EMOTION_WEIGHTS,
  DEFAULT_TIER_TEXTS,
  EMOTION_INITIAL,
  EMOTION_LABELS,
  EMOTION_TEXTS,
  EMOTION_VALUES,
  EMOTION_WEIGHT_MAX,
  RELATIONSHIP_STAGES,
} from './defaults.js'
import { findCardById, isTemplateId, personaTemplate } from './cards.js'
import { parseBucketKey } from './buckets.js'
import { clampInt, localDayKey } from './util.js'

/** 好感满档。 */
export const AFFECTION_MAX = 5

/** 规整初始好感度：-1..5 的整数；空值或非法值返回 null（表示沿用默认）。 */
export function normalizeInitialAffection(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  const i = Math.trunc(n)
  if (i < -1 || i > AFFECTION_MAX) return null
  return i
}

/**
 * 规整情绪分布：四个 0..100 的相对权重（按 0..3 顺序）。
 * 也接受 `{0: w, 1: w, ...}` 的写法；非法或全 0 返回 null（沿用默认）。
 */
export function normalizeEmotionWeights(value) {
  let raw = value
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    raw = EMOTION_VALUES.map((emotion) => raw[emotion] ?? raw[String(emotion)] ?? 0)
  }
  if (!Array.isArray(raw) || raw.length !== EMOTION_VALUES.length) return null
  const weights = raw.map((entry) => {
    const n = Number(entry)
    if (!Number.isFinite(n) || n <= 0) return 0
    return Math.min(EMOTION_WEIGHT_MAX, Math.round(n))
  })
  return weights.some((weight) => weight > 0) ? weights : null
}

/**
 * 某张人设卡的初始状态配置（初始好感 + 当日情绪权重）。
 *
 * 自定义卡存在 `card.initialAffection` / `card.emotionWeights`；默认桶存在
 * `ui.defaultInitialAffection` / `ui.defaultEmotionWeights`；内置模板自带的配置
 * 写在 `PERSONA_TEMPLATES`，设置页的改动按覆盖值存在 `ui.templateProfiles`。
 * 任何一层都没有配置时回落到全局默认（初始好感 1，情绪 10/30/40/20）。
 */
export function cardProfile(snapshot, cardId) {
  const id = String(cardId ?? '').trim() || DEFAULT_CARD_ID
  let initialAffection = null
  let emotionWeights = null
  if (id === DEFAULT_CARD_ID) {
    initialAffection = normalizeInitialAffection(snapshot?.ui?.defaultInitialAffection)
    emotionWeights = normalizeEmotionWeights(snapshot?.ui?.defaultEmotionWeights)
  } else if (isTemplateId(id)) {
    const template = personaTemplate(id)
    const override = snapshot?.ui?.templateProfiles?.[id] ?? null
    initialAffection =
      normalizeInitialAffection(override?.initialAffection) ?? normalizeInitialAffection(template?.initialAffection)
    emotionWeights =
      normalizeEmotionWeights(override?.emotionWeights) ?? normalizeEmotionWeights(template?.emotionWeights)
  } else {
    const card = findCardById(snapshot, id)
    initialAffection = normalizeInitialAffection(card?.initialAffection)
    emotionWeights = normalizeEmotionWeights(card?.emotionWeights)
  }
  return {
    initialAffection: initialAffection ?? AFFECTION_INITIAL,
    emotionWeights: emotionWeights ?? [...DEFAULT_EMOTION_WEIGHTS],
  }
}

/** 新建状态。`profile` 来自 `cardProfile()`；不传时用全局默认（初始好感 1）。 */
export function initialState(now, random = Math.random, profile = {}) {
  return {
    affection: normalizeInitialAffection(profile?.initialAffection) ?? AFFECTION_INITIAL,
    broken: false,
    emotion: initialEmotion(random, profile?.emotionWeights),
    dayKey: localDayKey(now),
    tiers: null,
    updatedAt: now,
    lastAnalysisAt: 0,
    lastAnalysisReason: '',
  }
}

/**
 * 随机情绪（0..3，带权重）。
 *
 * 0（疲惫/悲伤）也会随机到，但只占约 10%，其余 1/2/3 按 30% / 40% / 20% 分配。
 * `weights` 是 `cardProfile()` 给出的四档相对权重；不传用默认分布。
 */
export function initialEmotion(random = Math.random, weights = null) {
  const custom = normalizeEmotionWeights(weights)
  const list = custom
    ? custom.map((weight, value) => ({ value, weight }))
    : EMOTION_VALUES.map((value) => ({ value, weight: DEFAULT_EMOTION_WEIGHTS[value] }))
  const total = list.reduce((sum, entry) => sum + entry.weight, 0)
  let roll = Number(random()) * total
  if (!Number.isFinite(roll)) roll = 0
  if (roll < 0) roll = 0
  let cumulative = 0
  for (const entry of list) {
    cumulative += entry.weight
    if (roll < cumulative) return entry.value
  }
  return list.length > 0 ? list[list.length - 1].value : EMOTION_INITIAL
}

/** 生效中的七档文案（用户覆盖优先；缺项回落到默认）。 */
export function tierTexts(state) {
  const merged = { ...DEFAULT_TIER_TEXTS }
  const overrides = state?.tiers
  if (overrides && typeof overrides === 'object') {
    for (const key of AFFECTION_TIER_KEYS) {
      const value = overrides[key]
      if (typeof value === 'string' && value.trim()) merged[key] = value
    }
  }
  return merged
}

/**
 * 七档文案的存放位置：卡片在 `cards[].tiers`，「默认」桶在 `ui.defaultTiers`。
 *
 * 它是「人设」的一部分，和好感/情绪/记忆不同 —— 同一张卡下所有用户共享同一份。
 */
export function cardTierSource(snapshot, cardId) {
  const id = String(cardId ?? '').trim()
  if (!id || id === DEFAULT_CARD_ID) return { tiers: snapshot?.ui?.defaultTiers ?? null }
  if (isTemplateId(id)) {
    const template = personaTemplate(id)
    const overrides = snapshot?.ui?.templateTiers?.[id] ?? null
    const defaults = template?.tiers ?? null
    // 模板自带七档文案；用户只改其中几档时，未改的档位仍用模板值，而不是回落到通用默认。
    if (!overrides) return { tiers: defaults }
    return { tiers: defaults ? { ...defaults, ...overrides } : overrides }
  }
  const card = findCardById(snapshot, id)
  return card ?? { tiers: null }
}

/** 当前好感档位文案。 */
export function currentTierText(state, tierSource = state) {
  const texts = tierTexts(tierSource)
  return texts[String(clampInt(state?.affection ?? AFFECTION_INITIAL, -1, AFFECTION_MAX))] ?? ''
}

/** 当前情绪文案。 */
export function currentEmotionText(state) {
  return EMOTION_TEXTS[clampInt(state?.emotion ?? EMOTION_INITIAL, 0, 3)] ?? ''
}

/** 好感档位标签。 */
export function affectionLabel(affection) {
  return AFFECTION_LABELS[String(affection)] ?? ''
}

/** 情绪标签。 */
export function emotionLabel(emotion) {
  return EMOTION_LABELS[clampInt(emotion, 0, 3)] ?? ''
}

/** 保证「破裂 ⇒ 好感为 -1」这条不变量。 */
export function normalizeInvariant(state) {
  const next = { ...state }
  next.affection = clampInt(next.affection, -1, AFFECTION_MAX)
  next.emotion = clampInt(next.emotion, 0, 3)
  if (next.broken && next.affection !== -1) next.affection = -1
  if (!next.broken && next.affection < -1) next.affection = -1
  return next
}

/** 规范化关系明牌档位（未知值按 none）。 */
export function normalizeRelationship(value) {
  return RELATIONSHIP_STAGES.includes(value) ? value : 'none'
}

/**
 * 这一次 +1 会走到哪一档。
 *
 * @param {number} affection 当前值
 * @param {string} relationship 分析给出的明牌档位
 * @param {boolean} manual 设置页手动 +1（不受对话上限约束）
 * @returns {'normal' | 'manual' | 'confessed' | 'passionate' | 'capped'}
 */
export function promotionKind(affection, relationship, manual = false) {
  const stage = normalizeRelationship(relationship)
  if (manual) return affection >= AFFECTION_MAX ? 'capped' : 'manual'
  // 还没到「亲密」时，表白只按普通升温处理（+1，且仍在 3 档封顶内），
  // 不直接确定关系 —— 避免模型因为应和用户而让关系跳档。
  if (affection < AFFECTION_CONFESSION_MIN) return 'normal'
  // 明确的热恋表达：已经在 4 档才继续往 5 走；还没到 4 的按确认关系处理（先到 4）。
  if (stage === 'passionate' && affection >= AFFECTION_CHAT_CAP + 1) return 'passionate'
  // 表白/确认关系是「关系事件」，不受普通对话的 3 档上限约束。
  if (stage === 'confessed' || stage === 'passionate') return 'confessed'
  if (affection < AFFECTION_CHAT_CAP) return 'normal'
  return 'capped'
}

/**
 * 应用一次好感变化。
 *
 * @param {object} state 当前状态
 * @param {-1|0|1} delta 变化量
 * @param {number} [now] 时间戳
 * @param {{relationship?: 'none'|'confessed'|'passionate', manual?: boolean}} [options]
 *   `relationship` 来自空闲分析：只有 `confessed` / `passionate` 才能把好感送过 3 档；
 *   `manual` 是设置页手动 +1，可以直接推到 5。
 * @returns {{state: object, changed: boolean, enteredBroken: boolean, healed: boolean, note: string}}
 */
export function applyAffectionDelta(state, delta, now = 0, options = {}) {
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
    } else if (affection >= AFFECTION_MAX) {
      return { state: current, changed: false, enteredBroken: false, healed: false, note: 'at-max' }
    } else {
      const kind = promotionKind(affection, options.relationship, options.manual === true)
      if (kind === 'capped') {
        // 普通对话到 3 封顶：没有明牌就不动，也不消耗掉这次分析。
        return { state: current, changed: false, enteredBroken: false, healed: false, note: 'tier-cap' }
      }
      if (kind === 'confessed') {
        if (affection >= AFFECTION_CHAT_CAP + 1) {
          // 已经是 4 档：表白信息重复出现也不再叠，等热恋表达再往 5 走。
          return { state: current, changed: false, enteredBroken: false, healed: false, note: 'tier-cap' }
        }
        // 表白/确认关系：普通对话的上限被解除，直接进入 4（相恋）。
        affection = AFFECTION_CHAT_CAP + 1
        note = 'tier-confessed'
      } else if (kind === 'passionate') {
        // 明确的热恋表达：进入 5（热恋）。
        affection = AFFECTION_MAX
        note = 'tier-passionate'
      } else if (kind === 'manual') {
        affection += 1
        note = 'affection-up-manual'
      } else {
        affection += 1
        note = 'affection-up'
      }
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

/** 应用情绪变化（夹在 0..3）。 */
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
export function ensureDailyEmotion(state, now, random = Math.random, profile = {}) {
  const current = normalizeInvariant(state)
  const today = localDayKey(now)
  if (current.dayKey === today) return { state: current, rerolled: false }
  return {
    state: normalizeInvariant({
      ...current,
      emotion: initialEmotion(random, profile?.emotionWeights),
      dayKey: today,
      updatedAt: now,
    }),
    rerolled: true,
  }
}

/** 某数据桶首次创建状态：按桶所属人设卡的配置取初始好感与情绪分布。 */
export function initialStateForBucket(snapshot, bucketId, now = 0, random = Math.random) {
  return initialState(now, random, cardProfile(snapshot, parseBucketKey(bucketId).cardId))
}

/** 每日情绪重掷：使用该数据桶所属人设卡的情绪分布。 */
export function ensureDailyEmotionFor(snapshot, bucketId, state, now = 0, random = Math.random) {
  return ensureDailyEmotion(state, now, random, cardProfile(snapshot, parseBucketKey(bucketId).cardId))
}

/** 规整七档文案（缺项回落到默认）。 */
export function normalizeTierTexts(tiers) {
  const next = {}
  for (const key of AFFECTION_TIER_KEYS) {
    const value = typeof tiers?.[key] === 'string' ? tiers[key].trim() : ''
    next[key] = value || DEFAULT_TIER_TEXTS[key]
  }
  return next
}

/** 设置七档文案（缺项回落到默认）。 */
export function setTierTexts(state, tiers, now = 0) {
  return { ...normalizeInvariant(state), tiers: normalizeTierTexts(tiers), updatedAt: now }
}

/** 恢复默认七档文案。 */
export function resetTierTexts(state, now = 0) {
  return { ...normalizeInvariant(state), tiers: null, updatedAt: now }
}

/** 带破裂行的状态块（提示词用）。 */
export function stateLines(state, tierSource = state) {
  const affection = clampInt(state?.affection ?? AFFECTION_INITIAL, -1, AFFECTION_MAX)
  const emotion = clampInt(state?.emotion ?? EMOTION_INITIAL, 0, 3)
  const lines = [
    `好感度：${affection}（${affectionLabel(affection)}）—— ${currentTierText(state, tierSource)}`,
    `情绪：${emotion}（${emotionLabel(emotion)}）—— ${currentEmotionText(state)}`,
  ]
  if (state?.broken === true) {
    lines.push('关系：已破裂')
  } else if (affection >= AFFECTION_CHAT_CAP + 1) {
    lines.push('关系：已确认恋人')
  } else if (affection >= AFFECTION_CONFESSION_MIN) {
    // 3 档：能接受表白，但还没确认关系；再往上由分析判定。
    lines.push('关系：未确认（对方明确表白时可以接受；不要主动催对方确定关系）')
  } else {
    // 低于 3 档：不要因为应和或心软就答应。
    lines.push('关系：未确认（对方表白时不要正面答应，用角色内的方式含糊过去或说需要时间）')
  }
  return lines
}
