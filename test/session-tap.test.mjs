/**
 * 会话采集：用真实的 store + 合成的 session/event 验证
 *   - user/assistant 文本进入 transcript
 *   - 只有工具调用的 assistant 步骤也刷新 lastMessageAt（长轮次不误判空闲）
 *   - 采集范围：只认伴侣预设；默认只采 IM 入站会话（桌面端带 rpcId 的消息不采）
 *   - `<system-reminder>` 机制块不进入 transcript
 *   - 子 agent / 侧聊会话被忽略
 *   - 会话数量上限
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { appendTranscript, recordSessionEvent } from '../index.js'
import { createStore } from '../lib/store.js'
import { initialEmotion } from '../lib/state.js'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-tap-'))
  const store = createStore({ dir })
  return { dir, store }
}

const session = (id = 's1', extra = {}) => ({ header: { id, origin: undefined, agentPreset: 'companion', ...extra } })
const userEvent = (text, seq = 1, time = 1000) => ({
  type: 'user/message',
  seq,
  time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const desktopUserEvent = (text, seq = 1, time = 1000) => ({
  type: 'user/message',
  seq,
  time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-1' } },
})
const assistantEvent = (text, seq = 2, time = 2000) => ({
  type: 'assistant/message',
  seq,
  time,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
})
const assistantToolOnly = (seq = 3, time = 3000) => ({
  type: 'assistant/message',
  seq,
  time,
  data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } },
})

test('transcript 追加与截尾', () => {
  assert.equal(appendTranscript('', 'user', '你好'), 'user: 你好')
  assert.equal(appendTranscript('user: 你好', 'assistant', '在'), 'user: 你好\nassistant: 在')
  assert.equal(appendTranscript('user: x', 'assistant', '   '), 'user: x')
  const long = appendTranscript('a'.repeat(40000), 'user', 'tail')
  assert.ok(long.length <= 6000 * 4)
  assert.ok(long.endsWith('user: tail'))
})

test('user + assistant 文本依次入表', async () => {
  const { store } = setup()
  await recordSessionEvent({ store, session: session(), event: userEvent('在吗'), at: 1 })
  await recordSessionEvent({ store, session: session(), event: assistantEvent('在的'), at: 2 })
  const record = store.read().sessions.s1
  assert.equal(record.transcript, 'user: 在吗\nassistant: 在的')
  assert.equal(record.userCount, 1)
  assert.equal(record.assistantCount, 1)
  assert.equal(record.lastMessageAt, 2000)
  assert.equal(record.windowStartedAt, 1000, '窗口锚点 = 第一条用户消息的时间')
  assert.equal(record.pendingSeq, 2)
  assert.equal(record.awaitingReply, false)
  assert.equal(record.cardId, 'default')
})

test('只有工具调用的 assistant 步骤：刷新时间但不追加文本', async () => {
  const { store } = setup()
  await recordSessionEvent({ store, session: session(), event: userEvent('帮我跑一下'), at: 1 })
  await recordSessionEvent({ store, session: session(), event: assistantToolOnly(5, 9000), at: 2 })
  const record = store.read().sessions.s1
  assert.equal(record.transcript, 'user: 帮我跑一下')
  assert.equal(record.lastMessageAt, 9000)
  assert.equal(record.pendingSeq, 5)
  assert.equal(record.assistantCount, 1)
  assert.equal(record.awaitingReply, false)
})

test('子 agent 会话被忽略；无关事件被忽略', async () => {
  const { store } = setup()
  await recordSessionEvent({ store, session: session('sub', { origin: 'subagent' }), event: userEvent('x'), at: 1 })
  assert.equal(store.read().sessions.sub, undefined)
  const outcome = await recordSessionEvent({ store, session: session(), event: { type: 'turn/start', seq: 1, time: 1, data: {} }, at: 1 })
  assert.equal(outcome.recorded, false)
  assert.equal(Object.keys(store.read().sessions).length, 0)
})

test('窗口锚点：首条用户消息只记一次，后续消息不重置', async () => {
  const { store } = setup()
  await recordSessionEvent({ store, session: session(), event: userEvent('早', 1, 1000), at: 0 })
  await recordSessionEvent({ store, session: session(), event: assistantEvent('早呀', 2, 2000), at: 0 })
  assert.equal(store.read().sessions.s1.lastMessageAt, 2000)
  assert.equal(store.read().sessions.s1.windowStartedAt, 1000)
  await recordSessionEvent({ store, session: session(), event: userEvent('还在吗', 3, 999999), at: 0 })
  const record = store.read().sessions.s1
  assert.equal(record.lastMessageAt, 999999)
  assert.equal(record.windowStartedAt, 1000, '同一窗口内的新消息不重新计时')
  assert.equal(record.awaitingReply, true)
})

test('窗口锚点：分析完清零后，下一条用户消息重新开窗（AI 主动消息不算）', async () => {
  const { store } = setup()
  await recordSessionEvent({ store, session: session(), event: userEvent('早', 1, 1000), at: 0 })
  await recordSessionEvent({ store, session: session(), event: assistantEvent('早呀', 2, 2000), at: 0 })
  await store.mutate((snapshot) => {
    snapshot.sessions.s1.windowStartedAt = 0
    snapshot.sessions.s1.transcript = ''
    snapshot.sessions.s1.userCount = 0
    snapshot.sessions.s1.assistantCount = 0
    return snapshot
  })
  await recordSessionEvent({ store, session: session(), event: assistantEvent('在忙吗', 3, 5000), at: 0 })
  assert.equal(store.read().sessions.s1.windowStartedAt, 0, 'AI 主动消息不开窗')
  await recordSessionEvent({ store, session: session(), event: userEvent('不忙', 4, 9000), at: 0 })
  assert.equal(store.read().sessions.s1.windowStartedAt, 9000)
})

test('会话上限：超出淘汰最旧', async () => {
  const { store } = setup()
  for (let index = 0; index < 5; index += 1) {
    await recordSessionEvent({
      store,
      session: session(`s${index}`),
      event: userEvent(`m${index}`, 1, index),
      at: 0,
      maxSessions: 3,
    })
  }
  const ids = Object.keys(store.read().sessions)
  assert.equal(ids.length, 3)
  assert.equal(ids.includes('s0'), false)
  assert.equal(ids.includes('s4'), true)
})

test('会话记录跟随当前启用的人设卡', async () => {
  const { store } = setup()
  await store.mutate((snapshot) => {
    snapshot.cards.push({ id: 'c1', name: '小满', body: '', createdAt: 1, updatedAt: 1 })
    snapshot.ui.activeCardId = 'c1'
    snapshot.states.c1 = { affection: 0, broken: false, emotion: initialEmotion(() => 0.5), dayKey: '', tiers: null }
    return snapshot
  })
  await recordSessionEvent({ store, session: session(), event: userEvent('嗨'), at: 1 })
  assert.equal(store.read().sessions.s1.cardId, 'c1')
})

test('采集范围：非伴侣预设的会话一条都不采（开发会话不进入记忆）', async () => {
  const { store } = setup()
  const dev = session('dev', { agentPreset: 'standard' })
  const first = await recordSessionEvent({ store, session: dev, event: userEvent('改一下插件', 1, 1000), at: 1 })
  assert.equal(first.recorded, false)
  await recordSessionEvent({ store, session: dev, event: assistantEvent('改好了', 2, 2000), at: 2 })
  assert.deepEqual(Object.keys(store.read().sessions), [])
  // 没有预设（headless 等）同样不采
  const bare = await recordSessionEvent({ store, session: session('bare', { agentPreset: undefined }), event: userEvent('x'), at: 1 })
  assert.equal(bare.recorded, false)
})

test('采集范围：默认只采 IM 入站会话，桌面端消息（带 rpcId）被跳过', async () => {
  const { store } = setup()
  const desktop = await recordSessionEvent({ store, session: session('d1'), event: desktopUserEvent('帮我调试', 1, 1000), at: 1 })
  assert.equal(desktop.recorded, false)
  await recordSessionEvent({ store, session: session('d1'), event: assistantEvent('好', 2, 2000), at: 2 })
  assert.equal(store.read().sessions.d1, undefined, '桌面会话连 assistant 也不记')

  // scope=preset 时桌面会话也采
  await store.mutate((snapshot) => {
    snapshot.ui.analysis.scope = 'preset'
    return snapshot
  })
  await recordSessionEvent({ store, session: session('d1'), event: desktopUserEvent('帮我调试', 1, 1000), at: 1 })
  assert.equal(store.read().sessions.d1.transcript, 'user: 帮我调试')
})

test('系统机制块（system-reminder）不进入 transcript，也不单独开窗', async () => {
  const { store } = setup()
  const onlyMechanism = await recordSessionEvent({
    store,
    session: session(),
    event: userEvent('<system-reminder>\nCurrent working directory: /home/x\n</system-reminder>', 1, 1000),
    at: 1,
  })
  assert.equal(onlyMechanism.recorded, false)
  assert.equal(store.read().sessions.s1, undefined)

  await recordSessionEvent({
    store,
    session: session(),
    event: userEvent('在吗\n<system-reminder>\nTime sampled: 2026-12-11\n</system-reminder>', 2, 1000),
    at: 1,
  })
  assert.equal(store.read().sessions.s1.transcript, 'user: 在吗')
  assert.equal(store.read().sessions.s1.userCount, 1)
})

test('侧聊（origin=side）与子 agent 一样被忽略', async () => {
  const { store } = setup()
  const outcome = await recordSessionEvent({
    store,
    session: session('side1', { origin: 'side' }),
    event: userEvent('旁白'),
    at: 1,
  })
  assert.equal(outcome.recorded, false)
  assert.equal(store.read().sessions.side1, undefined)
})

// ── 多用户（0.4.0） ─────────────────────────────────────────────────────────

test('会话记录默认属于本机桶；显式 userKey 会被记住并覆盖旧值', async () => {
  const { store } = setup()
  await recordSessionEvent({ store, session: session('s-local'), event: userEvent('在吗'), at: 1 })
  assert.equal(store.read().sessions['s-local'].userKey, 'local')

  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  await recordSessionEvent({ store, session: session('s-qq'), event: userEvent('在吗'), at: 2, userKey: QQ })
  assert.equal(store.read().sessions['s-qq'].userKey, QQ)

  // 同一会话后续事件带上新身份（例如迁移补全后）会更新记录。
  await recordSessionEvent({ store, session: session('s-qq'), event: assistantEvent('在的'), at: 3, userKey: QQ })
  assert.equal(store.read().sessions['s-qq'].userKey, QQ)
})
