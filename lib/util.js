/**
 * 小工具：无第三方依赖，纯函数，便于单测。
 */

/** 生成短 id（不依赖 crypto，测试可注入随机源）。 */
export function makeId(prefix = 'id', random = Math.random, now = Date.now) {
  const r = Math.floor(random() * 0xffffff).toString(36).padStart(4, '0').slice(-4)
  return `${prefix}_${now().toString(36)}_${r}`
}

/** 夹取到 [min, max]。 */
export function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return n < min ? min : n > max ? max : n
}

/** 取整并夹取。 */
export function clampInt(value, min, max) {
  return Math.trunc(clamp(value, min, max))
}

/** 文本摘要（用于设置页展示）。 */
export function excerpt(text, max = 40) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

/** 按字符（码点）安全截断。 */
export function truncateChars(text, max) {
  const s = String(text ?? '')
  if (max <= 0) return ''
  const points = Array.from(s)
  return points.length <= max ? s : points.slice(0, max).join('')
}

/** 字符长度（码点）。 */
export function charLength(text) {
  return Array.from(String(text ?? '')).length
}

/** 按字符（码点）安全截断，保留尾部（用于「只保留最近一段对话」）。 */
export function truncateTail(text, max) {
  const s = String(text ?? '')
  if (max <= 0) return ''
  const points = Array.from(s)
  if (points.length <= max) return s
  const tail = points.slice(points.length - max).join('')
  const newline = tail.indexOf('\n')
  return newline >= 0 ? tail.slice(newline + 1) : tail
}

/** 本地日期键 YYYY-MM-DD。 */
export function localDayKey(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 本地当日 00:00 的时间戳。 */
export function startOfLocalDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 本地时间字符串（YYYY-MM-DD HH:mm）。 */
export function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 宽松 JSON 提取：从可能带 ``` 围栏或前后缀的文本里取出第一个 JSON 对象。 */
export function parseFirstJsonObject(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return undefined
  const direct = tryParse(raw)
  if (direct !== undefined) return direct
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) {
    const parsed = tryParse(fenced[1].trim())
    if (parsed !== undefined) return parsed
  }
  const start = raw.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        const parsed = tryParse(raw.slice(start, i + 1))
        if (parsed !== undefined) return parsed
        break
      }
    }
  }
  return undefined
}

function tryParse(text) {
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 深拷贝（仅 JSON 数据）。 */
export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}