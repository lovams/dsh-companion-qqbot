/**
 * 空闲分析：把「一个分析窗口内的对话」交给模型，拿回状态增量与记忆。
 *
 * 窗口从「首条用户消息」开始计时，阈值到了就分析，不要求对话已经结束；
 * 因此分析请求在跑的这几秒里可能还有新消息进来 —— 应用结果时要按前缀切掉
 * 已分析的部分，把新消息留给下一个窗口，不能整段清空。
 *
 * 约束（与需求一一对应）：
 * - 独立请求：不写入任何会话、不推送用户、不带任何工具。
 * - 温度 ≤ 0.3、只接受 JSON、30s 超时。
 * - 输出契约非法时只重试一次；仍失败 → 不改状态、不推进游标，只记日志。
 * - 网络/超时等错误（含第一次重试前的错误）不自动重试。
 * - 应用时重新读最新存储再写（read-latest-then-write），并按卡片串行。
 * - 0.3.0：好感 3 以上要 `relationship` 明牌才放行，普通对话到 3 封顶。
 */
import {
  AFFECTION_INITIAL,
  AFFECTION_CHAT_CAP,
  ANALYZE_INPUT_MAX_CHARS,
  ANALYZE_TEMPERATURE,
  ANALYZE_TIMEOUT_MS,
  ANALYSIS_SYSTEM_PROMPT,
  DEFAULT_CARD_ID,
  EMOTION_INITIAL,
  LOGS_MAX,
  MEMORY_REVIEW_MAX_TOKENS,
  MEMORY_REVIEW_SYSTEM_PROMPT,
  MEMORY_REVIEW_TEMPERATURE,
  MEMORY_REVIEW_TIMEOUT_MS,
  MEMORY_TEXT_MAX,
} from './defaults.js'
import { bucketIdFor, parseBucketKey } from './buckets.js'
import { cardExists, findCardById } from './cards.js'
import { addMemories, listMemories, selectForInjection } from './memory.js'
import {
  applyMemoryReview,
  buildMemoryReviewMessages,
  bumpReviewProgress,
  dueReviewBuckets,
  normalizeReviewState,
  parseMemoryReview,
  reviewRetryDelay,
} from './memory-review.js'
import {
  affectionLabel,
  applyAffectionDelta,
  applyEmotionDelta,
  ensureDailyEmotionFor,
  initialStateForBucket,
  normalizeInvariant,
  normalizeRelationship,
} from './state.js'
import { clampInt, parseFirstJsonObject, truncateChars } from './util.js'

/** 解析分析结果（严格契约）。 */
export function parseAnalysis(raw) {
  const object = typeof raw === 'string' ? parseFirstJsonObject(raw) : raw
  if (!object) return undefined
  const affectionDelta = Number(object.affectionDelta)
  const emotionDelta = Number(object.emotionDelta)
  if (!Number.isInteger(affectionDelta) || affectionDelta < -1 || affectionDelta > 1) return undefined
  if (!Number.isInteger(emotionDelta) || emotionDelta < -1 || emotionDelta > 1) return undefined
  const memoriesRaw = object.memories
  if (memoriesRaw !== undefined && !Array.isArray(memoriesRaw)) return undefined
  const memories = (memoriesRaw ?? [])
    .map((item) => (typeof item === 'string' ? item : typeof item?.content === 'string' ? item.content : ''))
    .map((item) => String(item).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((item) => truncateChars(item, MEMORY_TEXT_MAX))
    .slice(0, 5)
  const reason = typeof object.reason === 'string' ? object.reason.trim().slice(0, 120) : ''
  // 老模型可能不返回 relationship：按 none 处理，不影响旧契约。
  const relationship = normalizeRelationship(object.relationship)
  return { affectionDelta, emotionDelta, relationship, memories, reason }
}

/** 构造分析请求的消息（单条 user 消息，内容自包含）。 */
export function buildAnalysisMessages({ transcript, cardBody, cardName, state, memories }) {
  const memoryLines = selectForInjection(memories).map((entry) => `- ${entry.content}`)
  const body = String(cardBody ?? '').trim()
  const affection = clampInt(state?.affection ?? AFFECTION_INITIAL, -1, 5)
  const emotion = clampInt(state?.emotion ?? EMOTION_INITIAL, 0, 3)
  const affectionLine =
    affection >= AFFECTION_CHAT_CAP
      ? `好感度：${affection}（${affectionLabel(affection)}；普通聊天已到上限，只有这段对话出现明确表白/确认关系才可能升到 4，明确热恋才可能升到 5）`
      : `好感度：${affection}（${affectionLabel(affection)}）`
  const parts = [
    '## 人设卡',
    body ? (cardName ? `名称：${cardName}\n${body}` : body) : '无',
    '',
    '## 当前状态',
    affectionLine,
    `情绪：${emotion}`,
    `关系破裂：${state?.broken === true ? '是' : '否'}`,
    '',
    '## 既有长期记忆',
    memoryLines.length > 0 ? memoryLines.join('\n') : '（空）',
    '',
    '## 需要分析的对话（按时间顺序，user 是对方，assistant 是你）',
    truncateChars(transcript, ANALYZE_INPUT_MAX_CHARS),
    '',
    '## 任务',
    '按系统提示里的 JSON 契约输出这一次对话带来的状态变化与新记忆。默认什么都不变：除非有足够分量的新进展，否则 affectionDelta 与 emotionDelta 都给 0。',
  ]
  return [{ role: 'user', content: [{ type: 'text', text: parts.join('\n') }] }]
}

/** 从流里收集文本。finish=error/aborted 时抛出。 */
export async function collectStreamText(stream) {
  let text = ''
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'finish') {
      const kind = chunk.reason?.kind
      if (kind === 'error' || kind === 'aborted') {
        const failure = chunk.reason?.failure
        throw new Error(failure?.message || `model stream finished with ${kind}`)
      }
    }
  }
  return text
}

function withTimeout(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error(`analysis timed out after ${ms}ms`))
    } catch {
      controller.abort()
    }
  }, ms)
  if (typeof timer.unref === 'function') timer.unref()
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer)
    },
  }
}

/**
 * 创建分析器。
 * @param {object} options
 * @param {object} options.store createStore() 句柄
 * @param {(options: object) => AsyncIterable<any>} options.stream 模型流（默认接 ctx.llm.stream）
 * @param {() => ({provider: string, model: string}) | undefined} [options.defaultModel]
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 * @param {object} [options.logger]
 * @param {number} [options.timeoutMs]
 */
export function createAnalyzer({
  store,
  stream,
  defaultModel,
  now = Date.now,
  random = Math.random,
  logger = undefined,
  timeoutMs = ANALYZE_TIMEOUT_MS,
  reviewTimeoutMs = MEMORY_REVIEW_TIMEOUT_MS,
  reviewEvery = undefined,
} = {}) {
  if (typeof stream !== 'function') throw new Error('createAnalyzer requires a stream function')
  const locks = new Map()

  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  /** 同一个 key 上串行执行（同一会话同一时刻只跑一次分析）。 */
  const withLock = async (key, run) => {
    const previous = locks.get(key) ?? Promise.resolve()
    const task = previous.then(() => run())
    const tail = task.then(
      () => undefined,
      () => undefined,
    )
    locks.set(key, tail)
    try {
      return await task
    } finally {
      if (locks.get(key) === tail) locks.delete(key)
    }
  }

  const resolveSelection = (snapshot) => {
    const configured = snapshot?.ui?.analysis?.model
    if (configured?.provider && configured?.model) return configured
    try {
      const value = defaultModel?.()
      if (value?.provider && value?.model) return { provider: value.provider, model: value.model }
    } catch {}
    return undefined
  }

  const requestOnce = async (selection, messages, signal) => {
    const streamIterable = stream({
      provider: selection.provider,
      model: selection.model,
      system: ANALYSIS_SYSTEM_PROMPT,
      messages,
      temperature: ANALYZE_TEMPERATURE,
      maxTokens: 800,
      signal,
    })
    return collectStreamText(streamIterable)
  }

  /**
   * 跑一次分析。
   * @param {{sessionId: string, cardId: string, transcript: string, lastSeq: number}} session
   * @returns {Promise<{status: string, result?: object, error?: string}>}
   */
  const analyzeSession = (session) =>
    withLock(session.sessionId, async () => {
      const snapshot = store.read()
      if (snapshot?.ui?.analysis?.enabled === false) return { status: 'disabled' }
      const selection = resolveSelection(snapshot)
      if (!selection) return { status: 'no-model', error: '没有可用的模型' }
      // 数据桶 = 会话所属用户 + 当时生效的人设卡；local 用户仍是裸卡片 id。
      const bucketId = bucketIdFor(snapshot, session.userKey, session.cardId)
      const card = findCardById(snapshot, parseBucketKey(bucketId).cardId)
      const state = snapshot.states?.[bucketId] ?? initialStateForBucket(snapshot, bucketId, now(), random)
      const memories = listMemories(snapshot, bucketId)
      const messages = buildAnalysisMessages({
        transcript: session.transcript,
        cardBody: card?.body,
        cardName: card?.name,
        state,
        memories,
      })

      const budget = withTimeout(timeoutMs)
      let text
      try {
        text = await requestOnce(selection, messages, budget.signal)
      } catch (error) {
        budget.done()
        const message = error instanceof Error ? error.message : String(error)
        log('warn', `分析请求失败（session=${session.sessionId}）：${message}`)
        await appendFailureLog(store, bucketId, session, message, now)
        return { status: 'request-failed', error: message }
      }
      budget.done()

      let parsed = parseAnalysis(text)
      if (!parsed) {
        log('warn', `分析输出不是合法 JSON，重试一次（session=${session.sessionId}）`)
        const retryBudget = withTimeout(timeoutMs)
        try {
          const retryMessages = [
            ...messages,
            { role: 'assistant', content: [{ type: 'text', text: String(text ?? '').slice(0, 2000) }] },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: '上一次输出不是合法的 JSON 对象。只输出一个 JSON 对象，不要任何解释或代码围栏。',
                },
              ],
            },
          ]
          const retryText = await requestOnce(selection, retryMessages, retryBudget.signal)
          parsed = parseAnalysis(retryText)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log('warn', `分析重试失败（session=${session.sessionId}）：${message}`)
          retryBudget.done()
          await appendFailureLog(store, bucketId, session, message, now)
          return { status: 'request-failed', error: message }
        }
        retryBudget.done()
      }

      if (!parsed) {
        const reason = '分析输出两次都不是合法 JSON'
        log('warn', `${reason}（session=${session.sessionId}），本次不改状态`)
        await appendFailureLog(store, bucketId, session, reason, now)
        return { status: 'invalid-output', error: reason }
      }

      const applied = await applyResult({
        session,
        bucketId,
        result: parsed,
      })
      return { status: 'applied', result: parsed, applied }
    })

  /** 应用分析结果（read-latest-then-write）。 */
  const applyResult = async ({ session, bucketId, result }) =>
    store.mutate((snapshot) => {
      const at = now()
      const targetBucket = resolveTargetBucket(snapshot, bucketId, session)
      const current = normalizeInvariant(
        snapshot.states?.[targetBucket] ?? initialStateForBucket(snapshot, targetBucket, at, random),
      )
      const before = { affection: current.affection, emotion: current.emotion, broken: current.broken }

      let next = current
      const affection = applyAffectionDelta(next, result.affectionDelta, at, {
        relationship: result.relationship,
      })
      next = affection.state
      const emotion = applyEmotionDelta(next, result.emotionDelta, at)
      next = emotion.state
      next = ensureDailyEmotionFor(snapshot, targetBucket, next, at, random).state
      next.lastAnalysisAt = at
      next.lastAnalysisReason = result.reason

      const memoryResult = addMemories(snapshot, targetBucket, result.memories, { now, random })
      snapshot.memories[targetBucket] = memoryResult.entries
      snapshot.states[targetBucket] = next
      // 每新增一条记忆就累加复盘进度；达到阈值后由调度器触发复盘。
      if (memoryResult.added.length > 0) {
        snapshot.reviews[targetBucket] = bumpReviewProgress(
          snapshot.reviews?.[targetBucket],
          memoryResult.added.length,
        )
      }

      const logs = Array.isArray(snapshot.logs[targetBucket]) ? snapshot.logs[targetBucket] : []
      logs.push({
        at,
        cardId: targetBucket,
        reason: result.reason,
        relationship: result.relationship,
        before,
        after: { affection: next.affection, emotion: next.emotion, broken: next.broken },
        memoryAdded: memoryResult.added.length,
        ok: true,
      })
      snapshot.logs[targetBucket] = logs.slice(-LOGS_MAX)

      const record = snapshot.sessions[session.sessionId]
      if (record) {
        // 只切掉这次真正分析过的前缀：分析请求在跑的时候用户可能又说了话，
        // 那些消息属于下一个窗口，不能跟着一起清掉。
        const remainder = splitAnalyzedTranscript(record.transcript, session.transcript)
        const counts = countTranscriptRoles(remainder)
        record.cursor = session.lastSeq ?? record.cursor
        record.transcript = remainder
        record.userCount = counts.user
        record.assistantCount = counts.assistant
        // 分析期间新到、且已经带用户消息的对话：从「这次分析完成」重新计时。
        // 只剩 AI 的尾巴（比如多段回复）就不算新对话，等下一条用户消息再开窗。
        record.windowStartedAt = counts.user > 0 ? at : 0
        record.nextAttemptAt = 0
        record.updatedAt = at
      }
      return snapshot
    })

  /** 失败日志：只记录，不动状态、不动游标。 */
  const appendFailureLog = async (targetStore, bucketId, session, reason, at) =>
    targetStore.mutate((snapshot) => {
      const targetBucket = resolveTargetBucket(snapshot, bucketId, session)
      const state = normalizeInvariant(
        snapshot.states?.[targetBucket] ?? initialStateForBucket(snapshot, targetBucket, at, random),
      )
      const logs = Array.isArray(snapshot.logs[targetBucket]) ? snapshot.logs[targetBucket] : []
      logs.push({
        at,
        cardId: targetBucket,
        reason: `失败：${truncateChars(reason, 80)}`,
        relationship: 'none',
        before: { affection: state.affection, emotion: state.emotion, broken: state.broken },
        after: { affection: state.affection, emotion: state.emotion, broken: state.broken },
        memoryAdded: 0,
        ok: false,
      })
      snapshot.logs[targetBucket] = logs.slice(-LOGS_MAX)
      return snapshot
    })

  // ── 记忆复盘 ──────────────────────────────────────────────────────────────

  /** 卡片还在（默认桶永远算在）；否则不要给一个已删除的桶写复盘状态。 */
  const bucketExists = (snapshot, bucketId) => {
    const { cardId } = parseBucketKey(bucketId)
    if (cardId === DEFAULT_CARD_ID) return true
    return cardExists(snapshot, cardId)
  }

  const reviewMessages = (selection, messages, signal) =>
    stream({
      provider: selection.provider,
      model: selection.model,
      system: MEMORY_REVIEW_SYSTEM_PROMPT,
      messages,
      temperature: MEMORY_REVIEW_TEMPERATURE,
      maxTokens: MEMORY_REVIEW_MAX_TOKENS,
      signal,
    })

  const requestReviewOnce = async (selection, messages, signal) =>
    collectStreamText(reviewMessages(selection, messages, signal))

  /** 复盘失败：记下原因和退避时间，不推进 sinceReview（下次还会到期）。 */
  const markReviewFailure = async (bucketId, reason) =>
    store.mutate((snapshot) => {
      if (!bucketExists(snapshot, bucketId)) return snapshot
      const at = now()
      const review = normalizeReviewState(snapshot.reviews?.[bucketId])
      const failCount = review.failCount + 1
      snapshot.reviews[bucketId] = {
        ...review,
        lastReviewAt: at,
        lastReviewOk: false,
        lastReviewReason: truncateChars(reason, 180),
        failCount,
        nextAttemptAt: at + reviewRetryDelay(failCount),
      }
      return snapshot
    })

  /**
   * 对一个数据桶跑一次记忆复盘。
   *
   * @param {string} bucketId `userKey::cardId`（local 用户是裸卡片 id）
   * @param {{manual?: boolean}} [options] 手动复盘不受「分析开关」影响
   */
  const reviewBucket = (bucketId, { manual = false } = {}) =>
    withLock(`review:${bucketId}`, async () => {
      const snapshot = store.read()
      if (!manual && snapshot?.ui?.analysis?.enabled === false) return { status: 'disabled' }
      if (!bucketExists(snapshot, bucketId)) return { status: 'missing' }
      const selection = resolveSelection(snapshot)
      if (!selection) return { status: 'no-model', error: '没有可用的模型' }
      const reviewed = listMemories(snapshot, bucketId)
      if (reviewed.length === 0) {
        await store.mutate((current) => {
          current.reviews[bucketId] = normalizeReviewState({
            ...current.reviews?.[bucketId],
            sinceReview: 0,
          })
          return current
        })
        return { status: 'empty', before: 0, after: 0 }
      }
      // 复盘请求发出时的进度。应用时用「当前进度 - 这个值」得到复盘期间
      // 新写入的条数（它们属于下一轮），而不是按记忆条数硬扣。
      const sinceAtStart = normalizeReviewState(snapshot.reviews?.[bucketId]).sinceReview
      const card = findCardById(snapshot, parseBucketKey(bucketId).cardId)
      const messages = buildMemoryReviewMessages({ memories: reviewed, cardName: card?.name })

      const budget = withTimeout(reviewTimeoutMs)
      let text
      try {
        text = await requestReviewOnce(selection, messages, budget.signal)
      } catch (error) {
        budget.done()
        const message = error instanceof Error ? error.message : String(error)
        log('warn', `记忆复盘请求失败（bucket=${bucketId}）：${message}`)
        await markReviewFailure(bucketId, message)
        return { status: 'request-failed', error: message }
      }
      budget.done()

      let parsed = parseMemoryReview(text)
      if (!parsed) {
        log('warn', `记忆复盘输出不是合法 JSON，重试一次（bucket=${bucketId}）`)
        const retryBudget = withTimeout(reviewTimeoutMs)
        try {
          const retryMessages = [
            ...messages,
            { role: 'assistant', content: [{ type: 'text', text: String(text ?? '').slice(0, 2000) }] },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: '上一次输出不是合法的 JSON 对象。只输出一个 JSON 对象，不要任何解释或代码围栏。',
                },
              ],
            },
          ]
          const retryText = await requestReviewOnce(selection, retryMessages, retryBudget.signal)
          parsed = parseMemoryReview(retryText)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log('warn', `记忆复盘重试失败（bucket=${bucketId}）：${message}`)
          retryBudget.done()
          await markReviewFailure(bucketId, message)
          return { status: 'request-failed', error: message }
        }
        retryBudget.done()
      }
      if (!parsed) {
        const reason = '记忆复盘输出两次都不是合法 JSON'
        log('warn', `${reason}（bucket=${bucketId}），本次不整理`)
        await markReviewFailure(bucketId, reason)
        return { status: 'invalid-output', error: reason }
      }

      const reviewedIds = reviewed.map((entry) => entry.id)
      let outcome = { status: 'stale', before: reviewed.length, after: reviewed.length }
      await store.mutate((current) => {
        if (!bucketExists(current, bucketId)) {
          outcome = { status: 'missing', before: reviewed.length, after: 0 }
          return current
        }
        const latest = listMemories(current, bucketId)
        const alive = new Set(latest.map((entry) => entry.id))
        // 复盘请求期间卡被删 / 记忆被清空：这次结果已经没有作用对象。
        if (!reviewedIds.some((id) => alive.has(id))) {
          outcome = { status: 'stale', before: reviewed.length, after: latest.length }
          return current
        }
        const result = applyMemoryReview(latest, parsed, {
          reviewed,
          // 手动复盘是用户明确操作：小桶（≤3 条）也允许它真的删掉一两条；
          // 自动复盘仍保持「至少留 3 条」。
          minKeep: manual ? 1 : undefined,
          now,
          random,
        })
        const at = now()
        const review = normalizeReviewState(current.reviews?.[bucketId])
        if (result.rejected) {
          const failCount = review.failCount + 1
          current.reviews[bucketId] = {
            ...review,
            lastReviewAt: at,
            lastReviewOk: false,
            lastReviewReason: result.reason,
            failCount,
            nextAttemptAt: at + reviewRetryDelay(failCount),
          }
          outcome = {
            status: 'rejected',
            before: result.before,
            after: result.after,
            reason: result.reason,
          }
          return current
        }
        current.memories[bucketId] = result.entries
        const mergedAway = result.merged.reduce((sum, group) => sum + Math.max(0, group.count - 1), 0)
        current.reviews[bucketId] = {
          ...review,
          // 复盘期间新写入的仍计入下一次；这次看过的存量进度清零。
          sinceReview: Math.max(0, review.sinceReview - sinceAtStart),
          lastReviewAt: at,
          lastReviewOk: true,
          lastReviewReason: truncateChars(parsed.reason || result.reason || '', 180),
          lastBefore: result.before,
          lastAfter: result.after,
          lastDropped: result.dropped.length,
          lastMerged: result.merged.length,
          lastCompressed: mergedAway,
          reviewCount: review.reviewCount + 1,
          failCount: 0,
          nextAttemptAt: 0,
        }
        outcome = {
          status: 'applied',
          before: result.before,
          after: result.after,
          dropped: result.dropped.length,
          merged: result.merged.length,
          compressed: mergedAway,
          reason: current.reviews[bucketId].lastReviewReason,
        }
        return current
      })
      if (outcome.status === 'applied') {
        log(
          'info',
          `记忆复盘完成（bucket=${bucketId}）：${outcome.before} → ${outcome.after} 条，删除 ${outcome.dropped}、合并 ${outcome.merged} 组`,
        )
      }
      return outcome
    })

  /** 跑所有到期的复盘（调度器每个 tick 调一次）。 */
  const reviewDue = async ({ limit = 2 } = {}) => {
    const snapshot = store.read()
    if (snapshot?.ui?.analysis?.enabled === false) return { due: 0, applied: 0, skipped: 0 }
    const due = dueReviewBuckets(snapshot, now(), reviewEvery).filter((bucketId) =>
      bucketExists(snapshot, bucketId),
    )
    let applied = 0
    let skipped = 0
    for (const bucketId of due.slice(0, Math.max(0, limit))) {
      try {
        const result = await reviewBucket(bucketId)
        if (result?.status === 'applied') applied += 1
        else skipped += 1
      } catch (error) {
        skipped += 1
        log('warn', `记忆复盘异常（bucket=${bucketId}）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { due: due.length, applied, skipped }
  }

  return {
    analyzeSession,
    applyResult,
    appendFailureLog,
    reviewBucket,
    reviewDue,
    parseAnalysis,
    resolveSelection,
  }
}

/**
 * 分析结果落到哪个桶：显式给了桶键就用它（但要按最新 snapshot 重新校验卡片），
 * 否则按会话的 userKey + cardId 计算。
 */
function resolveTargetBucket(snapshot, bucketId, session) {
  if (bucketId) {
    const parsed = parseBucketKey(bucketId)
    const userKey = String(bucketId).includes('::') ? parsed.userKey : session?.userKey
    return bucketIdFor(snapshot, userKey, parsed.cardId)
  }
  return bucketIdFor(snapshot, session?.userKey, session?.cardId)
}

/** 会话记录里的卡片已删除时回落到「默认」桶。 */
export function resolveBucket(snapshot, cardId) {
  if (!cardId) return DEFAULT_CARD_ID
  return cardExists(snapshot, cardId) ? cardId : DEFAULT_CARD_ID
}

/** 是否满足触发条件。 */
export function shouldAnalyze(record, now, analyzeAfterMs) {
  if (!record) return false
  const startedAt = Number(record.windowStartedAt) > 0 ? Number(record.windowStartedAt) : 0
  if (!startedAt) return false
  if (now - startedAt < analyzeAfterMs) return false
  // 上一次分析失败过：等退避时间过了再试，不要每个扫描周期都打一次模型。
  if (Number(record.nextAttemptAt) > now) return false
  // 最后一条必须是 AI 的回复：用户刚说完、AI 还在跑的时候不算一轮结束。
  if (record.awaitingReply === true) return false
  if ((record.userCount ?? 0) < 1) return false
  if ((record.assistantCount ?? 0) < 1) return false
  if (!record.transcript || !String(record.transcript).trim()) return false
  return true
}

/** 去掉首部换行（拼接出来的缓冲区在切割处会多出一个 `\n`）。 */
function trimLeadingBreaks(text) {
  return String(text ?? '').replace(/^[\r\n]+/, '')
}

/**
 * 从当前缓冲区里切掉「这次已经分析过的前缀」，返回剩下的部分。
 *
 * 正常情况下 `current` 以 `analyzed` 开头；缓冲区按上限截过尾时开头可能已经被
 * 挤掉，这时用已分析内容的最后一行定位边界。都定位不到就返回空串（与旧版
 * 整段清空的行为一致，宁可丢一点，也不把已分析内容重复送一次）。
 */
export function splitAnalyzedTranscript(currentTranscript, analyzedTranscript) {
  const current = String(currentTranscript ?? '')
  const analyzed = String(analyzedTranscript ?? '').trim()
  if (!current) return ''
  if (!analyzed) return current
  if (current === analyzed) return ''
  if (current.startsWith(analyzed)) return trimLeadingBreaks(current.slice(analyzed.length))
  const breakIndex = analyzed.lastIndexOf('\n')
  const lastLine = (breakIndex === -1 ? analyzed : analyzed.slice(breakIndex + 1)).trim()
  if (lastLine) {
    const at = current.lastIndexOf(lastLine)
    if (at !== -1) return trimLeadingBreaks(current.slice(at + lastLine.length))
  }
  return ''
}

/** 数一数缓冲区里还剩几条用户 / AI 消息（行首的 `user: ` / `assistant: ` 是拼接约定）。 */
export function countTranscriptRoles(text) {
  const counts = { user: 0, assistant: 0 }
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('user: ')) counts.user += 1
    else if (line.startsWith('assistant: ')) counts.assistant += 1
  }
  return counts
}
