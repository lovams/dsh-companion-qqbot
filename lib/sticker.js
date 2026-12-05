/**
 * 表情包（0.3.0）。
 *
 * 用户自己在设置页填一个本地文件夹，插件只读里面的图片，**不做任何联网获取**
 * （以后要做再说）。模型通过 `companion_sticker` 挑一张，工具把文件复制到
 * QQ 发送白名单根（`~/.dsh-qqbot/media/stickers/`）下，再把路径交给模型，
 * 由模型自己调 `qqbot_send_file` —— 原因和语音一样：嵌套调用发送工具时
 * 发送目标（exec.agent → replyTarget）解析不可靠。
 *
 * 文件名就是给模型看的标签，所以建议用「开心.png」「委屈.gif」这种命名。
 */
import fs from 'node:fs'
import path from 'node:path'

import { STICKER_FORMATS, STICKER_MAX_FILES, STICKER_PROMPT_MAX } from './defaults.js'
import { GENERIC_DELIVERY_TOOL, QQ_MEDIA_HINT, QQ_SEND_TOOL, isInsideRoot } from './voice.js'

/** 工具名（与语音工具一样用 companion_ 前缀）。 */
export const STICKER_TOOL_NAME = 'companion_sticker'

/** 复制到白名单根之后存放的子目录。 */
export const STICKER_DIR_NAME = 'stickers'

/** 设置页预览 / 桥接返回里最多带多少个文件名。 */
export const STICKER_VIEW_MAX = 40

const EXTENSIONS = new Set(STICKER_FORMATS)

/** 递归时最多看多少个目录项（防止用户误填 C:\ 造成长时间扫描）。 */
const MAX_SCAN_ENTRIES = 2000

/** 扩展名是否属于支持的图片格式。 */
export function isStickerFile(name) {
  const ext = path.extname(String(name ?? '')).slice(1).toLowerCase()
  return ext !== '' && EXTENSIONS.has(ext)
}

/**
 * 扫描表情包文件夹（最多下探 2 层子目录，防止误选整个图库）。
 *
 * @param {string} dir 绝对或相对路径
 * @param {{max?: number, readdir?: Function, stat?: Function}} [options]
 * @returns {{ok: boolean, dir: string, names: string[], count: number, truncated: boolean, error: string|null}}
 */
export function scanStickerDir(dir, { max = STICKER_MAX_FILES, readdir = fs.readdirSync, stat = fs.statSync } = {}) {
  const root = typeof dir === 'string' ? dir.trim() : ''
  if (!root) {
    return { ok: false, dir: '', names: [], count: 0, truncated: false, error: '还没有设置表情包文件夹' }
  }
  let rootStat
  try {
    rootStat = stat(root)
  } catch {
    return { ok: false, dir: root, names: [], count: 0, truncated: false, error: '文件夹不存在或无法读取' }
  }
  if (typeof rootStat.isDirectory !== 'function' || !rootStat.isDirectory()) {
    return { ok: false, dir: root, names: [], count: 0, truncated: false, error: '这个路径不是文件夹' }
  }

  const names = []
  let truncated = false
  let visited = 0
  const walk = (current, prefix, depth) => {
    if (names.length >= max || visited >= MAX_SCAN_ENTRIES) {
      truncated = true
      return
    }
    let entries
    try {
      entries = readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (names.length >= max || visited >= MAX_SCAN_ENTRIES) {
        truncated = true
        return
      }
      visited += 1
      const name = typeof entry === 'string' ? entry : entry?.name
      if (!name || String(name).startsWith('.')) continue
      const full = path.join(current, String(name))
      let isDirectory = typeof entry?.isDirectory === 'function' ? entry.isDirectory() : false
      let isFile = typeof entry?.isFile === 'function' ? entry.isFile() : false
      if (!isDirectory && !isFile) {
        // 老 Node 的 readdir 不带 Dirent、或测试注入的简化实现：回落到 stat。
        try {
          const info = stat(full)
          isDirectory = typeof info?.isDirectory === 'function' && info.isDirectory()
          isFile = typeof info?.isFile === 'function' && info.isFile()
        } catch {
          continue
        }
      }
      const relative = prefix ? `${prefix}/${name}` : String(name)
      if (isDirectory) {
        if (depth < 2) walk(full, relative, depth + 1)
      } else if (isFile && isStickerFile(name)) {
        names.push(relative)
      }
    }
  }
  walk(root, '', 0)
  names.sort()
  return { ok: true, dir: root, names, count: names.length, truncated, error: null }
}

/**
 * 把模型给的名字解析成扫描结果里的相对路径。
 * 接受：完整相对路径、带/不带扩展名的文件名、唯一的模糊子串。
 */
export function findSticker(query, names) {
  const wanted = String(query ?? '')
    .trim()
    .replace(/\\/g, '/')
  if (!wanted || !Array.isArray(names) || names.length === 0) return undefined
  const lower = wanted.toLowerCase()
  const stem = (value) => String(value).replace(/\.[^./]+$/, '')
  /** 唯一命中才返回；重名时交给调用方报错，不替用户猜。 */
  const unique = (predicate) => {
    let found
    for (const name of names) {
      if (!predicate(name)) continue
      if (found !== undefined) return undefined
      found = name
    }
    return found
  }
  const exact = names.find((name) => name.toLowerCase() === lower)
  if (exact) return exact
  const byStem = unique((name) => stem(name).toLowerCase() === lower)
  if (byStem) return byStem
  const byBaseName = unique((name) => path.posix.basename(name).toLowerCase() === lower)
  if (byBaseName) return byBaseName
  const byBaseStem = unique((name) => path.posix.basename(stem(name)).toLowerCase() === lower)
  if (byBaseStem) return byBaseStem
  const hits = names.filter((name) => name.toLowerCase().includes(lower))
  return hits.length === 1 ? hits[0] : undefined
}

/**
 * 把选中的表情包复制到发送白名单根下。
 *
 * 已经在根之下的文件直接复用；复制失败时把原路径交回去，让发送工具自己报错，
 * 不在这里假装成功。
 *
 * @returns {{file: string, copied: boolean}}
 */
export function prepareStickerFile({
  source,
  name,
  root,
  copy = (from, to) => fs.copyFileSync(from, to),
  mkdir = (target, options) => fs.mkdirSync(target, options),
} = {}) {
  if (!source || !root) return { file: source, copied: false }
  if (isInsideRoot(root, source)) return { file: path.resolve(source), copied: false }
  const safe = String(name ?? path.basename(source))
    // 子目录用 __ 拍平，顺手去掉 Windows 文件名里的非法字符。
    .replace(/[\\/]+/g, '__')
    .replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '_')
  const targetDir = path.join(root, STICKER_DIR_NAME)
  const target = path.join(targetDir, safe || path.basename(source))
  try {
    mkdir(targetDir, { recursive: true })
    // 每次覆盖：拍平后可能和已有文件重名，宁可更新成这次选中的图。
    copy(source, target)
    return { file: target, copied: true }
  } catch {
    return { file: source, copied: false }
  }
}

/** 给模型的下一步指令（两步流程，和语音工具一致）。 */
export function stickerNextAction(channel, file) {
  if (channel === 'qqbot') {
    return [
      `现在立刻调用 ${QQ_SEND_TOOL}，把 file_path 设为 ${file} 发出去；发送成功之后继续回复对方。`,
      '不要用文字补一句「我发了个表情包」来代替真正发送。',
      `如果它报「不在允许的目录内」，说明路径跑出了 QQ 的白名单：把文件复制到 ${QQ_MEDIA_HINT} 下再发一次。`,
    ].join('')
  }
  return `当前会话没有 QQ 发送通道：可以调用 ${GENERIC_DELIVERY_TOOL} 把这个表情包交付给对方，或用文字说明它存在本地。`
}

/**
 * 提示词里的表情包块。没开启、目录为空、没有图片时返回空串。
 * @param {{names?: string[]}} listing scanStickerDir() 的返回值
 */
export function buildStickerPromptBlock(listing) {
  const names = Array.isArray(listing?.names) ? listing.names : []
  if (!listing?.ok || names.length === 0) return ''
  const shown = names.slice(0, STICKER_PROMPT_MAX)
  const lines = [
    '## 表情包',
    '',
    '你有一批本地的表情包图片。**优先从下面这个列表里选**；你没有联网获取表情包的能力，不要搜索、下载或编造新的表情包。',
    '',
    ...shown.map((name) => `- ${name}`),
  ]
  if (names.length > shown.length) lines.push('', `（还有 ${names.length - shown.length} 张没有列出，优先用上面这些。）`)
  lines.push(
    '',
    '- 用法：先调 `companion_sticker`（`name` 传列表里的文件名，扩展名可省略），拿到 `file_path` 后再调 `qqbot_send_file` 发出去。它只准备文件，不负责发送。',
    '- 别滥用：一轮对话最多一张，通常只在情绪明显时发（开心、委屈、撒娇、吐槽）；不要用它代替文字回答，也不要连续两条都发表情包。',
  )
  return lines.join('\n')
}

/** 设置页 / 桥接用的视图。 */
export function stickerView(sticker, { scan = scanStickerDir } = {}) {
  const dir = typeof sticker?.dir === 'string' ? sticker.dir : ''
  const listing = scan(dir)
  return {
    enabled: sticker?.enabled === true,
    dir,
    ok: listing.ok,
    error: listing.error,
    count: listing.count,
    names: listing.names.slice(0, STICKER_VIEW_MAX),
    truncated: listing.truncated || listing.count > STICKER_VIEW_MAX,
    formats: [...STICKER_FORMATS],
    maxFiles: STICKER_MAX_FILES,
    promptMax: STICKER_PROMPT_MAX,
    online: false,
  }
}