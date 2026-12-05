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
  DEFAULT_CARD_ID,
  SILENCE_DEFAULT_ENABLED,
  STICKER_DEFAULT_ENABLED,
} from './defaults.js'
import { DEFAULT_TONE_ID, isToneId } from './tones.js'
import { clone } from './util.js'

export const STORE_FILE = 'store.json'
export const STORE_VERSION = 1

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
      analysis: { enabled: true, model: null },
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
        custom: {
          name: '',
          endpoint: '',
          authType: 'bearer',
          authHeaderName: 'Authorization',
          model: '',
          request: {
            method: 'POST',
            textField: 'text',
            voiceField: 'voice',
            refAudioField: 'ref_audio',
            refFormatField: 'ref_format',
            instructionField: '',
            extra: {},
          },
          response: { kind: 'url', path: 'data.audio_url' },
        },
      },
    },
    cards: [],
    states: {},
    memories: {},
    logs: {},
    sessions: {},
    audioRefs: {},
    meta: { createdAt: 0, updatedAt: 0 },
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

function normalizeCustom(raw) {
  const custom = asObject(raw)
  const request = asObject(custom.request)
  const response = asObject(custom.response)
  return {
    name: asString(custom.name),
    endpoint: asString(custom.endpoint),
    authType: ['bearer', 'header', 'none'].includes(custom.authType) ? custom.authType : 'bearer',
    authHeaderName: asString(custom.authHeaderName) || 'Authorization',
    model: asString(custom.model),
    request: {
      method: asString(request.method).toUpperCase() === 'GET' ? 'GET' : 'POST',
      textField: asString(request.textField) || 'text',
      voiceField: asString(request.voiceField) || 'voice',
      refAudioField: asString(request.refAudioField) || 'ref_audio',
      refFormatField: asString(request.refFormatField) || 'ref_format',
      instructionField: asString(request.instructionField),
      extra: asObject(request.extra),
    },
    response: {
      kind: ['url', 'base64', 'binary'].includes(response.kind) ? response.kind : 'url',
      path: asString(response.path) || 'data.audio_url',
      format: asString(response.format),
    },
  }
}

function normalizeVoice(raw) {
  const voice = asObject(raw)
  const overridesRaw = asObject(voice.endpointOverrides)
  const overrides = {}
  for (const [key, value] of Object.entries(overridesRaw)) {
    if (typeof value === 'string' && value.trim()) overrides[key] = value.trim()
  }
  return {
    enabled: voice.enabled === true,
    mode: voice.mode === 'clone' ? 'clone' : 'default',
    script: asString(voice.script) || 'mimo-2.5tts',
    voiceName: asString(voice.voiceName),
    toneDefault: isToneId(voice.toneDefault) ? String(voice.toneDefault) : DEFAULT_TONE_ID,
    endpointOverrides: overrides,
    custom: normalizeCustom(voice.custom),
  }
}

function normalizeCard(raw) {
  const card = asObject(raw)
  return {
    id: asString(card.id),
    name: asString(card.name),
    body: asString(card.body),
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

/** 把任意来源的数据规整为合法 store。 */
export function normalizeStore(raw) {
  const base = defaultStore()
  const source = asObject(raw)
  const ui = asObject(source.ui)
  const cards = Array.isArray(source.cards) ? source.cards.slice(0, CARDS_MAX).map(normalizeCard).filter((c) => c.id) : []
  const cardIds = new Set(cards.map((c) => c.id))

  const states = {}
  for (const [cardId, value] of Object.entries(asObject(source.states))) {
    if (!cardId) continue
    states[cardId] = normalizeState(value)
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

  const sessions = {}
  for (const [sessionId, value] of Object.entries(asObject(source.sessions))) {
    if (!sessionId) continue
    const session = normalizeSession({ ...asObject(value), sessionId })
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
    analysis: { enabled: analysis.enabled !== false, model: normalizedModel },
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
  base.sessions = sessions
  base.audioRefs = audioRefs
  base.meta = {
    createdAt: asInt(asObject(source.meta).createdAt, 0, 0, Number.MAX_SAFE_INTEGER),
    updatedAt: asInt(asObject(source.meta).updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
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
      cache = normalizeStore(JSON.parse(text))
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