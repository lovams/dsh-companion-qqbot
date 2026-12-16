/**
 * 人设卡与内置模板的统一查询。
 *
 * 数据模型里有两类「卡」：
 *   - 用户自己创建的人设卡，放在 `snapshot.cards`（最多 CARDS_MAX 张）；
 *   - 插件内置的模板，定义在 `PERSONA_TEMPLATES`，永远不占自定义卡名额。
 *
 * 启用内置模板时 `ui.activeCardId` 指向模板 id；状态、记忆、日志仍按
 * 「用户 × 卡 id」分桶，所以模板和自定义卡走的是同一套数据桶。这里把
 * 「找卡 / 卡是否存在」的规则集中起来，避免分析器、设置页和提示词各写一份。
 */
import { DEFAULT_CARD_ID, PERSONA_TEMPLATES } from './defaults.js'

/** 是不是内置模板 id。 */
export function isTemplateId(id) {
  const value = String(id ?? '')
  return PERSONA_TEMPLATES.some((template) => template.id === value)
}

/** 取内置模板定义。 */
export function personaTemplate(id) {
  const value = String(id ?? '')
  return PERSONA_TEMPLATES.find((template) => template.id === value)
}

/**
 * 按 id 找一张卡：先找用户卡，再找内置模板。
 *
 * 「默认」不是卡片对象，返回 undefined；调用方需要自己处理默认桶。
 */
export function findCardById(snapshot, id) {
  const cardId = String(id ?? '')
  if (!cardId || cardId === DEFAULT_CARD_ID) return undefined
  const cards = Array.isArray(snapshot?.cards) ? snapshot.cards : []
  return cards.find((card) => card.id === cardId) ?? personaTemplate(cardId)
}

/** 这个 id 是不是一个可用的数据桶卡片（默认桶或任意内置/自定义卡）。 */
export function cardExists(snapshot, id) {
  const cardId = String(id ?? '')
  if (!cardId) return false
  if (cardId === DEFAULT_CARD_ID) return true
  return Boolean(findCardById(snapshot, cardId))
}
