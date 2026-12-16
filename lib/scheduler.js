/**
 * 调度：每分钟按墙钟扫描一次（不用长 setTimeout，休眠/挂起后不会漂移），
 * 顺带完成「每日情绪重掷」与「重启后补跑」。
 */
import { ANALYZE_AFTER_MS, ANALYZE_RETRY_MS, DEFAULT_CARD_ID, TICK_MS } from './defaults.js'
import { shouldAnalyze } from './analyzer.js'
import { bucketKey, LOCAL_USER_KEY } from './buckets.js'
import { ensureDailyEmotionFor, initialStateForBucket } from './state.js'
import { localDayKey } from './util.js'

export { TICK_MS }

/**
 * 需要维护每日情绪的所有数据桶。
 *
 * 0.4.0 起桶键是「用户::卡片」：除了裸卡片键（本机）与 store 里已经出现过的键，
 * 还要为「会话里出现过的用户 × 每张卡」补一遍，否则新用户的第一天情绪会
 * 一直停在校验兜底值（EMOTION_INITIAL），而不是当天随机的那一档。
 */
export function knownBuckets(snapshot) {
  const buckets = new Set([DEFAULT_CARD_ID])
  const users = new Set([LOCAL_USER_KEY])
  for (const card of snapshot?.cards ?? []) buckets.add(card.id)
  for (const record of Object.values(snapshot?.sessions ?? {})) {
    const userKey = String(record?.userKey ?? '').trim() || LOCAL_USER_KEY
    users.add(userKey)
    if (record?.cardId) buckets.add(bucketKey(userKey, record.cardId))
  }
  for (const mapName of ['states', 'memories', 'logs', 'reviews']) {
    for (const key of Object.keys(snapshot?.[mapName] ?? {})) buckets.add(key)
  }
  for (const userKey of users) {
    buckets.add(bucketKey(userKey, DEFAULT_CARD_ID))
    for (const card of snapshot?.cards ?? []) buckets.add(bucketKey(userKey, card.id))
  }
  return [...buckets]
}

/** 为所有桶补齐状态并做每日重掷，返回重掷次数（无变化时不写盘）。 */
export async function refreshDailyEmotions(store, { now = Date.now, random = Math.random } = {}) {
  const at = now()
  const today = localDayKey(at)
  const snapshot = store.read()
  const pending = knownBuckets(snapshot).filter((bucketId) => snapshot.states?.[bucketId]?.dayKey !== today)
  if (pending.length === 0) return 0
  let rerolled = 0
  await store.mutate((current) => {
    for (const bucketId of knownBuckets(current)) {
      const previous = current.states?.[bucketId]
      const state = previous ?? initialStateForBucket(current, bucketId, at, random)
      const result = ensureDailyEmotionFor(current, bucketId, state, at, random)
      if (result.rerolled) rerolled += 1
      current.states[bucketId] = result.state
    }
    return current
  })
  return rerolled
}

/** 取出到期的会话记录（拷贝，避免调用方改动缓存）。 */
export function dueSessions(snapshot, now, analyzeAfterMs) {
  const due = []
  for (const record of Object.values(snapshot?.sessions ?? {})) {
    if (shouldAnalyze(record, now, analyzeAfterMs)) {
      due.push({
        sessionId: record.sessionId,
        cardId: record.cardId,
        userKey: record.userKey,
        transcript: record.transcript,
        lastSeq: record.pendingSeq,
        lastMessageAt: record.lastMessageAt,
        windowStartedAt: record.windowStartedAt,
      })
    }
  }
  return due
}

/** 分析失败：给这段对话记一个重试时间，扫描周期内不再打模型。 */
async function deferRetry(store, sessionId, until) {
  if (!store.read()?.sessions?.[sessionId]) return
  await store.mutate((snapshot) => {
    const record = snapshot.sessions[sessionId]
    if (record) record.nextAttemptAt = until
    return snapshot
  })
}

/**
 * 跑一次 tick。
 * @returns {Promise<{due: number, applied: number, skipped: number, rerolled: number}>}
 */
export async function runTick({
  store,
  analyzer,
  now = Date.now,
  random = Math.random,
  analyzeAfterMs = ANALYZE_AFTER_MS,
  retryMs = ANALYZE_RETRY_MS,
  logger = undefined,
}) {
  const rerolled = await refreshDailyEmotions(store, { now, random })
  const snapshot = store.read()
  if (snapshot?.ui?.analysis?.enabled === false) {
    return { due: 0, applied: 0, skipped: 0, rerolled }
  }
  const due = dueSessions(snapshot, now(), analyzeAfterMs)
  let applied = 0
  let skipped = 0
  for (const record of due) {
    try {
      const outcome = await analyzer.analyzeSession(record)
      if (outcome?.status === 'applied') applied += 1
      else {
        skipped += 1
        await deferRetry(store, record.sessionId, now() + retryMs)
      }
    } catch (error) {
      skipped += 1
      await deferRetry(store, record.sessionId, now() + retryMs)
      try {
        logger?.warn?.(`companion-mode: 分析异常（session=${record.sessionId}）：${error instanceof Error ? error.message : String(error)}`)
      } catch {}
    }
  }
  // 记忆复盘放在分析之后：同一 tick 里先吃进新记忆，再判断是否攒够 50 条。
  const review = typeof analyzer.reviewDue === 'function' ? await analyzer.reviewDue() : { due: 0, applied: 0 }
  return {
    due: due.length,
    applied,
    skipped,
    rerolled,
    reviewDue: review?.due ?? 0,
    reviewApplied: review?.applied ?? 0,
  }
}
