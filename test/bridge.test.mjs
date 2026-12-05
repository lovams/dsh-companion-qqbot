import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBridge } from '../lib/bridge.js'
import { createStore } from '../lib/store.js'
import { initialState } from '../lib/state.js'

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-bridge-'))
  let clock = 1_700_000_000_000
  const store = createStore({ dir, now: () => clock })
  const keys = new Map()
  const credentials = {
    async describe(ref) {
      return { configured: keys.has(ref), writable: true }
    },
    async set(ref, value) {
      keys.set(ref, value)
    },
    async unset(ref) {
      keys.delete(ref)
    },
    async resolve(ref) {
      return keys.has(ref) ? { value: keys.get(ref), source: 'test' } : undefined
    },
  }
  const bridge = createBridge({
    store,
    dir,
    credentials,
    now: () => clock,
    random: () => 0.42,
    ...options,
  })
  return {
    dir,
    store,
    bridge,
    keys,
    tick(ms = 1000) {
      clock += ms
      return clock
    },
    action(type, payload) {
      return bridge.action({ type, payload })
    },
  }
}

test('人设卡：增删改查 + 上限 5 张', async () => {
  const ctx = setup()
  for (let index = 0; index < 5; index += 1) {
    const result = await ctx.action('card.create', { name: `卡${index}`, body: `正文${index}` })
    assert.equal(result.ok, true)
  }
  const sixth = await ctx.action('card.create', { name: '第六张', body: '' })
  assert.equal(sixth.ok, false)
  assert.equal(sixth.code, 'cards-limit')

  const listed = ctx.store.read().cards
  assert.equal(listed.length, 5)

  const id = listed[0].id
  await ctx.action('card.update', { id, name: '新名字', body: '新正文' })
  assert.equal(ctx.store.read().cards[0].name, '新名字')
  assert.equal(ctx.store.read().cards[0].body, '新正文')

  await ctx.action('card.delete', { id })
  assert.equal(ctx.store.read().cards.length, 4)
})

test('人设卡：单选启用 / 全部不启用', async () => {
  const ctx = setup()
  await ctx.action('card.create', { name: 'A', body: 'a' })
  await ctx.action('card.create', { name: 'B', body: 'b' })
  const [a, b] = ctx.store.read().cards

  await ctx.action('card.enable', { id: a.id })
  assert.equal(ctx.store.read().ui.activeCardId, a.id)
  await ctx.action('card.enable', { id: b.id })
  assert.equal(ctx.store.read().ui.activeCardId, b.id)
  await ctx.action('card.enable', { id: null })
  assert.equal(ctx.store.read().ui.activeCardId, null)

  const view = await ctx.bridge.buildState()
  assert.equal(view.value.activeCardId, null)
  assert.equal(view.value.cards.length, 2)
})

test('删除卡片：状态/记忆/日志一起删，不迁移不合并', async () => {
  const ctx = setup()
  await ctx.action('card.create', { name: 'A', body: 'a' })
  const card = ctx.store.read().cards[0]
  await ctx.action('card.enable', { id: card.id })
  await ctx.store.mutate((snapshot) => {
    snapshot.states[card.id] = { ...initialState(0, () => 0.5), affection: 3 }
    snapshot.memories[card.id] = [{ id: 'm1', card: card.id, content: '记忆', createdAt: 1 }]
    snapshot.logs[card.id] = [{ at: 1, cardId: card.id, reason: 'x', before: {}, after: {} }]
    snapshot.sessions.s1 = { sessionId: 's1', cardId: card.id, lastMessageAt: 1, transcript: 'x' }
    return snapshot
  })

  await ctx.action('card.delete', { id: card.id })
  const snapshot = ctx.store.read()
  assert.equal(snapshot.states[card.id], undefined)
  assert.equal(snapshot.memories[card.id], undefined)
  assert.equal(snapshot.logs[card.id], undefined)
  assert.equal(snapshot.memories.default, undefined, '不允许迁移到默认桶')
  assert.equal(snapshot.ui.activeCardId, null)
  assert.equal(snapshot.sessions.s1.cardId, 'default')
})

test('状态操作：好感 ±1、情绪 ±1、解除破裂、档位文案', async () => {
  const ctx = setup()
  ctx.store.mutate((snapshot) => {
    snapshot.states.default = { ...initialState(0, () => 0.5), affection: 0, emotion: 2, dayKey: '2026-11-28' }
    return snapshot
  })

  await ctx.action('state.affection', { cardId: 'default', delta: -1 })
  assert.equal(ctx.store.read().states.default.affection, -1)
  await ctx.action('state.affection', { cardId: 'default', delta: -1 })
  assert.equal(ctx.store.read().states.default.broken, true)

  await ctx.action('state.emotion', { cardId: 'default', delta: 1 })
  assert.equal(ctx.store.read().states.default.emotion, 3)
  await ctx.action('state.emotion', { cardId: 'default', delta: 1 })
  assert.equal(ctx.store.read().states.default.emotion, 3, '情绪上限 3')

  const healed = await ctx.action('state.healBroken', { cardId: 'default' })
  assert.equal(healed.ok, true)
  assert.equal(ctx.store.read().states.default.broken, false)
  assert.equal(ctx.store.read().states.default.affection, -1)

  await ctx.action('state.setTiers', { cardId: 'default', tiers: { 0: '自定义中立' } })
  assert.equal(ctx.store.read().states.default.tiers['0'], '自定义中立')
  await ctx.action('state.resetTiers', { cardId: 'default' })
  assert.equal(ctx.store.read().states.default.tiers, null)
})

test('状态操作：手动 +1 可越过 3 档到 4/5，情绪可以降到 0', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = {
      ...initialState(0, () => 0.5),
      affection: 3,
      emotion: 3,
      dayKey: '2026-11-28',
    }
    return snapshot
  })

  const four = await ctx.action('state.affection', { cardId: 'default', delta: 1 })
  assert.equal(four.ok, true)
  assert.equal(ctx.store.read().states.default.affection, 4, '手动 +1 不受对话上限约束')
  await ctx.action('state.affection', { cardId: 'default', delta: 1 })
  assert.equal(ctx.store.read().states.default.affection, 5)
  const max = await ctx.action('state.affection', { cardId: 'default', delta: 1 })
  assert.equal(max.value.note, 'at-max')
  assert.equal(ctx.store.read().states.default.affection, 5)

  for (let index = 0; index < 4; index += 1) await ctx.action('state.emotion', { cardId: 'default', delta: -1 })
  assert.equal(ctx.store.read().states.default.emotion, 0, '情绪可以到 0（疲惫/悲伤）')
  await ctx.action('state.emotion', { cardId: 'default', delta: -1 })
  assert.equal(ctx.store.read().states.default.emotion, 0, '情绪下限是 0')

  const view = (await ctx.bridge.buildState()).value
  assert.deepEqual(view.affectionValues, [-1, 0, 1, 2, 3, 4, 5])
  assert.deepEqual(view.emotionValues, [0, 1, 2, 3])
})

test('档位文案：七档可以分别保存，缺项回落到默认', async () => {
  const ctx = setup()
  const tiers = { '-1': 'a', 0: 'b', 1: 'c', 2: 'd', 3: 'e', 4: 'f', 5: 'g' }
  const saved = await ctx.action('state.setTiers', { cardId: 'default', tiers })
  assert.equal(saved.ok, true)
  assert.deepEqual(ctx.store.read().states.default.tiers, tiers)
  await ctx.action('state.setTiers', { cardId: 'default', tiers: { 4: '相恋自定义' } })
  assert.equal(ctx.store.read().states.default.tiers[4], '相恋自定义')
  assert.equal(ctx.store.read().states.default.tiers[5].length > 0, true, '缺的 5 档要用默认值补上')
})

test('表情包：设置文件夹、视图列出图片，非法目录被拒', async () => {
  const ctx = setup()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-sticker-bridge-'))
  fs.writeFileSync(path.join(dir, '开心.png'), 'x')
  fs.mkdirSync(path.join(dir, '子目录'))
  fs.writeFileSync(path.join(dir, '子目录', '晚安.jpg'), 'x')
  fs.writeFileSync(path.join(dir, '说明.txt'), 'x')

  const bad = await ctx.action('sticker.set', { dir: path.join(dir, '不存在') })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'invalid-dir')

  const saved = await ctx.action('sticker.set', { enabled: true, dir })
  assert.equal(saved.ok, true)
  assert.equal(ctx.store.read().ui.sticker.enabled, true)
  assert.equal(ctx.store.read().ui.sticker.dir, dir)

  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.sticker.ok, true)
  assert.equal(view.sticker.count, 2)
  assert.deepEqual(view.sticker.names.sort(), ['开心.png', '子目录/晚安.jpg'].sort())
  assert.equal(view.sticker.online, false, '本版不联网获取表情包')
  assert.ok(view.sticker.formats.includes('png'))

  await ctx.action('sticker.set', { enabled: false })
  assert.equal((await ctx.bridge.buildState()).value.sticker.enabled, false)
  assert.equal(ctx.store.read().ui.sticker.dir, dir, '只关开关不清路径')
})

test('记忆：删除单条与清空', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.memories.default = [
      { id: 'm1', card: 'default', content: 'a', createdAt: 1 },
      { id: 'm2', card: 'default', content: 'b', createdAt: 2 },
    ]
    return snapshot
  })
  await ctx.action('memory.delete', { cardId: 'default', id: 'm1' })
  assert.equal(ctx.store.read().memories.default.length, 1)
  await ctx.action('memory.clear', { cardId: 'default' })
  assert.equal(ctx.store.read().memories.default.length, 0)
})

test('空闲分析开关：关掉只影响是否分析，记忆保留', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.memories.default = [{ id: 'm1', card: 'default', content: 'a', createdAt: 1 }]
    return snapshot
  })
  await ctx.action('analysis.set', { enabled: false })
  assert.equal(ctx.store.read().ui.analysis.enabled, false)
  assert.equal(ctx.store.read().memories.default.length, 1)
  await ctx.action('analysis.set', { enabled: true, model: { provider: 'deepseek', model: 'deepseek-chat' } })
  assert.deepEqual(ctx.store.read().ui.analysis.model, { provider: 'deepseek', model: 'deepseek-chat' })
})

test('沉默开关：动作切换 + 视图给出当前倾向', async () => {
  const ctx = setup()
  const initial = await ctx.bridge.buildState()
  assert.equal(initial.value.reply.silenceEnabled, true, '默认勾选')
  assert.equal(initial.value.reply.threshold, 1)
  assert.equal(initial.value.reply.activeBucket.id, 'default')

  const off = await ctx.action('reply.set', { silenceEnabled: false })
  assert.equal(off.ok, true)
  assert.equal(ctx.store.read().ui.reply.silenceEnabled, false)

  const bad = await ctx.action('reply.set', {})
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'invalid-payload')

  await ctx.action('reply.set', { silenceEnabled: true })
  await ctx.store.mutate((snapshot) => {
    snapshot.states.default = {
      ...initialState(0, () => 0.5),
      affection: -1,
      emotion: 1,
      dayKey: '2026-11-28',
    }
    return snapshot
  })

  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.reply.silenceEnabled, true)
  assert.equal(view.reply.activeBucket.score, 0)
  assert.equal(view.reply.activeBucket.escalated, true)
  assert.equal(view.reply.activeBucket.probabilityPct, 70)
  assert.equal(view.reply.activeBucket.affectionLabel.length > 0, true)
})

test('语音：凭据只写 ref、状态只回 configured', async () => {
  const ctx = setup()
  const set = await ctx.action('voice.key.set', { scriptId: 'mimo-2.5tts', value: '  sk-test  ' })
  assert.equal(set.ok, true)
  assert.equal(ctx.keys.get('TTS_MIMO_2_5TTS_API_KEY'), 'sk-test')

  const view = await ctx.bridge.buildState()
  const script = view.value.voice.scripts.find((entry) => entry.id === 'mimo-2.5tts')
  assert.equal(script.hasKey, true)
  assert.equal(JSON.stringify(view.value).includes('sk-test'), false, '设置页数据里不能出现明文 key')

  await ctx.action('voice.key.clear', { scriptId: 'mimo-2.5tts' })
  assert.equal(ctx.keys.has('TTS_MIMO_2_5TTS_API_KEY'), false)
})

test('语音：模式与脚本不匹配时拒绝', async () => {
  const ctx = setup()
  const bad = await ctx.action('voice.set', { mode: 'default', script: 'qwen-audio-3.1-tts-next' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'script-mode-mismatch')
  const good = await ctx.action('voice.set', { mode: 'clone', script: 'qwen-audio-3.1-tts-next' })
  assert.equal(good.ok, true)
})

test('语音：默认语气可在设置页改，非法 id 被拒', async () => {
  const ctx = setup()
  const bad = await ctx.action('voice.set', { toneDefault: 'nope' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'invalid-tone')
  const good = await ctx.action('voice.set', { toneDefault: 'whisper' })
  assert.equal(good.ok, true)
  assert.equal(ctx.store.read().ui.voice.toneDefault, 'whisper')
  const view = await ctx.bridge.buildState()
  assert.equal(view.value.voice.toneDefault, 'whisper')
  assert.ok(view.value.voice.tones.some((tone) => tone.id === 'chat'))
  const qwenClone = view.value.voice.scripts.find((entry) => entry.id === 'qwen-audio-3.1-tts-next')
  assert.equal(qwenClone.supportsInstruction, false, '克隆协议要如实告诉界面它不吃语气')
})

test('语音：参考音频上传校验格式与体积', async () => {
  const ctx = setup()
  const badFormat = await ctx.bridge.upload({ vendor: 'mimo', name: 'ref.txt', data: 'AAAA' })
  assert.equal(badFormat.ok, false)
  const ok = await ctx.bridge.upload({ vendor: 'mimo', name: 'ref.wav', data: 'A'.repeat(400), mime: 'audio/wav' })
  assert.equal(ok.ok, true)
  // 参考音频进共享槽：换厂商（mimo → qwen）不需要重新上传。
  assert.ok(ctx.store.read().audioRefs.shared)
  assert.equal(ctx.store.read().audioRefs.mimo, undefined)
})

test('语音：参考音频跨厂商复用，清空后彻底移除', async () => {
  const ctx = setup()
  await ctx.bridge.upload({ name: 'ref.wav', data: 'A'.repeat(400), mime: 'audio/wav' })
  const state = (await ctx.bridge.buildState()).value
  assert.ok(state.voice.refAudio, '状态里应能看到参考音频')
  assert.equal(state.voice.refAudio.name, 'ref.wav')

  await ctx.action('voice.refAudio.clear', {})
  assert.deepEqual(ctx.store.read().audioRefs, {})
})

test('未知动作返回明确错误', async () => {
  const ctx = setup()
  const result = await ctx.action('nope', {})
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unknown-action')
})