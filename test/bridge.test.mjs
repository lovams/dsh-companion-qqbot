import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BRIDGE_PREFIX, createBridge } from '../lib/bridge.js'
import { createStore } from '../lib/store.js'
import { initialState } from '../lib/state.js'
import { createTtsEngine } from '../lib/tts.js'
import { mp3Bytes } from './support/archives.mjs'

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
