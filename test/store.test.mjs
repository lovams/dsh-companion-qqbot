import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore, defaultStore, normalizeStore, resolveDataDir, STORE_FILE } from '../lib/store.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'companion-store-'))
}

test('数据目录：配置优先，其次 DSH_HOME，最后 ~/.dsh', () => {
  assert.equal(resolveDataDir({ dataDir: '/tmp/x' }, { DSH_HOME: '/home/u/.dsh' }, '/home/u'), path.resolve('/tmp/x'))
  assert.equal(resolveDataDir({}, { DSH_HOME: '/home/u/.dsh' }, '/home/u'), path.join('/home/u/.dsh', 'companion-mode'))
  assert.equal(resolveDataDir({}, {}, '/home/u'), path.join('/home/u', '.dsh', 'companion-mode'))
})

test('默认 store 结构完整且可被规范化', () => {
  const store = normalizeStore(defaultStore())
  assert.equal(store.ui.analysis.enabled, true)
  assert.equal(store.ui.voice.enabled, false)
  assert.equal(store.ui.voice.mode, 'default')
  assert.equal(store.ui.reply.silenceEnabled, true, '沉默开关默认勾选')
  assert.deepEqual(store.ui.sticker, { enabled: false, dir: '' }, '表情包默认关闭、没有目录')
  assert.deepEqual(store.cards, [])
  assert.equal(store.ui.activeCardId, null)
})

test('表情包设置：缺省关闭，非布尔值回落；目录只做 trim', () => {
  assert.deepEqual(normalizeStore({ ui: {} }).ui.sticker, { enabled: false, dir: '' })
  assert.deepEqual(normalizeStore({ ui: { sticker: { enabled: 'yes', dir: '  D:/x  ' } } }).ui.sticker, {
    enabled: false,
    dir: 'D:/x',
  })
  assert.deepEqual(normalizeStore({ ui: { sticker: { enabled: true, dir: 'D:/x' } } }).ui.sticker, {
    enabled: true,
    dir: 'D:/x',
  })
})

test('沉默开关：缺省即勾选，写 false 后不会被改回', () => {
  assert.equal(normalizeStore({ ui: {} }).ui.reply.silenceEnabled, true)
  assert.equal(normalizeStore({ ui: { reply: {} } }).ui.reply.silenceEnabled, true)
  assert.equal(normalizeStore({ ui: { reply: { silenceEnabled: false } } }).ui.reply.silenceEnabled, false)
  assert.equal(
    normalizeStore({ ui: { reply: { silenceEnabled: 'yes' } } }).ui.reply.silenceEnabled,
    true,
    '非布尔值回落默认值',
  )
})

test('读写往返 + 跨实例（宿主/预设两个实例）可见', async () => {
  const dir = tmpDir()
  const writer = createStore({ dir })
  const reader = createStore({ dir })
  assert.deepEqual(reader.read().cards, [])

  await writer.mutate((snapshot) => {
    snapshot.cards.push({ id: 'c1', name: '小满', body: '正文', createdAt: 1, updatedAt: 1 })
    snapshot.ui.activeCardId = 'c1'
    return snapshot
  })

  const seen = reader.read()
  assert.equal(seen.cards.length, 1)
  assert.equal(seen.ui.activeCardId, 'c1')

  // 再写一次（不同实例）也不冲突
  await reader.mutate((snapshot) => {
    snapshot.states.c1 = { affection: 2, broken: false, emotion: 3, dayKey: '2026-11-28' }
    return snapshot
  })
  assert.equal(writer.read().states.c1.affection, 2)
  assert.equal(writer.read().states.c1.emotion, 3)
})

test('损坏文件：备份后从默认值重建，不覆盖原文件', () => {
  const dir = tmpDir()
  const store = createStore({ dir })
  store.read()
  const file = path.join(dir, STORE_FILE)
  fs.writeFileSync(file, '{ not json', 'utf8')
  const recovered = createStore({ dir }).read()
  assert.deepEqual(recovered.cards, [])
  const backups = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'))
  assert.equal(backups.length, 1)
})

test('非法值被规范化（手改文件不会崩）', () => {
  const normalized = normalizeStore({
    version: 99,
    ui: { activeCardId: 'missing', analysis: { enabled: false, model: { provider: 'p' } }, voice: { mode: 'weird' } },
    cards: [
      { id: 'c1', name: 'A', body: 'B' },
      { id: 'c1', name: '重复 id', body: 'C' },
    ],
    states: { c1: { affection: 99, broken: true, emotion: -5 } },
    memories: { c1: [{ id: 'm1', content: 'ok', createdAt: 1 }, { content: '没有 id' }] },
  })
  assert.equal(normalized.version, 2)
  assert.equal(normalized.ui.activeCardId, null, '不存在的启用卡要回落')
  assert.equal(normalized.ui.voice.mode, 'default')
  assert.equal(normalized.ui.voice.toneDefault, 'chat', '缺失的语气默认值要补上')
  assert.equal(normalizeStore({ ui: { voice: { toneDefault: 'nope' } } }).ui.voice.toneDefault, 'chat')
  assert.equal(normalized.states.c1.affection, 5, '好感上限已扩到 5')
  assert.equal(normalized.states.c1.emotion, 0, '情绪下限已扩到 0')
  assert.equal(normalized.states.c1.broken, true)
  assert.equal(normalized.memories.c1.length, 1)
})

test('档位文案：老数据只有 5 档时保留，缺的 4/5 在读取时回落默认', () => {
  const normalized = normalizeStore({
    states: { default: { affection: 4, tiers: { '-1': 'a', 0: 'b', 1: 'c', 2: 'd', 3: 'e' } } },
  })
  assert.equal(normalized.states.default.affection, 4)
  assert.deepEqual(Object.keys(normalized.states.default.tiers).sort(), ['-1', '0', '1', '2', '3'])
  assert.equal(normalizeStore({ states: { default: { tiers: {} } } }).states.default.tiers, null)
})

test('人设卡超过 5 张时截断', () => {
  const cards = Array.from({ length: 8 }, (_, index) => ({ id: `c${index}`, name: `卡${index}`, body: '' }))
  assert.equal(normalizeStore({ cards }).cards.length, 5)
})

test('会话窗口锚点：旧数据按缓冲区迁移，已分析过的等新消息开窗', () => {
  const normalized = normalizeStore({
    version: 2,
    sessions: {
      legacy: {
        sessionId: 'legacy',
        im: true,
        lastMessageAt: 5000,
        transcript: 'user: hi\nassistant: yo',
        userCount: 1,
        assistantCount: 1,
      },
      analyzed: { sessionId: 'analyzed', im: true, lastMessageAt: 6000, transcript: '', userCount: 0, assistantCount: 0 },
      fresh: { sessionId: 'fresh', im: true, lastMessageAt: 7000, windowStartedAt: 0, transcript: 'user: hi', userCount: 1 },
    },
  })
  assert.equal(normalized.sessions.legacy.windowStartedAt, 5000, '有未分析内容：按最后一条消息补锚点')
  assert.equal(normalized.sessions.analyzed.windowStartedAt, 0, '缓冲区空的旧记录：等下一条用户消息')
  assert.equal(normalized.sessions.fresh.windowStartedAt, 0, '显式的 0 不能被迁移覆盖')
})

test('v1 → v2 迁移：没有 im 标记的会话记录整条丢弃（开发对话不再生成记忆）', () => {
  const normalized = normalizeStore({
    version: 1,
    sessions: {
      dev: { sessionId: 'dev', lastMessageAt: 5000, transcript: 'user: 改一下插件\nassistant: 好了', userCount: 1, assistantCount: 1 },
      qq: { sessionId: 'qq', lastMessageAt: 6000, transcript: 'user: 在吗', userCount: 1, assistantCount: 0 },
    },
  })
  assert.deepEqual(Object.keys(normalized.sessions), [], 'v1 记录一律丢弃')
  // v2 的记录（带 im）原样保留
  const kept = normalizeStore({ version: 2, sessions: { qq: { sessionId: 'qq', im: true, transcript: 'user: 在吗' } } })
  assert.deepEqual(Object.keys(kept.sessions), ['qq'])
})

test('采集范围默认值：缺省 im，非法值回落，preset 可保存', () => {
  assert.equal(normalizeStore({}).ui.analysis.scope, 'im')
  assert.equal(normalizeStore({ ui: { analysis: { scope: 'nope' } } }).ui.analysis.scope, 'im')
  assert.equal(normalizeStore({ ui: { analysis: { scope: 'preset' } } }).ui.analysis.scope, 'preset')
})

test('旧版本文件：needsPersist 为真，写回一次后变成 v2 且旧会话消失', async () => {
  const dir = tmpDir()
  fs.writeFileSync(
    path.join(dir, STORE_FILE),
    JSON.stringify({
      version: 1,
      sessions: { dev: { sessionId: 'dev', transcript: 'user: 改插件\nassistant: 好了', userCount: 1 } },
    }),
    'utf8',
  )
  const store = createStore({ dir })
  assert.equal(store.needsPersist(), true)
  assert.deepEqual(Object.keys(store.read().sessions), [], '内存里已经丢掉旧记录')
  await store.mutate((snapshot) => snapshot)
  assert.equal(store.needsPersist(), false)
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, STORE_FILE), 'utf8'))
  assert.equal(onDisk.version, 2)
  assert.deepEqual(onDisk.sessions, {}, '磁盘上的开发对话被清掉')
})

test('mutate 串行：并发写入不丢更新', async () => {
  const dir = tmpDir()
  const store = createStore({ dir })
  await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      store.mutate((snapshot) => {
        snapshot.logs[`k${index}`] = [{ at: index }]
        return snapshot
      }),
    ),
  )
  const snapshot = store.read()
  for (let index = 0; index < 10; index += 1) assert.ok(snapshot.logs[`k${index}`], `缺少 k${index}`)
})
