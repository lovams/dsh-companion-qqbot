/**
 * 语音落盘位置与「下一步」指令。
 *
 * 背景（两次真实翻车）：
 *   1. qqbot 的 `qqbot_send_file` 用 `exec.agent → SessionManager → replyTarget`
 *      反查发送目标，只能在**模型自己那一轮**的工具调用里生效；插件嵌套调它看起来
 *      「成功」，实际发不出去 → 本插件只落盘，发送交给模型。
 *   2. 该工具的路径白名单（`sendFile.restrictPaths`，默认开）只允许三个根：
 *      `~/.dsh-qqbot/media`（固定）、agent cwd（可配置）、`extraRoots`。
 *      cwd 是可配的，所以唯一稳的就是 media 根。
 *
 * 另外 `synthesizeToFile` 自己会再拼一层 `audio/`，因此这里传的必须是 media **根**，
 * 最终文件落在 `~/.dsh-qqbot/media/audio/*.mp3`——仍在 media 根之下，白名单通过。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** QQ 侧推荐的发送工具名。 */
export const QQ_SEND_TOOL = 'qqbot_send_file'

/** 非 QQ 会话的交付方式。 */
export const GENERIC_DELIVERY_TOOL = 'present'

/** QQ 插件数据根（`~/.dsh-qqbot`），其中 `media` 是发送白名单的固定根。 */
export function qqPluginHome(home = os.homedir()) {
  return path.join(home, '.dsh-qqbot')
}

/**
 * 解析落盘目录。
 *
 * @param {object} options
 * @param {string} options.dataDir 插件数据目录（没有 QQ 插件时使用）
 * @param {string} [options.home] 家目录（测试可注入）
 * @param {(p: string) => boolean} [options.exists] 存在性判断（测试可注入）
 * @param {(p: string, o: object) => void} [options.mkdir]
 * @returns {{dir: string, channel: 'qqbot' | 'generic'}}
 */
export function resolveOutboundDir({
  dataDir,
  home = os.homedir(),
  exists = (target) => {
    try {
      return fs.existsSync(target)
    } catch {
      return false
    }
  },
  mkdir = (target, options) => fs.mkdirSync(target, options),
} = {}) {
  const qqHome = qqPluginHome(home)
  if (exists(qqHome)) {
    // media 根是 qqbot 发送白名单里固定的那一项，写这里总能发出去。
    const media = path.join(qqHome, 'media')
    try {
      mkdir(media, { recursive: true })
    } catch {
      return { dir: media, channel: 'qqbot' }
    }
    return { dir: media, channel: 'qqbot' }
  }
  return { dir: path.join(dataDir, 'audio'), channel: 'generic' }
}

/**
 * 给模型的下一步指令（由 `companion_speak` 的返回值带给模型）。
 *
 * 白名单这条踩过坑，所以把「万一还是被拒」的兜底也写给模型，
 * 让它不必卡在一个报错上反复试。
 *
 * @param {'qqbot' | 'generic'} channel
 * @param {string} file
 */
export function nextActionText(channel, file) {
  if (channel === 'qqbot') {
    return [
      `现在立刻调用 ${QQ_SEND_TOOL}，把 file_path 设为 ${file} 发出去；发送成功之后再继续回复对方。`,
      '不要用文字假装已经发送。',
      `如果它报「不在允许的目录内」，说明落盘路径跑出了 QQ 的白名单：把文件复制到 ${QQ_MEDIA_HINT} 下再发一次。`,
    ].join('')
  }
  return `当前会话没有 QQ 发送通道：可以调用 ${GENERIC_DELIVERY_TOOL} 把这个文件交付给对方，或用文字说明它存在本地。`
}

/** 白名单固定的根（提示文案用）。 */
export const QQ_MEDIA_HINT = '~/.dsh-qqbot/media'

/**
 * 判断文件是否在某个根目录之下（词法判断即可，调用方负责文件确实存在）。
 * @param {string} root
 * @param {string} file
 */
export function isInsideRoot(root, file) {
  const rel = path.relative(path.resolve(root), path.resolve(file))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * 兜底：确保要交给 QQ 的文件确实位于白名单根之下。
 *
 * 正常情况下不需要触发（`resolveOutboundDir` 已经把文件写进 media 根）；
 * 但如果将来有人改了合成目录、或从旧版本留下了一个越界的路径，这里复制一份
 * 到白名单根，避免模型拿一个注定发不出去的路径白试。
 *
 * @returns {{file: string, moved: boolean}}
 */
export function ensureDeliverable({ file, root, copy = (from, to) => fs.copyFileSync(from, to) } = {}) {
  if (!root || isInsideRoot(root, file)) return { file, moved: false }
  const target = path.join(root, path.basename(file))
  try {
    copy(file, target)
    return { file: target, moved: true }
  } catch {
    return { file, moved: false }
  }
}
