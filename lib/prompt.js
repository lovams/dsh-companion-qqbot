/**
 * 提示词贡献组装（顺序固定）：
 *   1. 固定条目 + 回复长度（逐字原文，永不变）           —— 系统提示词
 *   2. 生效人设卡正文（没有启用卡片则省略）               —— 系统提示词
 *   3. 全工具模式补充说明（关闭时省略）                   —— 系统提示词
 *   4. 【当前状态】块                                     —— 运行时上下文
 *   5. 沉默块（勾选「允许对方不回复」时；低档追加场景清单）—— 运行时上下文
 *   6. 【长期记忆】列表（为空则整块省略）                 —— 运行时上下文
 *   7. 表情包列表（开启且目录里有图片时）                 —— 运行时上下文
 *   8. 堆叠规则 + 时间戳说明 + 保密要求（+ 语音说明）     —— 系统提示词
 *
 * 0.3.x 起，系统提示词只放**稳定**的人设与规则；状态、沉默骰子、记忆、表情包
 * 属于每次请求都可能变的运行时事实，改由 `systemPrompt.context` 承载。这样
 * DSH 不会把「本轮沉默加强句」之类的内容当成系统提示词的替换，每次对话都记
 * 一条 system prompt update，也更利于系统提示词的前缀缓存。
 *
 * 该函数每次 assemble 都会被调用一次，直接读 store 的最新快照，因此不存在
 * 陈旧缓存：改档位文案 / 切卡片 / 加减记忆 / 换表情包目录，下一次模型请求即生效。
 */
import {
  AFFECTION_INITIAL,
  BREVITY_RULES,
  BROKEN_STATE_TEXT,
  CONFIDENTIALITY_RULES,
  DEFAULT_CARD_ID,
  FIXED_ITEM,
  FIXED_ITEM_HOWTO,
  STACKING_RULES,
  TIME_RULES,
  VOICE_TONE_HEAD,
  VOICE_TOOL_GUIDE,
} from './defaults.js'
import { bucketKey, normalizeUserKey, parseBucketKey } from './buckets.js'
import { findCardById, isTemplateId } from './cards.js'
import { selectForInjection, listMemories } from './memory.js'
import { buildSilenceBlock } from './silence.js'
import { buildStickerPromptBlock, scanStickerDir } from './sticker.js'
import { cardProfile, cardTierSource, initialEmotion, stateLines, tierTexts } from './state.js'
import { toneMenuLines } from './tones.js'

/** 片段名（同一层内必须唯一）。 */
export const SECTION_NAME = 'companion:preset'

/** 片段顺序：部署人设后缀（10200）之后。 */
export const SECTION_ORDER = 10250

/** 动态运行时上下文的名字（同一层内必须唯一）。 */
export const RUNTIME_CONTEXT_NAME = 'companion:runtime'

/** 运行时上下文顺序：排在宿主内置运行时上下文（最晚 220）之后。 */
export const RUNTIME_CONTEXT_ORDER = 300

/** 当前生效的数据桶 id。 */
export function activeBucketId(snapshot) {
  const active = snapshot?.ui?.activeCardId
  const cards = Array.isArray(snapshot?.cards) ? snapshot.cards : []
  if (active && (cards.some((card) => card.id === active) || isTemplateId(active))) return active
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
  return active ? findCardById(snapshot, active) : undefined
}

/** 读不到状态时的兜底（好感取该卡的初始值；情绪用固定随机源，保证每次组装稳定）。 */
export function fallbackState(profile = {}) {
  return {
    affection: Number.isInteger(profile?.initialAffection) ? profile.initialAffection : AFFECTION_INITIAL,
    broken: false,
    emotion: initialEmotion(() => 0.5, profile?.emotionWeights),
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
  return fallbackState(cardProfile(snapshot, parseBucketKey(bucketId).cardId))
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

/**
 * 全工具模式补充说明。
 *
 * 聊天模式只向模型展示聊天向工具；打开全工具模式后，工程向工具通过
 * agent 作用域重新可见。这里只解释「任务优先、日常仍保持人设」，不重复
 * 工具自己的说明，避免两边说法冲突。
 */
export function buildFullToolsBlock(snapshot) {
  if (snapshot?.ui?.tools?.full !== true) return ''
  return [
    '## 全工具模式',
    '',
    '- 当前会话开放了全部工具：子 agent、workflow、计划模式、goal、todo、后台任务、文档、技能与插件管理等，只在任务需要时调用，不要为了展示能力而调用。',
    '- 对方交给你实际任务（写代码、操作文件、查资料、跑命令、整理文档）时，以任务完成质量为先：把必要步骤、报错和结果如实说清楚；这类任务的必要说明不受日常聊天长度限制。',
    '- 日常闲聊仍保持上面的短句节奏和角色口吻；任务完成后再回到伴侣的语气，不要持续输出工程报告。',
    '- 不要用角色扮演掩盖工具失败、权限不足或没有完成的事；失败了就直说，并给出下一步。',
  ].join('\n')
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
 * 逐段组装并标出版本应放置的层（顺序固定，空段落直接过滤掉）。
 *
 * 拆成「段」是为了四种用途：①`buildPromptText()` 拼成一整段给调试脚本；
 * ②`buildSystemPromptText()` / `buildRuntimeContextText()` 分别给 DSH 的两个
 * 注入点；③调试脚本 `scripts/dump-prompt.mjs --sections` 能按层、按段看；
 * ④测试与 [PROMPTS.md](../PROMPTS.md) 可以逐段断言 / 对照。
 *
 * @param {object} snapshot normalizeStore() 形状的快照
 * @param {{voiceEnabled?: boolean, silenceEnabled?: boolean, silenceRoll?: number, userKey?: string}} [options]
 * @returns {Array<{layer: 'system' | 'context', name: string, text: string}>}
 */
export function buildPromptSegments(snapshot, options = {}) {
  const cardId = activeBucketId(snapshot)
  const bucketId = activeBucketIdForUser(snapshot, options.userKey)
  const state = bucketState(snapshot, bucketId)
  const tierSource = cardTierSource(snapshot, cardId)
  const voiceEnabled = options.voiceEnabled ?? snapshot?.ui?.voice?.enabled === true
  const silenceEnabled = options.silenceEnabled ?? snapshot?.ui?.reply?.silenceEnabled !== false
  return [
    { layer: 'system', name: '固定条目 + 回复长度', text: buildFixedBlock() },
    { layer: 'system', name: '人设卡', text: buildPersonaBlock(snapshot) },
    { layer: 'system', name: '全工具模式', text: buildFullToolsBlock(snapshot) },
    { layer: 'context', name: '当前状态', text: buildStateBlock(state, tierSource) },
    {
      layer: 'context',
      name: '沉默',
      text: buildSilenceBlock({ state, enabled: silenceEnabled, roll: options.silenceRoll }),
    },
    { layer: 'context', name: '长期记忆', text: buildMemoryBlock(snapshot, bucketId) },
    { layer: 'context', name: '表情包', text: buildStickerBlock(snapshot) },
    {
      layer: 'system',
      name: '规则（堆叠 / 时间 / 保密 / 语音 / 语气菜单）',
      text: buildRulesBlock({ voiceEnabled }),
    },
  ].filter((section) => typeof section.text === 'string' && section.text.trim().length > 0)
}

/**
 * 逐段视图（兼容旧调用）：按组合顺序返回段名与文本，不暴露层级。
 * @returns {Array<{name: string, text: string}>}
 */
export function buildPromptSections(snapshot, options = {}) {
  return buildPromptSegments(snapshot, options).map(({ layer, ...section }) => section)
}

/**
 * 只取稳定的系统提示词文本（人设 + 固定条目 + 规则 + 全工具模式说明）。
 * DSH 0.3.x 把动态状态交给 `systemPrompt.context` 后，`companion:preset` 用这个。
 */
export function buildSystemPromptText(snapshot, options = {}) {
  return buildPromptSegments(snapshot, options)
    .filter((section) => section.layer === 'system')
    .map((section) => section.text)
    .join('\n\n')
}

/**
 * 只取动态运行时上下文文本（状态、沉默、长期记忆、表情包）。
 * 这些内容每轮都可能变，不能放在稳定系统提示词里。
 */
export function buildRuntimeContextText(snapshot, options = {}) {
  return buildPromptSegments(snapshot, options)
    .filter((section) => section.layer === 'context')
    .map((section) => section.text)
    .join('\n\n')
}

/**
 * 组装完整贡献文本（系统提示词 + 运行时上下文，按原 §2 的固定顺序）。
 * @param {object} snapshot normalizeStore() 形状的快照
 * @param {{voiceEnabled?: boolean, silenceEnabled?: boolean, silenceRoll?: number, userKey?: string}} [options]
 *   `silenceRoll` 是这一轮的骰子（[0,1)）；不传则不出现「【本轮】」加强句，
 *   因此默认调用是纯函数，便于单测。
 */
export function buildPromptText(snapshot, options = {}) {
  return buildPromptSegments(snapshot, options)
    .map((section) => section.text)
    .join('\n\n')
}

/** 设置页用的档位文案视图。 */
export function tierView(snapshot, userKey) {
  // 档位文案是「人设」的一部分，不随 userKey 变化（参数保留给旧调用方）。
  void userKey
  return tierTexts(cardTierSource(snapshot, activeBucketId(snapshot)))
}
