import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildPromptSegments,
  buildPromptSections,
  buildPromptText,
  buildRuntimeContextText,
  buildSystemPromptText,
  RUNTIME_CONTEXT_NAME,
  RUNTIME_CONTEXT_ORDER,
  SECTION_NAME,
  SECTION_ORDER,
  buildMemoryBlock,
  activeBucketId,
  activeBucketIdForUser,
} from '../lib/prompt.js'
import {
  BREVITY_RULES,
  FIXED_ITEM,
  INJECT_MEMORY_MAX_CHARS,
  INJECT_MEMORY_MAX_ITEMS,
  PERSONA_TEMPLATES,
  SILENCE_OPTION_TEXT,
} from '../lib/defaults.js'
import { defaultStore, normalizeStore } from '../lib/store.js'
import { initialState } from '../lib/state.js'
import { charLength } from '../lib/util.js'

function snapshotWith({
  card,
  state,
  memories,
  activeCardId,
  voiceEnabled = false,
  silenceEnabled,
  sticker,
}) {
  const base = defaultStore()
  if (card) {
    base.cards = [card]
    base.ui.activeCardId = activeCardId === undefined ? card.id : activeCardId
    base.states[card.id] = state ?? initialState(0, () => 0.5)
  }
  if (activeCardId === null) base.ui.activeCardId = null
  if (memories) base.memories[card ? card.id : 'default'] = memories
  base.ui.voice.enabled = voiceEnabled
  if (sticker) base.ui.sticker = { ...base.ui.sticker, ...sticker }
  if (silenceEnabled !== undefined) base.ui.reply.silenceEnabled = silenceEnabled
  return normalizeStore(base)
}

test('片段定位：名字唯一、顺序在人设后缀之后', () => {
  assert.equal(SECTION_NAME, 'companion:preset')
  assert.ok(SECTION_ORDER > 10200)
  assert.equal(RUNTIME_CONTEXT_NAME, 'companion:runtime')
  assert.ok(RUNTIME_CONTEXT_ORDER > 220, '运行时上下文排在宿主内置上下文之后')
})

test('分段视图：段名固定、顺序固定，拼回去与 buildPromptText 完全一致', () => {
  const snapshot = snapshotWith({
    card: { id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 },
    memories: [{ id: 'm1', card: 'c1', content: '对方喜欢猫', createdAt: 1 }],
    voiceEnabled: true,
    sticker: { enabled: true, dir: '' },
  })
  const sections = buildPromptSections(snapshot, { silenceRoll: 0.99 })
  assert.deepEqual(
    sections.map((section) => section.name),
    ['固定条目 + 回复长度', '人设卡', '当前状态', '沉默', '长期记忆', '规则（堆叠 / 时间 / 保密 / 语音 / 语气菜单）'],
    '没有表情包目录时段落要消失，且顺序不能变',
  )
  assert.equal(
    sections.map((section) => section.text).join('\n\n'),
    buildPromptText(snapshot, { silenceRoll: 0.99 }),
    '分段视图不能改变最终拼出来的提示词',
  )
  // 表情包有图时才出现这一段
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-prompt-sections-'))
  fs.writeFileSync(path.join(dir, '开心.png'), 'x')
  const withSticker = snapshotWith({ sticker: { enabled: true, dir } })
  assert.ok(buildPromptSections(withSticker).some((section) => section.name === '表情包'))
})

test('分层：稳定内容进系统提示词，状态/沉默/记忆/表情包进运行时上下文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-prompt-layers-'))
  fs.writeFileSync(path.join(dir, '开心.png'), 'x')
  const snapshot = snapshotWith({
    card: { id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 },
    memories: [{ id: 'm1', card: 'c1', content: '对方喜欢猫', createdAt: 1 }],
    sticker: { enabled: true, dir },
  })
  const options = { silenceRoll: 0.99 }
  const segments = buildPromptSegments(snapshot, options)
  const layerOf = (name) => segments.find((section) => section.name === name)?.layer
  assert.equal(layerOf('固定条目 + 回复长度'), 'system')
  assert.equal(layerOf('人设卡'), 'system')
  assert.equal(layerOf('规则（堆叠 / 时间 / 保密 / 语音 / 语气菜单）'), 'system')
  assert.equal(layerOf('当前状态'), 'context')
  assert.equal(layerOf('沉默'), 'context')
  assert.equal(layerOf('长期记忆'), 'context')
  assert.equal(layerOf('表情包'), 'context')

  const system = buildSystemPromptText(snapshot, options)
  const context = buildRuntimeContextText(snapshot, options)
  assert.ok(system.startsWith(FIXED_ITEM))
  assert.ok(system.includes('你是小满。'))
  for (const dynamic of ['【当前状态】', '【长期记忆】', '## 表情包']) {
    assert.equal(system.includes(dynamic), false)
  }
  assert.ok(context.includes('【当前状态】'))
  assert.ok(context.includes('对方喜欢猫'))
  assert.ok(context.includes('## 表情包'))
})

test('沉默骰子只改运行时上下文，不改稳定系统提示词', () => {
  const snapshot = snapshotWith({
    card: { id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 },
    state: { affection: 0, broken: false, emotion: 1, dayKey: '', tiers: null },
  })
  const hit = buildRuntimeContextText(snapshot, { silenceRoll: 0 })
  const miss = buildRuntimeContextText(snapshot, { silenceRoll: 0.99 })
  assert.ok(hit.includes('【本轮】'))
  assert.equal(miss.includes('【本轮】'), false)
  assert.equal(
    buildSystemPromptText(snapshot, { silenceRoll: 0 }),
    buildSystemPromptText(snapshot, { silenceRoll: 0.99 }),
  )
})

test('固定条目逐字出现，且永远在最前；回复长度规则紧随其后', () => {
  const snapshot = snapshotWith({ card: { id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 } })
  const text = buildPromptText(snapshot)
  assert.ok(text.startsWith(FIXED_ITEM), '固定条目必须在开头逐字出现')
  assert.equal(text.split(FIXED_ITEM).length, 2, '固定条目只出现一次')
  assert.ok(text.includes(BREVITY_RULES), '回复长度规则必须在固定条目块里')
  const brevityAt = text.indexOf('## 回复长度')
  const personaAt = text.indexOf('## 人设')
  assert.ok(brevityAt > 0 && personaAt > brevityAt, '长度规则要在人设之前')
  assert.ok(text.includes('不超过 40 字'))
  assert.ok(text.includes('最多 4 句 / 150 字'))
  assert.ok(text.includes('表白') && text.includes('不要因为想配合就答应'), '要压住应和式答应表白')
})

test('顺序：固定条目 → 人设 → 状态 → 记忆 → 规则', () => {
  const card = { id: 'c1', name: '小满', body: '你是小满，说话很轻。', createdAt: 1, updatedAt: 1 }
  const snapshot = snapshotWith({
    card,
    state: { ...initialState(0, () => 0.5), affection: 2 },
    memories: [{ id: 'm1', card: 'c1', content: '对方讨厌被叫全名', createdAt: 10 }],
  })
  const text = buildPromptText(snapshot)
  const order = [FIXED_ITEM, '## 人设（小满）', '你是小满，说话很轻。', '【当前状态】', '【长期记忆】', '关系与表达的堆叠规则', '## 保密'].map((needle) =>
    text.indexOf(needle),
  )
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i] > order[i - 1], `片段 ${i} 顺序错误：${JSON.stringify(order)}`)
  }
})

test('没有启用任何卡：省略人设块，状态来自「默认」桶', () => {
  const base = defaultStore()
  base.cards = [{ id: 'c1', name: '未启用', body: '不该出现', createdAt: 1, updatedAt: 1 }]
  base.ui.activeCardId = null
  base.states.default = { ...initialState(0, () => 0), affection: 1, dayKey: '2026-11-28' }
  const snapshot = normalizeStore(base)
  assert.equal(activeBucketId(snapshot), 'default')
  const text = buildPromptText(snapshot)
  assert.equal(text.includes('不该出现'), false)
  assert.ok(text.includes('好感度：1（友善）'))
})

test('状态块包含三个字段（初始好感为 1）；破裂时追加破裂约束', () => {
  const card = { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }
  const normal = buildPromptText(snapshotWith({ card, state: { ...initialState(0, () => 0.5), emotion: 3 } }))
  assert.ok(normal.includes('【当前状态】'))
  assert.ok(normal.includes('好感度：1（友善）'))
  assert.ok(normal.includes('情绪：3（高涨）'))
  assert.equal(normal.includes('关系：已破裂'), false)
  assert.equal(normal.includes('绝对不许辱骂'), false)

  const broken = buildPromptText(
    snapshotWith({ card, state: { ...initialState(0, () => 0.5), affection: -1, broken: true } }),
  )
  assert.ok(broken.includes('关系：已破裂'))
  assert.ok(broken.includes('绝对不许辱骂'))
})

test('记忆块：为空时整块省略', () => {
  const card = { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }
  const snapshot = snapshotWith({ card })
  assert.equal(buildMemoryBlock(snapshot, 'c1'), '')
  assert.equal(buildPromptText(snapshot).includes('【长期记忆】'), false)
})

test('记忆块：最新优先 + 条数与字数上限', () => {
  const memories = Array.from({ length: 40 }, (_, index) => ({
    id: `m${index}`,
    card: 'c1',
    content: `记忆条目${index}`,
    createdAt: index,
  }))
  const snapshot = snapshotWith({ card: { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }, memories })
  const block = buildMemoryBlock(snapshot, 'c1')
  assert.ok(block.includes('记忆条目39'))
  assert.equal(block.includes('记忆条目0\n'), false)
  const lines = block.split('\n').filter((line) => line.startsWith('- '))
  assert.ok(lines.length <= INJECT_MEMORY_MAX_ITEMS)
  const total = charLength(lines.join('\n'))
  assert.ok(total <= INJECT_MEMORY_MAX_CHARS + 400, `注入字数超限：${total}`)
})

test('语音说明只在开启时注入', () => {
  const card = { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }
  const off = buildPromptText(snapshotWith({ card }))
  const on = buildPromptText(snapshotWith({ card, voiceEnabled: true }))
  assert.equal(off.includes('companion_speak'), false)
  assert.ok(on.includes('companion_speak'))
})

test('语音开启时附带语气菜单，关闭时整块省略', () => {
  const card = { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }
  const off = buildPromptText(snapshotWith({ card }))
  const on = buildPromptText(snapshotWith({ card, voiceEnabled: true }))
  assert.equal(off.includes('可用语气'), false)
  assert.ok(on.includes('可用语气'))
  assert.ok(on.includes('`whisper`（耳语）'))
  assert.ok(on.includes('`tone`'))
  // 「不加指令」是设置页用的开关，不该出现在给模型的菜单里
  assert.equal(on.includes('`none`'), false)
})

test('人设正文里的 {{…}} 不会被当成变量（片段关闭插值）', () => {
  const card = { id: 'c1', name: 'X', body: '你说话时要保留 {{这个名字}} 不解释。', createdAt: 1, updatedAt: 1 }
  const text = buildPromptText(snapshotWith({ card }))
  assert.ok(text.includes('{{这个名字}}'))
})

// ── 沉默（允许对方不回复） ─────────────────────────────────────────────────

const cardX = { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }

test('时间戳说明：静态注入在堆叠规则与保密之间', () => {
  const snapshot = snapshotWith({ card: { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 } })
  const text = buildPromptText(snapshot)
  const stackingAt = text.indexOf('## 关系与表达的堆叠规则')
  const timeAt = text.indexOf('## 时间')
  const secrecyAt = text.indexOf('## 保密')
  assert.ok(stackingAt >= 0 && timeAt > stackingAt && secrecyAt > timeAt, `顺序错误：${stackingAt}/${timeAt}/${secrecyAt}`)
  assert.ok(text.includes('[发送时间 …]'), '要告诉模型方括号标记是什么')
  assert.ok(text.includes('不要复述这个标记'))
})

test('沉默：勾选即注入原文，未勾选一个字都不加', () => {
  const off = buildPromptText(snapshotWith({ card: cardX, silenceEnabled: false }))
  assert.equal(off.includes('<注意：'), false)
  assert.equal(off.includes('【沉默'), false)

  const on = buildPromptText(snapshotWith({ card: cardX }))
  assert.equal(on.split(SILENCE_OPTION_TEXT).length, 2, '原文必须逐字出现一次')
  assert.ok(on.includes('【沉默怎么写】'))
})

test('沉默：只有「好感 + 情绪 <= 1」才追加场景清单', () => {
  const low = buildPromptText(
    snapshotWith({ card: cardX, state: { ...initialState(0, () => 0.5), affection: -1, emotion: 2 } }),
  )
  assert.ok(low.includes('【沉默的时机】'))
  assert.ok(low.includes('现在好感度 -1 + 今日情绪 2 = 1，不高于 1'))
  assert.ok(low.includes('命令式索要'))

  const high = buildPromptText(
    snapshotWith({ card: cardX, state: { ...initialState(0, () => 0.5), affection: 0, emotion: 3 } }),
  )
  assert.equal(high.includes('【沉默的时机】'), false)
})

test('沉默：骰子由 options 注入；不传就是纯函数', () => {
  const snapshot = snapshotWith({
    card: cardX,
    state: { ...initialState(0, () => 0.5), affection: 0, emotion: 1 },
  })
  assert.equal(buildPromptText(snapshot).includes('【本轮】'), false)
  assert.ok(buildPromptText(snapshot, { silenceRoll: 0 }).includes('【本轮】'))
  assert.equal(buildPromptText(snapshot, { silenceRoll: 0.99 }).includes('【本轮】'), false)
  assert.equal(
    buildPromptText(snapshot, { silenceRoll: 0.5 }),
    buildPromptText(snapshot, { silenceRoll: 0.5 }),
    '同样的入参必须得到同样的文本（没有隐式随机）',
  )
})

test('沉默块位置：状态之后、记忆之前', () => {
  const snapshot = snapshotWith({
    card: cardX,
    state: { ...initialState(0, () => 0.5), affection: -1, emotion: 1 },
    memories: [{ id: 'm1', card: 'c1', content: '对方喜欢猫', createdAt: 1 }],
  })
  const text = buildPromptText(snapshot)
  const stateAt = text.indexOf('【当前状态】')
  const silenceAt = text.indexOf('【沉默的时机】')
  const memoryAt = text.indexOf('【长期记忆】')
  assert.ok(stateAt >= 0 && silenceAt > stateAt && memoryAt > silenceAt, `顺序错误：${stateAt}/${silenceAt}/${memoryAt}`)
})

// ── 新档位 ─────────────────────────────────────────────────────────────────

test('状态块：4/5 档与 0 情绪都有标签和文案', () => {
  const text = buildPromptText(
    snapshotWith({ card: cardX, state: { ...initialState(0, () => 0.5), affection: 5, emotion: 0 } }),
  )
  assert.ok(text.includes('好感度：5（热恋）'))
  assert.ok(text.includes('情绪：0（疲惫）'))
  assert.ok(text.includes('热恋期'))
})

// ── 表情包 ────────────────────────────────────────────────────────────────

function stickerDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-stickers-'))
  fs.writeFileSync(path.join(dir, '开心.png'), 'x')
  fs.writeFileSync(path.join(dir, '委屈.gif'), 'x')
  fs.writeFileSync(path.join(dir, '说明.txt'), 'x')
  return dir
}

test('表情包：关闭或目录为空时整块省略', () => {
  const dir = stickerDir()
  const off = buildPromptText(snapshotWith({ card: cardX }))
  assert.equal(off.includes('## 表情包'), false)

  const empty = buildPromptText(snapshotWith({ card: cardX, sticker: { enabled: true } }))
  assert.equal(empty.includes('## 表情包'), false, '没有目录时不注入')

  const on = buildPromptText(snapshotWith({ card: cardX, sticker: { enabled: true, dir } }))
  assert.ok(on.includes('## 表情包'))
  assert.ok(on.includes('- 开心.png'))
  assert.ok(on.includes('- 委屈.gif'))
  assert.equal(on.includes('说明.txt'), false, '只列图片')
  assert.ok(on.includes('companion_sticker'))
  assert.ok(on.includes('不负责发送'))
})

test('表情包块位置：记忆之后、规则之前', () => {
  const dir = stickerDir()
  const snapshot = snapshotWith({
    card: cardX,
    memories: [{ id: 'm1', card: 'c1', content: '对方喜欢猫', createdAt: 1 }],
    sticker: { enabled: true, dir },
  })
  const text = buildPromptText(snapshot)
  const memoryAt = text.indexOf('【长期记忆】')
  const stickerAt = text.indexOf('## 表情包')
  const rulesAt = text.indexOf('## 关系与表达的堆叠规则')
  assert.ok(memoryAt >= 0 && stickerAt > memoryAt && rulesAt > stickerAt, `顺序错误：${memoryAt}/${stickerAt}/${rulesAt}`)
})
// ── 多用户（0.4.0） ─────────────────────────────────────────────────────────

test('多用户：同一人设卡下，不同 userKey 取到各自的状态与记忆', () => {
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  const snapshot = normalizeStore({
    cards: [{ id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 }],
    ui: { activeCardId: 'c1' },
    states: {
      c1: { affection: 0, broken: false, emotion: 2, dayKey: '2026-12-11', tiers: null },
      [`${QQ}::c1`]: { affection: 4, broken: false, emotion: 0, dayKey: '2026-12-11', tiers: null },
    },
    memories: {
      c1: [{ id: 'l1', card: 'c1', content: '本机桶的记忆', createdAt: 1 }],
      [`${QQ}::c1`]: [{ id: 'q1', card: 'c1', content: 'QQ 用户的记忆', createdAt: 2 }],
    },
  })

  assert.equal(activeBucketIdForUser(snapshot), 'c1')
  assert.equal(activeBucketIdForUser(snapshot, QQ), `${QQ}::c1`)

  const local = buildPromptText(snapshot)
  assert.ok(local.includes('本机桶的记忆'))
  assert.equal(local.includes('QQ 用户的记忆'), false)

  const qq = buildPromptText(snapshot, { userKey: QQ })
  assert.ok(qq.includes('QQ 用户的记忆'))
  assert.equal(qq.includes('本机桶的记忆'), false)
  assert.ok(qq.includes('好感度：4'))
  assert.ok(qq.includes('已确认恋人'), '4 档要显示恋人关系')
  assert.equal(local.includes('好感度：4'), false)
})

test('多用户：卡片被删后回落到同一用户的默认桶，不串到本机', () => {
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  const snapshot = normalizeStore({
    ui: { activeCardId: null },
    states: {
      default: { affection: 1, broken: false, emotion: 2, dayKey: '', tiers: null },
      [`${QQ}::default`]: { affection: -1, broken: true, emotion: 1, dayKey: '', tiers: null },
    },
  })
  const qq = buildPromptText(snapshot, { userKey: QQ })
  assert.ok(qq.includes('关系：已破裂'))
  const local = buildPromptText(snapshot)
  assert.equal(local.includes('关系：已破裂'), false)
})

test('档位文案：存在卡片上，同一张卡下不同用户看到同一份', () => {
  const QQ = 'qqbot:1905946485:c2c:582605D2E15E279BE9829FCFEB285B17'
  const snapshot = normalizeStore({
    cards: [{ id: 'c1', name: '小满', body: '你是小满。', tiers: { 4: '共享的相恋文案' } }],
    ui: { activeCardId: 'c1' },
    states: {
      c1: { affection: 4, broken: false, emotion: 2, dayKey: '', tiers: null },
      [`${QQ}::c1`]: { affection: 4, broken: false, emotion: 2, dayKey: '', tiers: null },
    },
  })
  for (const options of [undefined, { userKey: QQ }]) {
    const text = buildPromptText(snapshot, options)
    assert.ok(text.includes('共享的相恋文案'), '所有用户都要看到卡片上的文案')
    assert.equal(text.includes('亲近信任'), false, '不能再回落到默认文案')
  }
})

test('内置模板：启用模板后提示词使用模板正文与自带档位文案', () => {
  const template = PERSONA_TEMPLATES.find((entry) => entry.id === 'tpl_cold')
  const base = defaultStore()
  base.ui.activeCardId = template.id
  base.states[template.id] = { ...initialState(0, () => 0.5), affection: 2 }
  const snapshot = normalizeStore(base)
  assert.equal(activeBucketId(snapshot), template.id)
  const text = buildPromptText(snapshot)
  assert.ok(text.includes(`## 人设（${template.name}）`))
  assert.ok(text.includes(template.body.split('\n')[0]))
  assert.ok(text.includes(template.tiers['2']), '启用的模板要用自己的七档文案')
  assert.ok(text.includes('好感度：2（亲近）'))
})

test('内置模板：档位文案覆盖只保存差异，缺项继续用模板自带文案', () => {
  const template = PERSONA_TEMPLATES.find((entry) => entry.id === 'tpl_genki')
  const base = defaultStore()
  base.ui.activeCardId = template.id
  base.ui.templateTiers = { [template.id]: { 3: '自定义的三档文案' } }
  base.states[template.id] = { ...initialState(0, () => 0.5), affection: 3 }
  const text = buildPromptText(normalizeStore(base))
  assert.ok(text.includes('自定义的三档文案'))
  assert.equal(text.includes(template.tiers['3']), false)

  base.states[template.id].affection = 2
  const fallback = buildPromptText(normalizeStore(base))
  assert.ok(fallback.includes(template.tiers['2']), '没覆盖的档位要回落到模板自己的文案')
})

test('全工具模式：只有打开开关时才注入补充说明，位置在人设之后、状态之前', () => {
  const base = defaultStore()
  base.ui.tools.full = true
  const on = normalizeStore(base)
  const sections = buildPromptSections(on)
  assert.ok(sections.some((section) => section.name === '全工具模式'))
  const text = buildPromptText(on)
  assert.ok(text.includes('## 全工具模式'))
  assert.ok(text.includes('任务完成质量'))
  assert.ok(text.indexOf('## 全工具模式') < text.indexOf('【当前状态】'))

  const off = normalizeStore(defaultStore())
  assert.equal(buildPromptSections(off).some((section) => section.name === '全工具模式'), false)
  assert.equal(buildPromptText(off).includes('## 全工具模式'), false)
})
