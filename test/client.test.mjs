/**
 * 客户端模块冒烟测试：不启浏览器，只验证
 *   - `window.__ModuleLoader__.load` 注册的 id 正确
 *   - 导出 apply/inject/name
 *   - apply() 在 settings.section 上用正确的 id/order/label 注册
 *   - 用真实 bridge 数据渲染四个标签页不抛异常（宿主返回的形状即 UI 输入）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

import { createBridge } from '../lib/bridge.js'
import { createStore } from '../lib/store.js'
import { PERSONA_TEMPLATES } from '../lib/defaults.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientFile = path.join(here, '..', 'client.js')

function makeReactMock(stateOverrides) {
  let calls = 0
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children },
  })
  return {
    createElement,
    /** 仅统计 useState 调用：1=view 2=error 3=busy 4=tab。 */
    useState(initial) {
      calls += 1
      const entry = stateOverrides?.[calls]
      return [entry === undefined ? initial : entry, () => {}]
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    Fragment: 'Fragment',
  }
}

function loadClient(stateOverrides) {
  let registration
  const styles = []
  globalThis.window = {
    __ModuleLoader__: {
      load(options) {
        registration = options
      },
    },
  }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:60770/',
    head: { appendChild() {} },
    createElement: () => ({
      setAttribute() {},
      get textContent() {
        return ''
      },
      set textContent(value) {
        styles.push(String(value))
      },
    }),
  }
  const source = fs.readFileSync(clientFile, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', source)(globalThis.window, globalThis.document)
  assert.ok(registration, '客户端模块必须调用 window.__ModuleLoader__.load')
  const reactMock = makeReactMock(stateOverrides)
  const require = (id) => {
    if (id === 'react') return reactMock
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null }
    throw new Error(`unexpected require(${id})`)
  }
  const exports = registration.factory(require)
  return { options: registration, exports, styles }
}

/** 把 React 元素树摊平成 [{type, props}]，函数组件会被真的调用并展开。 */
function flatten(tree, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (typeof tree.type === 'function') return flatten(tree.type(tree.props ?? {}), out)
  out.push(tree)
  const children = tree.props?.children
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (Array.isArray(child)) flatten({ type: 'fragment', props: { children: child } }, out)
    else flatten(child, out)
  }
  return out
}

/** 收集真正会渲染出来的文本（每个叶子只收一次，父节点不重复计数）。 */
function collectText(node, out = []) {
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (typeof node.type === 'function') return collectText(node.type(node.props ?? {}), out)
  return collectText(node.props?.children, out)
}

/** 用给定 view 与标签页渲染一次设置页。 */
function renderTab(view, tab, moreStates = {}) {
  const { exports, styles } = loadClient({ 1: view, 4: tab, ...moreStates })
  let component
  exports.apply({
    slots: {
      inject: (_seat, callback) => {
        callback()
        return () => {}
      },
      register: (_options, target) => {
        component = target
        return () => {}
      },
    },
    effect: (fn) => fn(),
  })
  return { tree: component({ close: () => {} }), styles }
}

test('客户端模块：id 与导出形态', () => {
  const { options, exports } = loadClient()
  assert.equal(options.id, 'dsh-companion-qqbot')
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots'])
  assert.equal(typeof exports.name, 'string')
})

test('客户端模块：apply 在 settings.section 注册伴侣模式页', () => {
  const { exports } = loadClient()

  const registered = []
  const disposed = []
  const ctx = {
    slots: {
      inject(seat, callback) {
        assert.equal(seat, 'settings.section')
        callback()
        return () => {}
      },
      register(options, component) {
        registered.push({ options, component })
        return () => disposed.push(options.id)
      },
    },
    effect(fn) {
      const dispose = fn()
      return dispose
    },
  }
  exports.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.name, 'settings.section')
  assert.equal(registered[0].options.id, 'companion-mode')
  assert.equal(registered[0].options.order, 9)
  assert.equal(registered[0].options.label, '伴侣模式')
  assert.equal(typeof registered[0].component, 'function')
})

test('客户端模块：七个标签页用真实数据渲染不抛异常', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-client-'))
  const store = createStore({ dir })
  const credentials = {
    describe: async () => ({ configured: false, writable: true }),
    set: async () => {},
    unset: async () => {},
  }
  const bridge = createBridge({ store, dir, credentials })
  await bridge.action({ type: 'card.create', payload: { name: '小满', body: '你是小满。' } })
  const card = store.read().cards[0]
  await bridge.action({ type: 'card.enable', payload: { id: card.id } })
  await store.mutate((snapshot) => {
    snapshot.memories[card.id] = [{ id: 'm1', card: card.id, content: '对方喜欢猫', createdAt: 1 }]
    snapshot.logs[card.id] = [
      {
        at: 2,
        cardId: card.id,
        reason: '聊得不错',
        before: { affection: 0, emotion: 2, broken: false },
        after: { affection: 1, emotion: 2, broken: false },
        memoryAdded: 1,
        ok: true,
      },
    ]
    snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'clone', script: 'mimo2.5tts-clone' }
    return snapshot
  })
  const view = (await bridge.buildState()).value

  for (const tab of ['cards', 'state', 'reply', 'tools', 'sticker', 'voice', 'analysis']) {
    const { tree } = renderTab(view, tab)
    assert.equal(tree?.type, 'div')
    const rendered = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
    assert.ok(rendered.length > 100, `${tab} 标签页渲染结果过短`)
    assert.equal(rendered.includes('undefined'), false, `${tab} 标签页里出现了 undefined`)
    assert.ok(rendered.includes('伴侣') || rendered.includes('人设卡') || rendered.includes('语音'), `${tab} 标签页内容不符`)
    const text = collectText(tree).join('\n')
    assert.equal(text.includes('桶'), false, `${tab}：设置页不能出现「桶」这类术语`)
    assert.equal(text.includes('已隔离'), false, `${tab}：设置页不展示隔离状态`)
    assert.equal(text.includes('当前倾向'), false, `${tab}：回复页不再展示当前倾向`)
    assert.equal(text.includes('默认语气'), false, `${tab}：不再提供默认语气选项`)
    assert.equal(text.includes('QIANWEN_API_KEY'), false, `${tab}：不再提示通用的 API-KEY 回退`)
    assert.equal(text.includes('workspace-write'), false, `${tab}：不向新手展示沙箱术语`)
  }
})

test('客户端模块：内置模板可看完整提示词，工具页有全工具开关与挂载自检', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-client-templates-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({
    store,
    dir,
    credentials,
    diagnoseTools: () => ({
      available: true,
      presetId: 'companion',
      total: 0,
      sessions: [],
    }),
  })

  const before = (await bridge.buildState()).value
  const cardsText = collectText(renderTab(before, 'cards').tree).join('\n')
  assert.ok(cardsText.includes('内置模板'))
  assert.ok(cardsText.includes('沈知微'))
  assert.ok(cardsText.includes('阿澈'))
  assert.ok(cardsText.includes('不占自定义卡名额'))
  assert.ok(cardsText.includes('启用'))
  assert.ok(cardsText.includes('查看完整人设提示词'), '模板必须能展开完整正文')
  const cold = PERSONA_TEMPLATES.find((template) => template.id === 'tpl_cold')
  assert.ok(cold?.body, '测试前提：模板应有正文')
  assert.ok(cardsText.includes(cold.body), '完整模板正文不能被截成 96 字摘要')

  const toolsText = collectText(renderTab(before, 'tools').tree).join('\n')
  assert.ok(toolsText.includes('全工具模式'))
  assert.ok(toolsText.includes('聊天模式'))
  assert.ok(toolsText.includes('不会改变 DSH 的权限模式'))
  assert.ok(toolsText.includes('挂载自检'))
  assert.ok(toolsText.includes('检查当前挂载'))

  await bridge.action({ type: 'tools.set', payload: { full: true } })
  const fullView = (await bridge.buildState()).value
  const fullText = collectText(renderTab(fullView, 'tools').tree).join('\n')
  assert.ok(fullText.includes('全工具模式'))
  assert.ok(fullText.includes('开启后模型可以委派子 agent'))

  await bridge.action({ type: 'card.enable', payload: { id: 'tpl_gentle' } })
  const enabledView = (await bridge.buildState()).value
  const enabledText = collectText(renderTab(enabledView, 'cards').tree).join('\n')
  assert.ok(enabledText.includes('已启用'))
  assert.ok(enabledText.includes('停用'))
})

test('客户端模块：挂载自检结果按实际可见工具显示状态', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-client-diagnose-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({
    store,
    dir,
    credentials,
    diagnoseTools: () => ({ available: true, presetId: 'companion', total: 1, sessions: [] }),
  })

  // CompanionSection 先调 5 次 useState（view/error/busy/tab/userKey），
  // ToolsTab 的 diagnosis 是第 6 个；这里直接注入它的初始值来测渲染分支。
  const chatView = (await bridge.buildState()).value
  const chat = collectText(
    renderTab(chatView, 'tools', {
      6: {
        available: true,
        presetId: 'companion',
        full: false,
        total: 1,
        sessions: [{ sessionId: 'session-demo', toolCount: 5, sample: ['read'], fullOnlyVisible: [] }],
      },
    }).tree,
  ).join('\n')
  assert.ok(chat.includes('聊天模式生效'))
  assert.ok(chat.includes('可见 5 个工具'))

  await bridge.action({ type: 'tools.set', payload: { full: true } })
  const fullView = (await bridge.buildState()).value
  const full = collectText(
    renderTab(fullView, 'tools', {
      6: {
        available: true,
        presetId: 'companion',
        full: true,
        total: 1,
        sessions: [
          {
            sessionId: 'session-demo',
            toolCount: 20,
            sample: ['read', 'apply_patch'],
            fullOnlyVisible: ['apply_patch', 'todo_write'],
          },
        ],
      },
    }).tree,
  ).join('\n')
  assert.ok(full.includes('全工具已生效'))
  assert.ok(full.includes('apply_patch'))

  const leak = collectText(
    renderTab(chatView, 'tools', {
      6: {
        available: true,
        presetId: 'companion',
        full: false,
        total: 1,
        sessions: [{ sessionId: 'session-demo', toolCount: 6, sample: ['read'], fullOnlyVisible: ['apply_patch'] }],
      },
    }).tree,
  ).join('\n')
  assert.ok(leak.includes('聊天模式未生效'))

  const empty = collectText(
    renderTab(chatView, 'tools', {
      6: { available: true, presetId: 'companion', full: false, total: 0, sessions: [] },
    }).tree,
  ).join('\n')
  assert.ok(empty.includes('没有运行中的'))
})

test('样式回归：不得再用 brand-primary 当填充色（深色下它是近白色，会变白底白字）', () => {
  const source = fs.readFileSync(clientFile, 'utf8')
  assert.equal(source.includes('var(--dsw-alias-brand-primary'), false, '填充色必须改用 state-business-primary')
  assert.ok(source.includes('--dsw-alias-state-business-primary'), '应使用 state-business-primary 作为主按钮底色')
  assert.ok(source.includes('--dsw-alias-label-primary-inverted'), '主按钮文字应使用可反转的对比色，不能写死 #fff')
})

test('回复页：只保留沉默开关，不再展示当前倾向与概率规则', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-reply-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  await store.mutate((snapshot) => {
    snapshot.states.default = {
      affection: -1,
      broken: false,
      emotion: 2,
      dayKey: '2026-11-30',
      tiers: null,
      updatedAt: 0,
      lastAnalysisAt: 0,
      lastAnalysisReason: '',
    }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'reply')
  const nodes = flatten(tree)

  const boxes = nodes.filter((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(boxes.length, 1, '沉默开关应是唯一的复选框')
  assert.equal(boxes[0].props.checked, true, '默认勾选')

  // 标签页组件在根树里是「未展开的元素」，断言要摊平后再看。
  const rendered = JSON.stringify(nodes, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
  assert.ok(rendered.includes('允许对方不回复（推荐勾选）'), '勾选框文案必须是这句')
  assert.ok(rendered.includes('回复方式'))
  assert.equal(rendered.includes('当前倾向'), false)
  assert.equal(rendered.includes('本轮额外沉默概率'), false)
  assert.equal(rendered.includes('只改运行时上下文'), false)
  assert.equal(rendered.includes('数据桶'), false)
  assert.equal(rendered.includes('半角空格'), false)
  assert.equal(rendered.includes('U+0020'), false)
})

test('语音页：文件选择框被隐藏并用自绘按钮触发（原生控件在深色下是白块）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-voice-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: true }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  await store.mutate((snapshot) => {
    snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'clone', script: 'mimo2.5tts-clone' }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree, styles } = renderTab(view, 'voice')
  const nodes = flatten(tree)

  const fileInputs = nodes.filter((node) => node.props?.type === 'file')
  assert.equal(fileInputs.length, 1, '应恰好有一个 file 输入')
  assert.equal(fileInputs[0].props.style?.display, 'none', 'file 输入必须隐藏')

  assert.ok(
    nodes.some((node) => node.type === 'button' && String(node.props?.children ?? '').includes('选择音频文件')),
    '应有自绘的「选择音频文件」按钮',
  )

  const css = styles.join('\n')
  assert.ok(css.includes('accent-color'), '复选框/单选框必须设置 accent-color，否则深色下是白块')
  assert.ok(css.includes('.dsh-cm'), '样式必须限定在 .dsh-cm 作用域内')
})

test('语音页：音色名称提示只出现一次，旁边直接给厂商官方音色文档外链', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-voice-hint-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })

  // 音色示例与文档地址都来自后端脚本定义；这里按内置的三个默认音色脚本各渲染一次。
  const cases = [
    ['mimo-2.5tts', 'https://mimo.mi.com/docs/zh-CN/api/audio/tts-post', '冰糖 / 茉莉 / 苏打 / 白桦'],
    ['qwen-audio-3.1-tts', 'https://platform.qianwenai.com/docs/developer-guides/speech/voice-list/qwen-audio-tts', 'longanhuan_v3.1'],
    ['minimax', 'https://platform.minimax.cn/docs/faq/system-voice-id', 'Chinese (Mandarin)_Lyrical_Voice'],
  ]
  const fixedHint = '音色名称请参考对应厂商官方文档填写'
  for (const [scriptId, docs, placeholder] of cases) {
    await store.mutate((snapshot) => {
      snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'default', script: scriptId }
      return snapshot
    })
    const view = (await bridge.buildState()).value
    const { tree } = renderTab(view, 'voice')
    // 必须摊平后再断言：函数组件在原始树里只是引用，字符串不会出现在 JSON 里。
    const nodes = flatten(tree)
    const rendered = JSON.stringify(nodes, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
    // 只数叶子文本，父节点因为嵌套会把同一句话再数一遍。
    const text = collectText(tree).join('\n')
    assert.equal(
      text.split(fixedHint).length - 1,
      1,
      `${scriptId}：固定提示语只能出现一次（脚本提示里曾重复一遍）`,
    )
    assert.ok(rendered.includes(docs), `${scriptId}：音色名称旁要有官方文档外链`)
    assert.ok(rendered.includes('官方音色文档'), `${scriptId}：外链要有可点的文案`)
    assert.ok(rendered.includes(placeholder), `${scriptId}：占位示例应来自脚本定义`)
  }
})

test('语音页：自定义厂商可以新建多家，只留音色/API-KEY 与一份 JSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-voice-vendor-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  const created = await bridge.action({ type: 'voice.vendor.create', payload: {} })
  await bridge.action({ type: 'voice.vendor.create', payload: {} })
  await store.mutate((snapshot) => {
    snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'default', script: created.value.script }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  assert.equal(view.voice.vendors.length, 2, '可以同时存在多家自定义厂商')

  const { tree } = renderTab(view, 'voice')
  const nodes = flatten(tree)
  const rendered = JSON.stringify(nodes, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
  assert.ok(rendered.includes('＋ 新建脚本厂商'), '要能再建一家脚本厂商')
  assert.ok(rendered.includes('＋ JSON 模板'), '也要能建 JSON 模板厂商')
  assert.ok(rendered.includes('保存 JSON'))
  assert.ok(rendered.includes('填入示例'))
  assert.ok(rendered.includes('删除该厂商'))
  assert.ok(rendered.includes('{{text}}'), '提示里要说明占位符怎么写')
  assert.ok(rendered.includes('留空就用 JSON 里写死的音色'), '要告诉用户音色可以留空')
  const areas = nodes.filter((node) => node.type === 'textarea')
  assert.equal(areas.length, 1, '自定义厂商只保留一个 JSON 文本框')
  assert.ok(String(areas[0].props.value).includes('endpoint'), '预填模板应带 endpoint')
  assert.equal(rendered.includes('undefined'), false)
})

test('语音页：脚本厂商显示解释器、超时、代码编辑器与检测按钮', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-voice-script-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  const created = await bridge.action({ type: 'voice.vendor.create', payload: { kind: 'script' } })
  await store.mutate((snapshot) => {
    snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'default', script: created.value.script }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const vendor = view.voice.vendors[0]
  assert.equal(vendor.kind, 'script', '新建时要按脚本类型保存')
  assert.ok(vendor.script.code.includes('import'), '脚本厂商要预填一份可改的模板')
  assert.ok(vendor.scriptPath.endsWith('.py') || vendor.scriptPath.endsWith('.mjs'))

  const { tree } = renderTab(view, 'voice')
  const nodes = flatten(tree)
  const rendered = JSON.stringify(nodes, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
  assert.ok(rendered.includes('保存脚本'))
  assert.ok(rendered.includes('检测环境'))
  assert.ok(rendered.includes('填入自检'))
  assert.ok(rendered.includes('从本机文件导入'), '要能把已有的 .py 文件读进来')
  assert.ok(rendered.includes('stdin 收到'), '要说明脚本契约')
  assert.ok(rendered.includes('不是沙箱'), '要明确安全边界')
  assert.ok(rendered.includes('已检测'), '要列出检测到的解释器')
  const areas = nodes.filter((node) => node.type === 'textarea')
  assert.equal(areas.length, 1, '脚本厂商只显示一个代码框')
  assert.ok(String(areas[0].props.value).includes('import'), '代码框要显示模板源码')
  assert.equal(rendered.includes('保存 JSON'), false, '脚本模式不应显示 JSON 保存按钮')
  assert.equal(rendered.includes('undefined'), false)
})

test('语音页：MiniMax 不把语气提示成「不生效」（它走 emotion 枚举）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-voice-minimax-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  await store.mutate((snapshot) => {
    snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'default', script: 'minimax' }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'voice')
  const rendered = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
  assert.ok(rendered.includes('MiniMax'))
  assert.equal(rendered.includes('语气设置对它不生效'), false)
  assert.equal(rendered.includes('undefined'), false)
})

test('表情包页：开关、目录与路径提示都在，不再列出文件名', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-sticker-client-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  const stickerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-sticker-files-'))
  fs.writeFileSync(path.join(stickerDir, '开心.png'), 'x')
  await store.mutate((snapshot) => {
    snapshot.ui.sticker = { enabled: true, dir: stickerDir }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'sticker')
  const text = collectText(tree).join('\n')
  assert.ok(text.includes('启用表情包'))
  assert.ok(text.includes('可读取：1 张'))
  assert.ok(text.includes('重新扫描'))
  assert.equal(text.includes('开心.png'), false, '设置页不列出读取到的表情包')
  assert.equal(text.includes('联网获取：未开启'), false)
  assert.equal(text.includes('本版只支持本地文件夹'), false)
  assert.equal(text.includes('workspace-write'), false)
  assert.equal(text.includes('undefined'), false)
})
// ── 多用户 / 记忆复盘（0.4.0） ─────────────────────────────────────────────

test('状态页：聊天对象选择器、简单说明与记忆复盘面板都在', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-client-user-'))
  const store = createStore({ dir })
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  const resolver = {
    enabled: true,
    available: true,
    dataDir: '/tmp/dsh-qqbot',
    resolveSessionUser: () => QQ,
    listUsers: () => [{ userKey: QQ, label: 'QQ 用户 · 小明', scope: 'c2c', appId: '1', peerId: 'A', nickname: '小明' }],
    describeUser: (key) =>
      key === QQ
        ? { userKey: key, label: 'QQ 用户 · 小明', scope: 'c2c', peerId: 'A', nickname: '小明' }
        : { userKey: key, label: '本机 / 未识别', scope: 'local', peerId: '', nickname: '' },
  }
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials, resolver })
  await bridge.action({ type: 'card.create', payload: { name: '小满', body: '你是小满。' } })
  const card = store.read().cards[0]
  await store.mutate((snapshot) => {
    const bucket = `${QQ}::${card.id}`
    snapshot.states[bucket] = { affection: 2, emotion: 1, broken: false, dayKey: '2026-12-11', tiers: null }
    snapshot.memories[bucket] = [
      { id: 'm1', card: card.id, content: '对方喜欢猫', createdAt: 1, mergedFrom: 2 },
      { id: 'm2', card: card.id, content: '对方住在杭州', createdAt: 2 },
    ]
    snapshot.reviews[bucket] = { sinceReview: 50, reviewCount: 2, lastReviewAt: 1000, lastBefore: 5, lastAfter: 3, lastDropped: 1, lastMerged: 1, lastCompressed: 2 }
    snapshot.sessions.s1 = { sessionId: 's1', cardId: card.id, userKey: QQ, im: true, lastMessageAt: 500 }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'state')
  const nodes = flatten(tree)
  const text = collectText(tree).join('\n')

  assert.ok(text.includes('聊天对象'))
  assert.ok(text.includes('QQ 用户 · 小明'))
  assert.ok(text.includes('每个 QQ 好友或群的好感、情绪与记忆分开保存。'))
  assert.equal(text.includes('数据用户'), false)
  assert.equal(text.includes('已隔离'), false)
  assert.equal(text.includes('隔离'), false)
  assert.equal(text.includes('桶'), false)
  assert.equal(text.includes('好感范围 -1…5'), false, '好感规则长说明只放在 README')
  assert.equal(text.includes('空闲分析在普通对话里最多推到 3'), false)
  assert.ok(text.includes('记忆复盘'))
  assert.ok(text.includes('待复盘'))
  assert.ok(text.includes('立即复盘'))
  assert.ok(text.includes('合并 2 条'))
  assert.ok(text.includes('5 → 3 条'))
  assert.equal(text.includes('undefined'), false)

  const selects = nodes.filter((node) => node.type === 'select')
  assert.ok(selects.length >= 1, '至少要有用户下拉框')
})

test('状态页：没有 QQ 消息时只显示本机记录与简单提示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-client-local-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'state')
  const text = collectText(tree).join('\n')
  assert.ok(text.includes('本机 / 未识别'))
  assert.ok(text.includes('还没有收到 QQ 消息'))
  assert.equal(text.includes('本机桶'), false)
  assert.equal(text.includes('桶'), false)
  assert.equal(text.includes('model-prefs.json'), false)
  assert.equal(text.includes('隔离'), false)
  assert.ok(text.includes('记忆复盘'))
  assert.equal(text.includes('undefined'), false)
})

test('状态页：初始状态与情绪分布可编辑，默认值来自服务端', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-client-profile-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  await store.mutate((snapshot) => {
    snapshot.cards.push({
      id: 'c1',
      name: '测试卡',
      body: '',
      initialAffection: 2,
      emotionWeights: [40, 30, 20, 10],
      createdAt: 1,
      updatedAt: 1,
    })
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'state')
  const nodes = flatten(tree)
  const text = collectText(tree).join('\n')

  assert.ok(text.includes('初始状态与情绪分布'))
  assert.ok(text.includes('保存初始状态'))
  assert.ok(text.includes('恢复默认'))
  assert.ok(text.includes('全局默认：初始好感 1'))
  assert.equal(text.includes('undefined'), false)

  const numberInputs = nodes.filter((node) => node.type === 'input' && node.props?.type === 'number')
  assert.equal(numberInputs.length, 4, '四档情绪各有一个权重输入框')
  assert.deepEqual(
    numberInputs.map((node) => node.props.value),
    [40, 30, 20, 10],
  )
  const selects = nodes.filter((node) => node.type === 'select')
  assert.ok(selects.some((node) => node.props?.value === '2'), '当前卡的初始好感 2 被选中')
  assert.ok(nodes.some((node) => node.type === 'option' && node.props?.children === '2 · 亲近'))
})
