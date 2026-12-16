import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { recordSessionEvent } from '../index.js'
import {
  createStore,
  SESSION_JOURNAL_FILE,
  SESSION_JOURNAL_MAX_BYTES,
  STORE_FILE,
} from '../lib/store.js'

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-journal-'))
  return { dir, store: createStore({ dir, ...options }) }
}

const session = (id = 's1') => ({ header: { id, agentPreset: 'companion' } })
const userEvent = (text, seq = 1, time = 1000) => ({
  type: 'user/message',
  seq,
  time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistantEvent = (text, seq = 2, time = 2000) => ({
  type: 'assistant/message',
  seq,
  time,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
})

test('会话消息只追加 journal，不改写 store.json；压缩后才落进完整快照', async () => {
  const { dir, store } = setup()
  await store.mutate((snapshot) => snapshot)
  const storeFile = path.join(dir, STORE_FILE)
  const journalFile = path.join(dir, SESSION_JOURNAL_FILE)
  const before = fs.readFileSync(storeFile, 'utf8')
  const beforeSize = fs.statSync(storeFile).size

  await recordSessionEvent({ store, session: session(), event: userEvent('在吗'), at: 1 })
  await recordSessionEvent({ store, session: session(), event: assistantEvent('在的'), at: 2 })

  assert.equal(fs.readFileSync(storeFile, 'utf8'), before, '消息采集不能改写完整快照')
  assert.equal(fs.statSync(storeFile).size, beforeSize)
  assert.ok(fs.statSync(journalFile).size > 0, '消息事件应写入 sessions.journal')
  assert.equal(store.read().sessions.s1.transcript, 'user: 在吗\nassistant: 在的')

  // 另一个进程/插件实例（同一数据目录）通过日志复制看到最新会话。
  const reader = createStore({ dir })
  assert.equal(reader.read().sessions.s1.transcript, 'user: 在吗\nassistant: 在的')

  // 任意一次完整写入都会把日志压进 store.json，并清空日志。
  await store.mutate((snapshot) => {
    snapshot.ui.analysis.enabled = true
    return snapshot
  })
  assert.equal(fs.statSync(journalFile).size, 0)
  const checkpoint = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.equal(checkpoint.sessions.s1.transcript, 'user: 在吗\nassistant: 在的')
  assert.equal(createStore({ dir }).read().sessions.s1.transcript, 'user: 在吗\nassistant: 在的')
})

test('会话日志跨实例增量可见，压缩回读不会重复应用事件', async () => {
  const { dir, store: writer } = setup()
  await writer.mutate((snapshot) => snapshot)
  const reader = createStore({ dir })
  assert.equal(reader.read().sessions.s1, undefined)

  await recordSessionEvent({ store: writer, session: session(), event: userEvent('早'), at: 10 })
  assert.equal(reader.read().sessions.s1.transcript, 'user: 早')
  await recordSessionEvent({ store: writer, session: session(), event: assistantEvent('早呀'), at: 20 })
  assert.equal(reader.read().sessions.s1.transcript, 'user: 早\nassistant: 早呀')

  await writer.mutate((snapshot) => snapshot)
  const after = reader.read()
  assert.equal(after.sessions.s1.transcript, 'user: 早\nassistant: 早呀')
  assert.equal(after.sessions.s1.userCount, 1, '压缩后的回读不能把用户消息算两次')
  assert.equal(after.sessions.s1.assistantCount, 1)
})

test('日志达到体积上限会自动压缩', async () => {
  const { dir, store } = setup({ journalMaxBytes: 1 })
  assert.ok(SESSION_JOURNAL_MAX_BYTES > 1)
  await recordSessionEvent({ store, session: session(), event: userEvent('触发压缩'), at: 1 })
  assert.ok(fs.existsSync(path.join(dir, STORE_FILE)))
  assert.equal(fs.statSync(path.join(dir, SESSION_JOURNAL_FILE)).size, 0)
  assert.equal(createStore({ dir }).read().sessions.s1.transcript, 'user: 触发压缩')
})

test('压缩后、旧日志尚未清空的崩溃窗口不会重放已落盘的会话事件', async () => {
  const { dir, store } = setup()
  await store.mutate((snapshot) => snapshot)
  const journalFile = path.join(dir, SESSION_JOURNAL_FILE)
  await recordSessionEvent({ store, session: session(), event: userEvent('早'), at: 10 })
  const oldJournal = fs.readFileSync(journalFile)
  await store.mutate((snapshot) => snapshot)
  assert.equal(fs.statSync(journalFile).size, 0)

  // 模拟「store.json 已写完、journal 还来不及截断」就崩溃。
  fs.writeFileSync(journalFile, oldJournal)
  const restarted = createStore({ dir })
  await recordSessionEvent({ store: restarted, session: session(), event: assistantEvent('早呀'), at: 20 })

  const snapshot = createStore({ dir }).read()
  assert.equal(snapshot.sessions.s1.transcript, 'user: 早\nassistant: 早呀')
  assert.equal(snapshot.sessions.s1.userCount, 1, '旧日志中的用户消息不能重放成两条')
  assert.equal(snapshot.sessions.s1.assistantCount, 1)
})

test('日志回放保留会话淘汰结果，压缩后也不会复活被淘汰的会话', async () => {
  const { dir, store } = setup()
  await store.mutate((snapshot) => snapshot)
  for (let index = 0; index < 3; index += 1) {
    await recordSessionEvent({
      store,
      session: session(`s${index}`),
      event: userEvent(`m${index}`, 1, index + 1),
      at: index,
      maxSessions: 2,
    })
  }
  const replay = createStore({ dir }).read()
  assert.deepEqual(Object.keys(replay.sessions).sort(), ['s1', 's2'])
  await store.mutate((snapshot) => snapshot)
  assert.deepEqual(Object.keys(createStore({ dir }).read().sessions).sort(), ['s1', 's2'])
})
