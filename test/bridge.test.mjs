import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BRIDGE_PREFIX, createBridge } from '../lib/bridge.js'
import { createStore } from '../lib/store.js'
import { DEFAULT_TIER_TEXTS, PERSONA_TEMPLATES } from '../lib/defaults.js'
import { initialState } from '../lib/state.js'
import { createTtsEngine } from '../lib/tts.js'
import { mp3Bytes } from './support/archives.mjs'
import { SCRIPT_CODE_MAX } from '../lib/script-vendor.js'

/** 44 字节的合法 WAV（RIFF/WAVE 头，0 采样）。 */
const WAV_BASE64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='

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
  assert.equal(ctx.store.read().ui.defaultTiers['0'], '自定义中立')
  await ctx.action('state.resetTiers', { cardId: 'default' })
  assert.equal(ctx.store.read().ui.defaultTiers, null)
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

test('初始状态配置：默认 / 自定义卡 / 模板分别保存，新桶按配置创建、旧桶不改写', async () => {
  const ctx = setup()
  const defaultSet = await ctx.action('card.setProfile', {
    cardId: 'default',
    initialAffection: 0,
    emotionWeights: [100, 0, 0, 0],
  })
  assert.equal(defaultSet.ok, true)
  assert.equal(ctx.store.read().ui.defaultInitialAffection, 0)
  assert.deepEqual(ctx.store.read().ui.defaultEmotionWeights, [100, 0, 0, 0])

  await ctx.action('card.create', { name: 'A', body: 'a' })
  const card = ctx.store.read().cards[0]
  const saved = await ctx.action('card.setProfile', {
    cardId: card.id,
    initialAffection: 2,
    emotionWeights: [0, 0, 100, 0],
  })
  assert.equal(saved.ok, true)
  assert.equal(ctx.store.read().cards[0].initialAffection, 2)
  assert.deepEqual(ctx.store.read().cards[0].emotionWeights, [0, 0, 100, 0])

  await ctx.action('card.enable', { id: card.id })
  const created = ctx.store.read().states[card.id]
  assert.equal(created.affection, 2, '启用新卡按该卡初始好感创建状态')
  assert.equal(created.emotion, 2, '按该卡的情绪分布创建当日情绪')

  await ctx.action('card.setProfile', { cardId: card.id, initialAffection: 3, emotionWeights: [0, 0, 0, 100] })
  assert.equal(ctx.store.read().states[card.id].affection, 2, '已有状态不因改初始配置而改写')

  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.initialAffection, 1)
  assert.deepEqual(view.defaultEmotionWeights, [10, 30, 40, 20])
  assert.equal(view.affectionLabels[1], '友善')
  const bucket = view.buckets.find((entry) => entry.cardId === card.id)
  assert.equal(bucket.profile.initialAffection, 3)
  assert.deepEqual(bucket.profile.emotionWeights, [0, 0, 0, 100])

  // 默认桶还没有落盘状态时，视图按默认桶配置展示（不写盘）。
  assert.equal(ctx.store.read().states.default, undefined)
  const defaultBucket = view.buckets.find((entry) => entry.cardId === 'default')
  assert.equal(defaultBucket.profile.initialAffection, 0)
  assert.deepEqual(defaultBucket.profile.emotionWeights, [100, 0, 0, 0])
  assert.equal(defaultBucket.state.affection, 0)
  assert.equal(defaultBucket.state.emotion, 0)

  // 内置模板的覆盖单独存 ui.templateProfiles，恢复默认会删掉覆盖。
  await ctx.action('card.enable', { id: 'tpl_cold' })
  await ctx.action('card.setProfile', {
    cardId: 'tpl_cold',
    initialAffection: 2,
    emotionWeights: [0, 100, 0, 0],
  })
  assert.deepEqual(ctx.store.read().ui.templateProfiles.tpl_cold, {
    initialAffection: 2,
    emotionWeights: [0, 100, 0, 0],
  })
  const reset = await ctx.action('card.resetProfile', { cardId: 'tpl_cold' })
  assert.equal(reset.ok, true)
  assert.equal(ctx.store.read().ui.templateProfiles.tpl_cold, undefined)

  const badAffection = await ctx.action('card.setProfile', {
    cardId: card.id,
    initialAffection: 99,
    emotionWeights: [1, 1, 1, 1],
  })
  assert.equal(badAffection.code, 'invalid-affection')
  const badWeights = await ctx.action('card.setProfile', {
    cardId: card.id,
    initialAffection: 1,
    emotionWeights: [0, 0, 0, 0],
  })
  assert.equal(badWeights.code, 'invalid-emotion-weights')

  const resetCustom = await ctx.action('card.resetProfile', { cardId: card.id })
  assert.equal(resetCustom.ok, true)
  assert.equal(ctx.store.read().cards[0].initialAffection, null)
  assert.equal(ctx.store.read().cards[0].emotionWeights, null)
  const resetDefault = await ctx.action('card.resetProfile', { cardId: 'default' })
  assert.equal(resetDefault.ok, true)
  assert.equal(ctx.store.read().ui.defaultInitialAffection, null)
  assert.equal(ctx.store.read().ui.defaultEmotionWeights, null)
  const afterReset = (await ctx.bridge.buildState()).value
  assert.equal(afterReset.buckets.find((entry) => entry.cardId === 'default').profile.initialAffection, 1)
})

test('档位文案：七档可以分别保存，缺项回落到默认', async () => {
  const ctx = setup()
  const tiers = { '-1': 'a', 0: 'b', 1: 'c', 2: 'd', 3: 'e', 4: 'f', 5: 'g' }
  const saved = await ctx.action('state.setTiers', { cardId: 'default', tiers })
  assert.equal(saved.ok, true)
  assert.deepEqual(ctx.store.read().ui.defaultTiers, tiers)
  await ctx.action('state.setTiers', { cardId: 'default', tiers: { 4: '相恋自定义' } })
  assert.equal(ctx.store.read().ui.defaultTiers[4], '相恋自定义')
  assert.equal(ctx.store.read().ui.defaultTiers[5].length > 0, true, '缺的 5 档要用默认值补上')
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

test('采集范围：默认 im，可切到 preset，非法值回落 im', async () => {
  const ctx = setup()
  const initial = await ctx.bridge.buildState()
  assert.equal(initial.value.analysis.scope, 'im')

  await ctx.action('analysis.set', { scope: 'preset' })
  assert.equal(ctx.store.read().ui.analysis.scope, 'preset')
  assert.equal((await ctx.bridge.buildState()).value.analysis.scope, 'preset')

  await ctx.action('analysis.set', { scope: 'all' })
  assert.equal(ctx.store.read().ui.analysis.scope, 'im', '非法值回落默认')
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

test('语音：只切模式时自动换成支持的脚本，不自造脏状态', async () => {
  const ctx = setup()
  // 克隆专用脚本 → 切回默认模式时必须换掉（它不在默认音色的选项里）
  await ctx.action('voice.set', { mode: 'clone', script: 'qwen-audio-3.1-tts-next' })
  await ctx.action('voice.set', { mode: 'default' })
  assert.equal(ctx.store.read().ui.voice.script, 'mimo-2.5tts')

  // 自定义厂商在默认模式下是合法的：显式再点一次「默认音色」不能把它换走。
  const { script } = (await ctx.action('voice.vendor.create', {})).value
  await ctx.action('voice.set', { mode: 'default' })
  assert.equal(ctx.store.read().ui.voice.script, script)

  // 但切到克隆模式时它不支持，要换成一个能用的脚本。
  await ctx.action('voice.set', { mode: 'clone' })
  assert.equal(ctx.store.read().ui.voice.script, 'mimo2.5tts-clone')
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

// ── 自定义厂商（列表 + JSON 模板）───────────────────────────────────────────

test('自定义厂商：新建会自动选中，视图里出现独立脚本与自己的 key ref', async () => {
  const ctx = setup()
  const created = await ctx.action('voice.vendor.create', {})
  assert.equal(created.ok, true)
  const vendorId = created.value.id
  const scriptId = `vendor:${vendorId}`
  assert.equal(created.value.script, scriptId)

  const stored = ctx.store.read().ui.voice
  assert.equal(stored.vendors.length, 1)
  assert.equal(stored.script, scriptId, '新建后直接切过去')
  assert.equal(stored.vendors[0].json.includes('{{text}}'), true, '预填的模板要能被用户直接改')

  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.voice.vendors.length, 1)
  assert.equal(view.voice.vendors[0].scriptId, scriptId)
  assert.ok(view.voice.scriptsForMode.default.includes(scriptId), '默认音色模式下要能选到它')
  assert.equal(view.voice.scriptsForMode.clone.includes(scriptId), false, '克隆模式不列自定义厂商')
  const script = view.voice.scripts.find((entry) => entry.id === scriptId)
  assert.equal(script.protocol, 'vendor')
  assert.equal(script.keyRef, `TTS_CUSTOM_${vendorId.toUpperCase()}_API_KEY`)
  assert.equal(JSON.stringify(view).includes('sk-'), false)
})

test('自定义厂商：保存时校验 JSON，语法错 / 缺占位符都被挡住', async () => {
  const ctx = setup()
  const { id } = (await ctx.action('voice.vendor.create', {})).value
  const bad = await ctx.action('voice.vendor.update', { id, json: '{"endpoint": }' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'invalid-json')
  assert.match(bad.message, /JSON 解析失败/)

  const noText = await ctx.action('voice.vendor.update', { id, json: '{"endpoint": "https://x.test/tts"}' })
  assert.equal(noText.ok, false)
  assert.match(noText.message, /没有 \{\{text\}\}/)

  const good = await ctx.action('voice.vendor.update', {
    id,
    json: '{"name":"测试云","endpoint":"https://x.test/tts","body":{"text":"{{text}}"}}',
    voiceName: 'v-1',
  })
  assert.equal(good.ok, true)
  const vendor = ctx.store.read().ui.voice.vendors[0]
  assert.equal(vendor.voiceName, 'v-1')
  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.voice.vendors[0].label, '测试云', '厂商名从 JSON 的 name 推导')
  assert.equal(view.voice.scripts.find((entry) => entry.id === `vendor:${id}`).label, '测试云')

  const unknown = await ctx.action('voice.vendor.update', { id: 'nope', json: '' })
  assert.equal(unknown.code, 'vendor-not-found')
})

test('自定义厂商：key 按厂商分开存，删除后连 key 一起清掉', async () => {
  const ctx = setup()
  const first = (await ctx.action('voice.vendor.create', {})).value
  const second = (await ctx.action('voice.vendor.create', {})).value
  assert.notEqual(first.id, second.id)

  const firstScript = first.script
  const set = await ctx.action('voice.key.set', { scriptId: firstScript, value: ' sk-vendor ' })
  assert.equal(set.ok, true)
  assert.equal(ctx.keys.get(`TTS_CUSTOM_${first.id.toUpperCase()}_API_KEY`), 'sk-vendor')
  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.voice.scripts.find((entry) => entry.id === firstScript).hasKey, true)
  assert.equal(view.voice.scripts.find((entry) => entry.id === second.script).hasKey, false)

  const removed = await ctx.action('voice.vendor.remove', { id: first.id })
  assert.equal(removed.ok, true)
  assert.equal(ctx.store.read().ui.voice.vendors.length, 1)
  assert.equal(ctx.store.read().ui.voice.script, second.script, '删掉当前选中的厂商后要退回可用脚本')
  assert.equal(ctx.keys.has(`TTS_CUSTOM_${first.id.toUpperCase()}_API_KEY`), false)
})

test('自定义厂商：默认模式下可选，克隆模式拒绝', async () => {
  const ctx = setup()
  const { script } = (await ctx.action('voice.vendor.create', {})).value
  const good = await ctx.action('voice.set', { mode: 'default', script })
  assert.equal(good.ok, true)
  const bad = await ctx.action('voice.set', { mode: 'clone', script })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'script-mode-mismatch')
  const gone = await ctx.action('voice.set', { script: 'vendor:nope' })
  assert.equal(gone.code, 'invalid-script')
})

test('MiniMax：内置脚本在视图里可选、默认音色模式、需要 key', async () => {
  const ctx = setup()
  const view = (await ctx.bridge.buildState()).value
  const script = view.voice.scripts.find((entry) => entry.id === 'minimax')
  assert.ok(script, '设置页应能看到 MiniMax')
  assert.equal(script.supportsTone, true, 'emotion 也算语气通道')
  assert.equal(script.supportsInstruction, false, '它没有自然语言指令字段')
  assert.equal(script.keyRef, 'TTS_MINIMAX_API_KEY')
  assert.ok(view.voice.scriptsForMode.default.includes('minimax'))
  assert.equal(view.voice.scriptsForMode.clone.includes('minimax'), false)
  const ok = await ctx.action('voice.set', { mode: 'default', script: 'minimax' })
  assert.equal(ok.ok, true)
})

test('自定义厂商：设置桥 → 引擎全链路（保存 JSON 后试听真的落盘）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-bridge-vendor-'))
  const store = createStore({ dir })
  const credentials = {
    describe: async () => ({ configured: false }),
    set: async () => {},
    unset: async () => {},
  }
  const requests = []
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) })
      return new Response(mp3Bytes([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    },
    getApiKey: async () => undefined,
  })
  const bridge = createBridge({ store, dir, credentials, engine })
  const created = await bridge.action({ type: 'voice.vendor.create', payload: {} })
  const { id } = created.value
  const json = JSON.stringify({
    name: '本机 TTS',
    endpoint: 'http://127.0.0.1:9999/tts',
    auth: 'none',
    body: { text: '{{text}}', voice: '{{voice}}' },
  })
  assert.equal((await bridge.action({ type: 'voice.vendor.update', payload: { id, json, voiceName: 'v-1' } })).ok, true)
  await bridge.action({ type: 'voice.set', payload: { enabled: true } })

  const result = await bridge.action({ type: 'voice.test', payload: { text: '你好' } })
  assert.equal(result.ok, true, result.message)
  assert.equal(fs.existsSync(result.value.file), true, '试听必须真的落盘')
  assert.equal(requests[0].body.text, '你好')
  assert.equal(requests[0].body.voice, 'v-1', '音色走 {{voice}} 占位符')
})

test('脚本厂商：新建脚本类型 → 保存镜像 → 检测环境 → 试听落盘 → 删除清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-bridge-script-'))
  const store = createStore({ dir })
  const credentials = {
    describe: async () => ({ configured: false }),
    set: async () => {},
    unset: async () => {},
  }
  const engine = createTtsEngine({ getApiKey: async () => undefined })
  const bridge = createBridge({ store, dir, credentials, engine })

  const created = await bridge.action({ type: 'voice.vendor.create', payload: { kind: 'script' } })
  assert.equal(created.ok, true)
  assert.equal(created.value.kind, 'script')
  assert.ok(created.value.interpreter, '要按本机情况选一个默认解释器')

  const id = created.value.id
  const code = `import fs from 'node:fs'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'))
fs.writeFileSync(req.output, Buffer.from('${WAV_BASE64}', 'base64'))
console.log(JSON.stringify({ ok: true }))
`
  const updated = await bridge.action({
    type: 'voice.vendor.update',
    payload: { id, kind: 'script', name: '本机脚本', script: { interpreter: process.execPath, timeoutMs: 10000, code } },
  })
  assert.equal(updated.ok, true, updated.message)
  assert.equal(updated.value.mirrorError, '')
  assert.equal(fs.existsSync(updated.value.scriptPath), true, '保存后要写一份可调试的镜像')
  assert.equal(fs.readFileSync(updated.value.scriptPath, 'utf8'), code)

  const probe = await bridge.action({ type: 'voice.vendor.probe', payload: { id } })
  assert.equal(probe.ok, true)
  assert.equal(probe.value.ok, true)
  assert.equal(probe.value.scriptExists, true)
  assert.match(probe.value.version, /^v\d+/, '检测环境要能返回解释器版本')

  await bridge.action({ type: 'voice.set', payload: { enabled: true } })
  const tested = await bridge.action({ type: 'voice.test', payload: { text: '你好' } })
  assert.equal(tested.ok, true, tested.message)
  const bytes = fs.readFileSync(tested.value.file)
  assert.equal(bytes.subarray(0, 4).toString('latin1'), 'RIFF', '试听要落成真正的 WAV，而不是空文件')

  const view = (await bridge.buildState()).value
  const vendor = view.voice.vendors[0]
  assert.equal(vendor.kind, 'script')
  assert.equal(vendor.label, '本机脚本')
  assert.equal(vendor.interpreter, process.execPath)
  assert.equal(vendor.interpreterFound, true)
  assert.ok(view.voice.interpreters.length >= 1, '设置页要能列出检测到的解释器')
  assert.ok(view.voice.scriptTemplates.python.includes('urllib'), '设置页要能拿到 Python 模板')
  assert.ok(view.voice.scriptTemplates.node.includes('fetch'), '设置页要能拿到 Node 模板')

  const removed = await bridge.action({ type: 'voice.vendor.remove', payload: { id } })
  assert.equal(removed.ok, true)
  assert.equal(fs.existsSync(updated.value.scriptPath), false, '删厂商时镜像文件也要清掉')
})

test('脚本厂商：类型 / 解释器 / 超时 / 代码长度都有明确校验', async () => {
  const ctx = setup()
  const { id } = (await ctx.action('voice.vendor.create', { kind: 'script' })).value

  const badKind = await ctx.action('voice.vendor.update', { id, kind: 'video' })
  assert.equal(badKind.code, 'invalid-kind')

  const badInterpreter = await ctx.action('voice.vendor.update', { id, script: { interpreter: 'python3\nrm -rf /' } })
  assert.equal(badInterpreter.code, 'invalid-interpreter')

  const badTimeout = await ctx.action('voice.vendor.update', { id, script: { timeoutMs: 1000 } })
  assert.equal(badTimeout.code, 'invalid-timeout')

  const tooLong = await ctx.action('voice.vendor.update', {
    id,
    script: { code: 'x'.repeat(SCRIPT_CODE_MAX + 1) },
  })
  assert.equal(tooLong.code, 'script-too-long')

  const draft = await ctx.action('voice.vendor.update', { id, script: { code: '' } })
  assert.equal(draft.ok, true, '允许先存空草稿，合成前再由 readiness 拦')
})

test('脚本厂商：从本机文件导入，按扩展名建议解释器，坏文件有明确错误', async () => {
  const ctx = setup()
  const { id } = (await ctx.action('voice.vendor.create', { kind: 'script' })).value

  const pyFile = path.join(ctx.dir, 'adapter.py')
  fs.writeFileSync(pyFile, 'print("hello")\n')
  const imported = await ctx.action('voice.vendor.import', { id, path: pyFile })
  assert.equal(imported.ok, true)
  assert.equal(imported.value.code, 'print("hello")\n')
  assert.match(imported.value.interpreter, /python/i)
  assert.equal(imported.value.path, pyFile)
  assert.ok(imported.value.bytes > 0)

  const missing = await ctx.action('voice.vendor.import', { id, path: path.join(ctx.dir, 'nope.py') })
  assert.equal(missing.code, 'file-not-found')

  const empty = path.join(ctx.dir, 'empty.py')
  fs.writeFileSync(empty, '   ')
  assert.equal((await ctx.action('voice.vendor.import', { id, path: empty })).code, 'empty-file')

  const binary = path.join(ctx.dir, 'binary.py')
  fs.writeFileSync(binary, Buffer.from([1, 0, 2]))
  assert.equal((await ctx.action('voice.vendor.import', { id, path: binary })).code, 'binary-file')
})

test('自定义厂商：JSON 与脚本可以互相切换，切回 JSON 时校验仍然生效', async () => {
  const ctx = setup()
  const { id } = (await ctx.action('voice.vendor.create', { kind: 'json' })).value
  assert.equal(ctx.store.read().ui.voice.vendors[0].kind, 'json')

  const toScript = await ctx.action('voice.vendor.update', { id, kind: 'script' })
  assert.equal(toScript.ok, true)
  assert.equal(ctx.store.read().ui.voice.vendors[0].kind, 'script')

  const bad = await ctx.action('voice.vendor.update', { id, kind: 'json', json: '{"endpoint": }' })
  assert.equal(bad.code, 'invalid-json')

  const good = await ctx.action('voice.vendor.update', {
    id,
    kind: 'json',
    json: '{"endpoint":"https://x.test/tts","body":{"text":"{{text}}"}}',
  })
  assert.equal(good.ok, true)
  assert.equal(ctx.store.read().ui.voice.vendors[0].kind, 'json')
})

test('未知动作返回明确错误', async () => {
  const ctx = setup()
  const result = await ctx.action('nope', {})
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unknown-action')
})

function fakeResponse() {
  const response = {
    statusCode: undefined,
    headers: undefined,
    body: '',
    writeHead(status, headers) {
      response.statusCode = status
      response.headers = headers
    },
    end(payload) {
      response.body += payload ?? ''
    },
  }
  return response
}

test('设置桥：四条路由都显式要求宿主 auth 准入，method 不符返回 405', async () => {
  const ctx = setup()
  assert.deepEqual(
    ctx.bridge.routes.map((route) => route.path),
    [`${BRIDGE_PREFIX}/state`, `${BRIDGE_PREFIX}/action`, `${BRIDGE_PREFIX}/upload`, `${BRIDGE_PREFIX}/audio`],
  )
  for (const route of ctx.bridge.routes) {
    assert.equal(route.kind, 'exact')
    // 0.2.2-rc.2 起 connection.requestRejection 已被移除，鉴权由宿主路由准入承担。
    assert.equal(route.auth, 'required', `${route.path} 必须走宿主的 required 准入`)
    assert.equal(typeof route.handler, 'function')
  }

  const state = ctx.bridge.routes.find((route) => route.path === `${BRIDGE_PREFIX}/state`)
  const rejected = fakeResponse()
  await state.handler({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, rejected)
  assert.equal(rejected.statusCode, 405)
  assert.equal(JSON.parse(rejected.body).error, 'method not allowed: GET')

  const accepted = fakeResponse()
  await state.handler({ method: 'POST', headers: { host: '127.0.0.1:3080' } }, accepted)
  assert.equal(accepted.statusCode, 200)
  assert.equal(JSON.parse(accepted.body).ok, true)
})

// ── 多用户隔离与记忆复盘（0.4.0） ───────────────────────────────────────────

const QQ_A = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
const QQ_B = 'qqbot:1905946485:group:ABCDEF0123456789'

function fakeResolver() {
  return {
    enabled: true,
    available: true,
    dataDir: '/tmp/dsh-qqbot',
    resolveSessionUser: () => undefined,
    listUsers: () => [
      { userKey: QQ_A, label: 'QQ 用户 · 小明', scope: 'c2c', appId: '1905946485', peerId: 'A', nickname: '小明' },
      { userKey: QQ_B, label: 'QQ 群 · 测试群', scope: 'group', appId: '1905946485', peerId: 'B', nickname: '' },
    ],
    describeUser: (key) => {
      if (key === QQ_A) return { userKey: key, label: 'QQ 用户 · 小明', scope: 'c2c', peerId: 'A', nickname: '小明' }
      if (key === QQ_B) return { userKey: key, label: 'QQ 群 · 测试群', scope: 'group', peerId: 'B', nickname: '' }
      return { userKey: key, label: '本机 / 未识别', scope: 'local', peerId: '', nickname: '' }
    },
  }
}

async function seedTwoUsers(ctx) {
  await ctx.action('card.create', { name: '小满', body: '你是小满。' })
  const card = ctx.store.read().cards[0]
  await ctx.action('card.enable', { id: card.id })
  await ctx.store.mutate((snapshot) => {
    for (const [userKey, affection] of [
      [QQ_A, 1],
      [QQ_B, 4],
    ]) {
      const bucket = `${userKey}::${card.id}`
      snapshot.states[bucket] = { ...initialState(0, () => 0.5), affection, dayKey: '2026-11-28' }
      snapshot.memories[bucket] = [
        { id: `m-${userKey}-1`, card: card.id, content: `记忆-${userKey}`, createdAt: 1 },
        { id: `m-${userKey}-2`, card: card.id, content: '第二条', createdAt: 2 },
      ]
      snapshot.reviews[bucket] = { sinceReview: 49, reviewCount: 1, lastReviewAt: 100, lastBefore: 3, lastAfter: 2 }
    }
    snapshot.sessions.s1 = { sessionId: 's1', cardId: card.id, userKey: QQ_A, im: true, lastMessageAt: 500 }
    snapshot.sessions.s2 = { sessionId: 's2', cardId: card.id, userKey: QQ_B, im: true, lastMessageAt: 100 }
    snapshot.sessions.s3 = { sessionId: 's3', cardId: card.id, im: true, lastMessageAt: 50 }
    return snapshot
  })
  return card
}

test('设置页：用户列表 + 默认选中最近活跃用户 + 只返回该用户的桶', async () => {
  const ctx = setup({ resolver: fakeResolver() })
  const card = await seedTwoUsers(ctx)
  const view = (await ctx.bridge.buildState()).value

  assert.equal(view.users.length, 3, '两个 QQ 用户 + 本机')
  assert.equal(view.users.at(-1).isLocal, true, '本机排在最后')
  assert.equal(view.selectedUserKey, QQ_A, '最近活跃的 QQ 用户（lastMessageAt 500）')
  assert.equal(view.selectedUser.label, 'QQ 用户 · 小明')
  assert.equal(view.isolation.enabled, true)
  assert.equal(view.isolation.available, true)
  assert.equal(view.isolation.qqbotDataDir, '/tmp/dsh-qqbot')
  assert.ok(view.isolation.note.includes('群聊按群隔离'))

  const ids = view.buckets.map((bucket) => bucket.id)
  assert.deepEqual(ids, [`${QQ_A}::${card.id}`, `${QQ_A}::default`])
  assert.equal(view.buckets[0].userKey, QQ_A)
  assert.equal(view.buckets[0].state.affection, 1)
  assert.equal(view.buckets[0].review.sinceReview, 49)
  assert.equal(view.buckets[0].review.threshold, 50)
  assert.equal(view.buckets[0].memories.length, 2)
  assert.equal(view.buckets[0].memories[0].mergedFrom, 0)
  assert.equal(view.reviewThreshold, 50)

  const other = (await ctx.bridge.buildState(QQ_B)).value
  assert.equal(other.selectedUserKey, QQ_B)
  assert.equal(other.buckets[0].state.affection, 4)
  assert.equal(other.buckets[0].status, undefined)
})

test('设置页：动作按 bucketId 精确落到某个用户，不串桶', async () => {
  const ctx = setup({ resolver: fakeResolver() })
  const card = await seedTwoUsers(ctx)

  await ctx.action('state.affection', { bucketId: `${QQ_A}::${card.id}`, delta: 1 })
  assert.equal(ctx.store.read().states[`${QQ_A}::${card.id}`].affection, 2)
  assert.equal(ctx.store.read().states[`${QQ_B}::${card.id}`].affection, 4)

  await ctx.action('memory.delete', { bucketId: `${QQ_A}::${card.id}`, id: `m-${QQ_A}-1` })
  assert.equal(ctx.store.read().memories[`${QQ_A}::${card.id}`].length, 1)
  assert.equal(ctx.store.read().memories[`${QQ_B}::${card.id}`].length, 2)

  await ctx.action('memory.clear', { bucketId: `${QQ_A}::${card.id}` })
  assert.deepEqual(ctx.store.read().memories[`${QQ_A}::${card.id}`], [])
  assert.equal(ctx.store.read().reviews[`${QQ_A}::${card.id}`].sinceReview, 0, '清空记忆要把复盘进度归零')
  assert.equal(ctx.store.read().memories[`${QQ_B}::${card.id}`].length, 2)
})

test('设置页：user.select 记住选择；删除卡片时清掉所有用户的桶', async () => {
  const ctx = setup({ resolver: fakeResolver() })
  const card = await seedTwoUsers(ctx)
  await ctx.action('user.select', { userKey: QQ_B })
  assert.equal(ctx.store.read().ui.lastUserKey, QQ_B)
  assert.equal((await ctx.bridge.buildState()).value.selectedUserKey, QQ_B)

  await ctx.action('card.delete', { id: card.id })
  const snapshot = ctx.store.read()
  for (const bucket of [`${QQ_A}::${card.id}`, `${QQ_B}::${card.id}`]) {
    assert.equal(snapshot.states[bucket], undefined)
    assert.equal(snapshot.memories[bucket], undefined)
    assert.equal(snapshot.reviews[bucket], undefined)
  }
  assert.equal(snapshot.sessions.s1.cardId, 'default', '会话回落到默认卡')
  assert.equal(snapshot.sessions.s1.userKey, QQ_A, '用户身份不变')
})

test('设置页：记忆复盘动作接到 analyzer；未挂载时给出可读错误', async () => {
  const reviews = []
  const analyzer = {
    async reviewBucket(bucketId, options) {
      reviews.push([bucketId, options])
      return { status: 'applied', before: 6, after: 4, dropped: 1, merged: 1, compressed: 2, reason: '整理' }
    },
  }
  const ctx = setup({ resolver: fakeResolver(), analyzer })
  const card = await seedTwoUsers(ctx)
  const result = await ctx.action('memory.review', { bucketId: `${QQ_A}::${card.id}` })
  assert.equal(result.ok, true)
  assert.equal(result.value.before, 6)
  assert.deepEqual(reviews, [[`${QQ_A}::${card.id}`, { manual: true }]])

  const plain = setup()
  const denied = await plain.action('memory.review', { bucketId: 'default' })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'review-unavailable')
})

test('设置页：缺少 qqbot 映射时仍然只有本机桶，并如实标注', async () => {
  const ctx = setup()
  await ctx.store.mutate((snapshot) => {
    snapshot.sessions.s1 = { sessionId: 's1', cardId: 'default', lastMessageAt: 10 }
    return snapshot
  })
  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.users.length, 1)
  assert.equal(view.users[0].isLocal, true)
  assert.equal(view.selectedUserKey, 'local')
  assert.equal(view.isolation.enabled, true, '没有 resolver 不等于用户关闭了隔离')
  assert.equal(view.isolation.available, false)
  assert.ok(view.isolation.note.includes('未接入'))
})

test('档位文案属于人设：改一次所有用户共享，不再按用户各存一份', async () => {
  const ctx = setup({ resolver: fakeResolver() })
  const card = await seedTwoUsers(ctx)
  const tiers = { 0: '所有用户共享的文案', 4: '共享的相恋文案' }
  const saved = await ctx.action('state.setTiers', { cardId: card.id, tiers })
  assert.equal(saved.ok, true)
  assert.equal(ctx.store.read().cards[0].tiers[0], '所有用户共享的文案')
  assert.equal(ctx.store.read().states[`${QQ_A}::${card.id}`].tiers, null, '状态桶不再存文案')

  const viewA = (await ctx.bridge.buildState(QQ_A)).value
  const viewB = (await ctx.bridge.buildState(QQ_B)).value
  assert.equal(viewA.buckets[0].tiers[0], '所有用户共享的文案')
  assert.equal(viewB.buckets[0].tiers[0], '所有用户共享的文案')
  assert.ok(viewB.buckets[0].state.tierText.includes('共享的相恋文案'), '用户 B 的好感 4 档也用同一份卡文案')

  // 默认桶的文案单独存在 ui.defaultTiers，同样所有用户共享。
  await ctx.action('state.setTiers', { cardId: 'default', tiers: { 0: '默认桶文案' } })
  const viewDefault = (await ctx.bridge.buildState(QQ_A)).value
  assert.equal(viewDefault.buckets.find((bucket) => bucket.isDefault).tiers[0], '默认桶文案')
})

test('档位文案：卡片不存在时拒绝，不会静默写到默认桶', async () => {
  const ctx = setup({ resolver: fakeResolver() })
  const result = await ctx.action('state.setTiers', { cardId: 'card_missing', tiers: { 0: 'x' } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'card-not-found')
  assert.equal(ctx.store.read().ui.defaultTiers, null)
})

test('设置页：拿着已删除卡片的 bucketId 操作时明确报错，不静默改默认桶', async () => {
  const ctx = setup({ resolver: fakeResolver() })
  const card = await seedTwoUsers(ctx)
  await ctx.store.mutate((snapshot) => {
    snapshot.memories[`${QQ_A}::default`] = [{ id: 'd1', content: '默认桶记忆', createdAt: 1 }]
    return snapshot
  })
  const stale = `${QQ_A}::card_gone`
  for (const [type, payload] of [
    ['memory.clear', { bucketId: stale }],
    ['memory.delete', { bucketId: stale, id: 'x' }],
    ['state.affection', { bucketId: stale, delta: 1 }],
    ['memory.review', { bucketId: stale }],
  ]) {
    const result = await ctx.action(type, payload)
    assert.equal(result.ok, false, `${type} 必须拒绝失效桶`)
    assert.equal(result.code, 'bucket-not-found', `${type} 的错误码`)
  }
  const snapshot = ctx.store.read()
  assert.equal(snapshot.memories[`${QQ_A}::default`].length, 1, '默认桶未被误清')
  assert.equal(snapshot.states[`${QQ_A}::default`], undefined, '失效操作不应顺手创建默认桶状态')

  const byCard = await ctx.action('state.affection', { cardId: 'card_gone', delta: 1 })
  assert.equal(byCard.code, 'bucket-not-found')
  assert.ok(card.id)
})

test('关闭隔离后：默认回到本机桶，但旧用户的桶仍列出来可查看/清理', async () => {
  const off = { ...fakeResolver(), enabled: false, available: false, resolveSessionUser: () => undefined, listUsers: () => [] }
  const ctx = setup({ resolver: off })
  const card = await seedTwoUsers(ctx)
  await ctx.store.mutate((snapshot) => {
    for (const record of Object.values(snapshot.sessions)) record.userKey = 'local'
    snapshot.ui.lastUserKey = QQ_A
    return snapshot
  })
  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.selectedUserKey, 'local', '关闭隔离时即使上次选的是 QQ 用户也默认本机桶')
  const users = view.users.map((entry) => entry.userKey)
  assert.ok(users.includes(QQ_A), '旧用户桶仍要出现在下拉框')
  assert.ok(users.includes(QQ_B))
  assert.ok(view.buckets.every((bucket) => bucket.userKey === 'local'))

  const oldView = (await ctx.bridge.buildState(QQ_A)).value
  assert.equal(oldView.selectedUserKey, QQ_A)
  assert.equal(oldView.buckets[0].state.affection, 1)

  const cleared = await ctx.action('memory.clear', { bucketId: `${QQ_A}::${card.id}` })
  assert.equal(cleared.ok, true, '关闭隔离后仍然可以清理旧桶')
  assert.deepEqual(ctx.store.read().memories[`${QQ_A}::${card.id}`], [])
})

test('档位文案：从 v2 旧数据升级后，「恢复默认」真的能清掉（不会被迁移顶回来）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-tier-reset-'))
  fs.writeFileSync(
    path.join(dir, 'store.json'),
    JSON.stringify({
      version: 2,
      cards: [{ id: 'card_a', name: 'A', body: '' }],
      ui: { activeCardId: 'card_a' },
      states: {
        card_a: { affection: 2, emotion: 2, tiers: { 2: '旧版自定义档位' } },
        default: { affection: 0, emotion: 2, tiers: { 0: '默认旧文案' } },
      },
    }),
    'utf8',
  )
  const store = createStore({ dir })
  const bridge = createBridge({ store, dir, credentials: { describe: async () => ({}) } })
  const before = (await bridge.buildState()).value
  assert.ok(before.buckets[0].state.tierText.includes('旧版自定义档位'))

  await bridge.action({ type: 'state.resetTiers', payload: { cardId: 'card_a' } })
  const after = (await bridge.buildState()).value
  assert.equal(after.buckets[0].tiers[2], DEFAULT_TIER_TEXTS[2], '恢复默认要真的生效')
  assert.equal(store.read().cards[0].tiers, null)

  await bridge.action({ type: 'state.resetTiers', payload: { cardId: 'default' } })
  assert.equal(store.read().ui.defaultTiers, null)
  assert.equal((await bridge.buildState()).value.buckets.at(-1).tiers[0], DEFAULT_TIER_TEXTS[0])
})

test('内置模板：启用不占 5 张自定义卡名额，状态桶与设置页视图都可用', async () => {
  const ctx = setup()
  for (let index = 0; index < 5; index += 1) {
    const created = await ctx.action('card.create', { name: `卡${index}`, body: `正文${index}` })
    assert.equal(created.ok, true)
  }
  const enabled = await ctx.action('card.enable', { id: 'tpl_cold' })
  assert.equal(enabled.ok, true)
  const snapshot = ctx.store.read()
  assert.equal(snapshot.cards.length, 5, '启用模板不能动自定义卡数组，也不能挤掉名额')
  assert.equal(snapshot.ui.activeCardId, 'tpl_cold')
  assert.ok(snapshot.states.tpl_cold, '启用模板时要初始化它的数据桶')
  assert.equal(snapshot.states.tpl_cold.affection, 1, '新桶初始好感默认是 1（友善）')

  const view = (await ctx.bridge.buildState()).value
  assert.equal(view.activeCardId, 'tpl_cold')
  assert.equal(view.cards.length, 5)
  assert.deepEqual(
    view.templates.map((template) => template.name),
    PERSONA_TEMPLATES.map((template) => template.name),
  )
  assert.equal(view.templates.find((template) => template.id === 'tpl_cold').isActive, true)
  const bucket = view.buckets.find((entry) => entry.cardId === 'tpl_cold')
  const template = PERSONA_TEMPLATES.find((entry) => entry.id === 'tpl_cold')
  assert.ok(bucket, '启用中的模板要出现在数据桶里')
  assert.equal(bucket.isTemplate, true)
  assert.equal(bucket.isActive, true)
  assert.equal(bucket.tiers['2'], template.tiers['2'])

  const changed = await ctx.action('state.affection', { bucketId: 'tpl_cold', delta: 1 })
  assert.equal(changed.ok, true)
  const after = (await ctx.bridge.buildState()).value
  assert.equal(after.buckets.find((entry) => entry.cardId === 'tpl_cold').state.affection, 2)

  const deleted = await ctx.action('card.delete', { id: 'tpl_cold' })
  assert.equal(deleted.ok, false, '内置模板不能被删除')
})

test('内置模板：档位文案可按模板覆盖与恢复，缺项回落到模板原文', async () => {
  const ctx = setup()
  await ctx.action('card.enable', { id: 'tpl_genki' })
  const template = PERSONA_TEMPLATES.find((entry) => entry.id === 'tpl_genki')
  const saved = await ctx.action('state.setTiers', {
    cardId: 'tpl_genki',
    tiers: { ...template.tiers, 3: '只改三档' },
  })
  assert.equal(saved.ok, true)
  assert.deepEqual(
    ctx.store.read().ui.templateTiers.tpl_genki,
    { 3: '只改三档' },
    '和模板默认值相同的档位不应写成覆盖值',
  )
  const view = (await ctx.bridge.buildState()).value
  const bucket = view.buckets.find((entry) => entry.cardId === 'tpl_genki')
  assert.equal(bucket.tiers['3'], '只改三档')
  assert.equal(bucket.tiers['2'], template.tiers['2'], '没改的档位继续用模板自己的文案')

  const reset = await ctx.action('state.resetTiers', { cardId: 'tpl_genki' })
  assert.equal(reset.ok, true)
  assert.equal(ctx.store.read().ui.templateTiers.tpl_genki, undefined)
  const after = (await ctx.bridge.buildState()).value
  assert.equal(after.buckets.find((entry) => entry.cardId === 'tpl_genki').tiers['3'], template.tiers['3'])
})

test('全工具模式：设置桥持久化开关并反馈到设置页视图', async () => {
  const ctx = setup()
  assert.equal((await ctx.bridge.buildState()).value.tools.full, false)
  const on = await ctx.action('tools.set', { full: true })
  assert.equal(on.ok, true)
  assert.equal(ctx.store.read().ui.tools.full, true)
  assert.equal((await ctx.bridge.buildState()).value.tools.full, true)

  const invalid = await ctx.action('tools.set', { full: 'yes' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'invalid-payload')

  const off = await ctx.action('tools.set', { full: false })
  assert.equal(off.ok, true)
  assert.equal(ctx.store.read().ui.tools.full, false)
})

test('全工具模式：挂载自检只读，结果附带当前开关；缺回调时明确不可用', async () => {
  const ctx = setup({
    diagnoseTools: () => ({
      available: true,
      presetId: 'companion',
      total: 1,
      sessions: [{ sessionId: 's1', toolCount: 3, fullOnlyVisible: ['todo_write'], sample: ['todo_write'] }],
    }),
  })
  assert.equal((await ctx.bridge.buildState()).value.tools.diagnostics, true)

  // 即使回调没带 full，桥也要把调用时的真实设置并进去。
  await ctx.action('tools.set', { full: true })
  const result = await ctx.action('tools.diagnose', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.full, true)
  assert.equal(result.value.sessions[0].sessionId, 's1')
  assert.deepEqual(result.value.sessions[0].fullOnlyVisible, ['todo_write'])

  const unavailable = setup()
  assert.equal((await unavailable.bridge.buildState()).value.tools.diagnostics, false)
  const missing = await unavailable.action('tools.diagnose', {})
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'diagnostics-unavailable')

  const broken = setup({
    diagnoseTools: () => {
      throw new Error('agents 服务不可用')
    },
  })
  const failed = await broken.action('tools.diagnose', {})
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'diagnostics-failed')
  assert.match(failed.message, /agents 服务不可用/)
})
