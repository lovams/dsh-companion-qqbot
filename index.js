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
  CAPTURE_PRESETS,
  CAPTURE_SCOPE_DEFAULT,
  TICK_MS,
} from './lib/defaults.js'
import { createAnalyzer } from './lib/analyzer.js'
import { createBridge } from './lib/bridge.js'
import { normalizeUserKey } from './lib/buckets.js'
import { createUserResolver } from './lib/identity.js'
import { migrateLegacyUsers } from './lib/migrate.js'
import { runTick } from './lib/scheduler.js'
import { createStore, resolveDataDir } from './lib/store.js'
import { createTtsEngine, keyChain } from './lib/tts.js'
import { activeBucketId } from './lib/prompt.js'
import { truncateTail } from './lib/util.js'

export const name = 'companion-mode'

/** 需要的能力：`timer` 是 ctx.interval 的门票；webServer 在下面用可选 inject 再取。 */
export const inject = ['timer']

const MAX_SESSIONS = 500

/** 宿主注入的机制块（会话信息、技能清单、时间采样等），不是对方说的话。 */
const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g

/** 去掉 `<system-reminder>…</system-reminder>`：里面是 cwd、技能清单等宿主噪声。 */
export function stripSystemReminders(text) {
  return String(text ?? '').replace(SYSTEM_REMINDER_BLOCK, '')
}

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const text = stripSystemReminders(block.text).trim()
    if (text) parts.push(text)
  }
  return parts.join('\n').trim()
}

/**
 * 这条用户消息是不是 IM 入站（QQ 等）发来的。
 *
 * 桌面端（Web GUI / 桌面客户端）的 user-rpc 消息带 `source.rpcId`；QQ 网关入站
 * 不带。注意宿主自己注入的 `<system-reminder>` 消息也不带 `rpcId`，所以判定前
 * 必须先剥掉机制块（`textOfContent` 已经做了，空正文的消息直接不算）。
 */
export function isImMessage(event) {
  const source = event?.data?.source
  return !(source && typeof source.rpcId === 'string' && source.rpcId)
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
 * 采集范围（这是本插件最容易越界的地方）：
 * - 只认 `presets` 里的 agent 预设（默认只有 bundle 注册的 `companion`）。
 *   同一个 DSH 里用 `standard` 等预设跑的开发/工程会话与伴侣无关，一条都不采。
 * - `scope === 'im'`（默认）时只采 IM 入站会话：桌面端的 user-rpc 消息带
 *   `source.rpcId`，直接跳过；QQ 网关入站不带。所以 Web GUI 里就算选了伴侣
 *   预设，也不会被采集。
 * - 子 agent / 侧聊会话不参与。
 *
 * - 任何 user/assistant 消息都会刷新 `lastMessageAt`（包括只有工具调用的那几步），
 *   长轮次里不会因为「最后一条文本是用户那句」而误判一轮结束。
 * - 一段对话的「窗口锚点」`windowStartedAt` 只在该窗口第一条 **用户** 消息上写一次；
 *   分析成功应用后清零，下一条用户消息重新开窗。
 * - 只有真正带文本的消息才追加进 `transcript`；纯机制消息（`<system-reminder>`、
 *   纯图片）不建记录、不开窗。
 * - `userKey` 是会话所属的 QQ 对端（由 `lib/identity.js` 解析）；不传时记为本机桶。
 * @returns {Promise<{recorded: boolean, role?: string}>}
 */
export async function recordSessionEvent({
  store,
  session,
  event,
  at,
  maxSessions = MAX_SESSIONS,
  presets = CAPTURE_PRESETS,
  scope = undefined,
  userKey = undefined,
}) {
  const header = session?.header
  if (!header?.id) return { recorded: false }
  if (header.origin === 'subagent' || header.origin === 'side') return { recorded: false }
  const preset = String(header.agentPreset ?? '')
  if (!Array.isArray(presets) || !presets.includes(preset)) return { recorded: false }
  const snapshot = store.read()
  const captureScope = scope ?? snapshot?.ui?.analysis?.scope ?? CAPTURE_SCOPE_DEFAULT
  const type = event?.type
  let role
  let text = ''
  if (type === 'user/message') {
    role = 'user'
    if (captureScope === 'im' && !isImMessage(event)) return { recorded: false }
    text = textOfContent(event?.data?.content)
    // 纯机制消息（只有 system-reminder / 图片）不算对方说话：不建记录、不开窗。
    if (!text) return { recorded: false }
  } else if (type === 'assistant/message') {
    role = 'assistant'
    text = textOfContent(event?.data?.message?.content)
    // 没有用户消息打底的会话不建记录（例如插件加载前就开始的会话）。
    if (!snapshot?.sessions?.[header.id]) return { recorded: false }
  } else {
    return { recorded: false }
  }
  const timestamp = Number(event?.time) > 0 ? Number(event.time) : at
  const seq = Number(event?.seq) > 0 ? Number(event.seq) : 0
  const cardId = activeBucketId(snapshot)
  const owner = normalizeUserKey(userKey)
  await store.mutate((current) => {
    const record = current.sessions[header.id] ?? {
      sessionId: header.id,
      cardId,
      userKey: owner,
      im: true,
      preset,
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
    record.userKey = owner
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

export async function apply(ctx, config = {}) {
  const dir = resolveDataDir(config)
  let logger
  try {
    logger = ctx.logger?.('companion-mode')
  } catch {
    logger = undefined
  }
  const store = createStore({ dir, logger })
  store.read()
  // v1 → v2：内存里已经丢掉了旧会话记录，这里补写一次，让磁盘上的开发对话
  // 也立刻消失（否则要等下一条 QQ 消息触发写入）。
  if (store.needsPersist?.()) {
    void store.mutate((snapshot) => snapshot).catch((error) => {
      logger?.warn?.(`companion-mode: 迁移写回失败：${error?.message ?? error}`)
    })
  }

  // ── 多用户身份 ────────────────────────────────────────────────────────────
  // 只读 qqbot 的 model-prefs.json；解析不到就回落到本机桶，行为与旧版一致。
  const resolver = createUserResolver({
    config,
    home: typeof config.home === 'string' ? config.home : undefined,
    logger,
  })
  try {
    await migrateLegacyUsers({ store, resolver, logger })
  } catch (error) {
    logger?.warn?.(`companion-mode: 用户迁移失败：${error?.message ?? error}`)
  }
  // 显式关闭隔离后，旧会话记录里的 QQ userKey 也要收回本机桶；否则分析仍会
  // 按旧身份落桶，与「关掉隔离」的预期不一致。重新打开时迁移会再从 prefs 补回。
  if (!resolver.enabled) {
    try {
      await store.mutate((snapshot) => {
        for (const record of Object.values(snapshot.sessions ?? {})) {
          if (record.userKey !== 'local') record.userKey = 'local'
        }
        return snapshot
      })
    } catch (error) {
      logger?.warn?.(`companion-mode: 关闭隔离时重置会话身份失败：${error?.message ?? error}`)
    }
  }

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
    analyzer,
    resolver,
    now,
    random,
    logger,
    credentials: {
      describe: (ref) => getService('credentials')?.describe?.(ref) ?? Promise.resolve({ configured: false }),
      set: (ref, value) => getService('credentials')?.set?.(ref, value) ?? Promise.reject(new Error('凭据服务不可用')),
      unset: (ref) => getService('credentials')?.unset?.(ref) ?? Promise.resolve(),
    },
  })

  // ── 会话采集 ───────────────────────────────────────────────────────────────
  // 只采伴侣预设的会话；`capturePresets` 允许 profile 侧改（例如预设被复制成别的 id）。
  const capturePresets =
    Array.isArray(config.capturePresets) && config.capturePresets.length > 0
      ? config.capturePresets.map((value) => String(value))
      : [...CAPTURE_PRESETS]
  const onSessionEvent = (session, event) => {
    const sessionId = session?.header?.id
    const resolved =
      (sessionId ? resolver.resolveSessionUser(sessionId) : undefined) ??
      (sessionId ? store.read()?.sessions?.[sessionId]?.userKey : undefined)
    void recordSessionEvent({
      store,
      session,
      event,
      at: now(),
      presets: capturePresets,
      userKey: resolved,
    }).catch((error) => logger?.warn?.(`companion-mode: 会话记录写入失败：${error?.message ?? error}`))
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
      // qqbot 的映射文件可能在本插件启动后才出现（第一次收到 QQ 消息时）：
      // 未完成旧数据归属时每个 tick 重试一次，成功后会写入 meta 标记。
      if (!store.read()?.meta?.userIsolation?.assignedAt) {
        try {
          await migrateLegacyUsers({ store, resolver, logger })
        } catch (error) {
          logger?.warn?.(`companion-mode: 用户迁移重试失败：${error?.message ?? error}`)
        }
      }
      const outcome = await runTick({ store, analyzer, now, random, analyzeAfterMs, logger })
      if (outcome.due > 0 || outcome.applied > 0 || outcome.reviewDue > 0) {
        logger?.info?.(
          `companion-mode: 分析扫描 到期=${outcome.due} 应用=${outcome.applied} 跳过=${outcome.skipped} 情绪重掷=${outcome.rerolled} 复盘=${outcome.reviewApplied}/${outcome.reviewDue}`,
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
  logger?.info?.(
    `companion-mode: 多用户隔离 ${resolver.enabled ? '开启' : '关闭'}（qqbot 数据 ${resolver.dataDir}，已识别 ${resolver.listUsers().length} 个用户）`,
  )
}

export default { name, inject, apply }
