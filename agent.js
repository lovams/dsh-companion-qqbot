/**
 * 伴侣模式 · 预设内插件（`dsh-companion-qqbot/agent`）。
 *
 * 只做以下事情，并且都限制在本 agent 作用域内，不影响其它会话：
 *   1. 注册稳定系统提示词片段与人设贡献，并把状态/沉默/记忆/表情包放进
 *      DSH 的运行时上下文（0.2.x 没有 context() 时回落到单个动态片段）
 *   2. 给每条入站用户消息末尾打一分钟级时间戳（`agent/pre-step`）
 *   3. 按开关注册/注销 `companion_speak` 语音工具（0.2.3 起没有 `{ when }`）
 *   4. 按开关注册/注销 `companion_sticker` 表情包工具（开启且填了文件夹时可见）
 *   5. 全工具模式：按 agent 作用域 deny / 放开工程向工具
 */
import fs from 'node:fs'
import path from 'node:path'

import { createStore, resolveDataDir } from './lib/store.js'
import { createUserResolver } from './lib/identity.js'
import { FULL_ONLY_TOOLS } from './lib/defaults.js'
import {
  buildPromptText,
  buildRuntimeContextText,
  buildSystemPromptText,
  RUNTIME_CONTEXT_NAME,
  RUNTIME_CONTEXT_ORDER,
  SECTION_NAME,
  SECTION_ORDER,
} from './lib/prompt.js'
import { findSticker, prepareStickerFile, scanStickerDir, STICKER_TOOL_NAME, stickerNextAction } from './lib/sticker.js'
import { stampMessage } from './lib/timestamp.js'
import { toneIds } from './lib/tones.js'
import { createTtsEngine, keyChain } from './lib/tts.js'
import { createInterval } from './lib/timer.js'
import { nextActionText, ensureDeliverable, QQ_SEND_TOOL, resolveOutboundDir, qqPluginHome } from './lib/voice.js'

export const name = 'companion-prompt'

/** 需要 systemPrompt 注册片段，需要 tools 注册语音/表情包工具；`timer` 是可选服务，缺失时回退到 Node 定时器。 */
export const inject = ['systemPrompt', 'tools']

/** 开关变化到工具注册/注销之间允许的最大延迟（毫秒）。 */
const TOOL_SYNC_MS = 1000

export function apply(ctx, config = {}) {
  const dir = resolveDataDir(config)
  let logger
  try {
    logger = ctx.logger?.('companion-mode')
  } catch {
    logger = undefined
  }
  const store = createStore({ dir, logger })
  const now = typeof config.now === 'function' ? config.now : Date.now
  const random = typeof config.random === 'function' ? config.random : Math.random
  const resolver = createUserResolver({
    config,
    home: typeof config.home === 'string' ? config.home : undefined,
    logger,
  })

  // `assemble(context)` 里的 `context.session` 是首选来源，但老宿主（0.2.2 系列）
  // 的片段回调不一定带 context。预设插件按 agent 作用域挂载，`agent/created`
  // 只会在这一步发布时触发一次（含 resume / fork / clear），用它兜底绑定会话 id。
  let boundSessionId = ''
  ctx.effect(() => {
    const off = ctx.on('agent/created', (payload) => {
      const sessionId = payload?.agent?.session?.id
      if (typeof sessionId === 'string' && sessionId) boundSessionId = sessionId
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'companion-mode: bind agent session')

  /**
   * 当前会话属于哪个 QQ 对端。
   *
   * 提示词片段每次 assemble 都会拿到 `context.session`；优先用 qqbot 的映射文件
   * （第一条消息之前就已落盘），其次用宿主侧采集时写进 store 的 `userKey`。
   * 都拿不到就返回 undefined → 本机桶（与旧版一致）。
   */
  const userKeyForSession = (session) => {
    const sessionId = session?.id ?? boundSessionId
    if (!sessionId) return undefined
    return resolver.resolveSessionUser(sessionId) ?? store.read()?.sessions?.[sessionId]?.userKey
  }

  const getService = (key) => {
    try {
      return ctx.get(key)
    } catch {
      return undefined
    }
  }

  // ── 全工具模式：按 agent 作用域加/撤工程向工具的遮罩 ───────────────────────
  //
  // 预设里挂了全部工具插件，但聊天模式必须在「每个 agent 自己的 scope」里
  // deny。不要改到本插件自己的 preset scope：companion-prompt 和那些工具插件
  // 同属预设 scope，restrict 只约束从祖先继承来的工具，管不到同层注册的工具。
  // agent.ctx.tools.restrict 才是每个 agent 的独立作用域；开关打开时 disposer
  // 撤掉遮罩，下一次 model step 就能看到完整工具集。
  const presetId = typeof config.presetId === 'string' && config.presetId.trim() ? config.presetId.trim() : 'companion'
  const toolMasks = new Map() // agent -> { dispose, failed }

  const agentBelongs = (agent) => String(agent?.session?.header?.agentPreset ?? '') === presetId

  /**
   * 当前 agent 能看到的完整工程向工具名。
   *
   * 0.3.x 的 restrict 允许 deny 尚不存在的名字（PTC 根下 getAll 只列 run_code），
   * 所以直接给完整名单；0.2.x 的 restrict 会拒绝未知名字，且没有 getAll，
   * 只能从 definitions(agent) 里挑出真实存在的那部分。旧 version 的未知名字
   * 若被传进去会让整次 restrict 抛错，导致聊天模式反向暴露全部工具。
   */
  const denyNamesForAgent = (agent) => {
    const tools = agent?.ctx?.tools
    if (!tools) return []
    if (typeof tools.getAll === 'function') return FULL_ONLY_TOOLS
    if (typeof tools.definitions === 'function') {
      try {
        const names = new Set(tools.definitions(agent).map((definition) => definition?.name))
        return FULL_ONLY_TOOLS.filter((name) => names.has(name))
      } catch {
        return []
      }
    }
    return FULL_ONLY_TOOLS
  }

  const toolMaskEntry = (agent) => {
    let entry = toolMasks.get(agent)
    if (!entry) {
      entry = { dispose: null, denyKey: '', failedKey: '' }
      toolMasks.set(agent, entry)
    }
    return entry
  }

  const releaseToolMask = (entry) => {
    if (!entry) return
    if (entry.dispose) {
      try {
        entry.dispose()
      } catch {}
      entry.dispose = null
    }
    entry.denyKey = ''
    entry.failedKey = ''
  }

  const applyToolMask = (agent, entry) => {
    if (!entry) return
    const tools = agent?.ctx?.tools
    if (!tools || typeof tools.restrict !== 'function') return
    const deny = denyNamesForAgent(agent)
    const key = deny.join('\u0000')
    if (entry.dispose && entry.denyKey === key) return
    if (entry.failedKey === key) return
    if (entry.dispose) {
      try {
        entry.dispose()
      } catch {}
      entry.dispose = null
      entry.denyKey = ''
    }
    if (deny.length === 0) return
    try {
      entry.dispose = tools.restrict({ deny })
      entry.denyKey = key
      entry.failedKey = ''
    } catch (error) {
      entry.failedKey = key
      logger?.warn?.(`companion-mode: 给 agent 加工具限制失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const trackAgent = (agent, trusted = false) => {
    if (!agent) return undefined
    const preset = agent.session?.header?.agentPreset
    // 事件监听本身是 preset 作用域的；`trusted` 只是容忍没有 header 的旧测试/旧宿主。
    // 有 header 且明确属于别的预设时，即使事件冒泡过来也不能动它。
    if (preset !== undefined && String(preset) !== presetId) return undefined
    if (preset === undefined && !trusted) return undefined
    return toolMaskEntry(agent)
  }

  const syncAgentToolMasks = (snapshot) => {
    const full = snapshot?.ui?.tools?.full === true
    // 插件热重载或已有会话时，事件不一定补发；从活的 agent 列表补登记。
    const agentsService = getService('agents')
    if (typeof agentsService?.list === 'function') {
      let live = []
      try {
        live = agentsService.list()
      } catch {}
      for (const agent of live) {
        if (agentBelongs(agent)) toolMaskEntry(agent)
      }
    }
    for (const [agent, entry] of toolMasks) {
      if (full) releaseToolMask(entry)
      else applyToolMask(agent, entry)
    }
  }

  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      const entry = trackAgent(agent, true)
      if (!entry) return
      let snapshot
      try {
        snapshot = store.read()
      } catch {
        return
      }
      if (snapshot?.ui?.tools?.full === true) releaseToolMask(entry)
      else applyToolMask(agent, entry)
    })
    const offDisposed = ctx.on('agent/disposed', (payload) => {
      const agent = payload?.agent
      const entry = toolMasks.get(agent)
      if (!entry) return
      releaseToolMask(entry)
      toolMasks.delete(agent)
    })
    return () => {
      if (typeof offCreated === 'function') offCreated()
      if (typeof offDisposed === 'function') offDisposed()
      for (const entry of toolMasks.values()) releaseToolMask(entry)
      toolMasks.clear()
    }
  }, 'companion-mode: full tool masks')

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

  // ── 提示词贡献 ────────────────────────────────────────────────────────────
  //
  // 稳定的固定条目 / 人设 / 规则放进系统提示词；状态、沉默骰子、长期记忆、
  // 表情包每轮都可能变，0.3.x 起改由 `systemPrompt.context` 承载。DSH 只会在
  // 内容真的变化时把它记成运行时上下文快照，不会再把「本轮沉默」当成
  // companion:preset 的整段替换，每次对话都追加一条 system prompt update。
  // 0.2.x 没有 context() 时回落到单个片段，行为与之前一致。
  const runtimeContextSupported = typeof ctx.systemPrompt.context === 'function'
  const promptOptions = (context) => ({
    silenceRoll: random(),
    userKey: userKeyForSession(context?.session),
  })
  const readPrompt = (context, builder) => {
    try {
      return builder(store.read(), promptOptions(context))
    } catch (error) {
      logger?.warn?.(`companion-mode: 组装提示词失败：${error?.message ?? error}`)
      return ''
    }
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        // 人设卡正文是用户自由输入，可能包含 {{…}}；关掉插值避免组装报错。
        interpolate: false,
        text: (context) => readPrompt(context, runtimeContextSupported ? buildSystemPromptText : buildPromptText),
      }),
    'companion-mode: prompt section',
  )

  if (runtimeContextSupported) {
    ctx.effect(
      () =>
        ctx.systemPrompt.context({
          name: RUNTIME_CONTEXT_NAME,
          order: RUNTIME_CONTEXT_ORDER,
          // 记忆正文、表情包文件名同样是用户可写内容，不能参与 {{…}} 插值。
          interpolate: false,
          // 伴侣的状态/记忆是角色行为的一部分，不随宿主的可选运行时上下文开关关闭。
          required: true,
          text: (context) => readPrompt(context, buildRuntimeContextText),
        }),
      'companion-mode: runtime context',
    )
  }

  // ── 消息时间戳 ────────────────────────────────────────────────────────────
  //
  // 模型自己看不见「这条消息是几点说的」。这里在 pre-step 里给**本步新进来的**
  // 用户消息末尾追加 `[发送时间 2026-11-30 16:20 周一]`：宿主会把 decision.messages
  // 写成不可变的 `user/message` 事件（且只写 firstAttempt），因此每条消息只会打一次戳，
  // 之后每轮请求带的是同一份字节 —— 纯追加，不破坏前缀缓存。
  //
  // 第 2 步及以后 `payload.messages` 为空、`decision.messages` 里没有 `kind:'user'`
  // 的消息，所以不需要额外的去重状态。`timeStamp: 'all'` 连桌面端一起打，
  // `timeStamp: false` 整个关掉。
  ctx.effect(
    () =>
      ctx.on('agent/pre-step', async (_payload, next) => {
        // 兜底：正常情况下 1 秒轮询已完成同步；开关刚变化时这里补一次。
        syncTools()
        const decision = await next()
        if (decision.kind !== 'enter') return decision
        if (config.timeStamp === false) return decision
        const at = now()
        const imOnly = config.timeStamp !== 'all'
        let changed = false
        const messages = decision.messages.map((message) => {
          const stamped = stampMessage(message, at, { imOnly })
          if (stamped !== message) changed = true
          return stamped
        })
        return changed ? { ...decision, messages } : decision
      }),
    'companion-mode: time stamp',
  )

  // ── 语音工具 ──────────────────────────────────────────────────────────────
  const speakTool = {
    name: 'companion_speak',
    description:
      `把一句话合成为语音文件并落盘，返回 file_path。可用 \`tone\` 选一种预设语气（见系统提示词里的语气菜单），不传就用日常语气。**它不负责发送**：拿到 file_path 后，你必须再调用 ${QQ_SEND_TOOL} 把这个文件发出去（QQ 会话），或者用 present 交付。只在对方要求语音、或这句话用声音表达更自然时使用；一次只发一小段（一两句）。失败时不要反复重试，改用文字继续。`,
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要合成的文本，一到两句，不要带 Markdown、表情符号或括号里的语气标注。',
        },
        tone: {
          type: 'string',
          enum: toneIds(),
          description: '语气预设 id（见系统提示词的「可用语气」）。省略则用日常语气。',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          file_path: { type: 'string' },
          bytes: { type: 'integer' },
          channel: { type: 'string' },
          next_action: { type: 'string' },
        },
        required: ['ok', 'file_path', 'bytes', 'next_action'],
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `语音已生成：${value?.file_path ?? '(未知路径)'}（${value?.bytes ?? 0} 字节）。${
            value?.next_action ?? `请调用 ${QQ_SEND_TOOL} 发送这个文件。`
          }`,
        },
      ],
    },
    async execute(args) {
      const snapshot = store.read()
      const voice = snapshot.ui.voice
      if (!voice.enabled) throw new Error('语音功能未开启，请先在「伴侣模式 → 语音」里打开总开关')
      const text = String(args?.text ?? '').trim()
      if (!text) throw new Error('text 不能为空')
      const outbound = resolveOutboundDir({ dataDir: dir, home: config.home })
      let result
      try {
        result = await engine.synthesizeToFile({
          text,
          tone: args?.tone,
          voice,
          audioRefs: snapshot.audioRefs,
          dir: outbound.dir,
          now,
        })
      } catch (error) {
        throw new Error(`语音合成失败：${error instanceof Error ? error.message : String(error)}`)
      }
      // 兜底：QQ 的发送白名单只认 media 根，越界的路径先搬进去再说。
      const deliverable =
        outbound.channel === 'qqbot'
          ? ensureDeliverable({ file: result.file, root: path.join(qqPluginHome(config.home), 'media') })
          : { file: result.file, moved: false }
      return {
        ok: true,
        file_path: deliverable.file,
        bytes: result.bytes,
        channel: outbound.channel,
        next_action: nextActionText(outbound.channel, deliverable.file),
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '合成语音', kind: 'other', rawInput: args }),
  }

  // ── 表情包工具 ────────────────────────────────────────────────────────────
  //
  // 和语音一样只准备文件、不嵌套调用发送工具：qqbot 的发送目标是在模型自己
  // 那一轮的工具调用里反查的，插件嵌套调用会「看起来成功、实际发不出去」。
  // 表情包文件夹可能不在 QQ 发送白名单里，所以先复制进 media 根再说。
  const stickerTool = {
    name: STICKER_TOOL_NAME,
    description:
      `从用户设置的表情包文件夹里挑一张图片，复制到可发送的位置并返回 file_path。**它不负责发送**：拿到路径后必须再调用 ${QQ_SEND_TOOL}（QQ 会话）或 present。\`name\` 优先用系统提示词「表情包」列表里的文件名（扩展名可省略）。只在情绪明显、想用图片回应时使用；一轮对话最多一张。`,
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '表情包文件名，来自系统提示词「表情包」列表；扩展名可省略。',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          file_path: { type: 'string' },
          name: { type: 'string' },
          bytes: { type: 'integer' },
          channel: { type: 'string' },
          next_action: { type: 'string' },
        },
        required: ['ok', 'file_path', 'name', 'bytes', 'next_action'],
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `表情包已准备好：${value?.name ?? ''} → ${value?.file_path ?? '(未知路径)'}。${
            value?.next_action ?? `请调用 ${QQ_SEND_TOOL} 发送这个文件。`
          }`,
        },
      ],
    },
    async execute(args) {
      const snapshot = store.read()
      const sticker = snapshot.ui.sticker
      if (!sticker.enabled) throw new Error('表情包功能未开启，请先在「伴侣模式 → 表情包」里打开并填写文件夹')
      if (!sticker.dir) throw new Error('还没有设置表情包文件夹，请先在「伴侣模式 → 表情包」里填写目录')
      const listing = scanStickerDir(sticker.dir)
      if (!listing.ok) throw new Error(`表情包文件夹不可用：${listing.error ?? '未知原因'}`)
      if (listing.names.length === 0) throw new Error('表情包文件夹里没有支持格式的图片')
      const matched = findSticker(args?.name, listing.names)
      if (!matched) {
        throw new Error(
          `没有找到这张表情包：${String(args?.name ?? '')}。可用：${listing.names.slice(0, 20).join('、')}`,
        )
      }
      const source = path.join(sticker.dir, matched)
      const outbound = resolveOutboundDir({ dataDir: dir, home: config.home })
      // 没有 QQ 插件时落到数据目录，别把表情包塞进 audio/ 里。
      const root = outbound.channel === 'qqbot' ? outbound.dir : dir
      const prepared = prepareStickerFile({ source, name: matched, root })
      let bytes = 0
      try {
        bytes = fs.statSync(prepared.file).size
      } catch {}
      return {
        ok: true,
        file_path: prepared.file,
        name: matched,
        bytes,
        channel: outbound.channel,
        next_action: stickerNextAction(outbound.channel, prepared.file),
      }
    },
    presentCall: (args) => ({ card: 'generic', title: '准备表情包', kind: 'other', rawInput: args }),
  }

  // ── 条件工具：注册 / 注销 ─────────────────────────────────────────────────
  //
  // 0.2.3 起 `ctx.tools.register(tool)` 只有一个参数，旧的 `{ when }` 会被静默忽略。
  // 这里自己对齐「期望状态」与「已注册状态」：开启时注册，关闭时调用 disposer。
  const registrations = { speak: undefined, sticker: undefined }

  const register = (tool) => {
    try {
      return ctx.tools.register(tool)
    } catch (error) {
      logger?.warn?.(`companion-mode: 注册工具 ${tool.name} 失败：${error?.message ?? error}`)
      return undefined
    }
  }

  const unregister = (key) => {
    if (!registrations[key]) return
    try {
      registrations[key]()
    } catch {}
    registrations[key] = undefined
  }

  /** 让已注册的工具集合与当前设置一致；任何一步失败都不影响另一步。 */
  const syncTools = () => {
    let snapshot
    try {
      snapshot = store.read()
    } catch {
      return
    }
    const voiceOn = snapshot?.ui?.voice?.enabled === true
    const sticker = snapshot?.ui?.sticker
    const stickerOn = sticker?.enabled === true && Boolean(sticker.dir)

    if (voiceOn && !registrations.speak) registrations.speak = register(speakTool)
    else if (!voiceOn) unregister('speak')

    if (stickerOn && !registrations.sticker) registrations.sticker = register(stickerTool)
    else if (!stickerOn) unregister('sticker')

    syncAgentToolMasks(snapshot)
  }

  // 必须轮询而不是只在 pre-step 同步：`ToolStep.capture` 发生在 `agent/pre-step` 之前，
  // 用户刚打开开关时，只靠 pre-step 会让下一步仍然看不到工具。
  ctx.effect(() => {
    syncTools()
    const dispose = createInterval(ctx, syncTools, TOOL_SYNC_MS)
    return () => {
      try {
        dispose?.()
      } catch {}
      unregister('speak')
      unregister('sticker')
    }
  }, 'companion-mode: conditional tools')

  logger?.info?.(`companion-mode: 预设插件已挂载（数据目录 ${dir}）`)
}

export default { name, inject, apply }
