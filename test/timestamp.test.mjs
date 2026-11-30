/**
 * 用户消息时间戳（lib/timestamp.js）的纯函数测试。
 *
 * 全部用「本地时间」构造 Date，避免在别的时区跑测试时断言漂移。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { stampMessage, timeStamp } from '../lib/timestamp.js'

/** 本地时间 → 毫秒。 */
const local = (year, month, day, hour, minute) => new Date(year, month - 1, day, hour, minute).getTime()

function userMessage(source = { kind: 'user' }, content = [{ type: 'text', text: '在吗' }]) {
  return { id: 'm1', role: 'user', content, source }
}

test('时间戳文本：精确到分钟，带星期', () => {
  // 2026-11-30 是周一，2026-11-29 是周日。
  assert.equal(timeStamp(local(2026, 11, 30, 16, 20)), '[发送时间 2026-11-30 16:20 周一]')
  assert.equal(timeStamp(local(2026, 11, 29, 0, 5)), '[发送时间 2026-11-29 00:05 周日]')
  assert.equal(timeStamp(local(2026, 1, 1, 9, 0)), '[发送时间 2026-01-01 09:00 周四]')
})

test('时间戳文本：非法时间回落到当前时间而不是抛错', () => {
  assert.match(timeStamp(undefined), /^\[发送时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[一二三四五六日]\]$/)
  assert.match(timeStamp(Number.NaN), /^\[发送时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 周[一二三四五六日]\]$/)
})

test('打戳：QQ 消息末尾追加一行，不在开头', () => {
  const message = userMessage()
  const stamped = stampMessage(message, local(2026, 11, 30, 16, 20))
  assert.notEqual(stamped, message)
  assert.equal(stamped.content[0].text, '在吗\n[发送时间 2026-11-30 16:20 周一]')
  assert.equal(stamped.id, message.id)
  assert.deepEqual(stamped.source, { kind: 'user' })
})

test('打戳：不改入参（宿主消息是 deepFreeze 的）', () => {
  const message = Object.freeze({
    id: 'm1',
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: '在吗' })]),
    source: Object.freeze({ kind: 'user' }),
  })
  assert.doesNotThrow(() => stampMessage(message, local(2026, 11, 30, 16, 20)))
  assert.equal(message.content[0].text, '在吗')
})

test('打戳：幂等，第二次返回同一个引用', () => {
  const at = local(2026, 11, 30, 16, 20)
  const once = stampMessage(userMessage(), at)
  const twice = stampMessage(once, at)
  assert.equal(twice, once)
  assert.equal(once.content[0].text.split('[发送时间').length, 2, '时间戳只能出现一次')
})

test('打戳：只认 kind === "user" 的消息', () => {
  for (const kind of ['runtime-context', 'agent-instructions', 'time-context', 'tool']) {
    const message = userMessage({ kind })
    assert.equal(stampMessage(message, local(2026, 11, 30, 16, 20)), message, `${kind} 不该被打戳`)
  }
  const assistant = { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '嗯' }], source: { kind: 'model' } }
  assert.equal(stampMessage(assistant, local(2026, 11, 30, 16, 20)), assistant)
})

test('打戳：桌面端（带 rpcId）默认跳过，imOnly:false 才打', () => {
  const rpc = userMessage({ kind: 'user', rpcId: 'rpc-1', clientTimeZone: 'Asia/Shanghai' })
  const at = local(2026, 11, 30, 16, 20)
  assert.equal(stampMessage(rpc, at), rpc)
  const stamped = stampMessage(rpc, at, { imOnly: false })
  assert.match(stamped.content[0].text, /\[发送时间 2026-11-30 16:20 周一\]$/)
})

test('打戳：没有文本块的消息原样返回', () => {
  const empty = userMessage({ kind: 'user' }, [])
  assert.equal(stampMessage(empty, local(2026, 11, 30, 16, 20)), empty)
  const blank = userMessage({ kind: 'user' }, [{ type: 'text', text: '   ' }])
  assert.equal(stampMessage(blank, local(2026, 11, 30, 16, 20)), blank)
})

test('打戳：正文末尾的空白会被收掉，只留一行时间戳', () => {
  const message = userMessage({ kind: 'user' }, [{ type: 'text', text: '在吗  \n\n' }])
  const stamped = stampMessage(message, local(2026, 11, 30, 16, 20))
  assert.equal(stamped.content[0].text, '在吗\n[发送时间 2026-11-30 16:20 周一]')
})

test('打戳：多块消息只动最后一个文本块，其它块原样保留', () => {
  const image = { type: 'image', url: 'https://example.invalid/a.png' }
  const message = userMessage({ kind: 'user' }, [{ type: 'text', text: '看图' }, image])
  const stamped = stampMessage(message, local(2026, 11, 30, 16, 20))
  assert.equal(stamped.content[0].text, '看图\n[发送时间 2026-11-30 16:20 周一]')
  assert.equal(stamped.content[1], image, '非文本块必须按引用保留')
})

test('打戳：群聊（带历史块）的戳落在整条消息末尾，不盖住历史', () => {
  const body = [
    '[Chat history begins]',
    '[张三 (xxx)] 早上好',
    '[Chat history ends]',
    '[Current message]',
    '[张三 (xxx)] 在吗 (@you)',
  ].join('\n')
  const message = userMessage({ kind: 'user' }, [{ type: 'text', text: body }])
  const stamped = stampMessage(message, local(2026, 11, 30, 16, 20))
  assert.equal(stamped.content[0].text, `${body}\n[发送时间 2026-11-30 16:20 周一]`)
  assert.ok(stamped.content[0].text.startsWith('[Chat history begins]'), '历史块必须仍在开头')
})