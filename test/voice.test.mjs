/**
 * 语音投递位置与「下一步」指令。
 *
 * 设计约束（真实踩过的两个坑）：
 *   1. QQ 的 `qqbot_send_file` 用 `exec.agent → SessionManager → replyTarget`
 *      反查发送目标，只能在模型自己那一轮的工具调用里生效。插件嵌套调它看起来
 *      「成功」，实际 QQ 收不到 → 插件只落盘，发送交给模型。
 *   2. 该工具的路径白名单（默认开启）只允许 `~/.dsh-qqbot/media`（固定）、
 *      agent cwd 与额外白名单。cwd 是可配的，media 是固定的，所以落盘只往 media 写。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  ensureDeliverable,
  GENERIC_DELIVERY_TOOL,
  isInsideRoot,
  nextActionText,
  QQ_MEDIA_HINT,
  QQ_SEND_TOOL,
  qqPluginHome,
  resolveOutboundDir,
} from '../lib/voice.js'

const HOME = 'C:/Users/test'

test('QQ 环境：落盘到固定白名单根 ~/.dsh-qqbot/media', () => {
  const created = []
  const result = resolveOutboundDir({
    dataDir: 'C:/data/companion',
    home: HOME,
    exists: (target) => target === qqPluginHome(HOME),
    mkdir: (target) => created.push(target),
  })
  assert.equal(result.channel, 'qqbot')
  assert.equal(result.dir, path.join(HOME, '.dsh-qqbot', 'media'))
  assert.deepEqual(created, [result.dir], '应该真的建目录')
})

test('媒体目录建不出来也照样返回（媒体目录本身可能已存在）', () => {
  const result = resolveOutboundDir({
    dataDir: 'C:/data/companion',
    home: HOME,
    exists: () => true,
    mkdir: () => {
      throw new Error('EEXIST')
    },
  })
  assert.equal(result.channel, 'qqbot')
  assert.equal(result.dir, path.join(HOME, '.dsh-qqbot', 'media'))
})

test('没有 QQ 插件：退回插件数据目录，走 present', () => {
  const result = resolveOutboundDir({ dataDir: 'C:/data/companion', home: HOME, exists: () => false })
  assert.equal(result.channel, 'generic')
  assert.equal(result.dir, path.join('C:/data/companion', 'audio'))
})

test('下一步指令：QQ 会话要求自己调发送工具，且不许假装发过', () => {
  const text = nextActionText('qqbot', 'C:/x/voice_1.mp3')
  assert.ok(text.includes(QQ_SEND_TOOL), '必须点名 qqbot_send_file')
  assert.ok(text.includes('C:/x/voice_1.mp3'), '必须带上真实路径')
  assert.ok(text.includes('不要') && text.includes('假装'), '必须禁止口头声称已发送')
  assert.ok(text.includes(QQ_MEDIA_HINT), '必须给出被拒时的兜底目录')
  assert.equal(QQ_SEND_TOOL, 'qqbot_send_file')
})

test('下一步指令：非 QQ 会话改为 present 交付', () => {
  const text = nextActionText('generic', 'D:/a.mp3')
  assert.ok(text.includes(GENERIC_DELIVERY_TOOL))
  assert.equal(GENERIC_DELIVERY_TOOL, 'present')
})

test('白名单判定：media 根自己的子目录算在内，越界的不算', () => {
  const root = path.join('C:', 'qq', 'media')
  assert.equal(isInsideRoot(root, path.join(root, 'audio', 'a.mp3')), true)
  assert.equal(isInsideRoot(root, root), true)
  assert.equal(isInsideRoot(root, path.join('C:', 'qq', 'workspace', 'x.mp3')), false)
  assert.equal(isInsideRoot(root, path.join('C:', 'qq', 'media-other', 'x.mp3')), false)
})

test('兜底：越界的文件会被复制进 media 根，已在根内则原样返回', () => {
  const root = path.join('C:', 'qq', 'media')
  const outside = path.join('C:', 'qq', 'workspace', 'companion-voice', 'audio', 'v.mp3')
  const copied = []
  const fixed = ensureDeliverable({ file: outside, root, copy: (from, to) => copied.push([from, to]) })
  assert.equal(fixed.moved, true)
  assert.equal(fixed.file, path.join(root, 'v.mp3'))
  assert.deepEqual(copied, [[outside, path.join(root, 'v.mp3')]])

  const inside = path.join(root, 'audio', 'ok.mp3')
  assert.deepEqual(ensureDeliverable({ file: inside, root, copy: () => {} }), { file: inside, moved: false })
})

test('兜底：复制失败时保留原路径，不吞掉错误语义', () => {
  const outside = path.join('C:', 'qq', 'workspace', 'v.mp3')
  const result = ensureDeliverable({
    file: outside,
    root: path.join('C:', 'qq', 'media'),
    copy: () => {
      throw new Error('EPERM')
    },
  })
  assert.deepEqual(result, { file: outside, moved: false })
})
