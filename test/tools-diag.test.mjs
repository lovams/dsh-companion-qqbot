/**
 * 全工具挂载自检的离线用例。
 *
 * 只验证「从活的 agent 作用域读工具名并归类」这一层，不模拟 DSH 的提示词装配。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { FULL_ONLY_TOOLS } from '../lib/defaults.js'
import { createToolDiagnostics } from '../lib/tools-diag.js'

/** 造一个带 session.header 与 `agent.ctx.tools.getAll` 的假 agent。 */
function fakeAgent({ id = 's1', preset = 'companion', origin, tools, getAll = true, definitions = false } = {}) {
  const agent = {
    id: `agent-${id}`,
    session: {
      id,
      header: { id, agentPreset: preset, ...(origin ? { origin } : {}) },
    },
    ctx: {
      tools: {
        ...(getAll
          ? {
              getAll(scope) {
                assert.equal(scope, agent, '必须用该 agent 自己的作用域读取')
                return (tools ?? []).map((name) => ({ name }))
              },
            }
          : {}),
        ...(definitions
          ? {
              definitions(scope) {
                assert.equal(scope, agent)
                return (tools ?? []).map((name) => ({ name }))
              },
            }
          : {}),
      },
    },
  }
  return agent
}

test('挂载自检：没有 agents 服务时明确返回不可用', () => {
  const diagnose = createToolDiagnostics({ getService: () => undefined })
  const result = diagnose()
  assert.equal(result.available, false)
  assert.equal(result.sessions.length, 0)
  assert.match(result.note, /agents 服务/)

  const throwing = createToolDiagnostics({
    getService: () => ({
      list() {
        throw new Error('boom')
      },
    }),
  })
  const failed = throwing()
  assert.equal(failed.available, false)
  assert.match(failed.note, /boom/)
})

test('挂载自检：只列当前预设的顶层会话，并识别工程向工具', () => {
  const companion = fakeAgent({
    id: 'c1',
    tools: ['read', 'bash', 'apply_patch', 'todo_write', 'skill', 'workflow'],
  })
  const standard = fakeAgent({ id: 's1', preset: 'standard', tools: ['read', 'apply_patch'] })
  const child = fakeAgent({ id: 'c2', origin: 'subagent', tools: ['apply_patch'] })
  const side = fakeAgent({ id: 'c3', origin: 'side', tools: ['apply_patch'] })
  const diagnose = createToolDiagnostics({
    getService: (key) => (key === 'agents' ? { list: () => [companion, standard, child, side] } : undefined),
  })

  const result = diagnose()
  assert.equal(result.available, true)
  assert.equal(result.presetId, 'companion')
  assert.equal(result.total, 1, '标准预设、子 agent、侧聊都不能算进来')
  assert.equal(result.sessions.length, 1)
  const [session] = result.sessions
  assert.equal(session.sessionId, 'c1')
  assert.equal(session.toolCount, 6)
  assert.deepEqual(session.fullOnlyVisible, ['apply_patch', 'todo_write', 'skill', 'workflow'])
  assert.equal(session.error, undefined)
})

test('挂载自检：聊天模式遮罩目录里只看到聊天工具时 fullOnlyVisible 为空', () => {
  const agent = fakeAgent({ id: 'c1', tools: ['read', 'bash', 'web_search'] })
  const diagnose = createToolDiagnostics({
    getService: () => ({ list: () => [agent] }),
  })
  const [session] = diagnose().sessions
  assert.deepEqual(session.fullOnlyVisible, [])
  assert.equal(session.toolCount, 3)
})

test('挂载自检：旧宿主没有 getAll 时用 definitions，读不到时记 error 而不抛', () => {
  const old = fakeAgent({ id: 'old', tools: ['apply_patch'], getAll: false, definitions: true })
  const broken = {
    session: { id: 'broken', header: { agentPreset: 'companion' } },
    ctx: {
      tools: {
        getAll() {
          throw new Error('root unavailable')
        },
      },
    },
  }
  const noTools = {
    session: { id: 'none', header: { agentPreset: 'companion' } },
  }
  const diagnose = createToolDiagnostics({
    getService: () => ({ list: () => [old, broken, noTools] }),
  })
  const result = diagnose()
  assert.equal(result.sessions.length, 3)
  assert.deepEqual(result.sessions[0].fullOnlyVisible, ['apply_patch'])
  assert.equal(result.sessions[1].toolCount, 0)
  assert.match(result.sessions[1].error, /root unavailable/)
  assert.match(result.sessions[2].error, /没有可用的工具作用域/)
})

test('挂载自检：返回数量有上限，但 total 保持真实', () => {
  const agents = Array.from({ length: 12 }, (_, index) =>
    fakeAgent({ id: `c${index}`, tools: ['apply_patch'] }),
  )
  const diagnose = createToolDiagnostics({
    getService: () => ({ list: () => agents }),
    maxSessions: 3,
  })
  const result = diagnose()
  assert.equal(result.total, 12)
  assert.equal(result.sessions.length, 3)
})

test('FULL_ONLY_TOOLS 名单包含自检页会提示的几个代表工具', () => {
  for (const name of ['apply_patch', 'todo_write', 'skill', 'workflow', 'subagent']) {
    assert.ok(FULL_ONLY_TOOLS.includes(name))
  }
})
