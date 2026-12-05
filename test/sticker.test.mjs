/**
 * 表情包纯逻辑：扫描、按名字查找、复制进发送目录、提示词块、设置页视图。
 * 全部离线，用临时目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  STICKER_TOOL_NAME,
  buildStickerPromptBlock,
  findSticker,
  isStickerFile,
  prepareStickerFile,
  scanStickerDir,
  stickerNextAction,
  stickerView,
} from '../lib/sticker.js'
import { STICKER_MAX_FILES, STICKER_PROMPT_MAX } from '../lib/defaults.js'

function tmpDir(prefix = 'companion-sticker-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('扩展名：只认图片格式，大小写不敏感', () => {
  assert.equal(isStickerFile('开心.png'), true)
  assert.equal(isStickerFile('开心.PNG'), true)
  assert.equal(isStickerFile('a/b/晚安.jpeg'), true)
  assert.equal(isStickerFile('动图.gif'), true)
  assert.equal(isStickerFile('说明.txt'), false)
  assert.equal(isStickerFile('没有扩展名'), false)
})

test('扫描：只收图片、跳过隐藏文件、名字是相对路径、排序稳定', () => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, '开心.png'), 'x')
  fs.writeFileSync(path.join(dir, '委屈.gif'), 'x')
  fs.writeFileSync(path.join(dir, '说明.txt'), 'x')
  fs.writeFileSync(path.join(dir, '.隐藏.png'), 'x')
  fs.mkdirSync(path.join(dir, '晚间'))
  fs.writeFileSync(path.join(dir, '晚间', '晚安.webp'), 'x')

  const listing = scanStickerDir(dir)
  assert.equal(listing.ok, true)
  assert.equal(listing.count, 3)
  assert.deepEqual([...listing.names].sort(), ['开心.png', '晚间/晚安.webp', '委屈.gif'].sort())
  assert.equal(listing.names.some((name) => name.startsWith('.')), false)
  assert.equal(listing.truncated, false)

  const view = stickerView({ enabled: true, dir })
  assert.equal(view.enabled, true)
  assert.equal(view.ok, true)
  assert.equal(view.count, 3)
  assert.equal(view.online, false)
  assert.ok(view.formats.includes('webp'))
})

test('扫描：不存在 / 不是文件夹 / 没设置目录都有可读错误', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, 'x')
  assert.equal(scanStickerDir('').ok, false)
  assert.match(scanStickerDir('').error, /还没有设置/)
  assert.equal(scanStickerDir(path.join(dir, '不存在')).ok, false)
  assert.match(scanStickerDir(path.join(dir, '不存在')).error, /不存在/)
  assert.equal(scanStickerDir(file).ok, false)
  assert.match(scanStickerDir(file).error, /不是文件夹/)
})

test('扫描：最大条数保护 + 截断标记', () => {
  const dir = tmpDir()
  for (let index = 0; index < 5; index += 1) fs.writeFileSync(path.join(dir, `表情${index}.png`), 'x')
  const listing = scanStickerDir(dir, { max: 3 })
  assert.equal(listing.names.length, 3)
  assert.equal(listing.truncated, true)
  assert.ok(STICKER_MAX_FILES > 3)
})

test('扫描：非图片文件太多时也不会无限遍历（目录项上限）', () => {
  const dirent = (name) => ({ name, isDirectory: () => false, isFile: () => true })
  const listing = scanStickerDir('fake', {
    readdir: () => Array.from({ length: 2500 }, (_, index) => dirent(`f${index}.txt`)),
    stat: () => ({ isDirectory: () => true, isFile: () => false }),
  })
  assert.equal(listing.ok, true)
  assert.equal(listing.names.length, 0)
  assert.equal(listing.truncated, true)
})

test('查找：完整路径、带/不带扩展名、子目录里的重名文件', () => {
  const names = ['开心.png', '晚间/开心.gif', '委屈.jpg']
  assert.equal(findSticker('开心.png', names), '开心.png')
  assert.equal(findSticker('开心', names), '开心.png')
  assert.equal(findSticker('晚间/开心.gif', names), '晚间/开心.gif')
  assert.equal(findSticker('晚间\\开心', names), '晚间/开心.gif')
  assert.equal(findSticker('委屈', names), '委屈.jpg')
  assert.equal(findSticker('开', names), undefined, '多个候选时不猜')
  // 同名不同扩展名 / 不同子目录：不猜，带扩展名或路径仍然精确定位。
  assert.equal(findSticker('开心', ['开心.png', '开心.gif']), undefined)
  assert.equal(findSticker('开心.gif', ['开心.png', '开心.gif']), '开心.gif')
  assert.equal(findSticker('开心', ['a/开心.png', 'b/开心.png']), undefined)
  assert.equal(findSticker('a/开心.png', ['a/开心.png', 'b/开心.png']), 'a/开心.png')
  assert.equal(findSticker('', names), undefined)
  assert.equal(findSticker('开心', []), undefined)
})

test('复制：文件来自任意目录时复制进 root/stickers，已在 root 下则原样复用', () => {
  const stickerDir = tmpDir()
  const root = tmpDir('companion-sticker-root-')
  const source = path.join(stickerDir, '开心.png')
  fs.writeFileSync(source, 'PNG')

  const prepared = prepareStickerFile({ source, name: '开心.png', root })
  assert.equal(prepared.copied, true)
  assert.equal(prepared.file, path.join(root, 'stickers', '开心.png'))
  assert.equal(fs.readFileSync(prepared.file, 'utf8'), 'PNG')

  // 子目录用 __ 拍平，避免同名覆盖。
  const nested = prepareStickerFile({ source, name: '晚间/开心.png', root })
  assert.equal(nested.file, path.join(root, 'stickers', '晚间__开心.png'))
  assert.equal(fs.existsSync(nested.file), true)

  const inside = prepareStickerFile({ source: prepared.file, name: '开心.png', root })
  assert.equal(inside.copied, false)
  assert.equal(inside.file, path.resolve(prepared.file))
})

test('复制：失败时把原路径交回去（不假装成功）', () => {
  const root = tmpDir()
  const source = path.join(tmpDir(), '开心.png')
  fs.writeFileSync(source, 'x')
  const result = prepareStickerFile({
    source,
    name: '开心.png',
    root,
    copy: () => {
      throw new Error('disk full')
    },
  })
  assert.equal(result.copied, false)
  assert.equal(result.file, source)
})

test('提示词块：没有图片返回空串；有图片列出文件名并说明两步发送', () => {
  assert.equal(buildStickerPromptBlock({ ok: true, names: [] }), '')
  assert.equal(buildStickerPromptBlock({ ok: false, names: ['a.png'] }), '')

  const names = Array.from({ length: STICKER_PROMPT_MAX + 5 }, (_, index) => `表情${index}.png`)
  const block = buildStickerPromptBlock({ ok: true, names })
  assert.ok(block.startsWith('## 表情包'))
  assert.ok(block.includes('- 表情0.png'))
  assert.equal(block.includes(`- 表情${STICKER_PROMPT_MAX}.png`), false, '超出上限的不列')
  assert.ok(block.includes('还有 5 张没有列出'))
  assert.ok(block.includes('companion_sticker'))
  assert.ok(block.includes('qqbot_send_file'))
  assert.ok(block.includes('不要搜索、下载或编造'))
  assert.ok(block.includes('一轮对话最多一张'))
})

test('下一步指令：QQ 用 qqbot_send_file，其它通道用 present', () => {
  const qq = stickerNextAction('qqbot', '/tmp/a.png')
  assert.ok(qq.includes('qqbot_send_file'))
  assert.ok(qq.includes('/tmp/a.png'))
  const generic = stickerNextAction('generic', '/tmp/a.png')
  assert.ok(generic.includes('present'))
})

test('工具名固定（提示词与工具注册必须一致）', () => {
  assert.equal(STICKER_TOOL_NAME, 'companion_sticker')
})