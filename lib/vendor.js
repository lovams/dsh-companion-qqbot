/**
 * 自定义厂商：一份 JSON 模板解决「端点 + 鉴权 + 请求体 + 响应取值」。
 *
 * 为什么改成粘贴 JSON：原先设置页要求填 9 个字段（端点/模型/鉴权方式/Header 名/
 * 文本字段/音色字段/参考音频字段/响应类型/响应路径），每接一家新服务都要照着文档
 * 逐项翻译，错一个字段就是 400。现在只留两个真正常变的输入（音色、API-KEY），
 * 其余全部照官方文档的请求体抄进一个文本框，用占位符标出「文本放哪」。
 *
 * 模板形状（键名宽松，多种写法都认）：
 *
 *   {
 *     "name": "某某云",                       // 可选：设置页里的厂商名（会从请求体里去掉）
 *     "endpoint": "https://api.example.com/v1/tts",   // 必填；也可写 "url"
 *     "method": "POST",                       // 可选：POST（默认）/ PUT / GET
 *     "headers": { "x-appid": "abc" },        // 可选；也会把 {{apiKey}} 展开到这里
 *     "auth": "none",                         // 可选：本服务不需要鉴权时写 none
 *     "body": {                               // 可选；不写 body 时，顶层其余键即请求体
 *       "model": "tts-1",
 *       "input": { "text": "{{text}}", "voice": "{{voice}}" }
 *     },
 *     "response": { "kind": "url", "path": "data.audio_url" }  // 可选，默认自动探测
 *   }
 *
 * 占位符（只在这些字符串位置替换，正文里带引号/换行也不会破坏 JSON）：
 *   {{text}}   要念的文本（必填，模板里必须出现一次）
 *   {{voice}}  设置页填的音色名（留空则整条键被删掉）
 *   {{apiKey}} API-KEY（留空则整条键被删掉；出现它就关掉自动 Bearer 鉴权）
 *   {{tone}}   语气指令文本（选择「不加指令」时整条键被删掉）
 *
 * 不同厂商对字段的规定差别很大（有的要 `input.text`，有的要 `messages[]`），
 * 所以这里的策略是「照抄文档 + 改一个位置」。真拼不通时，把音色、API-KEY 直接
 * 写死在 JSON 里也能用（那就退化成一次性配置）。
 *
 * 响应取值：
 *   kind = "url"    从 path 取到音频 URL，再 GET 下载
 *   kind = "base64" 从 path 取到 base64 文本，直接解码
 *   kind = "hex"    从 path 取到十六进制文本，直接解码
 *   kind = "binary" 整个响应体就是音频
 *   kind = "auto"（默认）先试常见路径，再在响应里扫「像音频 URL / 长 base64」的字段
 */

/** 单家厂商 JSON 文本上限（字符）。 */
export const VENDOR_JSON_MAX = 20000
/** 最多几家自定义厂商。 */
export const VENDORS_MAX = 12

/** 新建厂商时预填的模板（用户照着改就行）。 */
export const VENDOR_TEMPLATE_EXAMPLE = `{
  "name": "我的厂商",
  "endpoint": "https://api.example.com/v1/tts",
  "headers": { "Content-Type": "application/json" },
  "body": {
    "model": "tts-1",
    "input": {
      "text": "{{text}}",
      "voice": "{{voice}}"
    }
  },
  "response": { "kind": "url", "path": "data.audio_url" }
}`

const CONTROL_KEYS = new Set([
  'name',
  'vendorname',
  'endpoint',
  'url',
  'method',
  'headers',
  'header',
  'auth',
  'body',
  'data',
  'payload',
  'response',
  'parse',
])

const RESPONSE_KINDS = new Set(['url', 'base64', 'hex', 'binary', 'auto'])

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

/** 占位符的正则（全局 replace 与整串判定共用一份定义）。 */
function placeholderPattern(name) {
  return new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, 'g')
}

const ANY_PLACEHOLDER = /\{\{\s*(text|voice|tone|apiKey)\s*\}\}/g
const EXACT_PLACEHOLDER = /^\{\{\s*(text|voice|tone|apiKey)\s*\}\}$/

/** 模板里是否用到了某个占位符。 */
export function hasPlaceholder(node, name) {
  if (typeof node === 'string') return placeholderPattern(name).test(node)
  if (Array.isArray(node)) return node.some((item) => hasPlaceholder(item, name))
  if (node !== null && typeof node === 'object') {
    return Object.entries(node).some(([key, value]) => hasPlaceholder(key, name) || hasPlaceholder(value, name))
  }
  return false
}

/** 按点路径取值：'data.audio_url' / 'choices.0.message.audio.data'。 */
export function pickPath(object, dotted) {
  if (!dotted) return undefined
  let cursor = object
  for (const key of String(dotted).split('.')) {
    if (cursor === null || cursor === undefined) return undefined
    if (Array.isArray(cursor) && /^\d+$/.test(key)) cursor = cursor[Number(key)]
    else cursor = cursor[key]
  }
  return cursor
}

const OMIT = Symbol('omit')

/**
 * 在解析后的 JSON 结构上替换占位符（不在字符串层面做，正文里有引号/换行也安全）。
 *
 * - 整串就是占位符且值为空 → 整条键/整个数组元素删掉；
 * - 整串就是占位符且值非空 → 原样替换为字符串；
 * - 混在长字符串里 → 替换为空串或该值。
 */
export function renderTemplate(node, values = {}) {
  if (typeof node === 'string') {
    const exact = node.match(EXACT_PLACEHOLDER)
    if (exact) {
      const value = values[exact[1]]
      if (value === undefined || value === null || String(value) === '') return OMIT
      return String(value)
    }
    return node.replace(ANY_PLACEHOLDER, (_match, name) => String(values[name] ?? ''))
  }
  if (Array.isArray(node)) {
    const out = []
    for (const item of node) {
      const rendered = renderTemplate(item, values)
      if (rendered !== OMIT) out.push(rendered)
    }
    return out
  }
  if (node !== null && typeof node === 'object') {
    const out = {}
    for (const [key, value] of Object.entries(node)) {
      const rendered = renderTemplate(value, values)
      if (rendered !== OMIT) out[key] = rendered
    }
    return out
  }
  return node
}

/**
 * 编译 JSON 模板。
 * @param {string} jsonText 用户粘贴的 JSON 文本
 * @returns {{endpoint:string, method:string, headers:object, body:any, response:object, auth:string, name:string, usesApiKey:boolean}}
 */
export function compileVendorTemplate(jsonText) {
  const raw = String(jsonText ?? '').trim()
  if (!raw) {
    throw new Error('自定义厂商的 JSON 还是空的：把厂商文档里的请求体粘进来，并用 "{{text}}" 标出要念的文本位置')
  }
  if (raw.length > VENDOR_JSON_MAX) {
    throw new Error(`JSON 太长了（上限 ${VENDOR_JSON_MAX} 字符）`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`JSON 解析失败：${error.message}（提示：键和值都要用英文双引号，不能写注释或尾逗号）`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 最外层必须是对象（以 { 开头、} 结尾）')
  }

  const endpoint = String(parsed.endpoint ?? parsed.url ?? '').trim()
  if (!endpoint) {
    throw new Error('JSON 里缺少服务端点：加一行 "endpoint": "https://…"')
  }
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new Error(`服务端点必须是完整的 http(s) 地址，当前是：${endpoint}`)
  }

  const method = String(parsed.method ?? 'POST').trim().toUpperCase() || 'POST'
  if (!['POST', 'PUT', 'GET'].includes(method)) {
    throw new Error(`暂不支持 ${method} 方法，请用 POST / PUT / GET`)
  }

  const headers = {}
  for (const [key, value] of Object.entries(asObject(parsed.headers ?? parsed.header))) {
    if (!key) continue
    if (value === null || value === undefined) continue
    headers[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }

  let body
  if (parsed.body !== undefined || parsed.data !== undefined || parsed.payload !== undefined) {
    body = parsed.body ?? parsed.data ?? parsed.payload
  } else {
    // 没写 body 时，顶层剩下的键就是请求体（照 curl --data 的形状抄进来即可）。
    body = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (CONTROL_KEYS.has(key.toLowerCase())) continue
      body[key] = value
    }
  }

  const responseRaw = parsed.response ?? parsed.parse
  const response =
    typeof responseRaw === 'string'
      ? { kind: responseRaw.toLowerCase(), path: '', mime: '', format: '' }
      : {
          kind: String(asObject(responseRaw).kind ?? asObject(responseRaw).type ?? 'auto').toLowerCase(),
          path: String(asObject(responseRaw).path ?? asObject(responseRaw).pick ?? ''),
          mime: String(asObject(responseRaw).mime ?? ''),
          format: String(asObject(responseRaw).format ?? ''),
        }
  if (!RESPONSE_KINDS.has(response.kind)) response.kind = 'auto'

  const template = { endpoint, method, headers, body, response }
  if (!hasPlaceholder(template, 'text')) {
    throw new Error('JSON 里没有 {{text}}：请把要念的文本位置写成 "{{text}}"（带引号的字符串）')
  }

  return {
    endpoint,
    method,
    headers,
    body,
    response,
    auth: String(parsed.auth ?? '').toLowerCase() === 'none' ? 'none' : 'auto',
    name: String(parsed.name ?? parsed.vendorName ?? '').trim(),
    usesApiKey: hasPlaceholder(template, 'apiKey'),
  }
}

const URL_LIKE = /^https?:\/\//i
const AUDIO_HINT = /\.(mp3|wav|ogg|m4a|aac|flac|opus|pcm|webm|amr)(\?|#|$)/i
const BASE64_LIKE = /^[A-Za-z0-9+/=\r\n]+$/

function classifyCandidate(value) {
  const text = String(value ?? '').trim()
  if (!text) return undefined
  if (URL_LIKE.test(text)) return { type: 'url', value: text }
  if (text.length >= 200 && BASE64_LIKE.test(text)) return { type: 'base64', value: text }
  return undefined
}

/** 在响应体里扫「像音频」的字段（auto 模式的兜底）。 */
function scanPayload(root) {
  let bestUrl
  let bestBase64
  const walk = (node, key, depth) => {
    if (depth > 6 || node === null || node === undefined) return
    if (typeof node === 'string') {
      const name = String(key ?? '').toLowerCase()
      if (URL_LIKE.test(node)) {
        const score =
          (AUDIO_HINT.test(node) ? 4 : 0) + (name.includes('audio') ? 3 : 0) + (name.includes('url') || name.includes('file') ? 1 : 0)
        if (!bestUrl || score > bestUrl.score) bestUrl = { type: 'url', value: node, score }
      } else if (node.length >= 200 && BASE64_LIKE.test(node)) {
        const score = (name.includes('audio') ? 3 : 0) + (name.includes('base64') || name.includes('data') || name.includes('content') ? 2 : 0)
        if (!bestBase64 || score > bestBase64.score) bestBase64 = { type: 'base64', value: node, score }
      }
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key, depth + 1)
      return
    }
    if (typeof node === 'object') {
      for (const [childKey, childValue] of Object.entries(node)) walk(childValue, childKey, depth + 1)
    }
  }
  walk(root, '', 0)
  if (bestUrl && (!bestBase64 || bestUrl.score >= bestBase64.score)) {
    return { type: bestUrl.type, value: bestUrl.value }
  }
  if (bestBase64) return { type: bestBase64.type, value: bestBase64.value }
  return undefined
}

const COMMON_AUDIO_PATHS = Object.freeze([
  'data.audio_url',
  'data.audioUrl',
  'data.url',
  'data.audio',
  'data.audio.data',
  'data.audio.base64',
  'audio_url',
  'audioUrl',
  'audio',
  'url',
  'output.audio.url',
  'output.audio.data',
  'result.audio_url',
  'result.url',
  'result.audio',
  'choices.0.message.audio.data',
])

/**
 * 从响应 JSON 里取出音频。
 * @returns {{type:'url'|'base64', value:string}|undefined}
 */
export function extractAudioFromPayload(payload, response = {}) {
  const kind = String(response?.kind ?? 'auto').toLowerCase()
  const path = String(response?.path ?? '')
  if (kind === 'binary') return undefined

  if (kind !== 'auto') {
    const value = pickPath(payload, path)
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`响应里找不到音频字段${path ? `（${path}）` : ''}；请检查 JSON 里的 response.path`)
    }
    if (kind === 'url') return { type: 'url', value: value.trim() }
    return { type: kind === 'hex' ? 'hex' : 'base64', value: value.trim() }
  }

  if (path) {
    const picked = classifyCandidate(pickPath(payload, path))
    if (picked) return picked
  }
  for (const candidate of COMMON_AUDIO_PATHS) {
    const picked = classifyCandidate(pickPath(payload, candidate))
    if (picked) return picked
  }
  return scanPayload(payload)
}

/**
 * 厂商显示名：优先 JSON 里的 name，其次端点域名，最后按序号。
 * 每次读都现算 —— 用户改完 JSON 不用再单独维护名字。
 */
export function vendorLabel(vendor, index = 0) {
  const stored = String(vendor?.name ?? '').trim()
  if (stored) return stored.slice(0, 40)
  if (vendor?.kind === 'script') {
    const interpreter = String(vendor?.script?.interpreter ?? '').split(/[\\/]/).pop() ?? ''
    return `${interpreter || '未配置解释器'} ${index + 1}`.slice(0, 40)
  }
  let parsed
  try {
    parsed = JSON.parse(String(vendor?.json ?? ''))
  } catch {
    parsed = undefined
  }
  const fromJson = parsed && typeof parsed === 'object' ? String(parsed.name ?? parsed.vendorName ?? '').trim() : ''
  if (fromJson) return fromJson.slice(0, 40)
  const endpoint = parsed && typeof parsed === 'object' ? String(parsed.endpoint ?? parsed.url ?? '').trim() : ''
  if (endpoint) {
    try {
      return new URL(endpoint).host.slice(0, 40)
    } catch {}
  }
  return `自定义厂商 ${index + 1}`
}

/**
 * 旧版（0.3.0 及以前）单个自定义厂商的字段映射 → 新 JSON 模板。
 * 只在迁移时调用一次，保留用户已经配好的端点和字段。
 */
export function legacyVendorTemplate(custom) {
  const value = asObject(custom)
  const request = asObject(value.request)
  const response = asObject(value.response)
  const body = { ...asObject(request.extra) }
  body[asString(request.textField) || 'text'] = '{{text}}'
  if (asString(value.model).trim()) body.model = String(value.model).trim()
  if (asString(request.voiceField).trim()) body[asString(request.voiceField).trim()] = '{{voice}}'
  if (asString(request.instructionField).trim()) body[asString(request.instructionField).trim()] = '{{tone}}'

  const spec = {
    name: asString(value.name).trim() || '自定义厂商',
    endpoint: asString(value.endpoint).trim(),
    body,
    response: {
      kind: ['url', 'base64', 'hex', 'binary'].includes(response.kind) ? response.kind : 'url',
      path: asString(response.path) || 'data.audio_url',
    },
  }
  if (value.authType === 'none') spec.auth = 'none'
  else if (value.authType === 'header' && asString(value.authHeaderName).trim()) {
    spec.headers = { [asString(value.authHeaderName).trim()]: '{{apiKey}}' }
  }
  return JSON.stringify(spec, null, 2)
}
