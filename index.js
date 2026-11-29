/**
 * 伴侣模式 · 宿主侧插件。
 *
 * 负责三件宿主级的事：
 *   1. 持久化（shared JSON store，预设侧插件读同一份文件）
 *   2. 会话消息采集 + 分析调度（每个窗口首条用户消息后 20 分钟触发，每分钟墙钟扫描，重启后补跑）
 *   3. 设置页 HTTP 桥（/api/companion-mode/*）
 *
 * 提示词片段与语音工具在预设内的 `dsh-companion-qqbot/agent` 里注册，
 * 这样不会污染其它 agent。
 */
import {
  ANALYZE_AFTER_MS,
  ANALYZE_INPUT_MAX_CHARS,
  TICK_MS,
} from './lib/defaults.js'
import { createAnalyzer } from './lib/analyzer.js'
import { createBridge } from './lib/bridge.js'
import { runTick } from './lib/scheduler.js'
import { createStore, resolveDataDir } from './lib/store.js'
import { createTtsEngine, keyChain } from './lib/tts.js'
import { activeBucketId } from './lib/prompt.js'
import { truncateTail } from './lib/util.js'

export const name = 'companion-mode'

/** 需要的能力：`timer` 是 ctx.interval 的门票；webServer 在下面用可选 inject 再取。 */
export const inject = ['timer']

const MAX_SESSIONS = 500

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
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
 * 把一个 `session/event` 记进会话表。
 *
 * - 任何 user/assistant 消息都会刷新 `lastMessageAt`（包括只有工具调用的那几步），
 *   长轮次里不会因为「最后一条文本是用户那句」而误判一轮结束。
 * - 一段对话的「窗口锚点」`windowStartedAt` 只在该窗口第一条 **用户** 消息上写一次；
 *   分析成功应用后清零，下一条用户消息重新开窗。
 * - 只有真正带文本的消息才追加进 `transcript`。
 * - 子 agent 会话不参与。
 * @returns {Promise<{recorded: boolean, role?: string}>}
 */
export async function recordSessionEvent({ store, session, event, at, maxSessions = MAX_SESSIONS }) {
  const header = session?.header
  if (!header?.id) return { recorded: false }
  if (header.origin === 'subagent') return { recorded: false }
  const type = event?.type
  let role
  let text = ''
  if (type === 'user/message') {
    role = 'user'
    text = textOfContent(event?.data?.content)
  } else if (type === 'assistant/message') {
    role = 'assistant'
    text = textOfContent(event?.data?.message?.content)
  } else {
    return { recorded: false }
  }
  const timestamp = Number(event?.time) > 0 ? Number(event.time) : at
  const seq = Number(event?.seq) > 0 ? Number(event.seq) : 0
  const cardId = activeBucketId(store.read())
  await store.mutate((current) => {
    const record = current.sessions[header.id] ?? {
      sessionId: header.id,
      cardId,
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
    }
    record.cardId = cardId
    record.lastMessageAt = timestamp
    record.pendingSeq = Math.max(record.pendingSeq, seq)
    if (!record.windowStartedAt && role === 'user') record.windowStartedAt = timestamp
    record.transcript = appendTranscript(record.transcript, role, text)
    if (role === 'user') {
      record.userCount += 1
      record.awaitingReply = true
    } else {
      record.assistantCount += 1
      record.awaitingReply = false
    }
    record.updatedAt = timestamp
    current.sessions[header.id] = record
    const ids = Object.keys(current.sessions)
    if (ids.length > maxSessions) {
      const sorted = ids.map((id) => [id, current.sessions[id].updatedAt ?? 0]).sort((a, b) => a[1] - b[1])
      for (const [id] of sorted.slice(0, ids.length - maxSessions)) delete current.sessions[id]
    }
    return current
  })
  return { recorded: true, role }
}

export function apply(ctx, config = {}) {
  const dir = resolveDataDir(config)
  let logger
  try {
    logger = ctx.logger?.('companion-mode')
  } catch {
    logger = undefined
  }
  const store = createStore({ dir, logger })
  store.read()

  const now = typeof config.now === 'function' ? config.now : Date.now
  const random = typeof config.random === 'function' ? config.random : Math.random
  // `idleMs` 是旧名字，保留兼容；新配置用 `analyzeAfterMs`。
  const analyzeAfterMs = Number.isFinite(config.analyzeAfterMs)
    ? Number(config.analyzeAfterMs)
    : Number.isFinite(config.idleMs)
      ? Number(config.idleMs)
      : ANALYZE_AFTER_MS

  const getService = (key) => {
    try {
      return ctx.get(key)
    } catch {
      return undefined
    }
  }

  const engine = createTtsEngine({
    logger,
    getApiKey: async (scriptId) => {
      const credentials = getService('credentials')
      if (!credentials?.resolve) return undefined
      for (const ref of keyChain(scriptId)) {
        try {
          const resolved = await credentials.resolve(ref)
          if (resolved?.value) return resolved.value
        } catch {}
      }
      return undefined
    },
  })

  const analyzer = createAnalyzer({
    store,
    now,
    random,
    logger,
    stream: (options) => {
      const llm = getService('llm')
      if (!llm?.stream) throw new Error('llm 服务不可用')
      return llm.stream(options)
    },
    defaultModel: () => {
      const service = getService('agentDefaultModel')
      try {
        return service?.currentSelection?.()
      } catch {
        return undefined
      }
    },
  })

  const bridge = createBridge({
    store,
    dir,
    engine,
    now,
    random,
    logger,
    credentials: {
      describe: (ref) => getService('credentials')?.describe?.(ref) ?? Promise.resolve({ configured: false }),
      set: (ref, value) => getService('credentials')?.set?.(ref, value) ?? Promise.reject(new Error('凭据服务不可用')),
      unset: (ref) => getService('credentials')?.unset?.(ref) ?? Promise.resolve(),
    },
    connection: () => getService('connection'),
  })

  // ── 会话采集 ───────────────────────────────────────────────────────────────
  const onSessionEvent = (session, event) => {
    void recordSessionEvent({ store, session, event, at: now() }).catch((error) =>
      logger?.warn?.(`companion-mode: 会话记录写入失败：${error?.message ?? error}`),
    )
  }

  ctx.effect(() => {
    const off = ctx.on('session/event', onSessionEvent)
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'companion-mode: session tap')

  // ── 调度 ──────────────────────────────────────────────────────────────────
  let ticking = false
  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      const outcome = await runTick({ store, analyzer, now, random, analyzeAfterMs, logger })
      if (outcome.due > 0 || outcome.applied > 0) {
        logger?.info?.(
          `companion-mode: 分析扫描 到期=${outcome.due} 应用=${outcome.applied} 跳过=${outcome.skipped} 情绪重掷=${outcome.rerolled}`,
        )
      }
    } catch (error) {
      logger?.warn?.(`companion-mode: 调度失败：${error?.message ?? error}`)
    } finally {
      ticking = false
    }
  }

  ctx.effect(() => {
    const dispose = ctx.interval(() => {
      void tick()
    }, TICK_MS)
    // 启动即补跑一次：重启后若某会话早已超过阈值，不必再等一整分钟。
    void tick()
    return () => {
      try {
        dispose?.()
      } catch {}
    }
  }, 'companion-mode: scheduler')

  // ── 设置页桥 ──────────────────────────────────────────────────────────────
  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const disposers = []
      for (const route of bridge.routes) {
        try {
          disposers.push(sctx.get('webServer').register(route))
        } catch (error) {
          logger?.warn?.(`companion-mode: 注册路由 ${route.path} 失败：${error?.message ?? error}`)
        }
      }
      logger?.info?.(`companion-mode: 设置页桥已挂载 ${bridge.routes.map((route) => route.path).join(', ')}`)
      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch {}
        }
      }
    }, 'companion-mode: settings bridge')
  })

  logger?.info?.(`companion-mode: 数据目录 ${dir}`)
}

export default { name, inject, apply }