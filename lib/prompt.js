/**
 * 系统提示词组装（顺序固定）：
 *   1. 固定条目 + 回复长度（逐字原文，永不变）
 *   2. 生效人设卡正文（没有启用卡片则省略）
 *   3. 【当前状态】块
 *   4. 沉默块（勾选「允许对方不回复」时；低档追加场景清单）
 *   5. 【长期记忆】列表（为空则整块省略）
 *   6. 表情包列表（开启且目录里有图片时）
 *   7. 堆叠规则 + 时间戳说明 + 保密要求（+ 语音说明，开启时）
 *
 * 该函数每次 assemble 都会被调用一次，直接读 store 的最新快照，因此不存在
 * 陈旧缓存：改档位文案 / 切卡片 / 加减记忆 / 换表情包目录，下一次模型请求即生效。
 */
import {
  BREVITY_RULES,
  BROKEN_STATE_TEXT,
  CONFIDENTIALITY_RULES,
  DEFAULT_CARD_ID,
  EMOTION_INITIAL,
  FIXED_ITEM,
  FIXED_ITEM_HOWTO,
  STACKING_RULES,
  TIME_RULES,
  VOICE_TONE_HEAD,
  VOICE_TOOL_GUIDE,
} from './defaults.js'
import { bucketKey, normalizeUserKey } from './buckets.js'
import { selectForInjection, listMemories } from './memory.js'
import { buildSilenceBlock } from './silence.js'
import { buildStickerPromptBlock, scanStickerDir } from './sticker.js'
import { cardTierSource, stateLines, tierTexts } from './state.js'
import { toneMenuLines } from './tones.js'

/** 片段名（同一层内必须唯一）。 */
export const SECTION_NAME = 'companion:preset'

/** 片段顺序：部署人设后缀（10200）之后。 */
export const SECTION_ORDER = 10250

/** 当前生效的数据桶 id。 */
export function activeBucketId(snapshot) {
  const active = snapshot?.ui?.activeCardId
  const cards = Array.isArray(snapshot?.cards) ? snapshot.cards : []
  if (active && cards.some((card) => card.id === active)) return active
  return DEFAULT_CARD_ID
}

/**
 * 某个用户当前生效的数据桶（用户 + 人设卡）。
 *
 * `userKey` 不传 / 为 `local` 时返回裸卡片 id，与 0.4.0 之前完全一致。
 */
export function activeBucketIdForUser(snapshot, userKey) {
  return bucketKey(normalizeUserKey(userKey), activeBucketId(snapshot))
}

/** 当前生效的人设卡（未启用任何卡时为 undefined）。 */
export function activeCard(snapshot) {
  const active = snapshot?.ui?.activeCardId
  const cards = Array.isArray(snapshot?.cards) ? snapshot.cards : []
  return active ? cards.find((card) => card.id === active) : undefined
}

/** 读不到状态时的兜底。 */
export function fallbackState() {
  return {
    affection: 0,
    broken: false,
    emotion: EMOTION_INITIAL,
    dayKey: '',
    tiers: null,
    updatedAt: 0,
    lastAnalysisAt: 0,
    lastAnalysisReason: '',
  }
}

/** 取某个桶的状态（不存在就返回兜底）。 */
export function bucketState(snapshot, bucketId) {
  const state = snapshot?.states?.[bucketId]
  if (state && typeof state === 'object') return state
  return fallbackState()
}

/** 固定条目块。 */
export function buildFixedBlock() {
  return [FIXED_ITEM, FIXED_ITEM_HOWTO, BREVITY_RULES].join('\n\n')
}

/** 人设块（没有卡片正文时返回空串）。 */
export function buildPersonaBlock(snapshot) {
  const card = activeCard(snapshot)
  const body = String(card?.body ?? '').trim()
  if (!body) return ''
  const name = String(card?.name ?? '').trim()
  return name ? `## 人设（${name}）\n\n${body}` : `## 人设\n\n${body}`
}

/** 状态块。 */
export function buildStateBlock(state, tierSource = state) {
  const lines = ['【当前状态】', ...stateLines(state, tierSource)]
  if (state?.broken === true) {
    lines.push('')
    lines.push(BROKEN_STATE_TEXT)
  }
  return lines.join('\n')
}

/** 长期记忆块（为空返回空串）。 */
export function buildMemoryBlock(snapshot, bucketId) {
  const memories = selectForInjection(listMemories(snapshot, bucketId))
  if (memories.length === 0) return ''
  const lines = ['【长期记忆】', '以下是你记住的关于对方的事（越靠前越新）：', '']
  for (const entry of memories) lines.push(`- ${entry.content}`)
  return lines.join('\n')
}

/** 表情包块（未开启或没有图片时为空串）。 */
export function buildStickerBlock(snapshot) {
  if (snapshot?.ui?.sticker?.enabled !== true) return ''
  const listing = scanStickerDir(snapshot.ui.sticker.dir)
  return buildStickerPromptBlock(listing)
}

/** 语气菜单块（voice 关闭或无可用语气时为空串）。 */
export function buildToneMenuBlock() {
  const lines = toneMenuLines()
  if (lines.length === 0) return ''
  return [VOICE_TONE_HEAD, ...lines].join('\n')
}

/** 规则块。 */
export function buildRulesBlock({ voiceEnabled = false } = {}) {
  const parts = [STACKING_RULES, TIME_RULES, CONFIDENTIALITY_RULES]
  if (voiceEnabled) {
    parts.push(VOICE_TOOL_GUIDE)
    const toneMenu = buildToneMenuBlock()
    if (toneMenu) parts.push(toneMenu)
  }
  return parts.join('\n\n')
}

/**
 * 逐段组装系统提示词（顺序固定，空段落直接过滤掉）。
 *
 * 拆成「段」是为了三种用途：①`buildPromptText()` 拼成一整段发给模型；
 * ②调试脚本 `scripts/dump-prompt.mjs --sections` 能按段看；
 * ③测试与 [PROMPTS.md](../PROMPTS.md) 可以逐段断言 / 对照。
 *
 * @param {object} snapshot normalizeStore() 形状的快照
 * @param {{voiceEnabled?: boolean, silenceEnabled?: boolean, silenceRoll?: number, userKey?: string}} [options]
 * @returns {Array<{name: string, text: string}>}
 */
export function buildPromptSections(snapshot, options = {}) {
  const cardId = activeBucketId(snapshot)
  const bucketId = activeBucketIdForUser(snapshot, options.userKey)
  const state = bucketState(snapshot, bucketId)
  const tierSource = cardTierSource(snapshot, cardId)
  const voiceEnabled = options.voiceEnabled ?? snapshot?.ui?.voice?.enabled === true
  const silenceEnabled = options.silenceEnabled ?? snapshot?.ui?.reply?.silenceEnabled !== false
  return [
    { name: '固定条目 + 回复长度', text: buildFixedBlock() },
    { name: '人设卡', text: buildPersonaBlock(snapshot) },
    { name: '当前状态', text: buildStateBlock(state, tierSource) },
    { name: '沉默', text: buildSilenceBlock({ state, enabled: silenceEnabled, roll: options.silenceRoll }) },
    { name: '长期记忆', text: buildMemoryBlock(snapshot, bucketId) },
    { name: '表情包', text: buildStickerBlock(snapshot) },
    { name: '规则（堆叠 / 时间 / 保密 / 语音 / 语气菜单）', text: buildRulesBlock({ voiceEnabled }) },
  ].filter((section) => typeof section.text === 'string' && section.text.trim().length > 0)
}

/**
 * 组装完整片段文本。
 * @param {object} snapshot normalizeStore() 形状的快照
 * @param {{voiceEnabled?: boolean, silenceEnabled?: boolean, silenceRoll?: number, userKey?: string}} [options]
 *   `silenceRoll` 是这一轮的骰子（[0,1)）；不传则不出现「【本轮】」加强句，
 *   因此默认调用是纯函数，便于单测。
 */
export function buildPromptText(snapshot, options = {}) {
  return buildPromptSections(snapshot, options)
    .map((section) => section.text)
    .join('\n\n')
}

/** 设置页用的档位文案视图。 */
export function tierView(snapshot, userKey) {
  // 档位文案是「人设」的一部分，不随 userKey 变化（参数保留给旧调用方）。
  void userKey
  return tierTexts(cardTierSource(snapshot, activeBucketId(snapshot)))
}
