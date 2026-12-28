/**
 * 预设内插件（agent.js）的离线冒烟：用假 ctx 挂载一次，验证
 *   - 提示词片段注册信息（name/order/interpolate）与动态求值
 *   - 语音/表情包工具按开关注册与注销（0.2.3 没有 `{ when }`）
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
import { FIXED_ITEM, FULL_ONLY_TOOLS } from '../lib/defaults.js'
import { mp3Bytes } from './support/archives.mjs'

function mount(dir, extra = {}) {
  const sections = []
  const contexts = []
  const tools = []
  const executed = []
  const listeners = []
  const effects = []
  let intervalCallback
  let intervalMs
  const home = extra.home ?? path.join(os.tmpdir(), 'companion-no-qq-home')
  const timerService = {
    interval(callback, ms) {
      intervalCallback = callback
      intervalMs = ms
      return () => {
        intervalCallback = undefined
      }
    },
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    get: (key) => (extra.services ?? {})[key] ?? (key === 'timer' ? timerService : undefined),
    on(event, handler, options) {
      listeners.push({ event, handler, options })
      return () => {}
    },
    interval(callback, ms) {
      intervalCallback = callback
      intervalMs = ms
      return () => {
        intervalCallback = undefined
      }
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      ...(extra.withRuntimeContext === false
        ? {}
        : {
            context(entry) {
              contexts.push(entry)
              return () => {}
            },
          }),
    },
    tools: {
      register(definition) {
        const entry = { definition, disposed: false }
        tools.push(entry)
        return () => {
          if (entry.disposed) return
          entry.disposed = true
          const index = tools.indexOf(entry)
          if (index >= 0) tools.splice(index, 1)
        }
      },
      execute(batch) {
        executed.push(batch)
        return Promise.resolve({ results: [{ isError: false, content: [] }] })
      },
    },
  }
  apply(ctx, { dataDir: dir, now: () => 1_700_000_000_000, home, ...(extra.config ?? {}) })
  return {
    sections,
    contexts,
    tools,
    executed,
    listeners,
    intervalMs,
    /** 触发本插件注册的事件监听（用于模拟 agent/created / agent/disposed）。 */
    emit(event, payload) {
      for (const item of listeners) {
        if (item.event === event) item.handler(payload)
      }
    },
    /** 手动触发条件工具的同步轮询。 */
    tick() {
      intervalCallback?.()
    },
    /** 模拟宿主卸载插件：按注册顺序的逆序执行 effect 清理。 */
    unmount() {
      for (const dispose of effects.reverse()) {
        try {
          dispose?.()
        } catch {}
      }
    },
  }
}

/** 假的一条宿主 UserMessage。 */
function userMessage(source = { kind: 'user' }, text = '在吗') {
  return { id: 'm1', role: 'user', content: [{ type: 'text', text }], source }
}

/** 一个带独立 agent 作用域的假 agent：restrict 调用会被记录下来。 */
function fakeAgent(presetId = 'companion', id = 'a1') {
  const masks = []
  const agent = {
    session: { id: `session-${id}`, header: { id: `session-${id}`, agentPreset: presetId } },
    ctx: {
      tools: {
        restrict(filter) {
          const entry = { filter, disposed: false }
          masks.push(entry)
          return () => {
            entry.disposed = true
          }
        },
      },
    },
  }
  return { agent, masks }
}

/** 取出注册好的 pre-step 监听器；找不到就直接让测试失败。 */
function preStep(listeners) {
  const entry = listeners.find((item) => item.event === 'agent/pre-step')
  assert.ok(entry, '预设插件必须注册 agent/pre-step')
  return entry.handler
}

const STAMP_RE = /\n\[发送时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[一二三四五六日]\]$/

/** 找出注册好的工具（按名字），找不到就让测试失败。 */
function toolOf(tools, name) {
  const entry = tools.find((item) => item.definition.name === name)
  assert.ok(entry, `没有注册工具 ${name}`)
  return entry
}

/** 把系统片段和运行时上下文拼起来，模拟模型实际看到的本插件贡献。 */
function promptText(mounted, context) {
  return [
    ...mounted.sections.map((section) => section.text(context)),
    ...mounted.contexts.map((entry) => entry.text(context)),
  ]
    .filter(Boolean)
    .join('\n\n')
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

test('提示词分层：稳定人设/规则留在系统提示词，状态/沉默/记忆/表情包走运行时上下文', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-layers-'))
  const stickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-layers-stickers-'))
  fs.writeFileSync(path.join(stickerDir, '开心.png'), 'PNG')
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.cards.push({ id: 'c1', name: '小满', body: '你是小满，说话很轻。', createdAt: 1, updatedAt: 1 })
    snapshot.ui.activeCardId = 'c1'
    snapshot.states.c1 = { affection: 0, broken: false, emotion: 1, dayKey: '', tiers: null }
    snapshot.memories.c1 = [{ id: 'm1', content: '对方喜欢雨天', createdAt: 1 }]
    snapshot.ui.sticker = { enabled: true, dir: stickerDir }
    return snapshot
  })

  const mounted = mount(dir, { config: { random: () => 0 } })
  assert.equal(mounted.sections.length, 1)
  assert.equal(mounted.contexts.length, 1)
  assert.equal(mounted.contexts[0].name, 'companion:runtime')
  assert.ok(mounted.contexts[0].order > 220, '运行时上下文排在宿主内置上下文之后')
  assert.equal(mounted.contexts[0].interpolate, false)
  assert.equal(mounted.contexts[0].required, true)

  const system = mounted.sections[0].text()
  const context = mounted.contexts[0].text()
  assert.ok(system.includes(FIXED_ITEM))
  assert.ok(system.includes('你是小满，说话很轻。'))
  assert.ok(system.includes('## 回复长度'))
  assert.ok(system.includes('## 关系与表达的堆叠规则'))
  for (const dynamic of ['【当前状态】', '【本轮】', '【长期记忆】', '## 表情包']) {
    assert.equal(system.includes(dynamic), false, `动态内容 ${dynamic} 不应留在稳定系统提示词里`)
  }
  for (const dynamic of ['【当前状态】', '【本轮】', '【长期记忆】', '## 表情包', '对方喜欢雨天']) {
    assert.ok(context.includes(dynamic), `动态内容 ${dynamic} 应在运行时上下文里`)
  }
})

test('旧宿主没有 systemPrompt.context 时回落到单个合并片段', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-no-context-'))
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.states.default = { affection: 0, broken: false, emotion: 1, dayKey: '', tiers: null }
    snapshot.memories.default = [{ id: 'm1', content: '旧宿主记忆', createdAt: 1 }]
    return snapshot
  })
  const mounted = mount(dir, { withRuntimeContext: false, config: { random: () => 0 } })
  assert.equal(mounted.sections.length, 1)
  assert.equal(mounted.contexts.length, 0)
  const text = mounted.sections[0].text()
  assert.ok(text.includes('【当前状态】'))
  assert.ok(text.includes('旧宿主记忆'))
  assert.ok(text.includes('【本轮】'))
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

test('条件工具：默认不注册，开关打开后由轮询注册，关闭即注销', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const mounted = mount(dir)
  assert.equal(mounted.tools.length, 0, '两个开关默认都关闭时不应注册工具')
  assert.equal(mounted.intervalMs, 1000, '条件工具靠 1 秒轮询同步（capture 在 pre-step 之前）')

  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = true
    return snapshot
  })
  mounted.tick()
  assert.equal(mounted.tools.length, 1)
  const voiceTool = toolOf(mounted.tools, 'companion_speak')
  assert.equal(typeof voiceTool.definition.execute, 'function')
  assert.equal(typeof voiceTool.definition.output.render, 'function')
  assert.ok(voiceTool.definition.parameters.properties.text)
  assert.equal(
    mounted.tools.some((entry) => entry.definition.name === 'companion_sticker'),
    false,
    '只开语音不能顺带露出表情包工具',
  )

  const stickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-stickers-'))
  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: true, dir: stickerDir }
    return snapshot
  })
  mounted.tick()
  assert.equal(mounted.tools.length, 2)
  assert.ok(toolOf(mounted.tools, 'companion_sticker'))

  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = false
    return snapshot
  })
  mounted.tick()
  assert.deepEqual(
    mounted.tools.map((entry) => entry.definition.name),
    ['companion_sticker'],
    '关掉语音只注销语音工具',
  )

  mounted.unmount()
  assert.equal(mounted.tools.length, 0, '卸载插件时必须注销全部工具')
  mounted.tick()
  assert.equal(mounted.tools.length, 0, '卸载后轮询也已停止')
})

test('条件工具：注销后本步仍可能被调用，execute 的「未开启」兜底保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = true
    return snapshot
  })
  const mounted = mount(dir)
  const { definition } = toolOf(mounted.tools, 'companion_speak')
  await store.mutate((snapshot) => {
    snapshot.ui.voice.enabled = false
    return snapshot
  })
  mounted.tick()
  assert.equal(mounted.tools.length, 0)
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
  const { definition } = toolOf(tools, 'companion_speak')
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
    snapshot.ui.voice.script = 'vendor:v_local'
    snapshot.ui.voice.vendors = [
      {
        id: 'v_local',
        voiceName: '',
        json: JSON.stringify({
          name: '本机 TTS',
          endpoint: 'http://127.0.0.1:9999/tts',
          auth: 'none',
          body: { text: '{{text}}' },
        }),
        createdAt: 0,
        updatedAt: 0,
      },
    ]
    return snapshot
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(mp3Bytes([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
  try {
    const { tools, executed } = mount(dir)
    const { definition } = toolOf(tools, 'companion_speak')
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

// ── 表情包工具 ──────────────────────────────────────────────────────────────

test('表情包工具：只准备文件并复制进可发送目录，发送交给模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const stickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-stickers-'))
  fs.writeFileSync(path.join(stickerDir, '开心.png'), 'PNG')
  fs.mkdirSync(path.join(stickerDir, '晚间'))
  fs.writeFileSync(path.join(stickerDir, '晚间', '晚安.gif'), 'GIF')
  fs.writeFileSync(path.join(stickerDir, '说明.txt'), 'ignore')

  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: true, dir: stickerDir }
    return snapshot
  })
  const { tools, executed } = mount(dir)
  const { definition } = toolOf(tools, 'companion_sticker')

  const value = await definition.execute({ name: '开心' }, { signal: new AbortController().signal })
  assert.equal(value.ok, true)
  assert.equal(value.name, '开心.png')
  assert.equal(fs.existsSync(value.file_path), true, '返回的路径必须真的存在')
  assert.ok(value.file_path.includes(`${path.sep}stickers${path.sep}`), '要复制进 stickers 子目录')
  assert.ok(value.file_path.startsWith(dir), '没有 QQ 插件时落在数据目录')
  assert.ok(value.next_action.includes('qqbot_send_file') || value.next_action.includes('present'))
  assert.equal(executed.length, 0, '插件不得自己嵌套调用发送工具')

  // 扩展名可省、子目录里的文件也能按文件名找到。
  const nested = await definition.execute({ name: '晚安' }, { signal: new AbortController().signal })
  assert.equal(nested.name, '晚间/晚安.gif')
  assert.equal(fs.existsSync(nested.file_path), true)

  await assert.rejects(() => definition.execute({ name: '不存在' }, {}), /没有找到这张表情包/)
  const rendered = definition.output.render({}, value)[0].text
  assert.ok(rendered.includes(value.file_path))
  assert.ok(rendered.includes('qqbot_send_file') || rendered.includes('present'))
})

test('表情包工具：有 QQ 插件时复制到 media 白名单根', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-home-'))
  fs.mkdirSync(path.join(home, '.dsh-qqbot'))
  const stickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-stickers-'))
  fs.writeFileSync(path.join(stickerDir, '开心.png'), 'PNG')

  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: true, dir: stickerDir }
    return snapshot
  })
  const { tools } = mount(dir, { home })
  const { definition } = toolOf(tools, 'companion_sticker')
  const value = await definition.execute({ name: '开心.png' }, {})
  assert.equal(value.channel, 'qqbot')
  assert.ok(
    value.file_path.startsWith(path.join(home, '.dsh-qqbot', 'media', 'stickers')),
    `白名单内路径错误：${value.file_path}`,
  )
  assert.equal(fs.existsSync(value.file_path), true)
  assert.ok(value.next_action.includes('qqbot_send_file'))
})

test('表情包工具：开关关掉或目录不可读时明确报错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-'))
  const stickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-stickers-'))
  fs.writeFileSync(path.join(stickerDir, '开心.png'), 'PNG')
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: true, dir: stickerDir }
    return snapshot
  })
  const { tools } = mount(dir)
  const { definition } = toolOf(tools, 'companion_sticker')

  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: false, dir: stickerDir }
    return snapshot
  })
  await assert.rejects(() => definition.execute({ name: '开心' }, {}), /表情包功能未开启/)

  const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-missing-'))
  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: true, dir: path.join(missing, 'nope') }
    return snapshot
  })
  await assert.rejects(() => definition.execute({ name: '开心' }, {}), /文件夹不可用/)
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

// ── 多用户（0.4.0） ─────────────────────────────────────────────────────────

test('提示词片段：按 context.session 解析 qqbot 用户，取该用户的状态与记忆', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-user-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-home-'))
  const qqDir = path.join(home, '.dsh-qqbot')
  fs.mkdirSync(qqDir, { recursive: true })
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  fs.writeFileSync(
    path.join(qqDir, 'model-prefs.json'),
    JSON.stringify({ sessionIds: { [QQ]: 'session-qq' } }),
    'utf8',
  )

  const mounted = mount(dir, { home })
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.cards = [{ id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 }]
    snapshot.ui.activeCardId = 'c1'
    snapshot.states.c1 = { affection: 0, broken: false, emotion: 2, dayKey: '2026-12-11', tiers: null }
    snapshot.states[`${QQ}::c1`] = { affection: 4, broken: false, emotion: 0, dayKey: '2026-12-11', tiers: null }
    snapshot.memories.c1 = [{ id: 'l1', card: 'c1', content: '本机记忆', createdAt: 1 }]
    snapshot.memories[`${QQ}::c1`] = [{ id: 'q1', card: 'c1', content: 'QQ 记忆', createdAt: 2 }]
    return snapshot
  })

  const qqText = promptText(mounted, { session: { id: 'session-qq' } })
  assert.ok(qqText.includes('QQ 记忆'))
  assert.equal(qqText.includes('本机记忆'), false)
  assert.ok(qqText.includes('好感度：4'))

  const localText = promptText(mounted, { session: { id: 'session-unknown' } })
  assert.ok(localText.includes('本机记忆'))
  assert.equal(localText.includes('QQ 记忆'), false)

  // 没有 session（少数宿主内部组装路径）也不能抛错。
  assert.ok(promptText(mounted, {}).includes('本机记忆'))
})

test('提示词片段：store 里的 userKey 作为映射文件缺失时的兜底', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-fallback-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-fallback-home-'))
  const QQ = 'qqbot:1905946485:group:ABCDEF'
  mount(dir, { home })
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.sessions.s1 = { sessionId: 's1', cardId: 'default', userKey: QQ, im: true, lastMessageAt: 1 }
    snapshot.states[`${QQ}::default`] = { affection: 5, broken: false, emotion: 3, dayKey: '', tiers: null }
    return snapshot
  })
  const mounted = mount(dir, { home })
  const text = promptText(mounted, { session: { id: 's1' } })
  assert.ok(text.includes('好感度：5'))
  assert.ok(text.includes('热恋'))
})

test('提示词片段：老宿主不传 context.session 时，用 agent/created 绑定会话兜底', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-bound-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-bound-home-'))
  const qqDir = path.join(home, '.dsh-qqbot')
  fs.mkdirSync(qqDir, { recursive: true })
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  fs.writeFileSync(path.join(qqDir, 'model-prefs.json'), JSON.stringify({ sessionIds: { [QQ]: 'session-bound' } }), 'utf8')

  const mounted = mount(dir, { home })
  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.states[`${QQ}::default`] = { affection: 2, broken: false, emotion: 1, dayKey: '', tiers: null }
    snapshot.memories[`${QQ}::default`] = [{ id: 'q1', content: '被绑定会话的记忆', createdAt: 1 }]
    return snapshot
  })
  const created = mounted.listeners.find((entry) => entry.event === 'agent/created')
  assert.ok(created, '预设插件必须监听 agent/created 作为兜底')
  created.handler({ agent: { session: { id: 'session-bound' } } })

  const text = promptText(mounted)
  assert.ok(text.includes('被绑定会话的记忆'))
  assert.ok(text.includes('好感度：2'))
})

test('全工具模式：聊天模式给 agent 加 deny 遮罩，开关切换在运行中生效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-tools-'))
  const mounted = mount(dir)
  const { agent, masks } = fakeAgent()
  mounted.emit('agent/created', { agent })
  assert.equal(masks.length, 1)
  assert.deepEqual(masks[0].filter, { deny: FULL_ONLY_TOOLS })
  assert.equal(masks[0].disposed, false)

  const store = createStore({ dir })
  await store.mutate((snapshot) => {
    snapshot.ui.tools.full = true
    return snapshot
  })
  mounted.tick()
  assert.equal(masks[0].disposed, true, '打开全工具模式后要撤掉遮罩')

  await store.mutate((snapshot) => {
    snapshot.ui.tools.full = false
    return snapshot
  })
  mounted.tick()
  assert.equal(masks.length, 2, '关回去后要重新加一张遮罩')
  assert.equal(masks[1].disposed, false)
  assert.deepEqual(masks[1].filter, { deny: FULL_ONLY_TOOLS })

  mounted.emit('agent/disposed', { agent })
  assert.equal(masks[1].disposed, true, 'agent 结束时要释放遮罩')
})

test('全工具模式：别的预设的 agent 不会被加遮罩', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-tools-other-'))
  const mounted = mount(dir)
  const { agent, masks } = fakeAgent('standard')
  mounted.emit('agent/created', { agent })
  assert.equal(masks.length, 0)
})

test('全工具模式：插件加载时从活的 agent 列表补登记（热重载 / 已有会话）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-tools-catchup-'))
  const { agent, masks } = fakeAgent()
  mount(dir, { services: { agents: { list: () => [agent] } } })
  assert.equal(masks.length, 1)
  assert.deepEqual(masks[0].filter, { deny: FULL_ONLY_TOOLS })
})

test('全工具模式：0.2.x 的 restrict 不接受未知工具名，遮罩只带当前存在的工具', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-agent-tools-old-'))
  const mounted = mount(dir)
  const known = new Set(['subagent', 'plugin_manager', 'companion_speak'])
  const masks = []
  const agent = {
    session: { id: 'session-old', header: { id: 'session-old', agentPreset: 'companion' } },
    ctx: {
      tools: {
        definitions(scope) {
          assert.equal(scope, agent)
          return [...known].map((name) => ({ name }))
        },
        restrict(filter) {
          const unknown = filter.deny.filter((name) => !known.has(name))
          if (unknown.length > 0) throw new Error(`unknown tools: ${unknown.join(',')}`)
          const entry = { filter, disposed: false }
          masks.push(entry)
          return () => {
            entry.disposed = true
          }
        },
      },
    },
  }
  mounted.emit('agent/created', { agent })
  assert.equal(masks.length, 1, '未知名字不能导致整次 restrict 失败')
  assert.deepEqual([...masks[0].filter.deny].sort(), ['plugin_manager', 'subagent'])
})
