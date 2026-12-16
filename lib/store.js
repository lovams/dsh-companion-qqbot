/**
 * 持久化：store.json 完整快照 + sessions.journal 增量日志 + audio-refs.json 参考音频。
 *
 * 设计取舍：
 * - 宿主侧插件与预设侧插件是两个 Cordis 插件实例（不同作用域），需要读写同一份
 *   状态；因此不依赖进程内服务，而是共用同一组文件，读取时按 mtime/size 判断是否
 *   重新加载，写入走「读最新 → 改 → 临时文件 → rename」的原子路径。
 * - 聊天消息是最高频写入：只向 sessions.journal 追加事件，store.json 仅在设置/
 *   分析写入或日志达到阈值时压缩，避免每条消息序列化全部会话。
 * - 参考音频体积大但很少变：单独放 audio-refs.json，上传/清除只重写它。
 * - 无第三方依赖：不引入 zod / storage-domain，避免宿主裁剪或依赖解析问题。
 * - 损坏容错：JSON 解析失败时把旧文件改名为 `.corrupt-<时间戳>.json` 再从默认值
 *   重建，绝不静默丢数据后覆盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  AFFECTION_INITIAL,
  AFFECTION_TIER_KEYS,
  ANALYZE_INPUT_MAX_CHARS,
  CARDS_MAX,
  CAPTURE_SCOPE_DEFAULT,
  CAPTURE_SCOPES,
  DEFAULT_CARD_ID,
  MEMORY_REVIEW_EVERY,
  SILENCE_DEFAULT_ENABLED,
  STICKER_DEFAULT_ENABLED,
} from './defaults.js'
import { parseBucketKey } from './buckets.js'
import { isTemplateId } from './cards.js'
import { normalizeReviewState } from './memory-review.js'
import { applySessionEvent, normalizeSessionRecord } from './session-events.js'
import { normalizeEmotionWeights, normalizeInitialAffection } from './state.js'
import { DEFAULT_TONE_ID, isToneId } from './tones.js'
import { findScript, isVendorScriptId, vendorScriptId } from './tts.js'
import { clone, truncateTail } from './util.js'
import { legacyVendorTemplate, VENDOR_JSON_MAX, VENDORS_MAX } from './vendor.js'
import { normalizeScriptSettings, SCRIPT_TIMEOUT_DEFAULT_MS } from './script-vendor.js'

export const STORE_FILE = 'store.json'
/**
 * 会话增量日志。
 *
 * 每条 user/assistant 消息只向这里追加一条事件；store.json 是包含会话数据的
 * 快照，但在分析、设置变更或日志达到阈值时才重写。这样聊天热路径不会反复
 * 序列化其他会话。
 */
export const SESSION_JOURNAL_FILE = 'sessions.journal'
/** 会话日志达到这个体积后自动压缩进 store.json（默认 1MB）。 */
export const SESSION_JOURNAL_MAX_BYTES = 1024 * 1024
/**
 * 参考音频单独存放。
 *
 * 单个参考音频可达 10MB，base64 后约 13MB；放在 store.json 里会让每次设置或
 * 分析写入都重复序列化这份大字段。它只在语音合成/设置页展示时使用，独立文件
 * 更合适。旧版 store.json 里的 audioRefs 仍会被读取，并在下一次写入时迁出。
 */
export const AUDIO_REFS_FILE = 'audio-refs.json'
/**
 * 3：多用户隔离。`states` / `memories` / `logs` / `reviews` 的键从「人设卡 id」
 * 扩成「用户键::人设卡 id」；本机（未识别来源）仍用裸卡片 id。
 * 会话记录增加 `userKey`；新增 `reviews`（每新增 50 条记忆做一次复盘）。
 *
 * 2：会话记录加 `im` 标记，并丢弃 v1 留下的会话记录。v1 采集所有会话
 * （只排除 subagent），把同一个 DSH 里的开发会话也收了进去，分析出来的
 * 「记忆」里混着插件调试内容。升级到 2 时把这些没有 `im` 标记的旧记录整条
 * 丢掉：宁可让几段还没分析的 QQ 对话不再补跑，也不继续拿它们生成记忆。
 */
export const STORE_VERSION = 3

/** 解析数据目录：配置 > DSH_HOME > ~/.dsh。 */
export function resolveDataDir(config = {}, env = process.env, homedir = os.homedir()) {
  const configured = typeof config?.dataDir === 'string' ? config.dataDir.trim() : ''
  if (configured) return path.resolve(configured)
  const home = (env?.DSH_HOME && String(env.DSH_HOME).trim()) || path.join(homedir, '.dsh')
  return path.join(home, 'companion-mode')
}

/** 空 store 的默认值。 */
export function defaultStore() {
  return {
    version: STORE_VERSION,
    ui: {
      activeCardId: null,
      // 设置页上次选中的数据桶用户（只是界面偏好，不影响提示词）。
      lastUserKey: '',
      // 「默认」桶没有卡片对象，七档文案单独存在这里；卡片自己的文案在 cards[].tiers。
      defaultTiers: null,
      // 内置模板的档位文案覆盖（可「恢复默认」回到模板自带的七档文案）。
      templateTiers: {},
      // 初始状态与每日情绪分布：默认桶没有卡片对象，单独存在这里。
      defaultInitialAffection: null,
      defaultEmotionWeights: null,
      // 内置模板的初始状态覆盖（可「恢复默认」回到模板自带 / 全局默认值）。
      templateProfiles: {},
      analysis: { enabled: true, model: null, scope: CAPTURE_SCOPE_DEFAULT },
      reply: { silenceEnabled: SILENCE_DEFAULT_ENABLED },
      // 全工具模式：默认关闭，保持聊天向工具集；开启后仅隐藏的工程向工具重新可见。
      tools: { full: false },
      // 表情包：默认关闭；开启后从用户填的本地文件夹读图片，不做任何联网获取。
      sticker: { enabled: STICKER_DEFAULT_ENABLED, dir: '' },
      voice: {
        enabled: false,
        mode: 'default',
        script: 'mimo-2.5tts',
        voiceName: '',
        toneDefault: DEFAULT_TONE_ID,
        endpointOverrides: {},
        // 自定义厂商可以有多家；每家一份 JSON 模板 + 可选音色（key 在凭据中心）。
        vendors: [],
      },
    },
    cards: [],
    states: {},
    memories: {},
    logs: {},
    // 记忆复盘进度与最近一次结果，按数据桶（用户::卡片）分开。
    reviews: {},
    sessions: {},
    audioRefs: {},
    meta: {
      createdAt: 0,
      updatedAt: 0,
      // store.json 快照里已经包含的会话日志序号；日志回放时跳过 <= 该值的条目。
      sessionJournalSeq: 0,
      userIsolation: { assignedTo: '', assignedAt: 0, at: 0 },
    },
  }
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 自定义厂商列表。
 *
 * 0.3.0 及以前只有一个 `voice.custom` 槽（端点 + 一堆字段映射）。升级时把它翻译成
 * 一份等价的 JSON 模板，id 固定为 `v_legacy`（key 也能继续从旧的 `TTS_CUSTOM_API_KEY`
 * 读），用户不用重填。列表为空且没有旧配置时保持为空。
 */
function normalizeVendors(raw, legacyCustom) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  const used = new Set()
  for (const entry of list) {
    if (out.length >= VENDORS_MAX) break
    const value = asObject(entry)
    let id = asString(value.id).trim().toLowerCase()
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(id) || used.has(id)) {
      let n = 1
      while (used.has(`v${n}`)) n += 1
      id = `v${n}`
    }
    used.add(id)
    out.push({
      id,
      // `json` 是 0.4.x 及以前唯一的自定义厂商形态；缺失时按 JSON 兼容。
      kind: value.kind === 'script' ? 'script' : 'json',
      name: asString(value.name).replace(/[\r\n]+/g, ' ').trim().slice(0, 40),
      json: asString(value.json).slice(0, VENDOR_JSON_MAX),
      voiceName: asString(value.voiceName).slice(0, 120),
      script: normalizeScriptSettings(value.script, {
        interpreter: '',
        timeoutMs: SCRIPT_TIMEOUT_DEFAULT_MS,
        code: '',
      }),
      createdAt: asInt(value.createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
      updatedAt: asInt(value.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    })
  }
  if (out.length === 0) {
    const legacy = asObject(legacyCustom)
    if (asString(legacy.endpoint).trim()) {
      out.push({
        id: 'v_legacy',
        kind: 'json',
        name: '',
        json: legacyVendorTemplate(legacy),
        voiceName: '',
        script: normalizeScriptSettings(undefined, {
          interpreter: '',
          timeoutMs: SCRIPT_TIMEOUT_DEFAULT_MS,
          code: '',
        }),
        createdAt: 0,
        updatedAt: 0,
      })
    }
  }
  return out
}

/** 旧脚本名 / 已删除的厂商 → 一个当前可用的脚本（避免升级后卡在「未知脚本」）。 */
function normalizeScript(rawScript, vendors) {
  const wanted = asString(rawScript).trim()
  if (wanted && findScript(wanted)) return wanted
  if (wanted && isVendorScriptId(wanted) && vendors.some((vendor) => vendorScriptId(vendor.id) === wanted)) {
    return wanted
  }
  // 0.3.0 的单槽 `custom`：迁移后指向由旧配置生成的那一家。
  if (wanted === 'custom') {
    const legacy = vendors.find((vendor) => vendor.id === 'v_legacy') ?? vendors[0]
    if (legacy) return vendorScriptId(legacy.id)
  }
  return 'mimo-2.5tts'
}

/** 模式必须和脚本匹配（克隆专用脚本 + 默认模式会永远合成失败）。 */
function normalizeMode(rawMode, script) {
  const wanted = rawMode === 'clone' ? 'clone' : 'default'
  const entry = findScript(script)
  if (!entry) return isVendorScriptId(script) ? 'default' : wanted
  if (entry.modes.includes(wanted)) return wanted
  return entry.modes.includes('default') ? 'default' : 'clone'
}

function normalizeVoice(raw) {
  const voice = asObject(raw)
  const overridesRaw = asObject(voice.endpointOverrides)
  const overrides = {}
  for (const [key, value] of Object.entries(overridesRaw)) {
    if (typeof value === 'string' && value.trim()) overrides[key] = value.trim()
  }
  const vendors = normalizeVendors(voice.vendors, voice.custom)
  const script = normalizeScript(voice.script, vendors)
  return {
    enabled: voice.enabled === true,
    mode: normalizeMode(voice.mode, script),
    script,
    voiceName: asString(voice.voiceName),
    toneDefault: isToneId(voice.toneDefault) ? String(voice.toneDefault) : DEFAULT_TONE_ID,
    endpointOverrides: overrides,
    vendors,
  }
}

function normalizeCard(raw) {
  const card = asObject(raw)
  return {
    id: asString(card.id),
    name: asString(card.name),
    body: asString(card.body),
    // 档位文案属于「人设」而不是「某个用户的状态」：所有用户共享同一份。
    tiers: normalizeTiers(card.tiers),
    // 这张卡首次出现时的初始好感与每日情绪分布（null = 沿用全局默认）。
    initialAffection: normalizeInitialAffection(card.initialAffection),
    emotionWeights: normalizeEmotionWeights(card.emotionWeights),
    createdAt: asInt(card.createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
    updatedAt: asInt(card.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
  }
}

function normalizeSticker(raw) {
  const sticker = asObject(raw)
  return {
    enabled: sticker.enabled === true,
    dir: asString(sticker.dir).trim(),
  }
}

function normalizeTiers(raw) {
  const tiers = asObject(raw)
  const out = {}
  for (const key of AFFECTION_TIER_KEYS) {
    if (typeof tiers[key] === 'string' && tiers[key].trim()) out[key] = tiers[key]
  }
  // 允许只有部分档位：老版本存过 5 档，新版缺的 4/5 由 defaults 补齐。
  return Object.keys(out).length > 0 ? out : null
}

function normalizeState(raw) {
  const state = asObject(raw)
  return {
    affection: asInt(state.affection, AFFECTION_INITIAL, -1, 5),
    broken: state.broken === true,
    emotion: asInt(state.emotion, 2, 0, 3),
    dayKey: asString(state.dayKey),
    tiers: normalizeTiers(state.tiers),
    updatedAt: asInt(state.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    lastAnalysisAt: asInt(state.lastAnalysisAt, 0, 0, Number.MAX_SAFE_INTEGER),
    lastAnalysisReason: asString(state.lastAnalysisReason),
  }
}

function normalizeMemory(entry, cardId) {
  const mem = asObject(entry)
  return {
    id: asString(mem.id),
    card: asString(mem.card) || cardId,
    content: asString(mem.content),
    createdAt: asInt(mem.createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
    // 复盘合并出来的条目记一下来源条数（普通记忆为 0）。
    mergedFrom: asInt(mem.mergedFrom, 0, 0, 10000),
  }
}

function normalizeLog(entry) {
  const log = asObject(entry)
  const before = asObject(log.before)
  const after = asObject(log.after)
  return {
    at: asInt(log.at, 0, 0, Number.MAX_SAFE_INTEGER),
    cardId: asString(log.cardId),
    reason: asString(log.reason),
    before: {
      affection: asInt(before.affection, 0, -1, 5),
      emotion: asInt(before.emotion, 2, 0, 3),
      broken: before.broken === true,
    },
    after: {
      affection: asInt(after.affection, 0, -1, 5),
      emotion: asInt(after.emotion, 2, 0, 3),
      broken: after.broken === true,
    },
    memoryAdded: asInt(log.memoryAdded, 0, 0, Number.MAX_SAFE_INTEGER),
    ok: log.ok !== false,
    relationship: ['none', 'confessed', 'passionate'].includes(log.relationship) ? log.relationship : 'none',
  }
}

function normalizeUserIsolation(raw) {
  const value = asObject(raw)
  return {
    assignedTo: asString(value.assignedTo).trim().slice(0, 300),
    assignedAt: asInt(value.assignedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    at: asInt(value.at, 0, 0, Number.MAX_SAFE_INTEGER),
  }
}

function normalizeAudioRefs(raw) {
  const audioRefs = {}
  for (const [vendor, value] of Object.entries(asObject(raw))) {
    const ref = asObject(value)
    if (!vendor || typeof ref.data !== 'string' || !ref.data) continue
    audioRefs[vendor] = {
      name: asString(ref.name) || `${vendor}.wav`,
      mime: asString(ref.mime) || 'audio/wav',
      data: ref.data,
      bytes: asInt(ref.bytes, 0, 0, Number.MAX_SAFE_INTEGER),
      updatedAt: asInt(ref.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    }
  }
  return audioRefs
}

/** 把任意来源的数据规整为合法 store。 */
export function normalizeStore(raw) {
  const base = defaultStore()
  const source = asObject(raw)
  // 没有 version 字段的是 v1 之前的数据。版本 3 只新增字段（不改表结构）；
  // 真正的「丢数据」迁移只发生在 v1/v2 → v2 的会话记录上（见下面 sessions 段）。
  const legacyStore = Number(source.version ?? 1) < STORE_VERSION
  const ui = asObject(source.ui)
  const cards = Array.isArray(source.cards) ? source.cards.slice(0, CARDS_MAX).map(normalizeCard).filter((c) => c.id) : []
  const cardIds = new Set(cards.map((c) => c.id))

  const states = {}
  for (const [cardId, value] of Object.entries(asObject(source.states))) {
    if (!cardId) continue
    states[cardId] = normalizeState(value)
  }

  // 0.3.x 的档位文案存在 states[<卡片>].tiers 里。0.4.0 起它属于人设卡（全局共享），
  // 升级时把这些存量搬到 card.tiers / ui.defaultTiers，避免「每用户一份」的回归。
  const defaultTiers = normalizeTiers(ui.defaultTiers) ?? states[DEFAULT_CARD_ID]?.tiers ?? null
  const templateTiers = {}
  for (const [cardId, value] of Object.entries(asObject(ui.templateTiers))) {
    if (!isTemplateId(cardId)) continue
    const tiers = normalizeTiers(value)
    if (tiers) {
      templateTiers[cardId] = Object.fromEntries(
        Object.entries(tiers).map(([key, text]) => [key, text.trim()]),
      )
    }
  }
  const defaultInitialAffection = normalizeInitialAffection(ui.defaultInitialAffection)
  const defaultEmotionWeights = normalizeEmotionWeights(ui.defaultEmotionWeights)
  const templateProfiles = {}
  for (const [cardId, value] of Object.entries(asObject(ui.templateProfiles))) {
    if (!isTemplateId(cardId)) continue
    const raw = asObject(value)
    const profile = {}
    const initialAffection = normalizeInitialAffection(raw.initialAffection)
    if (initialAffection !== null) profile.initialAffection = initialAffection
    const emotionWeights = normalizeEmotionWeights(raw.emotionWeights)
    if (emotionWeights) profile.emotionWeights = emotionWeights
    if (Object.keys(profile).length > 0) templateProfiles[cardId] = profile
  }
  for (const card of cards) {
    if (card.tiers) continue
    const legacy = states[card.id]?.tiers
    if (legacy) {
      card.tiers = legacy
      continue
    }
    // 0.4.0 开发期可能已经把文案写进了某个用户桶（`user::card`）：取第一份非空。
    for (const [bucketKeyValue, value] of Object.entries(states)) {
      if (value?.tiers && parseBucketKey(bucketKeyValue).cardId === card.id) {
        card.tiers = value.tiers
        break
      }
    }
  }
  // 迁移完就清掉状态里的副本：否则「恢复默认档位文案」把 card.tiers 置 null 后，
  // 同一次写入里的 normalizeStore 又会用 states[].tiers 把它顶回来（按钮点了没反应）。
  for (const state of Object.values(states)) {
    if (state && state.tiers !== null) state.tiers = null
  }

  const memories = {}
  for (const [cardId, list] of Object.entries(asObject(source.memories))) {
    if (!cardId || !Array.isArray(list)) continue
    memories[cardId] = list.map((entry) => normalizeMemory(entry, cardId)).filter((m) => m.id && m.content)
  }

  const logs = {}
  for (const [cardId, list] of Object.entries(asObject(source.logs))) {
    if (!cardId || !Array.isArray(list)) continue
    logs[cardId] = list.map(normalizeLog)
  }

  const reviews = {}
  for (const [bucketId, value] of Object.entries(asObject(source.reviews))) {
    if (!bucketId) continue
    reviews[bucketId] = normalizeReviewState(value)
  }
  // 升级兼容：存量记忆已经攒够阈值的桶，补一条「待复盘」进度，
  // 让第一次复盘失败（写入了退避状态）之后仍然会再次到期。
  for (const [bucketId, list] of Object.entries(memories)) {
    if (reviews[bucketId]) continue
    if (list.length >= MEMORY_REVIEW_EVERY) {
      reviews[bucketId] = normalizeReviewState({ sinceReview: list.length })
    }
  }

  const sessions = {}
  for (const [sessionId, value] of Object.entries(asObject(source.sessions))) {
    if (!sessionId) continue
    const session = normalizeSessionRecord({ ...asObject(value), sessionId })
    // v1 → v2 迁移：v1 没有 `im` 标记，无法判断某条记录是不是开发会话，
    // 一律丢弃（连同它的 transcript / 游标），避免继续拿开发对话生成记忆。
    if (legacyStore && !session.im) continue
    sessions[sessionId] = session
  }

  const audioRefs = normalizeAudioRefs(source.audioRefs)

  const active = asString(ui.activeCardId)
  const analysis = asObject(ui.analysis)
  const reply = asObject(ui.reply)
  const model = asObject(analysis.model)
  const normalizedModel =
    typeof model.provider === 'string' && model.provider && typeof model.model === 'string' && model.model
      ? { provider: model.provider, model: model.model }
      : null

  base.ui = {
    activeCardId: cardIds.has(active) || isTemplateId(active) ? active : null,
    lastUserKey: asString(ui.lastUserKey).trim().slice(0, 300),
    defaultTiers,
    templateTiers,
    defaultInitialAffection,
    defaultEmotionWeights,
    templateProfiles,
    analysis: {
      enabled: analysis.enabled !== false,
      model: normalizedModel,
      scope: CAPTURE_SCOPES.includes(analysis.scope) ? analysis.scope : CAPTURE_SCOPE_DEFAULT,
    },
    // 老 store.json 没有这个字段：按「推荐勾选」补成 true。
    reply: {
      silenceEnabled:
        typeof reply.silenceEnabled === 'boolean' ? reply.silenceEnabled : SILENCE_DEFAULT_ENABLED,
    },
    tools: { full: asObject(ui.tools).full === true },
    sticker: normalizeSticker(ui.sticker),
    voice: normalizeVoice(ui.voice),
  }
  base.cards = cards
  base.states = states
  base.memories = memories
  base.logs = logs
  base.reviews = reviews
  base.sessions = sessions
  base.audioRefs = audioRefs
  base.meta = {
    createdAt: asInt(asObject(source.meta).createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
    updatedAt: asInt(asObject(source.meta).updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    sessionJournalSeq: asInt(asObject(source.meta).sessionJournalSeq, 0, 0, Number.MAX_SAFE_INTEGER),
    userIsolation: normalizeUserIsolation(asObject(source.meta).userIsolation),
  }
  base.version = STORE_VERSION
  return base
}

/**
 * 创建一个 store 句柄。
 * @param {object} options
 * @param {string} options.dir 数据目录
 * @param {() => number} [options.now] 可注入时钟（测试用）
 */
export function createStore({
  dir,
  now = Date.now,
  logger = undefined,
  journalMaxBytes = SESSION_JOURNAL_MAX_BYTES,
} = {}) {
  if (!dir) throw new Error('createStore requires a directory')
  const file = path.join(dir, STORE_FILE)
  const journalFile = path.join(dir, SESSION_JOURNAL_FILE)
  const audioFile = path.join(dir, AUDIO_REFS_FILE)
  const journalLimit = Number.isFinite(Number(journalMaxBytes))
    ? Math.max(1, Math.trunc(Number(journalMaxBytes)))
    : SESSION_JOURNAL_MAX_BYTES
  let cache = null
  let cacheStamp = ''
  let chain = Promise.resolve()
  let journalOffset = 0
  let journalSeq = 0
  let audioStamp = ''
  let audioNeedsSync = false
  let baseHasInlineAudio = false
  // 磁盘上是旧版本：内存里已经按新版本规整过（v1 → v2 会丢会话记录），
  // 但文件要等下一次写入才会变干净。`needsPersist()` 让调用方启动时补写一次。
  let pendingMigration = false

  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  const ensureDir = () => {
    fs.mkdirSync(dir, { recursive: true })
  }

  const stampOf = (stat) => `${stat.mtimeMs}:${stat.size}`

  const safeStat = (target) => {
    try {
      return fs.statSync(target)
    } catch {
      return undefined
    }
  }

  const loadBase = () => {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      // 只有 store.json 尚未落盘时才会走到这里。记住「missing」避免每次 read()
      // 都把内存中刚追加的会话日志丢掉再回放一遍。
      if (cache !== null && cacheStamp === 'missing') return
      cache = defaultStore()
      cache.meta.createdAt = now()
      cacheStamp = 'missing'
      pendingMigration = false
      journalOffset = 0
      journalSeq = 0
      audioStamp = ''
      baseHasInlineAudio = false
      return
    }
    const stamp = stampOf(stat)
    if (cache !== null && stamp === cacheStamp) return
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      log('warn', `读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`)
      if (cache !== null) return
      cache = defaultStore()
      cacheStamp = 'missing'
      pendingMigration = false
      journalOffset = 0
      journalSeq = 0
      audioStamp = ''
      baseHasInlineAudio = false
      return
    }
    try {
      const raw = JSON.parse(text)
      pendingMigration = Number(raw?.version ?? 1) < STORE_VERSION
      baseHasInlineAudio = Object.keys(normalizeAudioRefs(raw.audioRefs)).length > 0
      cache = normalizeStore(raw)
      journalOffset = 0
      journalSeq = Math.max(0, Math.trunc(Number(cache.meta?.sessionJournalSeq) || 0))
      // store.json 里可能仍然带着旧版内联 audioRefs；先标记为需要重新读取，
      // 让独立 audio-refs.json（如果存在）覆盖它。
      audioStamp = ''
    } catch (error) {
      const backup = `${file}.corrupt-${now()}.json`
      try {
        fs.renameSync(file, backup)
        log('warn', `store.json 解析失败，已备份到 ${backup}`)
      } catch {}
      cache = defaultStore()
      cache.meta.createdAt = now()
      cacheStamp = 'missing'
      pendingMigration = false
      journalOffset = 0
      journalSeq = 0
      audioStamp = ''
      baseHasInlineAudio = false
      return
    }
    cacheStamp = stamp
  }

  /**
   * 读取独立参考音频文件。旧数据没有该文件时，cache.audioRefs 沿用 store.json
   * 里内联的旧字段；下一次完整写入会把它迁到 audio-refs.json。
   */
  const loadAudioFile = () => {
    const stat = safeStat(audioFile)
    if (!stat) {
      audioStamp = 'missing'
      return
    }
    const stamp = stampOf(stat)
    if (audioStamp === stamp) return
    let text
    try {
      text = fs.readFileSync(audioFile, 'utf8')
    } catch (error) {
      log('warn', `读取参考音频文件失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    try {
      cache.audioRefs = normalizeAudioRefs(JSON.parse(text))
      audioStamp = stamp
      audioNeedsSync = false
    } catch {
      const backup = `${audioFile}.corrupt-${now()}.json`
      try {
        fs.renameSync(audioFile, backup)
        log('warn', `audio-refs.json 解析失败，已备份到 ${backup}`)
      } catch {}
      audioStamp = 'missing'
      // 文件损坏但内存里还可能有旧版 store.json 里的参考音频，下一次写入时重写。
      audioNeedsSync = Boolean(cache.audioRefs && Object.keys(cache.audioRefs).length > 0)
    }
  }

  /** 原子写独立参考音频文件。 */
  const writeAudioFile = (audioRefs) => {
    ensureDir()
    const normalized = normalizeAudioRefs(audioRefs)
    const tmp = `${audioFile}.tmp-${process.pid}-${Math.floor(Math.random() * 1e6).toString(36)}`
    fs.writeFileSync(tmp, JSON.stringify(normalized), 'utf8')
    fs.renameSync(tmp, audioFile)
    audioStamp = stampOf(fs.statSync(audioFile))
    audioNeedsSync = false
    return normalized
  }

  /**
   * 从上次消费的位置继续读会话日志。
   *
   * 只消费完整的行；如果写进程刚好追加到一半，剩余字节留到下一次读取。
   * 返回 'reload' 表示日志被截断/替换，需要以 store.json 为基准重新加载。
   */
  const readJournalIntoCache = () => {
    let stat
    try {
      stat = fs.statSync(journalFile)
    } catch {
      if (journalOffset > 0) {
        cacheStamp = ''
        journalOffset = 0
        journalSeq = 0
        return 'reload'
      }
      return 'ok'
    }
    if (stat.size < journalOffset) {
      cacheStamp = ''
      journalOffset = 0
      journalSeq = 0
      return 'reload'
    }
    if (stat.size === journalOffset) return 'ok'

    const length = stat.size - journalOffset
    const buffer = Buffer.allocUnsafe(length)
    let fd
    let read = 0
    try {
      fd = fs.openSync(journalFile, 'r')
      while (read < length) {
        const piece = fs.readSync(fd, buffer, read, length - read, journalOffset + read)
        if (piece <= 0) break
        read += piece
      }
    } catch (error) {
      log('warn', `读取会话日志失败：${error instanceof Error ? error.message : String(error)}`)
      return 'ok'
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
    if (read <= 0) return 'ok'

    const data = buffer.subarray(0, read)
    const lastNewline = data.lastIndexOf(0x0a)
    if (lastNewline < 0) return 'ok'
    const complete = data.subarray(0, lastNewline + 1)
    const lines = complete.toString('utf8').split('\n')
    lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        log('warn', '会话日志里有一行无法解析，已跳过')
        continue
      }
      const seq = Number(entry?.n)
      if (!Number.isFinite(seq) || seq <= journalSeq) continue
      try {
        const sessionId = String(entry.sessionId ?? '')
        if (sessionId) {
          cache.sessions[sessionId] = applySessionEvent(cache.sessions[sessionId], entry)
          if (Array.isArray(entry.evict)) {
            for (const evictId of entry.evict) delete cache.sessions[String(evictId)]
          }
          const savedAt = Number(entry.savedAt)
          if (Number.isFinite(savedAt) && savedAt > 0) {
            cache.meta.updatedAt = Math.max(cache.meta.updatedAt ?? 0, savedAt)
            if (!cache.meta.createdAt) cache.meta.createdAt = savedAt
          }
        }
      } catch (error) {
        log('warn', `回放会话日志失败：${error instanceof Error ? error.message : String(error)}`)
      }
      // 即使这一行因脏数据无法应用，也要推进序号，避免下一条追加复用同一个 n。
      journalSeq = seq
    }
    journalOffset += complete.length
    return 'ok'
  }

  const loadFromDisk = () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      loadBase()
      if (readJournalIntoCache() !== 'reload') {
        loadAudioFile()
        return cache
      }
      cache = null
      cacheStamp = ''
      journalOffset = 0
      journalSeq = 0
    }
    // 极端情况下（日志文件被连续替换）至少返回一份可用的快照，不让一次 read 卡死。
    loadBase()
    readJournalIntoCache()
    loadAudioFile()
    return cache
  }

  const writeNow = (value, { audioChanged = false } = {}) => {
    ensureDir()
    const audioStat = safeStat(audioFile)
    const hasAudio = Object.keys(value.audioRefs ?? {}).length > 0
    let includeAudio = false
    // 参考音频独立写：只有音频变化、旧数据迁移、或文件损坏需要修复时才动它。
    // 普通设置/分析写入不再序列化最多十几 MB 的 base64。
    if (audioChanged || audioNeedsSync || (!audioStat && hasAudio)) {
      try {
        writeAudioFile(value.audioRefs)
      } catch (error) {
        // 显式修改音频失败时必须让调用方知道；旧数据迁移失败则暂时把音频留在
        // store.json 里，保证数据不丢。
        if (audioChanged) throw error
        includeAudio = true
        log('warn', `参考音频迁移失败，暂时保留在 store.json：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const core = { ...value }
    if (!includeAudio) delete core.audioRefs
    const tmp = `${file}.tmp-${process.pid}-${Math.floor(Math.random() * 1e6).toString(36)}`
    const text = JSON.stringify(core, null, 2)
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
    const stat = fs.statSync(file)
    cacheStamp = stampOf(stat)
    cache = value
    pendingMigration = false
    baseHasInlineAudio = includeAudio
    // store.json 已经是包含会话日志的最新快照（meta.sessionJournalSeq 对齐），
    // 此时清空日志才是安全的。若在两步之间崩溃，回放时会按序号跳过旧条目。
    try {
      fs.writeFileSync(journalFile, '', 'utf8')
      journalOffset = 0
    } catch (error) {
      const journalStat = safeStat(journalFile)
      journalOffset = journalStat?.size ?? 0
      log('warn', `清空会话日志失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 同步读取（返回内部只读视图，调用方不得就地修改）。 */
  const read = () => loadFromDisk()

  /** 给 mutator 的 audioRefs 套一层变更追踪，支持任意深度的就地修改。 */
  const trackAudioChanges = (snapshot) => {
    let touched = false
    const wrap = (target) => {
      if (!target || typeof target !== 'object') return target
      const proxy = new Proxy(target, {
        set(object, key, value) {
          touched = true
          object[key] = wrap(value)
          return true
        },
        deleteProperty(object, key) {
          touched = true
          delete object[key]
          return true
        },
      })
      for (const key of Object.keys(target)) target[key] = wrap(target[key])
      return proxy
    }
    const original = snapshot.audioRefs
    if (original && typeof original === 'object' && !Array.isArray(original)) {
      snapshot.audioRefs = wrap(original)
    }
    return { proxy: snapshot.audioRefs, touched: () => touched }
  }

  /** 串行化的读-改-写。mutator 收到的是一份深拷贝，返回新值。 */
  const mutate = (mutator) => {
    const run = () => {
      const current = clone(loadFromDisk())
      const tracked = trackAudioChanges(current)
      const next = mutator(current) ?? current
      const audioChanged =
        tracked.touched() || current.audioRefs !== tracked.proxy || next.audioRefs !== tracked.proxy
      next.meta = { ...(next.meta ?? {}), updatedAt: now(), sessionJournalSeq: journalSeq }
      if (!next.meta.createdAt) next.meta.createdAt = now()
      const normalized = normalizeStore(next)
      writeNow(normalized, { audioChanged })
      return clone(normalized)
    }
    const task = chain.then(run, run)
    chain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  /**
   * 追加一条会话事件，只写会话日志，不重写整个 store.json。
   *
   * @param {object} event
   * @param {string} event.sessionId
   * @param {'user'|'assistant'} event.role
   * @param {string} event.text
   * @param {number} event.timestamp
   * @param {number} event.seq 会话内事件序号
   * @param {string} event.cardId
   * @param {string} event.userKey
   * @param {string} event.preset
   * @param {{maxSessions?: number, useCached?: boolean}} [options]
   *   `useCached` 供调用方在刚刚 `read()` 后、同一同步片段内继续追加时避免重复 stat。
   */
  const appendSessionEvent = (event, { maxSessions = Infinity, useCached = false } = {}) => {
    if (!useCached || cache === null) loadFromDisk()
    const sessionId = String(event?.sessionId ?? '')
    if (!sessionId) throw new Error('appendSessionEvent requires a sessionId')
    const role = event?.role === 'assistant' ? 'assistant' : 'user'
    const text = String(event?.text ?? '')
    const timestamp = Number(event?.timestamp) > 0 ? Number(event.timestamp) : 0
    const seq = Number(event?.seq) > 0 ? Number(event.seq) : 0
    const cardId = String(event?.cardId ?? '')
    const userKey = String(event?.userKey ?? '')
    const preset = String(event?.preset ?? '')
    const record = applySessionEvent(cache.sessions[sessionId], {
      sessionId,
      role,
      text,
      timestamp,
      seq,
      cardId,
      userKey,
      preset,
    })
    const limit = Number.isFinite(Number(maxSessions)) ? Math.max(0, Math.trunc(Number(maxSessions))) : Infinity
    const evict = []
    // 先在候选集合上算出淘汰名单，日志成功落盘后再提交到内存；这样写盘失败
    // 不会留下「内存里已经记了、磁盘上却没有」的假状态。
    const candidate = { ...cache.sessions, [sessionId]: record }
    const ids = Object.keys(candidate)
    if (ids.length > limit) {
      const sorted = ids.map((id) => [id, candidate[id].updatedAt ?? 0]).sort((a, b) => a[1] - b[1])
      for (const [evictId] of sorted.slice(0, ids.length - limit)) evict.push(evictId)
    }

    const savedAt = now()
    const nextSeq = journalSeq + 1
    const entry = {
      v: 1,
      n: nextSeq,
      savedAt,
      sessionId,
      role,
      text: truncateTail(text, ANALYZE_INPUT_MAX_CHARS),
      timestamp,
      seq,
      cardId,
      userKey,
      preset,
      evict,
    }
    const line = `${JSON.stringify(entry)}\n`
    ensureDir()
    const journalStat = safeStat(journalFile)
    let prefix = ''
    // 如果上次进程在写一行的中途崩溃，先清掉不完整的尾巴，避免下一次追加
    // 与它拼成一条坏记录。
    if (journalStat && journalStat.size > journalOffset) {
      try {
        fs.truncateSync(journalFile, journalOffset)
      } catch (error) {
        prefix = '\n'
        log('warn', `修复会话日志尾部失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    fs.appendFileSync(journalFile, `${prefix}${line}`, 'utf8')
    const partialBytes = prefix && journalStat ? Math.max(0, journalStat.size - journalOffset) : 0
    journalOffset += partialBytes + Buffer.byteLength(`${prefix}${line}`, 'utf8')
    journalSeq = nextSeq
    if (!cache.meta.createdAt) cache.meta.createdAt = savedAt
    cache.meta.updatedAt = savedAt
    cache.sessions[sessionId] = record
    for (const evictId of evict) delete cache.sessions[evictId]

    if (journalLimit > 0) {
      const stat = safeStat(journalFile)
      if (stat && stat.size >= journalLimit) {
        try {
          const compacted = normalizeStore({
            ...cache,
            meta: { ...cache.meta, updatedAt: savedAt, sessionJournalSeq: journalSeq },
          })
          writeNow(compacted)
        } catch (error) {
          // 日志已经安全落盘，压缩失败只是暂时多占一点磁盘，下一次写入会再试。
          log('warn', `压缩会话日志失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return { record: cache.sessions[sessionId], evicted: evict }
  }

  /**
   * 单独更新参考音频。上传/清除参考音频不应顺带重写会话、状态等其他数据。
   */
  const writeAudioRefs = (audioRefs) => {
    loadFromDisk()
    const normalized = writeAudioFile(audioRefs)
    cache.audioRefs = normalized
    if (!cache.meta.createdAt) cache.meta.createdAt = now()
    cache.meta.updatedAt = now()
    // 旧版 store.json 里可能还内联着同一份 base64。上传/清除音频本身只写独立
    // 文件就够了，但如果完整快照里还有旧的音频副本，顺手清掉，避免「清空了但
    // store.json 里还留着」以及后续继续加载大字段。
    if (baseHasInlineAudio) {
      try {
        const compacted = normalizeStore({
          ...cache,
          meta: { ...cache.meta, sessionJournalSeq: journalSeq },
        })
        writeNow(compacted)
      } catch (error) {
        log('warn', `清理 store.json 内联参考音频失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return normalized
  }

  return {
    dir,
    file,
    journalFile,
    audioFile,
    read,
    mutate,
    appendSessionEvent,
    writeAudioRefs,
    /** 磁盘上还是旧版本，需要写回一次让迁移真正落到文件。 */
    needsPersist() {
      loadFromDisk()
      const audioStat = safeStat(audioFile)
      return (
        pendingMigration ||
        baseHasInlineAudio ||
        (!audioStat && Object.keys(cache.audioRefs ?? {}).length > 0)
      )
    },
    /** 供测试：强制丢弃缓存。 */
    invalidate() {
      cacheStamp = ''
      cache = null
      journalOffset = 0
      journalSeq = 0
      pendingMigration = false
      audioStamp = ''
      audioNeedsSync = false
    },
  }
}

/** 组装后的存储快照（供提示词组装与设置页使用）。 */
export function snapshot(store) {
  return store.read()
}
