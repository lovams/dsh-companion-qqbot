/**
 * 预设内插件（agent.js）的离线冒烟：用假 ctx 挂载一次，验证
 *   - 提示词片段注册信息（name/order/interpolate）与动态求值
 *   - 语音工具只在总开关打开时对模型可见
 *   - 组装结果里固定条目逐字存在
 *   - `agent/pre-step` 给入站用户消息打一次分钟级时间戳
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, inject, name } from '../agent.js'
import { createStore } from '../lib/store.js'
import { FIXED_ITEM } from '../lib/defaults.js'

function mount(dir, extra = {}) {
  const sections = []
  const tools = []
  const executed = []
  const listeners = []
  const home = extra.home ?? path.join(os.tmpdir(), 'companion-no-qq-home')
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => fn(),
    get: (key) => (extra.services ?? {})[key],
    on(event, handler, options) {
      listeners.push({ event, handler, options })
      return () => {}
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    tools: {
      register(definition, options) {
        tools.push({ definition, options })
        return () => {}
      },
      execute(batch) {
        executed.push(batch)
        return Promise.resolve({ results: [{ isError: false, content: [] }] })
      },
    },
  }
  apply(ctx, { dataDir: dir, now: () => 1_700_000_000_000, home, ...(extra.config ?? {}) })
  return { sections, tools, executed, listeners }
}

/** 假的一条宿主 UserMessage。 */
function userMessage(source = { kind: 'user' }, text = '在吗') {
  return { id: 'm1', role: 'user', content: [{ type: 'text', text }], source }
}

/** 取出注册好的 pre-step 监听器；找不到就直接让测试失败。 */
function preStep(listeners) {
  const entry = listeners.find((item) => item.event === 'agent/pre-step')
  assert.ok(entry, '预设插件必须注册 agent/pre-step')
  return entry.handler
}

const STAMP_RE = /\n\[发送时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[一二三四五六日]\]$/

test('预设插件：导出形态', () => {
  assert.equal(name, 'companion-prompt')
  assert.deepEqual(inject, ['systemPrompt', 'tools'])
  assert.equal(typeof apply, 'function')
})

test('预设插件：注册一个动态片段，关闭插值，顺序在人设后缀之后', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const { sections } = mount(dir)
  assert.equal(sections.length, 1)
  const section = sections[0]
  assert.equal(section.name, 'companion:preset')
  assert.ok(section.order > 10200)
  assert.equal(section.interpolate, false)
  assert.equal(typeof section.text, 'function')
  const text = section.text()
  assert.ok(text.startsWith(FIXED_ITEM))
})

test('预设插件：片段每次求值都读最新存储（不缓存）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const { sections } = mount(dir)
  const store = createStore({ dir })
  const before = sections[0].text()
  assert.equal(before.includes('## 人设'), false)

  await store.mutate((snapshot) => {
    snapshot.cards.push({ id: 'c1', name: '小满', body: '你是小满，说话很轻。', createdAt: 1, updatedAt: 1 })
    snapshot.ui.activeCardId = 'c1'
    return snapshot
  })
  const after = sections[0].text()
  assert.ok(after.includes('你是小满，说话很轻。'), '切换人设卡后下一次求值应立刻生效')
  assert.ok(after.startsWith(FIXED_ITEM), '固定条目永远在最前')
})

test('预设插件：语音工具按总开关决定可见性', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const { tools } = mount(dir)
  assert.equal(tools.length, 1)
  const { definition, options } = tools[0]
  assert.equal(definition.name, 'companion_speak')
  assert.equal(typeof definition.execute, 'function')
  assert.equal(typeof definition.output.render, 'function')
  assert.ok(definition.parameters.properties.text)
  assert.equal(options.when({}), false, '总开关默认关闭时工具不可见')

  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = true
    return snapshot
  })
  assert.equal(options.when({}), true)
})

test('预设插件：语音关闭时直接调用工具会报错而不是静默', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const { tools } = mount(dir)
  const { definition } = tools[0]
  await assert.rejects(() => definition.execute({ text: '你好' }, { signal: new AbortController().signal }), /语音功能未开启/)
})

test('预设插件：语音开启但没配 key 时报缺 key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = true
    return snapshot
  })
  const { tools } = mount(dir)
  const { definition } = tools[0]
  await assert.rejects(
    () => definition.execute({ text: '你好' }, { signal: new AbortController().signal }),
    /API-KEY/,
  )
})

test('语音工具：只落盘不发送，把 file_path 与「自己调发送工具」的指令交给模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = true
    snapshot.ui.voice.mode = 'default'
    snapshot.ui.voice.script = 'custom'
    snapshot.ui.voice.custom = {
      ...snapshot.ui.voice.custom,
      endpoint: 'http://127.0.0.1:9999/tts',
      authType: 'none',
      request: { ...snapshot.ui.voice.custom.request },
      response: { kind: 'binary', path: '' },
    }
    return snapshot
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(Buffer.from([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
  try {
    const { tools, executed } = mount(dir)
    const { definition } = tools[0]
    const value = await definition.execute({ text: '你好' }, { signal: new AbortController().signal })
    assert.equal(value.ok, true)
    assert.ok(value.file_path, '必须返回本地路径')
    assert.equal(fs.existsSync(value.file_path), true, '文件必须真的落盘')
    assert.equal(value.bytes > 0, true)
    assert.ok(value.next_action.includes('qqbot_send_file') || value.next_action.includes('present'))
    assert.equal(executed.length, 0, '插件不得自己嵌套调用发送工具（发送目标会解析错）')

    const rendered = definition.output.render({}, value)[0].text
    assert.ok(rendered.includes(value.file_path))
    assert.ok(rendered.includes('qqbot_send_file') || rendered.includes('present'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ── 消息时间戳（agent/pre-step） ────────────────────────────────────────────

test('时间戳：每条入站用户消息末尾追加一次，其它来源的消息不动', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const handler = preStep(mount(dir).listeners)
  const message = userMessage()
  const injected = { id: 'r1', role: 'user', content: [{ type: 'text', text: '会话上下文' }], source: { kind: 'runtime-context' } }
  const decision = { kind: 'enter', messages: [message, injected] }

  const out = await handler({ messages: [message] }, async () => decision)
  assert.equal(out.kind, 'enter')
  assert.equal(out.messages.length, 2)
  assert.match(out.messages[0].content[0].text, STAMP_RE)
  assert.ok(out.messages[0].content[0].text.startsWith('在吗\n[发送时间 '))
  assert.equal(out.messages[1], injected, 'runtime-context 注入的消息不能带时间戳')
  assert.equal(message.content[0].text, '在吗', '入参消息（宿主 deepFreeze 的）不能被改')
})

test('时间戳：同一批消息被重复处理时幂等（已是同一引用）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const handler = preStep(mount(dir).listeners)
  const message = userMessage()
  const once = await handler({ messages: [message] }, async () => ({ kind: 'enter', messages: [message] }))
  const twice = await handler(
    { messages: [] },
    async () => ({ kind: 'enter', messages: once.messages }),
  )
  assert.equal(twice.messages[0], once.messages[0], '已经打过戳的消息必须原样返回')
})

test('时间戳：桌面端（带 rpcId）默认不打，timeStamp:"all" 才打', async () => {
  const rpc = userMessage({ kind: 'user', rpcId: 'rpc-1', clientTimeZone: 'Asia/Shanghai' }, '桌面端打字')
  const im = userMessage()

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const handlerA = preStep(mount(dirA).listeners)
  const outA = await handlerA({ messages: [rpc, im] }, async () => ({ kind: 'enter', messages: [rpc, im] }))
  assert.equal(outA.messages[0], rpc, '桌面端消息默认不打戳')
  assert.match(outA.messages[1].content[0].text, STAMP_RE)

  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const handlerB = preStep(mount(dirB, { config: { timeStamp: 'all' } }).listeners)
  const outB = await handlerB({ messages: [rpc] }, async () => ({ kind: 'enter', messages: [rpc] }))
  assert.match(outB.messages[0].content[0].text, STAMP_RE, 'timeStamp:"all" 时桌面端也打')
})

test('时间戳：timeStamp:false 完全关掉；reject 决定原样放行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const off = preStep(mount(dir, { config: { timeStamp: false } }).listeners)
  const message = userMessage()
  const kept = await off({ messages: [message] }, async () => ({ kind: 'enter', messages: [message] }))
  assert.equal(kept.messages[0], message, '开关关闭时不得改动消息')

  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const handler = preStep(mount(dirB).listeners)
  const rejected = { kind: 'reject', reason: 'blocked' }
  assert.equal(await handler({ messages: [message] }, async () => rejected), rejected)
})