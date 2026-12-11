/**
 * 数据桶键：把「用户」与「人设卡」拼成一个字符串键。
 *
 * 0.4.0 之前桶就是人设卡 id：同一个 DSH 里所有 QQ 好友共用一份好感、情绪与
 * 长期记忆。多用户隔离不需要改 store 的表结构（`states` / `memories` / `logs`
 * 本来就是字符串键的字典），只要把键从 `cardId` 换成 `userKey::cardId`：
 *
 * - `local`（本机 / 未识别来源）继续用裸 `cardId` 作键。这样既有数据、桌面端
 *   会话、以及没有 QQ 插件的环境行为完全不变，迁移也不需要搬动任何数组。
 * - 已识别的 QQ 对端用 `qqbot:<appId>:<c2c|group>:<peerId>::cardId`。
 *
 * 分隔符用 `::`（两个半角冒号）：qqbot 的 sessionKey 只含单冒号，人设卡 id 是
 * `card_<base36>_<base36>`，两边都不会撞。解析时用 `lastIndexOf`，即使将来用户
 * 键里混进 `::` 也只影响前半段。
 */
import { DEFAULT_CARD_ID } from './defaults.js'

/** 本机 / 未识别来源的数据桶用户键。 */
export const LOCAL_USER_KEY = 'local'

/** 用户键与卡片 id 之间的分隔符。 */
export const BUCKET_SEPARATOR = '::'

/** 规整用户键（空值回落到本机）。 */
export function normalizeUserKey(value) {
  const text = String(value ?? '').trim()
  return text || LOCAL_USER_KEY
}

/** 规整卡片 id（空值回落到默认桶）。 */
export function normalizeCardId(value) {
  const text = String(value ?? '').trim()
  return text || DEFAULT_CARD_ID
}

/**
 * 组装桶键。
 *
 * @param {string} [userKey] 用户键（`local` 或 `qqbot:...`）
 * @param {string} [cardId] 人设卡 id（`default` 或 `card_*`）
 */
export function bucketKey(userKey, cardId) {
  const user = normalizeUserKey(userKey)
  const card = normalizeCardId(cardId)
  return user === LOCAL_USER_KEY ? card : `${user}${BUCKET_SEPARATOR}${card}`
}

/** 是否本机桶键（没有用户前缀）。 */
export function isLocalBucketKey(key) {
  return !String(key ?? '').includes(BUCKET_SEPARATOR)
}

/**
 * 拆分桶键。
 * @returns {{userKey: string, cardId: string}}
 */
export function parseBucketKey(key) {
  const text = String(key ?? '').trim()
  if (!text) return { userKey: LOCAL_USER_KEY, cardId: DEFAULT_CARD_ID }
  const index = text.lastIndexOf(BUCKET_SEPARATOR)
  if (index <= 0) return { userKey: LOCAL_USER_KEY, cardId: text }
  const cardId = text.slice(index + BUCKET_SEPARATOR.length) || DEFAULT_CARD_ID
  return { userKey: text.slice(0, index), cardId }
}

/** 桶键对应的用户。 */
export function userKeyOfBucket(key) {
  return parseBucketKey(key).userKey
}

/** 桶键对应的卡片。 */
export function cardIdOfBucket(key) {
  return parseBucketKey(key).cardId
}

/** 卡片仍存在则用它的 id，否则回落到默认桶。 */
export function resolveCardId(snapshot, cardId) {
  const id = String(cardId ?? '').trim()
  if (!id) return DEFAULT_CARD_ID
  const exists = Array.isArray(snapshot?.cards) && snapshot.cards.some((card) => card.id === id)
  return exists ? id : DEFAULT_CARD_ID
}

/** 某个用户 + 某张卡（卡不存在时回落默认）对应的桶键。 */
export function bucketIdFor(snapshot, userKey, cardId) {
  return bucketKey(normalizeUserKey(userKey), resolveCardId(snapshot, cardId))
}

/** 旧数据里的所有裸卡片键（迁移时用）。 */
export function legacyBucketKeys(snapshot) {
  const keys = new Set([DEFAULT_CARD_ID])
  for (const card of snapshot?.cards ?? []) keys.add(card.id)
  for (const map of [snapshot?.states, snapshot?.memories, snapshot?.logs, snapshot?.reviews]) {
    for (const key of Object.keys(map ?? {})) if (isLocalBucketKey(key)) keys.add(key)
  }
  return [...keys]
}