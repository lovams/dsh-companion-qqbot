/**
 * 从单用户升级到多用户的一次性迁移：
 *   - 旧会话补 userKey
 *   - 旧版共享数据复制给最近活跃的 QQ 用户（只复制、不搬移）
 *   - 幂等：已有目标桶不覆盖，meta 写一次
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../lib/store.js'
import { createUserResolver } from '../lib/identity.js'
import { migrateLegacyUsers } from '../lib/migrate.js'

const APP = '1905946485'
const USER_A = 'AAAA1111'
const USER_B = 'BBBB2222'
const USER_A_KEY = `qqbot:${APP}:c2c:${USER_A}`
const USER_B_KEY = `qqbot:${APP}:c2c:${USER_B}`

function setup({ prefs = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-migrate-'))
  const storeDir = path.join(root, 'store')
  const qqDir = path.join(root, 'qq')
  fs.mkdirSync(storeDir, { recursive: true })
  fs.mkdirSync(qqDir, { recursive: true })
  if (prefs) {
    fs.writeFileSync(
      path.join(qqDir, 'model-prefs.json'),
      JSON.stringify({
        sessionIds: {
          [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a',
          [`qqbot:${APP}:c2c:${USER_B}`]: 'session-b',
        },
      }),
      'utf8',
    )
  }
  const store = createStore({ dir: storeDir, now: () => 5_000 })
  const resolver = createUserResolver({ dataDir: qqDir })
  return { root, store, resolver }
}

const legacySeed = () => ({
  cards: [{ id: 'card_a', name: '小满', body: '你是小满。' }],
  states: {
    default: { affection: 0, emotion: 2, broken: false, dayKey: '2026-12-11' },
    card_a: { affection: 3, emotion: 1, broken: false, dayKey: '2026-12-11' },
  },
  memories: { card_a: [{ id: 'm1', content: '对方喜欢猫', createdAt: 1 }] },
  logs: { card_a: [{ at: 1, cardId: 'card_a', reason: '旧日志', before: {}, after: {} }] },
  reviews: { card_a: { sinceReview: 12 } },
  sessions: {
    'session-a': { sessionId: 'session-a', cardId: 'card_a', im: true, lastMessageAt: 100, transcript: 'user: a' },
    'session-b': { sessionId: 'session-b', cardId: 'card_a', im: true, lastMessageAt: 500, transcript: 'user: b' },
  },
})

test('迁移：补会话身份，旧共享数据复制给最近活跃用户，本机桶保留', async () => {
  const { store, resolver } = setup()
  await store.mutate((snapshot) => {
    snapshot.cards = legacySeed().cards
    snapshot.states = legacySeed().states
    snapshot.memories = legacySeed().memories
    snapshot.logs = legacySeed().logs
    snapshot.reviews = legacySeed().reviews
    snapshot.sessions = legacySeed().sessions
    return snapshot
  })

  const outcome = await migrateLegacyUsers({ store, resolver, now: () => 9_999 })
  assert.equal(outcome.changed, true)
  assert.equal(outcome.assignedTo, USER_B_KEY, '按 lastMessageAt 选最近活跃的用户')

  const snapshot = store.read()
  assert.equal(snapshot.sessions['session-a'].userKey, USER_A_KEY)
  assert.equal(snapshot.sessions['session-b'].userKey, USER_B_KEY)
  assert.equal(snapshot.meta.userIsolation.assignedTo, USER_B_KEY)
  assert.equal(snapshot.meta.userIsolation.assignedAt, 9_999)

  assert.equal(snapshot.states[`${USER_B_KEY}::card_a`].affection, 3, '复制状态')
  assert.equal(snapshot.memories[`${USER_B_KEY}::card_a`][0].content, '对方喜欢猫', '复制记忆')
  assert.equal(snapshot.logs[`${USER_B_KEY}::card_a`][0].reason, '旧日志', '复制日志')
  assert.equal(snapshot.reviews[`${USER_B_KEY}::card_a`], undefined, '复盘进度/退避不复制')

  assert.equal(snapshot.states.card_a.affection, 3, '本机桶原样保留')
  assert.equal(snapshot.states[`${USER_A_KEY}::card_a`], undefined, '其他用户不复制（避免串记忆）')
})

test('迁移幂等：第二次运行不覆盖用户桶，只补新会话身份', async () => {
  const { store, resolver } = setup()
  await store.mutate((snapshot) => {
    Object.assign(snapshot, legacySeed())
    return snapshot
  })
  await migrateLegacyUsers({ store, resolver, now: () => 1 })
  await store.mutate((snapshot) => {
    snapshot.states[`${USER_B_KEY}::card_a`].affection = -1
    snapshot.sessions['session-c'] = { sessionId: 'session-c', cardId: 'default', im: true, lastMessageAt: 1 }
    return snapshot
  })
  // 新会话在 prefs 里没有映射：身份保持不变。
  const before = store.read()
  await migrateLegacyUsers({ store, resolver, now: () => 2 })
  const after = store.read()
  assert.equal(after.states[`${USER_B_KEY}::card_a`].affection, -1, '不覆盖用户桶')
  assert.equal(after.meta.userIsolation.assignedAt, 1, 'meta 不被改写')
  assert.deepEqual(after.sessions['session-c'], before.sessions['session-c'])
})

test('没有 qqbot 映射：迁移什么都不做（不会被标记为已分配）', async () => {
  const { store, resolver } = setup({ prefs: false })
  await store.mutate((snapshot) => {
    Object.assign(snapshot, legacySeed())
    return snapshot
  })
  const outcome = await migrateLegacyUsers({ store, resolver })
  assert.equal(outcome.changed, false)
  const snapshot = store.read()
  assert.equal(snapshot.meta.userIsolation.assignedTo, '')
  assert.equal(snapshot.sessions['session-a'].userKey, '')
  assert.equal(snapshot.states[`${USER_A_KEY}::card_a`], undefined)
})
function setupWith(prefsBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-migrate2-'))
  const storeDir = path.join(root, 'store')
  const qqDir = path.join(root, 'qq')
  fs.mkdirSync(storeDir, { recursive: true })
  fs.mkdirSync(qqDir, { recursive: true })
  fs.writeFileSync(path.join(qqDir, 'model-prefs.json'), JSON.stringify(prefsBody), 'utf8')
  return { store: createStore({ dir: storeDir, now: () => 5_000 }), resolver: createUserResolver({ dataDir: qqDir }) }
}

test('迁移：多个私聊用户但没有任何会话证据时不猜，保持未分配', async () => {
  const { store, resolver } = setupWith({
    sessionIds: {
      [`qqbot:${APP}:c2c:${USER_A}`]: 'session-a',
      [`qqbot:${APP}:c2c:${USER_B}`]: 'session-b',
    },
  })
  await store.mutate((snapshot) => {
    snapshot.states.card_a = { affection: 2, emotion: 2, broken: false, dayKey: '' }
    snapshot.memories.card_a = [{ id: 'm1', content: '旧记忆', createdAt: 1 }]
    return snapshot
  })
  const outcome = await migrateLegacyUsers({ store, resolver })
  assert.equal(outcome.assignedTo, '')
  const snapshot = store.read()
  assert.equal(snapshot.meta.userIsolation.assignedTo, '')
  assert.equal(snapshot.states[`${USER_A_KEY}::card_a`], undefined)
  assert.equal(snapshot.states[`${USER_B_KEY}::card_a`], undefined)
})

test('迁移：只有群时不会把本机记忆复制进群桶', async () => {
  const groupKey = `qqbot:${APP}:group:GROUP999`
  const { store, resolver } = setupWith({ sessionIds: { [groupKey]: 'session-g' } })
  await store.mutate((snapshot) => {
    snapshot.memories.card_a = [{ id: 'm1', content: '我住在杭州，怕黑', createdAt: 1 }]
    snapshot.sessions['session-g'] = {
      sessionId: 'session-g',
      cardId: 'card_a',
      im: true,
      lastMessageAt: 100,
    }
    return snapshot
  })
  const outcome = await migrateLegacyUsers({ store, resolver })
  assert.equal(outcome.assignedTo, '')
  const snapshot = store.read()
  assert.equal(snapshot.memories[`${groupKey}::card_a`], undefined, '群桶不能拿到私人记忆')
  assert.equal(snapshot.sessions['session-g'].userKey, groupKey, '会话身份仍然补上')
  assert.equal(snapshot.meta.userIsolation.assignedTo, '', '不写归属，等以后有私聊用户再判断')
})
