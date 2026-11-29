/**
 * 长期记忆：写入、去重、淘汰、注入选取。
 *
 * 「语义去重」不接模型，用一个可解释的近似：归一化后相同 / 互相包含 /
 * 字符二元组 Jaccard ≥ 0.8 视为同一条。够挡住日常重复，也不会误杀短句。
 */
import {
  INJECT_MEMORY_MAX_CHARS,
  INJECT_MEMORY_MAX_ITEMS,
  MEMORIES_MAX,
  MEMORY_TEXT_MAX,
} from './defaults.js'
import { charLength, makeId, truncateChars } from './util.js'

/** 归一化：去空白、去标点、全角转半角、小写。 */
export function normalizeMemoryText(text) {
  return String(text ?? '')
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

function bigrams(text) {
  const chars = Array.from(text)
  const grams = new Set()
  for (let i = 0; i < chars.length - 1; i += 1) grams.add(chars[i] + chars[i + 1])
  if (chars.length === 1) grams.add(chars[0])
  return grams
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

/** 两条记忆是否重复。 */
export function isDuplicateMemory(a, b) {
  const na = normalizeMemoryText(a)
  const nb = normalizeMemoryText(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const short = na.length <= nb.length ? na : nb
  const long = na.length <= nb.length ? nb : na
  // 包含关系只在「短的那条本身够长」时才当成重复，否则「事实10」会把「事实100」判成重复。
  if (short.length >= 6 && short.length >= long.length * 0.6 && long.includes(short)) return true
  return jaccard(bigrams(na), bigrams(nb)) >= 0.8
}

/** 单卡记忆列表（按创建时间从旧到新）。 */
export function listMemories(store, cardId) {
  const list = store?.memories?.[cardId]
  if (!Array.isArray(list)) return []
  return [...list].sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * 追加候选记忆。
 * @returns {{entries: object[], added: object[], skipped: string[]}}
 */
export function addMemories(store, cardId, candidates, { now = Date.now, random = Math.random } = {}) {
  const existing = listMemories(store, cardId)
  const added = []
  const skipped = []
  let counter = 0
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const content = truncateChars(String(raw ?? '').replace(/\s+/g, ' ').trim(), MEMORY_TEXT_MAX)
    if (!content) continue
    const pool = [...existing, ...added]
    if (pool.some((entry) => isDuplicateMemory(entry.content, content))) {
      skipped.push(content)
      continue
    }
    counter += 1
    const entry = {
      id: makeId('mem', random, () => now() + counter),
      card: cardId,
      content,
      createdAt: now(),
    }
    added.push(entry)
  }
  let entries = [...existing, ...added]
  if (entries.length > MEMORIES_MAX) entries = entries.slice(entries.length - MEMORIES_MAX)
  return { entries, added, skipped }
}

/** 注入用的记忆（最新优先，条数与字数双上限）。 */
export function selectForInjection(memories) {
  const newestFirst = [...(memories ?? [])].sort((a, b) => b.createdAt - a.createdAt)
  const picked = []
  let used = 0
  for (const entry of newestFirst) {
    if (picked.length >= INJECT_MEMORY_MAX_ITEMS) break
    const cost = charLength(entry.content) + 3
    if (used + cost > INJECT_MEMORY_MAX_CHARS && picked.length > 0) break
    picked.push(entry)
    used += cost
  }
  return picked
}