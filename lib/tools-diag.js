/**
 * 全工具模式挂载自检。
 *
 * 设置页只改了 store 里的开关，用户看不到宿主 agent 作用域里到底生效没有。
 * 这里从活的 agents 服务读取每个伴侣会话**当前真正可见**的工具名，交给设置页
 * 的「挂载自检」按钮判断：
 *   - 全工具模式打开：应看到 `apply_patch` / `todo_write` / `skill` 等工程向工具；
 *   - 聊天模式：这些名字应被 agent 作用域的 deny 遮罩隐藏。
 *
 * 不写任何状态，也不调用工具；只用 `agent.ctx.tools.getAll(agent)`，与模型步骤
 * 使用同一份作用域视图（见 dsh-agent-loop 的 `ToolStep.capture`）。
 */
import { FULL_ONLY_TOOLS } from './defaults.js'

/** 读取一个 agent 当前可见的工具名；不同宿主版本的回退接口与失败都转成 error。 */
function visibleToolNames(agent) {
  const tools = agent?.ctx?.tools
  if (!tools) return { names: [], error: '当前宿主没有可用的工具作用域' }
  try {
    if (typeof tools.getAll === 'function') {
      const definitions = tools.getAll(agent)
      const list = Array.isArray(definitions) ? definitions : []
      return {
        names: list.map((definition) => String(definition?.name ?? '')).filter(Boolean),
      }
    }
    if (typeof tools.definitions === 'function') {
      const definitions = tools.definitions(agent)
      const list = Array.isArray(definitions) ? definitions : []
      return {
        names: list.map((definition) => String(definition?.name ?? '')).filter(Boolean),
      }
    }
  } catch (error) {
    return { names: [], error: error instanceof Error ? error.message : String(error) }
  }
  return { names: [], error: '当前宿主没有可用的工具列表接口' }
}

/**
 * 创建自检函数。
 * @param {object} options
 * @param {(key: string) => any} options.getService 宿主上下文里的 `ctx.get`
 * @param {string} [options.presetId] 要检查的预设 id（默认 `companion`）
 * @param {readonly string[]} [options.fullOnlyTools] 预期被遮罩的工程向工具名
 * @param {number} [options.maxSessions] 最多返回多少个会话
 */
export function createToolDiagnostics({
  getService,
  presetId = 'companion',
  fullOnlyTools = FULL_ONLY_TOOLS,
  maxSessions = 8,
} = {}) {
  const preset = String(presetId || 'companion').trim() || 'companion'
  const wanted = new Set(Array.isArray(fullOnlyTools) ? fullOnlyTools : [])
  const limit = Number.isFinite(maxSessions) && maxSessions > 0 ? Math.floor(maxSessions) : 8

  return function diagnose() {
    let agents
    try {
      agents = typeof getService === 'function' ? getService('agents') : undefined
    } catch {
      agents = undefined
    }
    if (!agents || typeof agents.list !== 'function') {
      return {
        available: false,
        presetId: preset,
        total: 0,
        sessions: [],
        note: '当前宿主没有 agents 服务，无法检查正在运行的会话。',
      }
    }

    let live = []
    try {
      live = agents.list()
    } catch (error) {
      return {
        available: false,
        presetId: preset,
        total: 0,
        sessions: [],
        note: `读取运行中的会话失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }

    const sessions = []
    for (const agent of Array.isArray(live) ? live : []) {
      const header = agent?.session?.header
      if (!header) continue
      if (String(header.agentPreset ?? '') !== preset) continue
      const origin = String(header.origin ?? '')
      if (origin === 'subagent' || origin === 'side') continue
      const { names, error } = visibleToolNames(agent)
      const fullOnlyVisible = names.filter((name) => wanted.has(name))
      sessions.push({
        sessionId: String(agent?.session?.id ?? agent?.id ?? ''),
        toolCount: names.length,
        // 只带前 8 个名字，避免把整份工具表写进设置页响应；工程向工具单独列全。
        sample: names.slice(0, 8),
        fullOnlyVisible,
        ...(error ? { error } : {}),
      })
    }

    return {
      available: true,
      presetId: preset,
      total: sessions.length,
      sessions: sessions.slice(0, limit),
    }
  }
}
