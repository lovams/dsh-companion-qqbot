/**
 * 语音合成：内置厂商脚本 + 自定义厂商（JSON 模板）。
 *
 * 每个内置脚本声明一个 `protocol`，引擎按 protocol 组装请求体、鉴权头并解析响应。
 * 这些协议按各厂商 2026-11 / 2026-12 的官方文档实测：
 *   - mimo-chat      MiMo V2.5 TTS：`/v1/chat/completions` + `api-key` 头，
 *                    目标文本放 `role: assistant`，音频在 `choices[0].message.audio.data`；
 *                    语气指令放 `role: user`（文档保证不会被念出来）
 *   - qwen-tts       Qwen-Audio-3.1-TTS-Flash：`SpeechSynthesizer` + Bearer，
 *                    语气指令走 `input.instruction`，音频在 `output.audio.url`
 *   - qwen-clone     Qwen-Audio-3.1-TTS-Next：同端点，参考音频走 `input.references[]`；
 *                    该协议官方没有任何风格指令字段，因此忽略 tone
 *   - minimax-tts    MiniMax 同步语音：`POST /v1/t2a_v2`（Bearer，stream=false）一次返回
 *                    `data.audio`（十六进制）。**不用异步接口**：`/v1/t2a_async_v2`
 *                    建出来的任务会一直停在 Processing（实测账号/多参数/两个域名都一样），
 *                    审批场景等不起，而且异步本来就是给长文本和文件用的
 *   - vendor         自定义厂商：端点/鉴权/请求体/响应取值全部来自设置页里粘贴的 JSON
 *                    （见 lib/vendor.js），这里只负责发请求与取音频。
 *
 * 语气（tone）见 lib/tones.js：一份中文自然语言指令，按协议塞到不同位置。
 * 厂商改版时不需要改代码：端点与模型都能在设置页覆盖（endpointOverrides）。
 * API-KEY 只从宿主凭据中心读，绝不进配置文件、不回显、不落日志。
 */
import fs from 'node:fs'
import path from 'node:path'

import { describePayload, extractAudio, sniffAudio } from './archive.js'
import { createScriptRunner, validateScriptVendor } from './script-vendor.js'
import { toneEmotion, toneInstruction } from './tones.js'
import { makeId } from './util.js'
import { compileVendorTemplate, extractAudioFromPayload, pickPath, renderTemplate, vendorLabel } from './vendor.js'

export { pickPath }

/**
 * MiniMax 同步语音：一次请求直接返回音频（国际站换成 api.minimaxi.com 即可）。
 *
 * 为什么不用异步接口：官方 `/v1/t2a_async_v2` 只适合长文本/文件，
 * 实测这个账号建的任务会一直停在 `Processing`（换音色、模型、国内外域名都一样），
 * 插件要轮询几十秒还拿不到结果，设置页「试听」就表现为卡死。
 * 同步 `/v1/t2a_v2` 同样的 key/音色/模型 2 秒出音频，伴侣聊天这种一两句话的场景更合适。
 */
export const MINIMAX_ENDPOINT = 'https://api.minimax.cn/v1/t2a_v2'
/** 默认模型：设置页的脚本名直接用它，避免「（异步）」这种没信息量的后缀。 */
export const MINIMAX_DEFAULT_MODEL = 'speech-2.8-hd'
/** 官方系统音色里的中文女声；填错会在合成时报 2013。 */
export const MINIMAX_DEFAULT_VOICE = 'Chinese (Mandarin)_Lyrical_Voice'
/** 单次请求超时：同步合成正常 1～3 秒，60 秒还不动就宁可报错也别让界面一直转。 */
export const MINIMAX_REQUEST_TIMEOUT_MS = 60 * 1000

/** 自定义厂商脚本 id 前缀（`vendor:<vendor.id>`）。 */
export const VENDOR_SCRIPT_PREFIX = 'vendor:'

/**
 * 各厂商的官方音色文档。
 * 设置页「音色名称」旁边直接给一条外链，用户不用自己去翻文档找音色 ID。
 */
export const MIMO_VOICE_DOCS = 'https://mimo.mi.com/docs/zh-CN/api/audio/tts-post'
export const QWEN_VOICE_DOCS = 'https://platform.qianwenai.com/docs/developer-guides/speech/voice-list/qwen-audio-tts'
export const MINIMAX_VOICE_DOCS = 'https://platform.minimax.cn/docs/faq/system-voice-id'

/** 单个内置脚本的默认配置。 */
export const SCRIPTS = Object.freeze([
  {
    id: 'mimo-2.5tts',
    vendor: 'mimo',
    protocol: 'mimo-chat',
    label: 'MiMo 2.5 TTS',
    hint: '默认音色模式可用；mimo-v2.5 只有 4 个中文预置音色，从这 4 个里选一个（留空按官方默认 mimo_default 合成）。',
    modes: ['default', 'clone'],
    needsRefAudio: false,
    supportsInstruction: true,
    defaultEndpoint: 'https://api.xiaomimimo.com/v1/chat/completions',
    defaultModel: 'mimo-v2.5-tts',
    authType: 'api-key',
    voiceExample: '冰糖 / 茉莉 / 苏打 / 白桦',
    voiceDocs: MIMO_VOICE_DOCS,
    refFormats: ['wav', 'mp3'],
  },
  {
    id: 'mimo2.5tts-clone',
    vendor: 'mimo',
    protocol: 'mimo-chat',
    label: 'MiMo 2.5 TTS（克隆）',
    hint: '克隆语音模式专用；需要上传参考音频（仅 wav / mp3）。',
    modes: ['clone'],
    needsRefAudio: true,
    supportsInstruction: true,
    defaultEndpoint: 'https://api.xiaomimimo.com/v1/chat/completions',
    defaultModel: 'mimo-v2.5-tts-voiceclone',
    authType: 'api-key',
    voiceExample: '（克隆模式使用参考音频，此字段不生效）',
    refFormats: ['wav', 'mp3'],
  },
  {
    id: 'qwen-audio-3.1-tts',
    vendor: 'qwen',
    protocol: 'qwen-tts',
    label: 'Qwen-Audio 3.1 TTS',
    hint: '默认音色模式可用；音色 ID 取自官方音色列表（各语种各有一套）。',
    modes: ['default', 'clone'],
    needsRefAudio: false,
    supportsInstruction: true,
    defaultEndpoint: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer',
    defaultModel: 'qwen-audio-3.1-tts-flash',
    authType: 'bearer',
    voiceExample: 'longanhuan_v3.1',
    voiceDocs: QWEN_VOICE_DOCS,
    refFormats: ['wav', 'mp3'],
  },
  {
    id: 'qwen-audio-3.1-tts-next',
    vendor: 'qwen',
    protocol: 'qwen-clone',
    label: 'Qwen-Audio 3.1 TTS Next（克隆）',
    hint: '克隆语音模式专用；需要上传参考音频。该协议官方没有风格指令字段，语气（tone）会被忽略。',
    modes: ['clone'],
    needsRefAudio: true,
    supportsInstruction: false,
    defaultEndpoint: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer',
    defaultModel: 'qwen-audio-3.1-tts-next',
    authType: 'bearer',
    voiceExample: '（克隆模式使用参考音频，此字段不生效）',
    refFormats: ['wav', 'mp3', 'm4a', 'ogg', 'flac', 'aac'],
  },
  {
    id: 'minimax',
    vendor: 'minimax',
    protocol: 'minimax-tts',
    label: `MiniMax（${MINIMAX_DEFAULT_MODEL}）`,
    hint:
      '官方同步合成：一次请求直接返回音频，短句 1～3 秒。只用系统音色，不支持复刻/设计；语气走官方 emotion 枚举（日常/温柔/认真等细微风格会退化成中性）。',
    modes: ['default'],
    needsRefAudio: false,
    supportsInstruction: false,
    defaultEndpoint: MINIMAX_ENDPOINT,
    defaultModel: MINIMAX_DEFAULT_MODEL,
    authType: 'bearer',
    voiceExample: MINIMAX_DEFAULT_VOICE,
    voiceDocs: MINIMAX_VOICE_DOCS,
    refFormats: ['wav', 'mp3'],
  },
])

/** 参考音频限制。 */
export const REF_AUDIO_MAX_BYTES = 10 * 1024 * 1024
export const REF_AUDIO_FORMATS = Object.freeze(['wav', 'mp3', 'm4a', 'ogg', 'flac', 'aac'])

/** 脚本 id → 主凭据 ref（自定义厂商按 id 动态生成，不在表里）。 */
export const KEY_REFS = Object.freeze({
  'mimo-2.5tts': 'TTS_MIMO_2_5TTS_API_KEY',
  'mimo2.5tts-clone': 'TTS_MIMO2_5TTS_CLONE_API_KEY',
  'qwen-audio-3.1-tts': 'TTS_QWEN_AUDIO_3_1_TTS_API_KEY',
  'qwen-audio-3.1-tts-next': 'TTS_QWEN_AUDIO_3_1_TTS_NEXT_API_KEY',
  minimax: 'TTS_MINIMAX_API_KEY',
})

/** 脚本 → 可接受的凭据 ref 链（先专用、后通用）。 */
export const KEY_FALLBACK_REFS = Object.freeze({
  'mimo-2.5tts': ['MIMO_API_KEY'],
  'mimo2.5tts-clone': ['MIMO_API_KEY'],
  'qwen-audio-3.1-tts': ['QIANWEN_API_KEY', 'DASHSCOPE_API_KEY'],
  'qwen-audio-3.1-tts-next': ['QIANWEN_API_KEY', 'DASHSCOPE_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
})

/** 某家自定义厂商的凭据 ref（大写、只留字母数字下划线）。 */
export function vendorKeyRef(vendorId) {
  const safe = String(vendorId ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
  return `TTS_CUSTOM_${safe || 'V'}_API_KEY`
}

/** 厂商 id → 脚本 id。 */
export function vendorScriptId(vendorId) {
  return `${VENDOR_SCRIPT_PREFIX}${String(vendorId ?? '').trim()}`
}

/** 脚本 id 是否是自定义厂商。 */
export function isVendorScriptId(scriptId) {
  return String(scriptId ?? '').startsWith(VENDOR_SCRIPT_PREFIX)
}

/** 从脚本 id 里取出厂商 id。 */
export function vendorIdFromScript(scriptId) {
  return isVendorScriptId(scriptId) ? String(scriptId).slice(VENDOR_SCRIPT_PREFIX.length) : ''
}

/** 在语音配置里找某家厂商。 */
export function findVendor(voice, scriptId) {
  const id = vendorIdFromScript(scriptId)
  if (!id) return undefined
  return (voice?.vendors ?? []).find((vendor) => String(vendor?.id ?? '') === id)
}

/** 厂商 → 与内置脚本同形的脚本描述。 */
export function vendorScript(vendor) {
  const isScript = vendor?.kind === 'script'
  return {
    id: vendorScriptId(vendor?.id),
    vendor: 'custom',
    protocol: 'vendor',
    scriptKind: isScript ? 'script' : 'json',
    label: vendorLabel(vendor),
    hint: isScript
      ? '脚本适配器：插件把请求写进 stdin，脚本把音频写进 output；签名、轮询、SDK 都交给脚本。'
      : '自定义厂商：音色与 API-KEY 都可以留空，其余照官方文档粘进 JSON。',
    modes: ['default'],
    needsRefAudio: false,
    supportsInstruction: true,
    defaultEndpoint: '',
    defaultModel: '',
    authType: 'bearer',
    voiceExample: isScript ? '传给脚本的 voice 字段（可留空）' : '留空 = 用 JSON 里写死的音色',
    refFormats: REF_AUDIO_FORMATS,
  }
}

/** 某个脚本能不能用语气（内置 / 自定义 / MiniMax 的 emotion 各走各的通道）。 */
export function scriptSupportsTone(script) {
  if (!script) return false
  if (script.supportsInstruction !== false) return true
  return script.protocol === 'minimax-tts'
}

/** 某个脚本可接受的凭据 ref 列表（首个是写入目标）。 */
export function keyChain(scriptId) {
  if (isVendorScriptId(scriptId)) {
    const id = vendorIdFromScript(scriptId)
    const refs = [vendorKeyRef(id)]
    // 0.3.0 及以前只有一个自定义厂商槽，key 存在这个 ref 里：迁移过来的那家继续认。
    if (id === 'v_legacy') refs.push('TTS_CUSTOM_API_KEY')
    return refs
  }
  const refs = [KEY_REFS[scriptId], ...(KEY_FALLBACK_REFS[scriptId] ?? [])]
  return refs.filter(Boolean)
}

/** 某个模式下可选的内置脚本（自定义厂商由调用方按 voice.vendors 追加）。 */
export function scriptsForMode(mode) {
  const wanted = mode === 'clone' ? 'clone' : 'default'
  return SCRIPTS.filter((script) => script.modes.includes(wanted))
}

/** 查找内置脚本。 */
export function findScript(id) {
  return SCRIPTS.find((script) => script.id === id)
}

/** 语音配置是否真正可用（开关 + 合法脚本/厂商 + 模式）。 */
export function voiceReadiness(voice) {
  if (!voice?.enabled) return { ready: false, reason: '语音总开关未开启' }
  if (isVendorScriptId(voice.script)) {
    const vendor = findVendor(voice, voice.script)
    if (!vendor) return { ready: false, reason: '这家自定义厂商已被删除，请在设置页重新选择' }
    if (vendor.kind === 'script') {
      const check = validateScriptVendor(vendor)
      if (!check.ok) return { ready: false, reason: check.error }
    }
    if (voice.mode === 'clone') return { ready: false, reason: '自定义厂商只支持默认音色模式' }
    return { ready: true, script: vendorScript(vendor), vendor }
  }
  const script = findScript(voice.script)
  if (!script) return { ready: false, reason: `未知的语音脚本：${voice.script}` }
  if (!script.modes.includes(voice.mode === 'clone' ? 'clone' : 'default')) {
    return { ready: false, reason: `${script.label} 不支持当前模式` }
  }
  return { ready: true, script }
}

/** 从文件名/内容类型猜扩展名。 */
export function guessAudioExt(mime, fallback = 'mp3') {
  const value = String(mime ?? '').toLowerCase()
  if (value.includes('wav')) return 'wav'
  if (value.includes('mpeg') || value.includes('mp3')) return 'mp3'
  if (value.includes('ogg')) return 'ogg'
  if (value.includes('mp4') || value.includes('m4a') || value.includes('aac')) return 'm4a'
  if (value.includes('flac')) return 'flac'
  return fallback
}

/** base64 → Buffer（宽松：允许 data URL 前缀）。 */
export function decodeBase64(input) {
  const raw = String(input ?? '')
  const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1
  const payload = comma >= 0 ? raw.slice(comma + 1) : raw
  return Buffer.from(payload, 'base64')
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

async function readResponseAudio(response) {
  const mime = response.headers?.get?.('content-type') ?? ''
  if (mime.includes('application/json') || mime.includes('text/')) {
    const payload = await response.json().catch(() => undefined)
    return { payload, mime }
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  return { buffer, mime }
}

async function fetchBinary(fetchImpl, url, init) {
  const response = await fetchImpl(url, init)
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`语音服务返回 ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`)
  }
  return response
}

/** 响应里声明的音频格式（只接受短字母串，避免被当成路径片段）。 */
function responseExt(response) {
  const format = String(response?.format ?? '').trim().toLowerCase()
  if (/^[a-z0-9]{2,5}$/.test(format)) return format
  return guessAudioExt(response?.mime, 'mp3')
}

/**
 * 创建 TTS 引擎。
 * @param {object} options
 * @param {Function} [options.fetch] fetch 实现（测试可注入）
 * @param {(id: string) => Promise<string|undefined>} [options.getApiKey]
 * @param {{run: Function}} [options.runScript] 脚本运行器（测试可注入；默认起本机子进程）
 * @param {Function} [options.logger]
 */
export function createTtsEngine({
  fetch: fetchImpl = globalThis.fetch,
  getApiKey = async () => undefined,
  runScript = undefined,
  logger = undefined,
} = {}) {
  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  // 脚本厂商只在用户明确选择时才走到这里；内置脚本与 JSON 模板都不起子进程。
  const scriptRunner = runScript ?? createScriptRunner({ fetch: fetchImpl, logger })

  const resolveEndpoint = (script, voice) => {
    const override = voice?.endpointOverrides?.[script.id]
    if (override) return override
    return script.defaultEndpoint
  }

  const resolveModel = (script, voice) => {
    return String(voice?.endpointOverrides?.[`${script.id}#model`] ?? '').trim() || script.defaultModel
  }

  /** 参考音频（base64 + 格式）。
   * 参考音频只代表「这个声音」，因此优先取共享槽 `shared`；
   * 旧版本按厂商分开存的条目仍然兼容（迁移时不必重新上传）。
   */
  const resolveRefAudio = (script, voice, audioRefs) => {
    const pool = audioRefs ?? {}
    const ref =
      pool.shared ??
      pool[script.vendor] ??
      Object.values(pool).find((entry) => entry?.data)
    if (!ref?.data) return undefined
    const ext = String(ref.name ?? '').split('.').pop()?.toLowerCase() ?? ''
    const allowed = script.refFormats ?? REF_AUDIO_FORMATS
    if (!allowed.includes(ext)) {
      throw new Error(`${script.label} 的参考音频只支持 ${allowed.join(' / ')}，当前是 .${ext || '?'}`)
    }
    return { base64: ref.data, format: ext || 'wav', name: ref.name }
  }

  /** 下载音频 URL。 */
  const downloadAudio = async (url, extraHeaders = {}) => {
    const response = await fetchBinary(fetchImpl, url, { method: 'GET', headers: { ...extraHeaders } })
    const buffer = Buffer.from(await response.arrayBuffer())
    const mime = response.headers?.get?.('content-type') ?? 'audio/mpeg'
    return { buffer, mime, ext: guessAudioExt(mime) }
  }

  /**
   * 把「拿到的字节」收口成真正的音频。
   *
   * 同步接口回的是裸音频，但自定义厂商可能回归档（有的异步接口/代理会回 tar、zip）；
   * 统一在 lib/archive.js 里解包，不要直接把压缩包落成 .mp3 —— 那会变成
   * 「文件有、播放器没声」的假象。
   */
  const finalizeAudio = (raw, mime, fallbackExt = 'mp3') => {
    const audio = extractAudio(raw)
    if (!audio) {
      throw new Error(
        `返回的内容不是可识别的音频（content-type=${mime || '未知'}，${describePayload(raw)}）。` +
          'zip / tar / gz 会自动解包；裸 PCM 等无文件头的格式暂不支持。',
      )
    }
    return { buffer: audio.buffer, mime: audio.mime || mime || 'audio/mpeg', ext: audio.ext || fallbackExt }
  }

  // ── MiniMax 同步 ──────────────────────────────────────────────────────────
  const checkMinimaxBaseResp = (payload) => {
    const code = Number(pickPath(payload, 'base_resp.status_code'))
    if (!Number.isFinite(code) || code === 0) return
    const message = pickPath(payload, 'base_resp.status_msg') ?? pickPath(payload, 'message') ?? ''
    throw new Error(`MiniMax 返回错误 ${code}${message ? `：${message}` : ''}`)
  }

  /** 同步接口的 `data.audio` 是十六进制（文档如此）；个别网关会回 base64，两种都认。 */
  const decodeMinimaxAudio = (value) => {
    const text = String(value ?? '').trim().replace(/\s+/g, '')
    if (!text) return undefined
    const candidates = []
    if (text.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(text)) {
      const hex = Buffer.from(text, 'hex')
      if (hex.length > 0) candidates.push(hex)
    }
    const base64 = decodeBase64(text)
    if (base64.length > 0) candidates.push(base64)
    // 用魔数挑：hex 解出来是 mp3 就用它，否则用 base64（两者都解不出音频时退回第一个非空结果）。
    return candidates.find((buffer) => sniffAudio(buffer)) ?? candidates[0]
  }

  const synthesizeMinimax = async ({ content, apiKey, endpoint, model, voiceName, toneId }) => {
    const emotion = toneEmotion(toneId, model)
    const voiceSetting = { voice_id: voiceName || MINIMAX_DEFAULT_VOICE, speed: 1, vol: 1, pitch: 0 }
    if (emotion) voiceSetting.emotion = emotion
    const body = {
      model,
      text: content,
      stream: false,
      language_boost: 'auto',
      voice_setting: voiceSetting,
      audio_setting: { audio_sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 },
    }
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }
    log('info', `TTS 请求：script=minimax endpoint=${endpoint} tone=${toneId ?? 'default'} emotion=${emotion ?? 'none'}`)

    const response = await fetchBinary(fetchImpl, endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      // 同步合成正常 1～3 秒；没有超时的话，服务端一挂，设置页就永远转圈。
      signal: AbortSignal.timeout(MINIMAX_REQUEST_TIMEOUT_MS),
    })
    const payload = await response.json().catch(() => undefined)
    if (!payload) throw new Error('MiniMax 返回的不是 JSON')
    checkMinimaxBaseResp(payload)
    const audio = decodeMinimaxAudio(pickPath(payload, 'data.audio'))
    if (!audio) {
      const message = pickPath(payload, 'data.message') ?? pickPath(payload, 'base_resp.status_msg') ?? ''
      throw new Error(`MiniMax 没有返回音频${message ? `：${message}` : ''}`)
    }
    // 同步接口回的是裸音频；仍然过一遍解包，万一以后改成归档返回也不会落错文件。
    return finalizeAudio(audio, 'audio/mpeg', 'mp3')
  }

  // ── 自定义厂商（JSON 模板 / 外部脚本）─────────────────────────────────────
  const synthesizeVendor = async ({ script, vendor, content, apiKey, toneId, instruction }) => {
    if (vendor?.kind === 'script') {
      const result = await scriptRunner.run({
        vendor,
        text: content,
        voiceName: vendor.voiceName,
        tone: instruction,
        apiKey,
        timeoutMs: vendor.script?.timeoutMs,
      })
      log(
        'info',
        `TTS 请求：script=${script.id} adapter=${vendor.script?.interpreter} source=${result.meta?.source ?? '?'}`,
      )
      return { buffer: result.buffer, mime: result.mime, ext: result.ext }
    }
    const compiled = compileVendorTemplate(vendor?.json)
    const values = {
      text: content,
      voice: String(vendor?.voiceName ?? '').trim(),
      apiKey: String(apiKey ?? ''),
      tone: instruction,
    }
    const renderedHeaders = renderTemplate(compiled.headers, values)
    const headers = renderedHeaders && typeof renderedHeaders === 'object' && !Array.isArray(renderedHeaders) ? { ...renderedHeaders } : {}
    const lower = new Set(Object.keys(headers).map((key) => key.toLowerCase()))
    const key = String(apiKey ?? '')
    // 没写 {{apiKey}} 时按主流约定自动加 Bearer；写了就完全按用户模板来。
    if (compiled.auth !== 'none' && key && !compiled.usesApiKey && !lower.has('authorization')) {
      headers.Authorization = `Bearer ${key}`
    }
    if (compiled.method !== 'GET' && !lower.has('content-type')) {
      headers['content-type'] = 'application/json'
    }

    let endpoint
    try {
      endpoint = String(renderTemplate(compiled.endpoint, values))
    } catch (error) {
      throw new Error(`模板渲染失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const body = renderTemplate(compiled.body, values)
    const init = { method: compiled.method, headers }
    let finalUrl = endpoint
    if (compiled.method === 'GET') {
      let url
      try {
        url = new URL(endpoint)
      } catch {
        throw new Error(`服务端点不是合法 URL：${endpoint}`)
      }
      for (const [name, value] of Object.entries(asObject(body))) {
        url.searchParams.set(name, typeof value === 'string' ? value : JSON.stringify(value))
      }
      finalUrl = url.toString()
    } else {
      init.body = JSON.stringify(body ?? {})
    }

    log('info', `TTS 请求：script=${script.id} endpoint=${finalUrl}`)
    const response = await fetchBinary(fetchImpl, finalUrl, init)
    const { buffer, payload, mime } = await readResponseAudio(response)
    if (buffer) return finalizeAudio(buffer, mime, responseExt(compiled.response))
    if (payload === undefined) throw new Error('自定义厂商返回的不是可解析的 JSON，也不是音频')
    const picked = extractAudioFromPayload(payload, compiled.response)
    if (!picked) {
      throw new Error(
        '响应里找不到音频：可以在 JSON 里补 "response": { "kind": "url", "path": "…" }；' +
          '如果这家厂商要求字段结构对不上，就把音色和 API-KEY 直接写死在 JSON 里再试。',
      )
    }
    if (picked.type === 'url') {
      // 同源的音频地址大概率还要同一套鉴权（自建服务常见）；跨域 CDN 一般是签名 URL，
      // 不带 key 过去，避免把厂商的 key 泄露给第三方存储。
      let sameOrigin = false
      try {
        sameOrigin = new URL(picked.value).origin === new URL(endpoint).origin
      } catch {}
      const downloadHeaders = {}
      for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === 'content-type') continue
        downloadHeaders[name] = value
      }
      const downloaded = await downloadAudio(picked.value, sameOrigin ? downloadHeaders : {})
      return finalizeAudio(downloaded.buffer, downloaded.mime, responseExt(compiled.response))
    }
    if (picked.type === 'hex') {
      const decoded = Buffer.from(picked.value, 'hex')
      if (decoded.length === 0) throw new Error('响应里的十六进制音频为空')
      return finalizeAudio(decoded, 'audio/mpeg', responseExt(compiled.response))
    }
    const audioMime = compiled.response.mime || 'audio/mpeg'
    return finalizeAudio(decodeBase64(picked.value), audioMime, responseExt(compiled.response))
  }

  /**
   * 合成语音。
   * @param {object} request
   * @param {string} request.text
   * @param {object} request.voice 生效中的语音配置
   * @param {object} [request.audioRefs] store.audioRefs
   * @param {string} [request.tone] 语气 id（见 lib/tones.js）；省略时用 voice.toneDefault
   * @returns {Promise<{buffer: Buffer, mime: string, ext: string}>}
   */
  const synthesize = async ({ text, voice, audioRefs, tone }) => {
    const readiness = voiceReadiness(voice)
    if (!readiness.ready) throw new Error(readiness.reason)
    const script = readiness.script
    const content = String(text ?? '').trim()
    if (!content) throw new Error('要合成的文本为空')

    const vendorMode = isVendorScriptId(script.id)
    const apiKey = await getApiKey(script.id)
    if (!vendorMode && !apiKey) {
      throw new Error(`缺少 ${script.label} 的 API-KEY，请先在设置页填写（可写入 ${keyChain(script.id)[0]}）`)
    }

    // 语气指令：脚本不支持的协议直接不发（宁可没有风格，也不要 400）。
    const toneId = String(tone ?? voice?.toneDefault ?? '').trim() || undefined
    const instruction = script.supportsInstruction === false ? '' : toneInstruction(toneId)

    if (vendorMode) {
      return await synthesizeVendor({
        script,
        vendor: readiness.vendor,
        content,
        apiKey,
        toneId,
        instruction,
      })
    }

    const endpoint = resolveEndpoint(script, voice)
    if (!endpoint) throw new Error(`${script.label} 没有配置服务端点`)
    const model = resolveModel(script, voice)
    const voiceName = String(voice?.voiceName ?? '').trim()

    if (script.protocol === 'minimax-tts') {
      return await synthesizeMinimax({ content, apiKey, endpoint, model, voiceName, toneId })
    }

    const cloneWanted = script.needsRefAudio || voice?.mode === 'clone'
    const refAudio = cloneWanted ? resolveRefAudio(script, voice, audioRefs) : undefined
    if (cloneWanted && !refAudio) throw new Error('克隆语音模式需要先上传参考音频')

    if (script.protocol === 'mimo-chat') {
      // MiMo：api-key 头；目标文本必须在 role=assistant；
      // 语气指令放 role=user（官方文档：user 消息只做风格指令，不会出现在合成语音里）；
      // 音频以 base64 内联返回。
      const messages = instruction
        ? [
            { role: 'user', content: instruction },
            { role: 'assistant', content },
          ]
        : [{ role: 'assistant', content }]
      const body = {
        model,
        messages,
        audio: {
          format: 'mp3',
          voice: refAudio ? `data:audio/${refAudio.format};base64,${refAudio.base64}` : voiceName || 'mimo_default',
        },
      }
      const headers = { 'content-type': 'application/json', 'api-key': String(apiKey) }
      log('info', `TTS 请求：script=${script.id} endpoint=${endpoint} tone=${toneId ?? 'default'}`)
      const response = await fetchBinary(fetchImpl, endpoint, { method: 'POST', headers, body: JSON.stringify(body) })
      const { buffer, payload, mime } = await readResponseAudio(response)
      if (buffer) return { buffer, mime: mime || 'audio/mpeg', ext: guessAudioExt(mime) }
      const data = pickPath(payload, 'choices.0.message.audio.data')
      if (typeof data !== 'string' || !data) {
        const message = pickPath(payload, 'error.message') ?? pickPath(payload, 'message')
        throw new Error(`响应里找不到音频数据（choices[0].message.audio.data）${message ? `：${message}` : ''}`)
      }
      return { buffer: decodeBase64(data), mime: 'audio/mpeg', ext: 'mp3' }
    }

    // Qwen（默认音色 / 克隆）
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }
    let body
    if (script.protocol === 'qwen-clone') {
      body = {
        model,
        input: {
          text_prompt: content,
          references: [{ audio_data: `data:audio/${refAudio.format};base64,${refAudio.base64}` }],
          format: 'wav',
        },
      }
    } else {
      body = {
        model,
        input: {
          text: content,
          voice: voiceName || 'longanhuan_v3.1',
          format: 'wav',
          sample_rate: 24000,
        },
      }
      // Qwen-Audio-3.1-TTS 官方字段：input.instruction 用自然语言控制情感/语气/语速。
      if (instruction) body.input.instruction = instruction
    }
    log('info', `TTS 请求：script=${script.id} endpoint=${endpoint} tone=${toneId ?? 'default'}`)
    const response = await fetchBinary(fetchImpl, endpoint, { method: 'POST', headers, body: JSON.stringify(body) })
    const { buffer, payload, mime } = await readResponseAudio(response)
    if (buffer) return { buffer, mime: mime || 'audio/wav', ext: guessAudioExt(mime, 'wav') }
    // 非流式返回 url；流式模式下会是 base64 片段。
    const url = pickPath(payload, 'output.audio.url')
    const inline = pickPath(payload, 'output.audio.data')
    if (typeof inline === 'string' && inline) {
      return { buffer: decodeBase64(inline), mime: 'audio/wav', ext: 'wav' }
    }
    if (typeof url !== 'string' || !url) {
      const message = pickPath(payload, 'message') ?? pickPath(payload, 'code')
      throw new Error(`响应里找不到音频地址（output.audio.url）${message ? `：${message}` : ''}`)
    }
    return await downloadAudio(url)
  }

  /** 合成并落盘，返回本地路径。 */
  const synthesizeToFile = async ({ text, voice, audioRefs, tone, dir, now = Date.now }) => {
    const result = await synthesize({ text, voice, audioRefs, tone })
    const audioDir = path.join(dir, 'audio')
    fs.mkdirSync(audioDir, { recursive: true })
    const file = path.join(audioDir, `${makeId('voice', Math.random, now)}.${result.ext}`)
    fs.writeFileSync(file, result.buffer)
    return { file, mime: result.mime, bytes: result.buffer.length }
  }

  return { synthesize, synthesizeToFile, resolveEndpoint, resolveModel }
}

/** 参考音频校验。 */
export function validateRefAudio({ name, data, bytes }) {
  const ext = String(name ?? '').split('.').pop()?.toLowerCase() ?? ''
  if (!REF_AUDIO_FORMATS.includes(ext)) {
    return { ok: false, error: `不支持的格式 .${ext || '?'}，请使用 ${REF_AUDIO_FORMATS.join(' / ')}` }
  }
  const size = Number(bytes) || (typeof data === 'string' ? Math.floor((data.length * 3) / 4) : 0)
  if (!size) return { ok: false, error: '参考音频为空' }
  if (size > REF_AUDIO_MAX_BYTES) {
    return { ok: false, error: `参考音频超过 ${Math.round(REF_AUDIO_MAX_BYTES / 1024 / 1024)}MB 上限` }
  }
  return { ok: true, ext, bytes: size }
}
