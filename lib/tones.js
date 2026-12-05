/**
 * 预制语气（风格指令）。
 *
 * 背景：默认音色模式下，两个内置厂商在「什么都不说」时都会给出偏中性、偏播报的
 * 朗读腔，聊天的听感像新闻播报。两家官方文档都提供了「自然语言风格指令」通道，
 * 但放在不同的字段里：
 *
 *   - MiMo（mimo-v2.5-tts / -voiceclone）
 *     指令写进 `messages` 里 `role: user` 的 content；`role: assistant` 才是要念的
 *     正文。文档明确写了 user 消息不会出现在合成语音里（2026-11 文档
 *     quick-start/usage-guide/audio/speech-synthesis-v2.5）。
 *   - Qwen-Audio-3.1-TTS（qwen-audio-3.1-tts-flash）
 *     指令写进 `input.instruction`，官方说法是「设置指令，用于控制方言、情感或角色
 *     等合成效果」，示例 `"请用荷兰话说，每个字都慢慢说"`（非实时 TTS 用户指南）。
 *
 * 所以这里只维护一份「中文自然语言指令」，由 lib/tts.js 按协议塞到正确的位置；
 * 模型每轮对话自己从菜单里挑一个，作为 `companion_speak` 的 `tone` 参数。
 *
 * 注意：instruction 只是「怎么说」，不是 `text` 的一部分 —— 千万别把括号里的
 * 风格词拼进要念的正文，否则会被念出来。
 */

/**
 * @typedef {object} Tone
 * @property {string} id      传给模型/存进配置的稳定 id
 * @property {string} label   设置页与提示词里显示的中文名
 * @property {string} hint    给模型看的一句话选择依据
 * @property {string} instruction 发给厂商的自然语言指令（空串表示不发）
 */

/** @type {readonly Tone[]} */
export const TONES = Object.freeze([
  {
    id: 'chat',
    label: '日常',
    hint: '普通聊天、随口回一句，最常用',
    instruction:
      '用日常聊天的语气说，放松、自然、口语化，像跟熟人随口讲话；不要播音腔，不要新闻主播的节奏和腔调，句与句之间可以有自然的停顿，句尾不要刻意上扬。',
  },
  {
    id: 'tender',
    label: '温柔',
    hint: '安慰、关心、夜里说话',
    instruction: '用温柔的语气说，声音轻一点、软一点，气声多一些，语速偏慢，像在身边轻声讲话。',
  },
  {
    id: 'coquettish',
    label: '撒娇',
    hint: '黏人、要东西、闹小脾气',
    instruction: '用撒娇的语气说，声音软软的、带一点黏，尾音轻轻上扬，语速偏慢，偶尔拖一下音。',
  },
  {
    id: 'playful',
    label: '俏皮',
    hint: '打趣、调侃、逗对方',
    instruction: '用俏皮带笑的语气说，语调有起伏，像在打趣对方，语速稍快，能听出笑意。',
  },
  {
    id: 'happy',
    label: '开心',
    hint: '好消息、兴奋、雀跃',
    instruction: '用开心的语气说，声音亮一点、轻快一点，能听出高兴，语速稍快。',
  },
  {
    id: 'shy',
    label: '害羞',
    hint: '被夸、表白、不好意思',
    instruction: '用害羞的语气说，声音小一点，有点犹豫，句子中间可以有轻微停顿，尾音收着。',
  },
  {
    id: 'wronged',
    label: '委屈',
    hint: '被冷落、抱怨、忍着情绪',
    instruction: '用委屈的语气说，带一点鼻音，声音闷闷的，尾音发软，像在忍着情绪。',
  },
  {
    id: 'sad',
    label: '难过',
    hint: '低落、失落、想被陪',
    instruction: '用难过的语气说，声音低一点、气息弱一点，语速慢，像提不起劲。',
  },
  {
    id: 'cold',
    label: '冷淡',
    hint: '生气、疏远、不想多说',
    instruction: '用冷淡的语气说，音调偏低，语气平淡不带笑意，语速稍快、字句干脆。',
  },
  {
    id: 'sleepy',
    label: '慵懒',
    hint: '刚睡醒、深夜、没力气',
    instruction: '用慵懒的语气说，像刚睡醒还没什么力气，声音懒散、带一点含混，拖音，语速慢。',
  },
  {
    id: 'serious',
    label: '认真',
    hint: '说正事、叮嘱、讲道理',
    instruction: '用认真的语气说，声音稳，字字清楚，语速中等，不要轻佻上扬。',
  },
  {
    id: 'whisper',
    label: '耳语',
    hint: '悄悄话、哄睡、秘密',
    instruction: '用耳语的音量说，压低声音、用气声，像在耳边说悄悄话。',
  },
  {
    id: 'sigh',
    label: '感慨',
    hint: '叹气、回忆、欲言又止',
    instruction: '用感慨的语气说，声音放松，句首或句尾带一点轻轻的叹息。',
  },
  {
    id: 'none',
    label: '不加指令',
    hint: '不发送语气指令，完全用厂商默认读法',
    instruction: '',
  },
])

/** 没有指定时的默认语气：直接抵消播报腔。 */
export const DEFAULT_TONE_ID = 'chat'

const TONE_BY_ID = new Map(TONES.map((tone) => [tone.id, tone]))

/** id → tone（未知 id 回落到默认语气）。 */
export function findTone(id) {
  return TONE_BY_ID.get(String(id ?? '')) ?? TONE_BY_ID.get(DEFAULT_TONE_ID)
}

/** 是否是合法的语气 id。 */
export function isToneId(id) {
  return TONE_BY_ID.has(String(id ?? ''))
}

/** 取指令文本；`none` 或未知 id 视情况返回空串。 */
export function toneInstruction(id) {
  return findTone(id)?.instruction ?? ''
}

/** 给模型看的菜单（不含 `none`，避免把「不加指令」当成一个可选风格）。 */
export function toneMenuLines() {
  return TONES.filter((tone) => tone.instruction).map((tone) => `- \`${tone.id}\`（${tone.label}）：${tone.hint}`)
}

/** 设置页用的精简列表。 */
export function toneOptions() {
  return TONES.map((tone) => ({ id: tone.id, label: tone.label, hint: tone.hint }))
}

/** 所有合法 id（用于 JSON Schema 的 enum）。 */
export function toneIds() {
  return TONES.map((tone) => tone.id)
}

/**
 * 没有「自然语言指令」通道、只有固定情绪枚举的厂商（MiniMax 同步语音）用这张表。
 * 只在语义明确时才映射：撒娇/害羞/慵懒这类细微风格没有对应枚举，宁可不发
 * `emotion`，也不要把「冷淡」硬塞成 `angry` 导致语气完全反过来。
 */
export const TONE_EMOTIONS = Object.freeze({
  happy: 'happy',
  playful: 'happy',
  sad: 'sad',
  wronged: 'sad',
  sigh: 'sad',
  tender: 'calm',
  serious: 'calm',
  whisper: 'whisper',
})

/**
 * 语气 → MiniMax `voice_setting.emotion`。
 * `whisper` 只有 speech-2.6 系列支持，2.8 传了会报 2013 参数错误，所以按模型过滤。
 * @param {string} id 语气 id
 * @param {string} [model] 实际使用的模型名
 * @returns {string|undefined}
 */
export function toneEmotion(id, model = '') {
  const emotion = TONE_EMOTIONS[String(id ?? '')]
  if (!emotion) return undefined
  if (emotion === 'whisper' && /^speech-2\.8/i.test(String(model))) return undefined
  return emotion
}
