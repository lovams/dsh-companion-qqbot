/**
 * 音频容器解包：从「厂商下载回来的那一坨字节」里找出真正的音频。
 *
 * 为什么需要这一层：有些接口返回的**不是裸音频**，而是一个归档包。实测 MiniMax 的
 * 异步下载接口（`/v1/files/retrieve_content`）返回的就是 tar，里面才是
 *   content-<id>.mp3 / content-<id>.titles（字幕 JSON）/ content-<id>.extra（附加信息）
 * 直接把整个包落成 `.mp3` 会让播放器「有文件、没声音」（浏览器按 mp3 解码失败），
 * 而系统播放器 / 资源管理器里看大小又是正常的 —— 非常难查。
 * 内置 MiniMax 脚本现在走同步接口（裸音频），但自定义厂商仍可能返回 zip / tar.gz，
 * 所以这里统一处理：
 *
 *   mp3 / wav / ogg / flac / m4a / amr 裸音频   → 原样返回
 *   gzip (.gz)                                  → 先解压再递归
 *   tar                                         → 取第一个音频条目
 *   zip                                         → 取第一个音频条目（stored / deflate）
 *
 * 只依赖 node:zlib，不引第三方解压库。
 */
import zlib from 'node:zlib'

/** 扩展名 → MIME（写文件/回放时用）。 */
export const AUDIO_MIME_BY_EXT = Object.freeze({
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  amr: 'audio/amr',
  webm: 'audio/webm',
  pcm: 'audio/L16',
})

const AUDIO_EXT = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|amr|webm|pcm)$/i

/** 按魔数认音频格式，认不出返回 undefined。 */
export function sniffAudio(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return undefined
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return 'mp3' // ID3v2
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3' // MPEG 帧同步
  if (buffer.subarray(0, 4).toString('latin1') === 'fLaC') return 'flac'
  if (buffer.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg'
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WAVE') return 'wav'
  if (buffer.subarray(4, 8).toString('latin1') === 'ftyp') return 'm4a'
  if (buffer.subarray(0, 6).toString('latin1') === '#!AMR\n') return 'amr'
  return undefined
}

/** 是否是 gzip（1f 8b）。 */
export function looksLikeGzip(buffer) {
  return buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
}

/** 是否是 tar（ustar 魔数在偏移 257）。 */
export function looksLikeTar(buffer) {
  return buffer.length >= 512 && buffer.subarray(257, 262).toString('latin1') === 'ustar'
}

/** 是否是 zip（PK\x03\x04）。 */
export function looksLikeZip(buffer) {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05)
}

function readCString(buffer) {
  const at = buffer.indexOf(0)
  return (at < 0 ? buffer : buffer.subarray(0, at)).toString('utf8')
}

/** 解析 tar，返回 [{ name, data }]。跳过 pax 头与目录。 */
export function parseTar(buffer) {
  const entries = []
  let at = 0
  while (at + 512 <= buffer.length) {
    const header = buffer.subarray(at, at + 512)
    const allZero = header.every((byte) => byte === 0)
    if (allZero) break
    const name = readCString(header.subarray(0, 100))
    const sizeText = readCString(header.subarray(124, 136)).trim()
    const type = String.fromCharCode(header[156] || 0x30)
    let size = parseInt(sizeText, 8)
    if (!Number.isFinite(size) || size < 0) {
      // base-256 编码（超大文件才会用）
      if ((header[124] & 0x80) !== 0) {
        size = 0
        for (let i = 125; i < 136; i += 1) size = size * 256 + header[i]
      } else {
        break
      }
    }
    const start = at + 512
    const data = buffer.subarray(start, Math.min(start + size, buffer.length))
    // 'x'/'g' 是 pax 扩展头，'5' 是目录，都不是文件内容
    if (type !== 'x' && type !== 'g' && type !== '5') entries.push({ name, data })
    at = start + Math.ceil(size / 512) * 512
  }
  return entries
}

/** 解析 zip 中央目录，返回 [{ name, data }]（只支持 stored / deflate）。 */
export function parseZip(buffer) {
  let eocd = -1
  const floor = Math.max(0, buffer.length - 66_000)
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return []
  const count = buffer.readUInt16LE(eocd + 10)
  let at = buffer.readUInt32LE(eocd + 16)
  const entries = []
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) break
    const method = buffer.readUInt16LE(at + 10)
    const compressedSize = buffer.readUInt32LE(at + 20)
    const nameLength = buffer.readUInt16LE(at + 28)
    const extraLength = buffer.readUInt16LE(at + 30)
    const commentLength = buffer.readUInt16LE(at + 32)
    const localAt = buffer.readUInt32LE(at + 42)
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    if (compressedSize !== 0xffffffff && localAt + 30 <= buffer.length && buffer.readUInt32LE(localAt) === 0x04034b50) {
      const localNameLength = buffer.readUInt16LE(localAt + 26)
      const localExtraLength = buffer.readUInt16LE(localAt + 28)
      const start = localAt + 30 + localNameLength + localExtraLength
      const raw = buffer.subarray(start, start + compressedSize)
      let data
      if (method === 0) data = raw
      else if (method === 8) {
        try {
          data = zlib.inflateRawSync(raw)
        } catch {
          data = undefined
        }
      }
      if (data) entries.push({ name, data })
    }
    at += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/**
 * 从下载到的字节里取音频。
 * @param {Buffer} buffer
 * @param {{ depth?: number, name?: string }} [options]
 * @returns {{ buffer: Buffer, ext: string, mime: string, name: string } | undefined}
 */
export function extractAudio(buffer, options = {}) {
  const depth = Number(options.depth ?? 0)
  const name = String(options.name ?? '')
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || depth > 3) return undefined

  const direct = sniffAudio(buffer)
  if (direct) return { buffer, ext: direct, mime: AUDIO_MIME_BY_EXT[direct] ?? 'audio/mpeg', name }

  if (looksLikeGzip(buffer)) {
    try {
      return extractAudio(zlib.gunzipSync(buffer), { depth: depth + 1, name })
    } catch {
      return undefined
    }
  }

  let entries
  if (looksLikeTar(buffer)) entries = parseTar(buffer)
  else if (looksLikeZip(buffer)) entries = parseZip(buffer)
  else return undefined
  if (entries.length === 0) return undefined

  // 先按扩展名找（厂商一般会把音频名写清楚），再退回魔数嗅探。
  const named = entries.find((entry) => AUDIO_EXT.test(entry.name) && sniffAudio(entry.data))
  const candidate = named ?? entries.find((entry) => sniffAudio(entry.data))
  if (candidate) {
    const ext = sniffAudio(candidate.data)
    return { buffer: candidate.data, ext, mime: AUDIO_MIME_BY_EXT[ext] ?? 'audio/mpeg', name: candidate.name }
  }

  // 万一包了一层再包一层（tar.gz / zip 里套 zip），继续往里找。
  for (const entry of entries) {
    const nested = extractAudio(entry.data, { depth: depth + 1, name: entry.name })
    if (nested) return nested
  }
  return undefined
}

/** 给报错用的短摘要：content-type + 前 8 字节。 */
export function describePayload(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return '空内容'
  return `前 8 字节 ${buffer.subarray(0, 8).toString('hex')}（${Math.min(buffer.length, 8)}/${buffer.length} 字节）`
}