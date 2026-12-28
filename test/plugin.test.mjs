/**
 * 宿主插件（index.js）的离线集成：真实 store + 真实 qqbot prefs 文件 + 假 ctx。
 *
 * 验证「安装后第一次启动」这条链路：
 *   - 迁移把旧共享数据复制给最近活跃用户，并补会话 userKey；
 *   - session/event 采集带着用户身份写入；
 *   - 四条设置路由挂上、调度 interval 启动；
 *   - userIsolation:false 时不会把会话记到 QQ 用户桶。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, inject } from '../index.js'
import { createStore } from '../lib/store.js'

const APP = '1905946485'
const USER_A = 'AAAA1111'
const USER_B = 'BBBB2222'
const USER_A_KEY = `qqbot:${APP}:c2c:${USER_A}`
const USER_B_KEY = `qqbot:${APP}:c2c:${USER_B}`

function setupHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-plugin-'))
  const home = path.join(root, 'home')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(home, '.dsh-qqbot'), { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(
    path.join(home, '.dsh-qqbot', 'model-prefs.json'),
    JSON.stringify({
      sessionIds: {
        [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a',
        [`qqbot:${APP}:c2c:${USER_B}`]: 'session-b',
      },
    }),
    'utf8',
  )
  return { root, home, dataDir }
}

function fakeContext() {
  const listeners = new Map()
  const routes = []
  const effects = []
  let interval
  const timerService = {
    interval(callback, ms) {
      interval = { callback, ms }
      return () => {}
    },
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    interval(callback, ms) {
      interval = { callback, ms }
      return () => {}
    },
    inject(_deps, callback) {
      callback({
        get: (key) =>
          key === 'webServer'
            ? {
                register(route) {
                  routes.push(route)
                  return () => {}
                },
              }
            : undefined,
        effect: (fn) => fn(),
      })
    },
    get(key) {
      return key === 'timer' ? timerService : undefined
    },
  }
  return { ctx, listeners, routes, effects, getInterval: () => interval }
}

test('宿主插件不强制依赖可选的 timer 服务', () => {
  assert.equal(inject.includes('timer'), false)
})

const userEvent = (text, seq = 1, time = 2000) => ({
  type: 'user/message',
  seq,
  time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const sessionOf = (id) => ({ header: { id, origin: undefined, agentPreset: 'companion' } })

test('宿主插件启动：迁移旧数据、补会话身份、挂路由与调度', async () => {
  const { home, dataDir } = setupHome()
  const store = createStore({ dir: dataDir })
  await store.mutate((snapshot) => {
    snapshot.cards = [{ id: 'card_a', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 }]
    snapshot.ui.activeCardId = 'card_a'
    snapshot.states.card_a = { affection: 2, broken: false, emotion: 2, dayKey: '2026-12-11', tiers: null }
    snapshot.memories.card_a = [{ id: 'm1', card: 'card_a', content: '旧记忆', createdAt: 1 }]
    snapshot.sessions['session-a'] = {
      sessionId: 'session-a',
      cardId: 'card_a',
      im: true,
      lastMessageAt: 100,
      transcript: 'user: 旧\nassistant: 好',
      userCount: 1,
      assistantCount: 1,
    }
    snapshot.sessions['session-b'] = {
      sessionId: 'session-b',
      cardId: 'card_a',
      im: true,
      lastMessageAt: 500,
      transcript: '',
    }
    return snapshot
  })

  const mount = fakeContext()
  await apply(mount.ctx, { dataDir, home })

  const snapshot = store.read()
  assert.equal(snapshot.meta.userIsolation.assignedTo, USER_B_KEY, '最近活跃的是 session-b 的用户')
  assert.equal(snapshot.states[`${USER_B_KEY}::card_a`].affection, 2)
  assert.equal(snapshot.memories[`${USER_B_KEY}::card_a`][0].content, '旧记忆')
  assert.equal(snapshot.sessions['session-a'].userKey, USER_A_KEY)
  assert.equal(snapshot.sessions['session-b'].userKey, USER_B_KEY)

  assert.deepEqual(
    mount.routes.map((route) => route.path),
    [
      '/api/companion-mode/state',
      '/api/companion-mode/action',
      '/api/companion-mode/upload',
      '/api/companion-mode/audio',
    ],
  )
  assert.equal(mount.getInterval().ms, 60 * 1000)
  assert.ok(mount.listeners.get('session/event')?.length > 0, '必须监听 session/event')

  // 真实采集：解析器命中 session-a → 写进 USER_A 的会话记录。
  for (const handler of mount.listeners.get('session/event')) {
    handler(sessionOf('session-a'), userEvent('新消息', 3, 3000))
  }
  await new Promise((resolve) => setTimeout(resolve, 30))
  const after = store.read().sessions['session-a']
  assert.equal(after.userKey, USER_A_KEY)
  assert.ok(after.transcript.includes('新消息'))
})

test('宿主插件：userIsolation:false 时采集回落到本机桶', async () => {
  const { home, dataDir } = setupHome()
  const seed = createStore({ dir: dataDir })
  await seed.mutate((snapshot) => {
    snapshot.sessions['session-old'] = {
      sessionId: 'session-old',
      cardId: 'default',
      userKey: USER_A_KEY,
      im: true,
      lastMessageAt: 1,
    }
    return snapshot
  })
  const mount = fakeContext()
  await apply(mount.ctx, { dataDir, home, userIsolation: false })

  for (const handler of mount.listeners.get('session/event')) {
    handler(sessionOf('session-a'), userEvent('在吗', 1, 1000))
  }
  await new Promise((resolve) => setTimeout(resolve, 30))
  const snapshot = createStore({ dir: dataDir }).read()
  assert.equal(snapshot.sessions['session-a'].userKey, 'local')
  assert.equal(snapshot.sessions['session-old'].userKey, 'local', '旧记录的 QQ 身份也要收回本机桶')
  assert.equal(snapshot.meta.userIsolation.assignedTo, '', '关闭隔离时不做归属迁移')
})
