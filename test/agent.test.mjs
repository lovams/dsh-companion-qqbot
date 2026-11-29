/**
 * 预设内插件（agent.js）的离线冒烟：用假 ctx 挂载一次，验证
 *   - 提示词片段注册信息（name/order/interpolate）与动态求值
 *   - 语音工具只在总开关打开时对模型可见
 *   - 组装结果里固定条目逐字存在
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
  const home = extra.home ?? path.join(os.tmpdir(), 'companion-no-qq-home')
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect: (fn) => fn(),
    get: (key) => (extra.services ?? {})[key],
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
  apply(ctx, { dataDir: dir, now: () => 1_700_000_000_000, home })
  return { sections, tools, executed }
}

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