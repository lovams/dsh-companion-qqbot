import test from 'node:test'
import assert from 'node:assert/strict'

import {
  addMemories,
  isDuplicateMemory,
  listMemories,
  normalizeMemoryText,
  selectForInjection,
} from '../lib/memory.js'
import { INJECT_MEMORY_MAX_CHARS, INJECT_MEMORY_MAX_ITEMS, MEMORIES_MAX, MEMORY_TEXT_MAX } from '../lib/defaults.js'
import { charLength } from '../lib/util.js'

const emptyStore = () => ({ memories: {} })

test('归一化：全角、标点、大小写、空白都不影响判重', () => {
  assert.equal(normalizeMemoryText('我 喜欢　喝 咖啡！'), '我喜欢喝咖啡')
  assert.ok(isDuplicateMemory('我喜欢喝咖啡', '我 喜欢喝咖啡。'))
  assert.ok(isDuplicateMemory('对方是一名后端工程师', '一名后端工程师'))
  assert.equal(isDuplicateMemory('对方喜欢猫', '对方喜欢狗'), false)
  assert.equal(isDuplicateMemory('事实10', '事实100'), false, '短前缀不能当作重复')
})

test('写入：单条超长会被截断到 80 字', () => {
  const store = emptyStore()
  const long = '很'.repeat(200)
  const result = addMemories(store, 'c1', [long], { now: () => 1, random: () => 0.1 })
  assert.equal(result.added.length, 1)
  assert.equal(charLength(result.added[0].content), MEMORY_TEXT_MAX)
})

test('写入：语义重复被跳过', () => {
  const store = emptyStore()
  const first = addMemories(store, 'c1', ['对方讨厌被叫全名'], { now: () => 1, random: () => 0.1 })
  store.memories.c1 = first.entries
  const second = addMemories(store, 'c1', ['对方 讨厌被叫全名。', '对方养了一只猫'], { now: () => 2, random: () => 0.2 })
  assert.equal(second.added.length, 1)
  assert.equal(second.skipped.length, 1)
  assert.equal(second.added[0].content, '对方养了一只猫')
})

test('容量：超过 100 条淘汰最旧', () => {
  const store = emptyStore()
  const label = (index) => `编号${String(index).padStart(3, '0')}的独立记忆`
  let entries = []
  for (let index = 0; index < MEMORIES_MAX + 12; index += 1) {
    const result = addMemories({ memories: { c1: entries } }, 'c1', [label(index)], {
      now: () => index,
      random: () => 0.3,
    })
    entries = result.entries
  }
  assert.equal(entries.length, MEMORIES_MAX)
  assert.equal(entries.some((entry) => entry.content === label(0)), false)
  assert.equal(entries.some((entry) => entry.content === label(MEMORIES_MAX + 11)), true)
})

test('注入：最新优先，最多 20 条、最多 ~1000 字', () => {
  const memories = Array.from({ length: 60 }, (_, index) => ({
    id: `m${index}`,
    card: 'c1',
    content: `第${index}条：${'内容'.repeat(6)}`,
    createdAt: index,
  }))
  const picked = selectForInjection(memories)
  assert.ok(picked.length <= INJECT_MEMORY_MAX_ITEMS)
  assert.equal(picked[0].createdAt, 59)
  const total = picked.reduce((sum, entry) => sum + charLength(entry.content) + 3, 0)
  assert.ok(total <= INJECT_MEMORY_MAX_CHARS + 200, `注入超预算：${total}`)
})

test('listMemories 按时间升序，且不改动原数组', () => {
  const store = { memories: { c1: [{ id: 'b', content: 'b', createdAt: 2 }, { id: 'a', content: 'a', createdAt: 1 }] } }
  const list = listMemories(store, 'c1')
  assert.deepEqual(list.map((entry) => entry.id), ['a', 'b'])
  assert.equal(store.memories.c1[0].id, 'b')
})