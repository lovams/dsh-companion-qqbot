/**
 * 会话记录的归一化与事件应用。
 *
 * 宿主侧每次收到 user/assistant 消息时，只把「这一条发生了什么」追加到会话日志，
 * 不再重写整个 store.json。日志回放与实时应用必须走同一套纯函数，否则进程重启后
 * 的会话计数、窗口锚点和 transcript 很容易对不上。
 */
import { ANALYZE_INPUT_MAX_CHARS, DEFAULT_CARD_ID } from './defaults.js'
import { normalizeUserKey } from './buckets.js'
import { truncateTail } from './util.js'

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function asInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

/**
 * 把一条持久化记录归一化为当前版本。
 *
 * 这段逻辑原先在 store.js 内部；拆出来是为了让「实时应用一条消息」与「重启后回放
 * 会话日志」使用完全相同的默认值和旧数据兼容规则。
 */
export function normalizeSessionRecord(raw) {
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

/** 把一条消息追加到会话缓冲区（超长时保留最近的部分）。 */
export function appendTranscript(transcript, role, text) {
  const body = String(text ?? '').trim()
  if (!body) return String(transcript ?? '')
  const line = `${role}: ${body}`
  const merged = transcript ? `${transcript}\n${line}` : line
  return truncateTail(merged, ANALYZE_INPUT_MAX_CHARS)
}

/**
 * 应用一条会话事件。
 *
 * 输入可以是之前任意版本的会话记录；输出是完整的当前版本记录。事件中的
 * `timestamp`/`seq`/`cardId`/`userKey`/`preset` 已经由调用方做过过滤和解析，
 * 这里只负责把状态迁移到记录上。
 */
export function applySessionEvent(current, op) {
  const event = asObject(op)
  const sessionId = asString(event.sessionId)
  const role = event.role === 'assistant' ? 'assistant' : 'user'
  const timestamp = Number(event.timestamp) > 0 ? Number(event.timestamp) : 0
  const seq = Number(event.seq) > 0 ? Number(event.seq) : 0
  const record = current
    ? normalizeSessionRecord(current)
    : normalizeSessionRecord({
        sessionId,
        cardId: event.cardId,
        userKey: normalizeUserKey(event.userKey),
        im: true,
        preset: event.preset,
        lastMessageAt: 0,
        cursor: 0,
        pendingSeq: 0,
        transcript: '',
        updatedAt: timestamp,
        awaitingReply: false,
        userCount: 0,
        assistantCount: 0,
        windowStartedAt: 0,
        nextAttemptAt: 0,
      })
  if (!record.sessionId && sessionId) record.sessionId = sessionId
  record.cardId = asString(event.cardId) || record.cardId || DEFAULT_CARD_ID
  record.userKey = normalizeUserKey(event.userKey)
  record.lastMessageAt = timestamp
  record.pendingSeq = Math.max(record.pendingSeq, seq)
  if (!record.windowStartedAt && role === 'user') record.windowStartedAt = timestamp
  record.transcript = appendTranscript(record.transcript, role, event.text)
  if (role === 'user') {
    record.userCount += 1
    record.awaitingReply = true
  } else {
    record.assistantCount += 1
    record.awaitingReply = false
  }
  record.updatedAt = timestamp
  return normalizeSessionRecord(record)
}
