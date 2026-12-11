/**
 * 记忆复盘：定期把「流水账」整理成「长期档案」。
 *
 * 触发条件由 `reviews[bucketId].sinceReview` 累加：每新增 MEMORY_REVIEW_EVERY 条
 * 记忆跑一次（成功应用后清零）。复盘本身是一次独立的 `llm.stream` 请求：
 *
 *   - 输入是该数据桶的全部记忆（带 m1、m2… 编号），不带会话原文；
 *   - 输出 `{drop:[], merge:[{ids,content}], reason}`；
 *   - 应用时只认这次请求真正看过的记忆 id：复盘期间新写入的记忆原样保留；
 *   - 安全阀：一次最多移除 80%，且至少留 MEMORY_REVIEW_MIN_KEEP 条，超限整次忽略。
 *
 * 纯函数集中在这里，analyzer 只负责发请求与读写 store。
 */
import {
  MEMORY_REVIEW_EVERY,
  MEMORY_REVIEW_MAX_MERGE_ENTRY_RATIO,
  MEMORY_REVIEW_MAX_REMOVE_RATIO,
  MEMORY_REVIEW_MAX_REWRITE_RATIO,
  MEMORY_REVIEW_MIN_KEEP,
  MEMORY_REVIEW_RETRY_MAX_MS,
  MEMORY_REVIEW_RETRY_MS,
  MEMORY_TEXT_MAX,
} from './defaults.js'
import { isDuplicateMemory } from './memory.js'
import { makeId, parseFirstJsonObject, truncateChars } from './util.js'

/** 复盘状态的默认值。 */
export function defaultReviewState() {
  return {
    sinceReview: 0,
    lastReviewAt: 0,
    lastReviewOk: true,
    lastReviewReason: '',
    lastBefore: 0,
    lastAfter: 0,
    lastDropped: 0,
    lastMerged: 0,
    lastCompressed: 0,
    reviewCount: 0,
    failCount: 0,
    nextAttemptAt: 0,
  }
}

function asInt(value, fallback = 0) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  return i < 0 ? 0 : i
}

/** 把任意来源的数据规整成复盘状态。 */
export function normalizeReviewState(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const base = defaultReviewState()
  return {
    sinceReview: asInt(source.sinceReview, base.sinceReview),
    lastReviewAt: asInt(source.lastReviewAt, base.lastReviewAt),
    lastReviewOk: source.lastReviewOk !== false,
    lastReviewReason: typeof source.lastReviewReason === 'string' ? source.lastReviewReason.slice(0, 200) : '',
    lastBefore: asInt(source.lastBefore, base.lastBefore),
    lastAfter: asInt(source.lastAfter, base.lastAfter),
    lastDropped: asInt(source.lastDropped, base.lastDropped),
    lastMerged: asInt(source.lastMerged, base.lastMerged),
    lastCompressed: asInt(source.lastCompressed, base.lastCompressed),
    reviewCount: asInt(source.reviewCount, base.reviewCount),
    failCount: asInt(source.failCount, base.failCount),
    nextAttemptAt: asInt(source.nextAttemptAt, base.nextAttemptAt),
  }
}

/** 新增了 N 条记忆后的复盘进度。 */
export function bumpReviewProgress(review, addedCount) {
  const base = normalizeReviewState(review)
  const added = asInt(addedCount, 0)
  if (added <= 0) return base
  return { ...base, sinceReview: base.sinceReview + added }
}

/**
 * 复盘失败后的退避：5 分钟起，连续失败翻倍，最多 6 小时。
 * 一个坏输出（例如模型每次都把记忆删光被安全阀拒绝）不该每个周期都烧 token。
 */
export function reviewRetryDelay(failCount, base = MEMORY_REVIEW_RETRY_MS, max = MEMORY_REVIEW_RETRY_MAX_MS) {
  const n = Math.max(1, Math.min(16, Math.trunc(Number(failCount)) || 1))
  return Math.min(max, base * 2 ** (n - 1))
}

/** 复盘重置（清空记忆 / 手动清空复盘状态时用）。 */
export function resetReviewState(overrides = {}) {
  return { ...defaultReviewState(), ...overrides }
}

/**
 * 构造复盘请求（单条 user 消息）。
 * @param {{memories: object[], cardName?: string}} options
 */
export function buildMemoryReviewMessages({ memories, cardName }) {
  const list = Array.isArray(memories) ? memories : []
  const lines = list.map((entry, index) => `m${index + 1}. ${String(entry?.content ?? '').trim()}`)
  const name = String(cardName ?? '').trim()
  const parts = [
    '## 人设',
    name ? `名称：${name}` : '（未命名）',
    '',
    `## 既有长期记忆（共 ${list.length} 条，按时间从旧到新）`,
    lines.length > 0 ? lines.join('\n') : '（空）',
    '',
    '## 任务',
    '按系统提示里的 JSON 契约复盘这些记忆：删除临时行为与平淡小事，压缩重复与啰嗦的条目，留下有长期对话价值或令人印象深刻的内容。',
  ]
  return [{ role: 'user', content: [{ type: 'text', text: parts.join('\n') }] }]
}

function handleOf(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return /^m[1-9]\d{0,5}$/.test(text) ? text : ''
}

/**
 * 解析复盘输出（严格但容错）。
 * @returns {{drop: string[], merge: Array<{ids: string[], content: string}>, reason: string} | undefined}
 */
export function parseMemoryReview(raw) {
  const object = typeof raw === 'string' ? parseFirstJsonObject(raw) : raw
  if (!object) return undefined
  const dropRaw = object.drop
  const mergeRaw = object.merge
  if (dropRaw !== undefined && !Array.isArray(dropRaw)) return undefined
  if (mergeRaw !== undefined && !Array.isArray(mergeRaw)) return undefined

  const drop = []
  const seenDrop = new Set()
  for (const item of dropRaw ?? []) {
    const handle = handleOf(item)
    if (!handle || seenDrop.has(handle)) continue
    seenDrop.add(handle)
    drop.push(handle)
  }

  const merge = []
  for (const item of mergeRaw ?? []) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const ids = []
    const seen = new Set()
    for (const value of Array.isArray(item.ids) ? item.ids : []) {
      const handle = handleOf(value)
      if (!handle || seen.has(handle)) continue
      seen.add(handle)
      ids.push(handle)
    }
    const content = truncateChars(String(item.content ?? '').replace(/\s+/g, ' ').trim(), MEMORY_TEXT_MAX)
    if (ids.length === 0 || !content) continue
    merge.push({ ids, content })
  }

  const reason = typeof object.reason === 'string' ? object.reason.trim().slice(0, 120) : ''
  return { drop, merge, reason }
}

/**
 * 应用一次复盘。
 *
 * `latest` 是应用时读到的最新列表；`reviewed` 是**这次请求真正看到的那份列表**
 * （含顺序），编号 mN 对应 `reviewed[N-1]`。两者分开是因为记忆有 100 条上限：
 * 复盘请求在跑的时候如果又写入了新记忆，最旧的几条可能已经被挤掉，按位置映射
 * 会张冠李戴。这里按 id 映射，`latest` 里不在复盘范围内的新记忆原样保留。
 *
 * 不传 `reviewed` 时按位置等价处理（老调用方与单测）。
 *
 * @param {object[]} latest
 * @param {{drop: string[], merge: Array<{ids: string[], content: string}>, reason?: string}} parsed
 * @param {{reviewed?: object[], now?: () => number, random?: () => number}} [options]
 */
export function applyMemoryReview(
  latest,
  parsed,
  { reviewed = undefined, minKeep = MEMORY_REVIEW_MIN_KEEP, now = Date.now, random = Math.random } = {},
) {
  const list = Array.isArray(latest) ? [...latest] : []
  const seen = Array.isArray(reviewed) ? reviewed : list
  const before = list.length
  const byHandle = new Map()
  seen.forEach((entry, index) => byHandle.set(`m${index + 1}`, entry))
  const review = {
    drop: Array.isArray(parsed?.drop) ? parsed.drop : [],
    merge: Array.isArray(parsed?.merge) ? parsed.merge : [],
    reason: typeof parsed?.reason === 'string' ? parsed.reason : '',
  }

  const dropEntries = []
  for (const handle of review.drop) {
    const entry = byHandle.get(handle)
    if (entry) dropEntries.push(entry)
  }

  // 一个条目只能被一组 merge 认领；重复出现时先到先得。
  const claimed = new Set()
  const groups = []
  for (const group of review.merge) {
    const entries = []
    for (const handle of group.ids ?? []) {
      const entry = byHandle.get(handle)
      if (!entry || claimed.has(entry.id)) continue
      claimed.add(entry.id)
      entries.push(entry)
    }
    const content = truncateChars(String(group.content ?? '').replace(/\s+/g, ' ').trim(), MEMORY_TEXT_MAX)
    if (entries.length === 0 || !content) continue
    groups.push({ entries, content })
  }

  const groupByEntryId = new Map()
  for (const group of groups) {
    for (const entry of group.entries) groupByEntryId.set(entry.id, group)
  }
  // 同一条同时出现在 drop 和 merge 时按 merge 处理（解析器不拒绝重叠，
  // 但应用时只允许一个来源；否则整组条目会凭空消失却不计入任何统计）。
  const dropIds = new Set(dropEntries.map((entry) => entry.id).filter((id) => !groupByEntryId.has(id)))

  const next = []
  const merged = []
  const dropped = []
  const emittedGroups = new Set()
  const keptContent = []
  for (const entry of list) {
    if (!dropIds.has(entry.id) && !groupByEntryId.has(entry.id)) keptContent.push(entry.content)
  }
  // 合并结果与一条「未参与整理」的记忆重复：保留原记忆，整组按删除处理并计入
  // dropped（否则条数变少但统计里既不算删除也不算合并，运维无法解释）。
  const duplicateGroupIds = new Set()
  for (const group of groups) {
    if (!keptContent.some((content) => isDuplicateMemory(content, group.content))) continue
    for (const entry of group.entries) duplicateGroupIds.add(entry.id)
  }

  for (const entry of list) {
    if (dropIds.has(entry.id)) {
      dropped.push(entry)
      continue
    }
    if (duplicateGroupIds.has(entry.id)) {
      dropped.push(entry)
      continue
    }
    const group = groupByEntryId.get(entry.id)
    if (group) {
      // 按「第一次在 latest 里遇到的组内成员」落位：最旧的几条被上限挤掉时，
      // 仍然能把合并结果放在正确的时间位置。
      if (emittedGroups.has(group)) continue
      emittedGroups.add(group)
      keptContent.push(group.content)
      next.push({
        id: makeId('mem', random, now),
        card: entry.card,
        content: group.content,
        createdAt: Math.min(...group.entries.map((item) => Number(item.createdAt) || 0)),
        mergedFrom: group.entries.length,
      })
      merged.push({ content: group.content, count: group.entries.length })
      continue
    }
    next.push(entry)
  }

  const after = next.length
  const keep = Math.max(1, Math.trunc(Number(minKeep)) || 1)
  const aliveIds = new Set(list.map((entry) => entry.id))
  // 单条重写（ids 只有一个元素且内容变了）也算一次「压缩」；给它单独设上限，
  // 防止模型把全部记忆原文换掉却不触发移除安全阀。
  const rewriteCount = groups.filter(
    (group) =>
      group.entries.length === 1 &&
      aliveIds.has(group.entries[0].id) &&
      group.content !== group.entries[0].content,
  ).length
  // 手动复盘（minKeep=1）也放宽单条改写：小桶本来就没有几条，别让「两条都重写」
  // 这种正常整理被当成攻击。
  const maxRewrite =
    keep <= 1 ? Math.max(1, before - 1) : Math.max(1, Math.ceil(before * MEMORY_REVIEW_MAX_REWRITE_RATIO))
  if (rewriteCount > maxRewrite) {
    return {
      entries: list,
      dropped: [],
      merged: [],
      before,
      after: before,
      rejected: true,
      reason: `单条改写过多（${rewriteCount}/${before}），本次忽略`,
    }
  }
  // 多条合并也会重写内容：允许「压缩」，但不允许把几乎所有条目一起换成新文本
  // （例如 100 条拆成 50 组两两合并，条数只减一半但原文全变）。
  const mergedEntryCount = groups
    .filter((group) => group.entries.length >= 2)
    .reduce((sum, group) => sum + group.entries.filter((entry) => aliveIds.has(entry.id)).length, 0)
  const maxMergedEntries = Math.max(1, Math.ceil(before * MEMORY_REVIEW_MAX_MERGE_ENTRY_RATIO))
  if (mergedEntryCount > maxMergedEntries) {
    return {
      entries: list,
      dropped: [],
      merged: [],
      before,
      after: before,
      rejected: true,
      reason: `参与合并的记忆过多（${mergedEntryCount}/${before}），本次忽略`,
    }
  }
  const maxRemove =
    before <= keep
      ? 0
      : Math.max(0, Math.ceil((before - keep) * MEMORY_REVIEW_MAX_REMOVE_RATIO))
  const removed = before - after
  if (removed > maxRemove) {
    return {
      entries: list,
      dropped: [],
      merged: [],
      before,
      after: before,
      rejected: true,
      reason: `整理幅度过大（${before}→${after}），本次忽略`,
    }
  }
  return {
    entries: next,
    dropped,
    merged,
    before,
    after,
    rejected: false,
    reason: review.reason,
  }
}

/**
 * 需要复盘的数据桶：累计新增达到阈值，且不在失败退避期。
 *
 * 兼容旧数据：没有 reviews 记录、但记忆条数已经达到阈值的桶也算到期一次
 * （升级后把存量记忆整理一遍），复盘后写入 sinceReview = 0。
 *
 * @param {object} snapshot normalizeStore() 形状的快照
 * @param {number} now
 * @param {number} [every] 阈值（默认 MEMORY_REVIEW_EVERY）
 */
export function dueReviewBuckets(snapshot, now, every = MEMORY_REVIEW_EVERY) {
  const threshold = Number.isFinite(every) ? every : MEMORY_REVIEW_EVERY
  const at = Number.isFinite(now) ? now : Date.now()
  const reviews = snapshot?.reviews ?? {}
  const memories = snapshot?.memories ?? {}
  const due = []
  const seen = new Set()
  for (const [bucketId, raw] of Object.entries(reviews)) {
    const review = normalizeReviewState(raw)
    if (review.sinceReview < threshold) continue
    if (review.nextAttemptAt > at) continue
    due.push(bucketId)
    seen.add(bucketId)
  }
  for (const [bucketId, list] of Object.entries(memories)) {
    if (seen.has(bucketId)) continue
    if (!Array.isArray(list) || list.length < threshold) continue
    due.push(bucketId)
  }
  return due
}
