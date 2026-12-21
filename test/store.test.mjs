import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore, defaultStore, normalizeStore, resolveDataDir, STORE_FILE } from '../lib/store.js'
import {
  SCRIPT_CODE_MAX,
  SCRIPT_TIMEOUT_DEFAULT_MS,
  SCRIPT_TIMEOUT_MAX_MS,
  SCRIPT_TIMEOUT_MIN_MS,
} from '../lib/script-vendor.js'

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

test('脚本厂商归一化：kind / 名称 / 解释器 / 超时 / 代码上限', () => {
  const normalized = normalizeStore({
    ui: {
      voice: {
        vendors: [
          {
            id: 'v1',
            kind: 'script',
            name: '  本机  ',
            script: { interpreter: '  /usr/bin/python3  ', timeoutMs: 100, code: 'print(1)' },
          },
          { id: 'v2', kind: 'weird', json: '{}' },
          { id: 'v3', script: { timeoutMs: 999_999, code: 'x'.repeat(SCRIPT_CODE_MAX + 5) } },
        ],
      },
    },
  })
  const [scripted, legacy, clamped] = normalized.ui.voice.vendors
  assert.equal(scripted.kind, 'script')
  assert.equal(scripted.name, '本机')
  assert.equal(scripted.script.interpreter, '/usr/bin/python3')
  assert.equal(scripted.script.timeoutMs, SCRIPT_TIMEOUT_MIN_MS)

  assert.equal(legacy.kind, 'json', '未知 kind 按 JSON 兼容，不丢厂商')
  assert.deepEqual(legacy.script, { interpreter: '', timeoutMs: SCRIPT_TIMEOUT_DEFAULT_MS, code: '' })

  assert.equal(clamped.script.timeoutMs, SCRIPT_TIMEOUT_MAX_MS)
  assert.equal(clamped.script.code.length, SCRIPT_CODE_MAX)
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
  assert.equal(normalized.version, 3)
  assert.equal(normalized.ui.activeCardId, null, '不存在的启用卡要回落')
  assert.equal(normalized.ui.voice.mode, 'default')
  assert.equal('toneDefault' in normalized.ui.voice, false, '默认语气设置已移除')
  assert.equal('toneDefault' in normalizeStore({ ui: { voice: { toneDefault: 'whisper' } } }).ui.voice, false)
  assert.equal(normalized.states.c1.affection, 5, '好感上限已扩到 5')
  assert.equal(normalized.states.c1.emotion, 0, '情绪下限已扩到 0')
  assert.equal(normalized.states.c1.broken, true)
  assert.equal(normalized.memories.c1.length, 1)
})

test('档位文案：老数据只有 5 档时搬到默认桶，缺的 4/5 在读取时回落默认', () => {
  const normalized = normalizeStore({
    states: { default: { affection: 4, tiers: { '-1': 'a', 0: 'b', 1: 'c', 2: 'd', 3: 'e' } } },
  })
  assert.equal(normalized.states.default.affection, 4)
  assert.deepEqual(Object.keys(normalized.ui.defaultTiers).sort(), ['-1', '0', '1', '2', '3'])
  assert.equal(normalized.states.default.tiers, null, '状态里不再保留副本')
  assert.equal(normalizeStore({ states: { default: { tiers: {} } } }).ui.defaultTiers, null)
})

test('人设卡超过 5 张时截断', () => {
  const cards = Array.from({ length: 8 }, (_, index) => ({ id: `c${index}`, name: `卡${index}`, body: '' }))
  assert.equal(normalizeStore({ cards }).cards.length, 5)
})

test('初始状态配置：卡片 / 默认桶 / 模板覆盖被保留，非法值回落', () => {
  const normalized = normalizeStore({
    ui: {
      defaultInitialAffection: 2,
      defaultEmotionWeights: [0, 0, 100, 0],
      templateProfiles: {
        tpl_cold: { initialAffection: 0, emotionWeights: [100, 0, 0, 0] },
        nope: { initialAffection: 3 },
        tpl_genki: { initialAffection: 99, emotionWeights: [0, 0, 0, 0] },
      },
    },
    cards: [{ id: 'c1', name: 'A', body: 'B', initialAffection: 3, emotionWeights: [0, 0, 0, 100] }],
    states: { default: { emotion: 2 } },
  })
  assert.equal(normalized.cards[0].initialAffection, 3)
  assert.deepEqual(normalized.cards[0].emotionWeights, [0, 0, 0, 100])
  assert.equal(normalized.ui.defaultInitialAffection, 2)
  assert.deepEqual(normalized.ui.defaultEmotionWeights, [0, 0, 100, 0])
  assert.deepEqual(normalized.ui.templateProfiles, {
    tpl_cold: { initialAffection: 0, emotionWeights: [100, 0, 0, 0] },
  })
  assert.equal(normalized.states.default.affection, 1, '缺少好感字段的旧状态按新初始值 1')
  assert.equal(normalizeStore({ cards: [{ id: 'c1', name: 'A', body: 'B', initialAffection: 99 }] }).cards[0].initialAffection, null)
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

test('旧版本文件：needsPersist 为真，写回一次后变成 v3 且旧会话消失', async () => {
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
  assert.equal(onDisk.version, 3)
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

// ── v3：多用户隔离与复盘状态（0.4.0） ─────────────────────────────────────

test('v3 默认值：reviews / ui.lastUserKey / meta.userIsolation', () => {
  const normalized = normalizeStore({})
  assert.equal(normalized.version, 3)
  assert.deepEqual(normalized.reviews, {})
  assert.equal(normalized.ui.lastUserKey, '')
  assert.deepEqual(normalized.meta.userIsolation, { assignedTo: '', assignedAt: 0, at: 0 })
})

test('v3：复合桶键、会话 userKey、复盘状态都被保留', () => {
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  const normalized = normalizeStore({
    version: 3,
    sessions: {
      s1: { sessionId: 's1', cardId: 'default', userKey: QQ, im: true, lastMessageAt: 5 },
    },
    states: { [`${QQ}::default`]: { affection: 2, emotion: 1 } },
    memories: { [`${QQ}::default`]: [{ id: 'm1', content: '对方喜欢猫', createdAt: 10 }] },
    reviews: { [`${QQ}::default`]: { sinceReview: 49, reviewCount: 2, lastReviewOk: false } },
  })
  assert.equal(normalized.sessions.s1.userKey, QQ)
  assert.equal(normalized.states[`${QQ}::default`].affection, 2)
  assert.equal(normalized.memories[`${QQ}::default`][0].mergedFrom, 0)
  assert.equal(normalized.reviews[`${QQ}::default`].sinceReview, 49)
  assert.equal(normalized.reviews[`${QQ}::default`].reviewCount, 2)
  assert.equal(normalized.reviews[`${QQ}::default`].lastReviewOk, false)
})

test('v2 → v3：已采集的 IM 会话不会被丢，裸卡片键继续属于本机桶', async () => {
  const dir = tmpDir()
  fs.writeFileSync(
    path.join(dir, STORE_FILE),
    JSON.stringify({
      version: 2,
      sessions: {
        qq: {
          sessionId: 'qq',
          cardId: 'card_a',
          im: true,
          preset: 'companion',
          transcript: 'user: 在吗\nassistant: 在的',
          userCount: 1,
          assistantCount: 1,
        },
      },
      cards: [{ id: 'card_a', name: 'A', body: 'B' }],
      states: { card_a: { affection: 1 } },
      memories: { card_a: [{ id: 'm1', content: '旧记忆', createdAt: 1 }] },
    }),
    'utf8',
  )
  const store = createStore({ dir })
  const snapshot = store.read()
  assert.equal(snapshot.version, 3)
  assert.equal(snapshot.sessions.qq.userKey, '', '旧记录没有 userKey；迁移模块之后再补')
  assert.equal(snapshot.sessions.qq.transcript.includes('user: 在吗'), true)
  assert.equal(snapshot.states.card_a.affection, 1)
  assert.equal(snapshot.memories.card_a[0].content, '旧记忆')
  assert.equal(store.needsPersist(), true)
  await store.mutate((value) => value)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, STORE_FILE), 'utf8')).version, 3)
})

test('存量记忆达到阈值时自动补一条待复盘进度（升级后整理一次）', () => {
  const memories = Array.from({ length: 50 }, (_, index) => ({
    id: `m${index}`,
    content: `事实${index}`,
    createdAt: index,
  }))
  const normalized = normalizeStore({ memories: { default: memories } })
  assert.equal(normalized.reviews.default.sinceReview, 50)
  // 已有显式进度时不被覆盖
  const keep = normalizeStore({ memories: { default: memories }, reviews: { default: { sinceReview: 7 } } })
  assert.equal(keep.reviews.default.sinceReview, 7)
})

test('档位文案迁移：states 里的旧 tiers 搬到卡片 / ui.defaultTiers，卡片是唯一存放处', () => {
  const normalized = normalizeStore({
    cards: [{ id: 'card_a', name: 'A', body: '' }],
    ui: { activeCardId: 'card_a' },
    states: {
      default: { tiers: { 0: '默认旧文案' } },
      card_a: { tiers: { 4: '卡片旧文案' } },
    },
  })
  assert.equal(normalized.ui.defaultTiers[0], '默认旧文案')
  assert.equal(normalized.cards[0].tiers[4], '卡片旧文案')
  assert.equal(normalized.states.default.tiers, null, '状态里的副本迁移后要清掉')
  assert.equal(normalized.states.card_a.tiers, null)

  // 卡片自己已经有 tiers 时，state 里的旧值不覆盖它。
  const keep = normalizeStore({
    cards: [{ id: 'card_a', name: 'A', body: '', tiers: { 2: '新文案' } }],
    states: { card_a: { tiers: { 2: '旧文案' } } },
  })
  assert.equal(keep.cards[0].tiers[2], '新文案')

  // 0.4.0 开发期写进用户桶的 tiers 也会迁回卡片（取第一份非空）。
  const composite = normalizeStore({
    cards: [{ id: 'card_a', name: 'A', body: '' }],
    states: { 'qqbot:1:c2c:X::card_a': { tiers: { 1: '用户桶文案' } } },
  })
  assert.equal(composite.cards[0].tiers[1], '用户桶文案')
  assert.equal(normalizeStore({}).ui.defaultTiers, null)
})

test('内置模板与全工具模式：归一化字段，模板不进入 cards 数组', () => {
  const normalized = normalizeStore({
    ui: {
      activeCardId: 'tpl_cold',
      templateTiers: {
        tpl_cold: { 2: ' 改过的三档 ' },
        tpl_gentle: {},
        not_a_template: { 1: '应丢弃' },
      },
      tools: { full: true },
    },
  })
  assert.equal(normalized.ui.activeCardId, 'tpl_cold', '模板 id 可以作为启用卡')
  assert.deepEqual(normalized.cards, [], '模板不写进自定义卡数组')
  assert.deepEqual(normalized.ui.templateTiers, { tpl_cold: { 2: '改过的三档' } })
  assert.equal(normalized.ui.tools.full, true)

  assert.equal(normalizeStore(defaultStore()).ui.tools.full, false)
  assert.equal(normalizeStore({ ui: { tools: { full: 'yes' } } }).ui.tools.full, false)
  assert.equal(normalizeStore({ ui: { activeCardId: 'tpl_not_exist' } }).ui.activeCardId, null)
  assert.deepEqual(normalizeStore(defaultStore()).ui.templateTiers, {})
})
