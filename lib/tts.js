/**
 * 语音合成：内置 4 个厂商脚本 + 自定义厂商。
 *
 * 每个脚本声明一个 `protocol`，引擎按 protocol 组装请求体、鉴权头并解析响应。
 * 这些协议按各厂商 2026-11 的官方文档实测：
 *   - mimo-chat   MiMo V2.5 TTS：`/v1/chat/completions` + `api-key` 头，
 *                 目标文本放 `role: assistant`，音频在 `choices[0].message.audio.data`；
 *                 语气指令放 `role: user`（文档保证不会被念出来）
 *   - qwen-tts    Qwen-Audio-3.1-TTS-Flash：`SpeechSynthesizer` + Bearer，
 *                 语气指令走 `input.instruction`，音频在 `output.audio.url`
 *   - qwen-clone  Qwen-Audio-3.1-TTS-Next：同端点，参考音频走 `input.references[]`；
 *                 该协议官方没有任何风格指令字段，因此忽略 tone
 *   - custom      自定义厂商：字段映射 + 响应解析全部由设置页决定
 *
 * 语气（tone）见 lib/tones.js：一份中文自然语言指令，按协议塞到不同位置。
 * 厂商改版时不需要改代码：端点与模型都能在设置页覆盖（endpointOverrides）。
 * API-KEY 只从宿主凭据中心读，绝不进配置文件、不回显、不落日志。
 */
import fs from 'node:fs'
import path from 'node:path'

import { toneInstruction } from './tones.js'
import { makeId } from './util.js'

/** 单个脚本的默认配置。 */
export const SCRIPTS = Object.freeze([
  {
    id: 'mimo-2.5tts',
    vendor: 'mimo',
    protocol: 'mimo-chat',
    label: 'MiMo 2.5 TTS',
    hint: '默认音色模式可用；音色名称请参考对应厂商官方文档填写。',
    modes: ['default', 'clone'],
    needsRefAudio: false,
    supportsInstruction: true,
    defaultEndpoint: 'https://api.xiaomimimo.com/v1/chat/completions',
    defaultModel: 'mimo-v2.5-tts',
    authType: 'api-key',
    voiceExample: 'mimo_default / 冰糖 / 茉莉 / 苏打 / 白桦',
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
    hint: '默认音色模式可用；音色名称请参考对应厂商官方文档填写。',
    modes: ['default', 'clone'],
    needsRefAudio: false,
    supportsInstruction: true,
    defaultEndpoint: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer',
    defaultModel: 'qwen-audio-3.1-tts-flash',
    authType: 'bearer',
    voiceExample: 'longanhuan_v3.1（另有各语种音色，见官方音色列表）',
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
    id: 'custom',
    vendor: 'custom',
    protocol: 'custom',
    label: '自定义厂商',
    hint: '自定义请求映射与响应解析，端点可以是本机服务（如 http://127.0.0.1:8000/tts）。',
    modes: ['default', 'clone'],
    needsRefAudio: false,
    supportsInstruction: true,
    defaultEndpoint: '',
    defaultModel: '',
    authType: 'bearer',
    voiceExample: '按你的服务字段填写',
    refFormats: ['wav', 'mp3', 'm4a', 'ogg', 'flac', 'aac'],
  },
])

/** 参考音频限制。 */
export const REF_AUDIO_MAX_BYTES = 10 * 1024 * 1024
export const REF_AUDIO_FORMATS = Object.freeze(['wav', 'mp3', 'm4a', 'ogg', 'flac', 'aac'])

/** 脚本 id → 主凭据 ref。 */
export const KEY_REFS = Object.freeze({
  'mimo-2.5tts': 'TTS_MIMO_2_5TTS_API_KEY',
  'mimo2.5tts-clone': 'TTS_MIMO2_5TTS_CLONE_API_KEY',
  'qwen-audio-3.1-tts': 'TTS_QWEN_AUDIO_3_1_TTS_API_KEY',
  'qwen-audio-3.1-tts-next': 'TTS_QWEN_AUDIO_3_1_TTS_NEXT_API_KEY',
  custom: 'TTS_CUSTOM_API_KEY',
})

/**
 * 脚本 → 可接受的凭据 ref 链（先专用、后通用）。
 * 这样已经配置过 MIMO_API_KEY / QIANWEN_API_KEY 的人不用再抄一遍。
 */
export const KEY_FALLBACK_REFS = Object.freeze({
  'mimo-2.5tts': ['MIMO_API_KEY'],
  'mimo2.5tts-clone': ['MIMO_API_KEY'],
  'qwen-audio-3.1-tts': ['QIANWEN_API_KEY', 'DASHSCOPE_API_KEY'],
  'qwen-audio-3.1-tts-next': ['QIANWEN_API_KEY', 'DASHSCOPE_API_KEY'],
  custom: [],
})

/** 某个脚本可接受的凭据 ref 列表（首个是写入目标）。 */
export function keyChain(scriptId) {
  const refs = [KEY_REFS[scriptId], ...(KEY_FALLBACK_REFS[scriptId] ?? [])]
  return refs.filter(Boolean)
}

/** 某个模式下可选的脚本。 */
export function scriptsForMode(mode) {
  const wanted = mode === 'clone' ? 'clone' : 'default'
  return SCRIPTS.filter((script) => script.modes.includes(wanted))
}

/** 查找脚本。 */
export function findScript(id) {
  return SCRIPTS.find((script) => script.id === id)
}

/** 语音配置是否真正可用（开关 + 合法脚本）。 */
export function voiceReadiness(voice) {
  if (!voice?.enabled) return { ready: false, reason: '语音总开关未开启' }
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

/** 按点路径取值：'data.audio_url' / 'output.audio.url' / 'choices.0.message.audio.data'。 */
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

function buildAuthHeaders(authType, authHeaderName, apiKey) {
  const headers = {}
  if (authType === 'none') return headers
  if (!apiKey) return headers
  if (authType === 'header') {
    headers[authHeaderName || 'Authorization'] = apiKey
    return headers
  }
  headers.Authorization = `Bearer ${apiKey}`
  return headers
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

/**
 * 创建 TTS 引擎。
 * @param {object} options
 * @param {Function} [options.fetch] fetch 实现（测试可注入）
 * @param {(id: string) => Promise<string|undefined>} [options.getApiKey]
 */
export function createTtsEngine({ fetch: fetchImpl = globalThis.fetch, getApiKey = async () => undefined, logger = undefined } = {}) {
  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  const resolveEndpoint = (script, voice) => {
    const override = voice?.endpointOverrides?.[script.id]
    if (override) return override
    if (script.protocol === 'custom') return String(voice?.custom?.endpoint ?? '').trim() || script.defaultEndpoint
    return script.defaultEndpoint
  }

  const resolveModel = (script, voice) => {
    if (script.protocol === 'custom') return String(voice?.custom?.model ?? '').trim() || script.defaultModel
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
      pool.custom ??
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
  const downloadAudio = async (url) => {
    const response = await fetchBinary(fetchImpl, url, { method: 'GET', headers: {} })
    const buffer = Buffer.from(await response.arrayBuffer())
    const mime = response.headers?.get?.('content-type') ?? 'audio/mpeg'
    return { buffer, mime, ext: guessAudioExt(mime) }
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
    const apiKey = await getApiKey(script.id)
    const optionalKey = script.protocol === 'custom' && voice?.custom?.authType === 'none'
    if (!optionalKey && !apiKey) {
      throw new Error(`缺少 ${script.label} 的 API-KEY，请先在设置页填写（可写入 ${KEY_REFS[script.id]}）`)
    }
    const endpoint = resolveEndpoint(script, voice)
    if (!endpoint) throw new Error(`${script.label} 没有配置服务端点`)
    const model = resolveModel(script, voice)
    const voiceName = String(voice?.voiceName ?? '').trim()
    // 语气指令：脚本不支持的协议直接不发（宁可没有风格，也不要 400）。
    const toneId = String(tone ?? voice?.toneDefault ?? '').trim() || undefined
    const instruction = script.supportsInstruction === false ? '' : toneInstruction(toneId)

    // ── 自定义厂商 ────────────────────────────────────────────────────────────
    if (script.protocol === 'custom') {
      const cloneWanted = voice?.mode === 'clone' || script.needsRefAudio
      const refAudio = cloneWanted ? resolveRefAudio(script, voice, audioRefs) : undefined
      if (cloneWanted && !refAudio) throw new Error('克隆语音模式需要先上传参考音频')
      const custom = voice?.custom ?? {}
      const mapping = custom.request ?? {}
      const headers = {
        'content-type': 'application/json',
        ...buildAuthHeaders(custom.authType ?? 'bearer', custom.authHeaderName, apiKey),
      }
      const body = { ...(mapping.extra ?? {}) }
      body[mapping.textField || 'text'] = content
      if (model) body.model = model
      if (voiceName) body[mapping.voiceField || 'voice'] = voiceName
      if (instruction && mapping.instructionField) body[mapping.instructionField] = instruction
      if (refAudio) {
        body[mapping.refAudioField || 'ref_audio'] = refAudio.base64
        body[mapping.refFormatField || 'ref_format'] = refAudio.format
      }
      log('info', `TTS 请求：script=${script.id} endpoint=${endpoint}`)
      const response = await fetchBinary(fetchImpl, endpoint, { method: 'POST', headers, body: JSON.stringify(body) })
      const { buffer, payload, mime } = await readResponseAudio(response)
      if (buffer) return { buffer, mime: mime || 'audio/mpeg', ext: guessAudioExt(mime) }
      const kind = custom.response?.kind ?? 'url'
      const responsePath = custom.response?.path || 'data.audio_url'
      if (kind === 'base64') {
        const value = pickPath(payload, responsePath)
        if (typeof value !== 'string' || !value) throw new Error('响应里找不到 base64 音频字段')
        return { buffer: decodeBase64(value), mime: 'audio/mpeg', ext: 'mp3' }
      }
      const url = pickPath(payload, responsePath)
      if (typeof url !== 'string' || !url) {
        const fallback = pickPath(payload, 'audio_url') ?? pickPath(payload, 'url')
        if (typeof fallback !== 'string' || !fallback) throw new Error('响应里找不到音频地址')
        return await downloadAudio(fallback)
      }
      return await downloadAudio(url)
    }

    // ── 内置厂商 ──────────────────────────────────────────────────────────────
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
      return { buffer: decodeBuffer(data), mime: 'audio/mpeg', ext: 'mp3' }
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
      return { buffer: decodeBuffer(inline), mime: 'audio/wav', ext: 'wav' }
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

/** base64（可能带 data URL 前缀）→ Buffer。 */
function decodeBuffer(input) {
  return decodeBase64(input)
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