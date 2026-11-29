import test from 'node:test'
import assert from 'node:assert/strict'

import { buildPromptText, SECTION_NAME, SECTION_ORDER, buildMemoryBlock, activeBucketId } from '../lib/prompt.js'
import { FIXED_ITEM, INJECT_MEMORY_MAX_CHARS, INJECT_MEMORY_MAX_ITEMS } from '../lib/defaults.js'
import { defaultStore, normalizeStore } from '../lib/store.js'
import { initialState } from '../lib/state.js'
import { charLength } from '../lib/util.js'

function snapshotWith({ card, state, memories, activeCardId, voiceEnabled = false }) {
  const base = defaultStore()
  if (card) {
    base.cards = [card]
    base.ui.activeCardId = activeCardId === undefined ? card.id : activeCardId
    base.states[card.id] = state ?? initialState(0, () => 0.5)
  }
  if (activeCardId === null) base.ui.activeCardId = null
  if (memories) base.memories[card ? card.id : 'default'] = memories
  base.ui.voice.enabled = voiceEnabled
  return normalizeStore(base)
}

test('片段定位：名字唯一、顺序在人设后缀之后', () => {
  assert.equal(SECTION_NAME, 'companion:preset')
  assert.ok(SECTION_ORDER > 10200)
})

test('固定条目逐字出现，且永远在最前', () => {
  const snapshot = snapshotWith({ card: { id: 'c1', name: '小满', body: '你是小满。', createdAt: 1, updatedAt: 1 } })
  const text = buildPromptText(snapshot)
  assert.ok(text.startsWith(FIXED_ITEM), '固定条目必须在开头逐字出现')
  assert.equal(text.split(FIXED_ITEM).length, 2, '固定条目只出现一次')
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

test('状态块包含三个字段；破裂时追加破裂约束', () => {
  const card = { id: 'c1', name: 'X', body: '', createdAt: 1, updatedAt: 1 }
  const normal = buildPromptText(snapshotWith({ card, state: { ...initialState(0, () => 0.5), emotion: 3 } }))
  assert.ok(normal.includes('【当前状态】'))
  assert.ok(normal.includes('好感度：0（中立）'))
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