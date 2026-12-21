/**
 * 每条用户消息的时间戳（精确到分钟）。
 *
 * 三条设计约束：
 *   1. **只在消息落库那一刻打一次戳。** `agent/pre-step` 里改写后的消息会被
 *      宿主写成不可变的 `user/message` 事件，之后每轮请求带的是同一份字节 ——
 *      所以这是纯追加，不会让前缀缓存失效（见 HISTORY.md「缓存」一节）。
 *   2. **打在正文末尾，不打在开头。** qqbot 的群聊 body 是
 *      `[Chat history begins] … [Current message] …`，私聊带引用时是
 *      `[Quoted message begins] …`；前缀会盖在历史/引用上，末尾一行才指向当前这句。
 *   3. **桌面端（带 `rpcId` 的 user-rpc 消息）默认不动。** 桌面会话的人话气泡里
 *      出现 `[发送时间 …]` 很怪，且它本来就有时区上下文。要一起打就传 `imOnly: false`。
 *
 * 纯函数、不碰 IO，方便单测。
 */
import { formatTime } from './util.js'

/** 星期几（`Date#getDay()` 顺序）。 */
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 已经打过戳的正文（幂等判断，只认末尾那一行）。 */
const STAMPED = /\n\[发送时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[一二三四五六日]\]$/

/**
 * 一分钟级时间戳文本，例如 `[发送时间 2026-11-30 16:20 周一]`。
 * @param {number} [ms] 毫秒时间戳；非法值回落到当前时间
 */
export function timeStamp(ms = Date.now()) {
  const at = Number.isFinite(ms) ? ms : Date.now()
  return `[发送时间 ${formatTime(at)} ${WEEKDAYS[new Date(at).getDay()]}]`
}

/**
 * 给一条用户消息的正文末尾追加时间戳。
 *
 * 不改入参（宿主消息是 deepFreeze 的），返回新对象；不满足条件时原样返回同一个引用，
 * 调用方可以用 `!==` 判断有没有改动。
 *
 * @param {object} message 宿主的 UserMessage
 * @param {number} [ms] 时间（毫秒）
 * @param {{imOnly?: boolean}} [options] `imOnly` 为真（默认）时跳过带 `rpcId` 的桌面端消息
 * @returns {object} 新消息或原消息
 */
export function stampMessage(message, ms = Date.now(), options = {}) {
  const { imOnly = true } = options
  if (message?.role !== 'user') return message
  if (message?.source?.kind !== 'user') return message
  if (imOnly && 'rpcId' in message.source) return message
  const blocks = Array.isArray(message.content) ? message.content : []
  // 取最后一个有内容的文本块：时间戳要跟着「这句话」落在整条消息的末尾。
  const at = blocks.findLastIndex(
    (block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
  )
  if (at < 0) return message
  const text = blocks[at].text
  if (STAMPED.test(text)) return message
  // 去掉正文末尾的空白，避免出现「空一行再跟时间戳」；只裁空白，不动文字。
  const body = text.replace(/\s+$/u, '')
  const content = blocks.map((block, index) => (index === at ? { ...block, text: `${body}\n${timeStamp(ms)}` } : block))
  return { ...message, content }
}
