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

/** 用给定 view 与标签页渲染一次设置页。 */
function renderTab(view, tab) {
  const { exports, styles } = loadClient({ 1: view, 4: tab })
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

test('客户端模块：六个标签页用真实数据渲染不抛异常', async () => {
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

  for (const tab of ['cards', 'state', 'reply', 'sticker', 'voice', 'analysis']) {
    const { tree } = renderTab(view, tab)
    assert.equal(tree?.type, 'div')
    const rendered = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
    assert.ok(rendered.length > 100, `${tab} 标签页渲染结果过短`)
    assert.equal(rendered.includes('undefined'), false, `${tab} 标签页里出现了 undefined`)
    assert.ok(rendered.includes('伴侣') || rendered.includes('人设卡') || rendered.includes('语音'), `${tab} 标签页内容不符`)
  }
})

test('样式回归：不得再用 brand-primary 当填充色（深色下它是近白色，会变白底白字）', () => {
  const source = fs.readFileSync(clientFile, 'utf8')
  assert.equal(source.includes('var(--dsw-alias-brand-primary'), false, '填充色必须改用 state-business-primary')
  assert.ok(source.includes('--dsw-alias-state-business-primary'), '应使用 state-business-primary 作为主按钮底色')
  assert.ok(source.includes('--dsw-alias-label-primary-inverted'), '主按钮文字应使用可反转的对比色，不能写死 #fff')
})

test('回复页：沉默开关是可勾选的方框，并如实显示当前倾向', async () => {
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
  assert.ok(rendered.includes('合计'))
  assert.ok(rendered.includes('本轮额外沉默概率'))
  assert.ok(rendered.includes('45%'), '好感 -1 + 情绪 2 → 45%')
  assert.ok(rendered.includes('部分情况下可能影响缓存命中'), '沉默开关要如实提示缓存影响')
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

test('语音页：音色名称提示与厂商示例来自后端脚本定义', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-voice-hint-'))
  const store = createStore({ dir })
  const credentials = { describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} }
  const bridge = createBridge({ store, dir, credentials })
  await store.mutate((snapshot) => {
    snapshot.ui.voice = { ...snapshot.ui.voice, enabled: true, mode: 'default', script: 'mimo-2.5tts' }
    return snapshot
  })
  const view = (await bridge.buildState()).value
  const { tree } = renderTab(view, 'voice')
  const rendered = JSON.stringify(tree, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
  assert.ok(rendered.includes('音色名称请参考对应厂商官方文档填写'), '固定提示语不能改')
  assert.ok(rendered.includes('mimo_default'), '音色示例应来自脚本定义')
})

test('表情包页：开关、目录、图片列表与「不联网」提示都在', async () => {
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
  const nodes = flatten(tree)
  const rendered = JSON.stringify(nodes, (key, value) => (typeof value === 'function' ? `[fn:${key}]` : value))
  assert.ok(rendered.includes('启用表情包'))
  assert.ok(rendered.includes('开心.png'), '要列出图片文件名')
  assert.ok(rendered.includes('可读取：1 张'))
  assert.ok(rendered.includes('联网获取：未开启'), '本版要如实说明不联网')
  assert.equal(rendered.includes('undefined'), false)
})