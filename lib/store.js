/**
 * 持久化：单个 JSON 文件 + 原子写。
 *
 * 设计取舍：
 * - 宿主侧插件与预设侧插件是两个 Cordis 插件实例（不同作用域），需要读写同一份
 *   状态；因此不依赖进程内服务，而是共用一个文件，读取时按 mtime/size 判断是否
 *   重新加载，写入走「读最新 → 改 → 临时文件 → rename」的原子路径。
 * - 无第三方依赖：不引入 zod / storage-domain，避免宿主裁剪或依赖解析问题。
 * - 损坏容错：JSON 解析失败时把旧文件改名为 `.corrupt-<时间戳>.json` 再从默认值
 *   重建，绝不静默丢数据后覆盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  AFFECTION_TIER_KEYS,
  CARDS_MAX,
  CAPTURE_SCOPE_DEFAULT,
  CAPTURE_SCOPES,
  DEFAULT_CARD_ID,
  MEMORY_REVIEW_EVERY,
  SILENCE_DEFAULT_ENABLED,
  STICKER_DEFAULT_ENABLED,
} from './defaults.js'
import { parseBucketKey } from './buckets.js'
import { normalizeReviewState } from './memory-review.js'
import { DEFAULT_TONE_ID, isToneId } from './tones.js'
import { findScript, isVendorScriptId, vendorScriptId } from './tts.js'
import { clone } from './util.js'
import { legacyVendorTemplate, VENDOR_JSON_MAX, VENDORS_MAX } from './vendor.js'
import { normalizeScriptSettings, SCRIPT_TIMEOUT_DEFAULT_MS } from './script-vendor.js'

export const STORE_FILE = 'store.json'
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
      analysis: { enabled: true, model: null, scope: CAPTURE_SCOPE_DEFAULT },
      reply: { silenceEnabled: SILENCE_DEFAULT_ENABLED },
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
    meta: { createdAt: 0, updatedAt: 0, userIsolation: { assignedTo: '', assignedAt: 0, at: 0 } },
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
    affection: asInt(state.affection, 0, -1, 5),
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

function normalizeSession(raw) {
  const session = asObject(raw)
  const lastMessageAt = asInt(session.lastMessageAt, 0, 0, Number.MAX_SAFE_INTEGER)
  const transcript = asString(session.transcript)
  // 旧版数据没有窗口锚点：还有没分析过的内容就按最后一条消息补齐（早已空闲的会话
  // 会立刻到期，与升级前的补跑一致）；缓冲区是空的（旧版已经分析过）就等
  // 下一条用户消息重新开窗，避免升级后马上又分析一轮。
  const hasWindow = Object.prototype.hasOwnProperty.call(session, 'windowStartedAt')
  const windowStartedAt = hasWindow
    ? asInt(session.windowStartedAt, 0, 0, Number.MAX_SAFE_INTEGER)
    : transcript.trim()
      ? lastMessageAt
      : 0
  return {
    sessionId: asString(session.sessionId),
    cardId: asString(session.cardId) || DEFAULT_CARD_ID,
    // 多用户隔离：这条会话属于哪个 QQ 对端（`local` = 本机/未识别）。
    userKey: asString(session.userKey).trim().slice(0, 300),
    // 只有 IM 入站会话会被采集（v2 起）；`preset` 记下来便于排查。
    im: session.im === true,
    preset: asString(session.preset),
    lastMessageAt,
    cursor: asInt(session.cursor, 0, 0, Number.MAX_SAFE_INTEGER),
    pendingSeq: asInt(session.pendingSeq, 0, 0, Number.MAX_SAFE_INTEGER),
    transcript,
    updatedAt: asInt(session.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    awaitingReply: session.awaitingReply === true,
    userCount: asInt(session.userCount, 0, 0, Number.MAX_SAFE_INTEGER),
    assistantCount: asInt(session.assistantCount, 0, 0, Number.MAX_SAFE_INTEGER),
    windowStartedAt,
    nextAttemptAt: asInt(session.nextAttemptAt, 0, 0, Number.MAX_SAFE_INTEGER),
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
    const session = normalizeSession({ ...asObject(value), sessionId })
    // v1 → v2 迁移：v1 没有 `im` 标记，无法判断某条记录是不是开发会话，
    // 一律丢弃（连同它的 transcript / 游标），避免继续拿开发对话生成记忆。
    if (legacyStore && !session.im) continue
    sessions[sessionId] = session
  }

  const audioRefs = {}
  for (const [vendor, value] of Object.entries(asObject(source.audioRefs))) {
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

  const active = asString(ui.activeCardId)
  const analysis = asObject(ui.analysis)
  const reply = asObject(ui.reply)
  const model = asObject(analysis.model)
  const normalizedModel =
    typeof model.provider === 'string' && model.provider && typeof model.model === 'string' && model.model
      ? { provider: model.provider, model: model.model }
      : null

  base.ui = {
    activeCardId: cardIds.has(active) ? active : null,
    lastUserKey: asString(ui.lastUserKey).trim().slice(0, 300),
    defaultTiers,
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
export function createStore({ dir, now = Date.now, logger = undefined } = {}) {
  if (!dir) throw new Error('createStore requires a directory')
  const file = path.join(dir, STORE_FILE)
  let cache = null
  let cacheStamp = ''
  let chain = Promise.resolve()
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

  const loadFromDisk = () => {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      cache = defaultStore()
      cache.meta.createdAt = now()
      cacheStamp = ''
      return cache
    }
    const stamp = stampOf(stat)
    if (cache !== null && stamp === cacheStamp) return cache
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      log('warn', `读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`)
      if (cache !== null) return cache
      cache = defaultStore()
      cacheStamp = ''
      return cache
    }
    try {
      const raw = JSON.parse(text)
      pendingMigration = Number(raw?.version ?? 1) < STORE_VERSION
      cache = normalizeStore(raw)
    } catch (error) {
      const backup = `${file}.corrupt-${now()}.json`
      try {
        fs.renameSync(file, backup)
        log('warn', `store.json 解析失败，已备份到 ${backup}`)
      } catch {}
      cache = defaultStore()
      cache.meta.createdAt = now()
      cacheStamp = ''
      return cache
    }
    cacheStamp = stamp
    return cache
  }

  const writeNow = (value) => {
    ensureDir()
    const tmp = `${file}.tmp-${process.pid}-${Math.floor(Math.random() * 1e6).toString(36)}`
    const text = JSON.stringify(value, null, 2)
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
    const stat = fs.statSync(file)
    cacheStamp = stampOf(stat)
    cache = value
    pendingMigration = false
  }

  /** 同步读取（返回内部只读视图，调用方不得就地修改）。 */
  const read = () => loadFromDisk()

  /** 串行化的读-改-写。mutator 收到的是一份深拷贝，返回新值。 */
  const mutate = (mutator) => {
    const run = () => {
      const current = clone(loadFromDisk())
      const next = mutator(current) ?? current
      next.meta = { ...(next.meta ?? {}), updatedAt: now() }
      if (!next.meta.createdAt) next.meta.createdAt = now()
      const normalized = normalizeStore(next)
      writeNow(normalized)
      return clone(normalized)
    }
    const task = chain.then(run, run)
    chain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  return {
    dir,
    file,
    read,
    mutate,
    /** 磁盘上还是旧版本，需要写回一次让迁移真正落到文件。 */
    needsPersist() {
      loadFromDisk()
      return pendingMigration
    },
    /** 供测试：强制丢弃缓存。 */
    invalidate() {
      cacheStamp = ''
      cache = null
    },
  }
}

/** 组装后的存储快照（供提示词组装与设置页使用）。 */
export function snapshot(store) {
  return store.read()
}
