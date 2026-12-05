import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createTtsEngine,
  findScript,
  findVendor,
  isVendorScriptId,
  KEY_REFS,
  keyChain,
  MINIMAX_DEFAULT_VOICE,
  MINIMAX_ENDPOINT,
  scriptsForMode,
  validateRefAudio,
  vendorKeyRef,
  vendorScriptId,
  voiceReadiness,
} from '../lib/tts.js'
import { DEFAULT_TONE_ID, findTone, isToneId, TONES, toneEmotion, toneIds, toneInstruction } from '../lib/tones.js'
import { buildTar, mp3Bytes } from './support/archives.mjs'

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}

function audioResponse(bytes = [1, 2, 3]) {
  return new Response(mp3Bytes(bytes), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
}

const baseVoice = (overrides = {}) => ({
  enabled: true,
  mode: 'default',
  script: 'mimo-2.5tts',
  voiceName: 'zh_female_test',
  endpointOverrides: {},
  vendors: [],
  ...overrides,
})

/** 一家测试用自定义厂商（端点指向本机假服务）。 */
const testVendor = (overrides = {}) => ({
  id: 'v1',
  voiceName: '',
  json: JSON.stringify({
    name: 'my-tts',
    endpoint: 'http://127.0.0.1:8000/tts',
    body: { input_text: '{{text}}', voice: '{{voice}}', speed: 1 },
    response: { kind: 'base64', path: 'result.audio_b64' },
  }),
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
})

/** 带一家自定义厂商的语音配置。 */
const vendorVoice = (vendor = testVendor(), overrides = {}) =>
  baseVoice({ script: vendorScriptId(vendor.id), vendors: [vendor], ...overrides })

test('模式过滤：默认音色不含克隆脚本，克隆模式只有内置克隆脚本', () => {
  const defaults = scriptsForMode('default').map((script) => script.id)
  assert.ok(defaults.includes('mimo-2.5tts'))
  assert.ok(defaults.includes('qwen-audio-3.1-tts'))
  assert.ok(defaults.includes('minimax'), 'MiniMax 脚本应在默认音色里')
  assert.equal(defaults.includes('mimo2.5tts-clone'), false)
  assert.equal(defaults.includes('qwen-audio-3.1-tts-next'), false)

  const clone = scriptsForMode('clone').map((script) => script.id)
  assert.deepEqual(clone.sort(), ['mimo-2.5tts', 'mimo2.5tts-clone', 'qwen-audio-3.1-tts', 'qwen-audio-3.1-tts-next'].sort())
  assert.equal(clone.includes('minimax'), false, 'MiniMax 只用系统音色，不做复刻')
})

test('默认音色脚本都带官方音色文档外链与音色示例（设置页直接挂外链）', () => {
  for (const script of scriptsForMode('default')) {
    assert.match(String(script.voiceDocs), /^https:\/\//, `${script.id} 应有官方音色文档地址`)
    assert.ok(script.voiceExample, `${script.id} 应有音色示例`)
  }
  // MiMo 的 v2.5 预置音色：只用这 4 个中文音色。
  const mimo = scriptsForMode('default').find((script) => script.id === 'mimo-2.5tts')
  for (const voice of ['冰糖', '茉莉', '苏打', '白桦']) {
    assert.ok(mimo.voiceExample.includes(voice), `MiMo 音色示例应包含 ${voice}`)
  }
  assert.equal(mimo.voiceExample.includes('mimo_default'), false, 'mimo_default 是留空兜底，不要列进示例')
})

test('就绪判定：总开关、未知脚本、模式不匹配', () => {
  assert.equal(voiceReadiness({ enabled: false }).ready, false)
  assert.equal(voiceReadiness({ enabled: true, mode: 'default', script: 'nope' }).reason.includes('未知'), true)
  const mismatch = voiceReadiness({ enabled: true, mode: 'default', script: 'mimo2.5tts-clone' })
  assert.equal(mismatch.ready, false)
  assert.ok(mismatch.reason.includes('不支持'))
})

test('缺 API-KEY 时报错清晰', async () => {
  const engine = createTtsEngine({ fetch: async () => audioResponse(), getApiKey: async () => undefined })
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: baseVoice() }), /API-KEY/)
})

test('内置脚本用官方端点与官方模型名（回归：不能是凭空的 api.mimo.ai）', () => {
  const mimo = findScript('mimo-2.5tts')
  assert.equal(mimo.defaultEndpoint, 'https://api.xiaomimimo.com/v1/chat/completions')
  assert.equal(mimo.defaultModel, 'mimo-v2.5-tts')
  assert.equal(mimo.protocol, 'mimo-chat')
  assert.equal(mimo.authType, 'api-key')

  const mimoClone = findScript('mimo2.5tts-clone')
  assert.equal(mimoClone.defaultModel, 'mimo-v2.5-tts-voiceclone')

  const qwen = findScript('qwen-audio-3.1-tts')
  assert.ok(qwen.defaultEndpoint.includes('/api/v1/services/audio/tts/SpeechSynthesizer'))
  assert.equal(qwen.defaultModel, 'qwen-audio-3.1-tts-flash')
  assert.equal(qwen.protocol, 'qwen-tts')

  const qwenClone = findScript('qwen-audio-3.1-tts-next')
  assert.equal(qwenClone.defaultModel, 'qwen-audio-3.1-tts-next')
  assert.equal(qwenClone.protocol, 'qwen-clone')

  // 脚本名只放「厂商 + 默认模型」：（异步）这类协议细节不进下拉框。
  const minimax = findScript('minimax')
  assert.equal(minimax.protocol, 'minimax-tts')
  assert.equal(minimax.defaultEndpoint, MINIMAX_ENDPOINT)
  assert.equal(minimax.defaultModel, 'speech-2.8-hd')
  assert.equal(minimax.label, 'MiniMax（speech-2.8-hd）')
  assert.equal(minimax.label.includes('异步'), false)

  for (const script of [mimo, mimoClone, qwen, qwenClone, minimax]) {
    assert.equal(script.defaultEndpoint.includes('api.mimo.ai'), false)
  }
})

test('mimo：api-key 头、assistant 消息、audio 字段，从 message.audio.data 取 base64', async () => {
  let request
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) }
      return jsonResponse({ choices: [{ message: { audio: { data: Buffer.from([9, 8, 7]).toString('base64') } } }] })
    },
    getApiKey: async () => 'sk-mimo',
  })
  const result = await engine.synthesize({ text: '你好', voice: baseVoice() })
  assert.deepEqual([...result.buffer], [9, 8, 7])
  assert.equal(result.ext, 'mp3')
  assert.equal(request.url, 'https://api.xiaomimimo.com/v1/chat/completions')
  assert.equal(request.init.headers['api-key'], 'sk-mimo')
  assert.equal(request.init.headers.Authorization, undefined)
  // 默认语气（未配置 toneDefault）也必须带上防播报腔的指令
  assert.equal(request.body.messages.length, 2)
  assert.equal(request.body.messages[0].role, 'user')
  assert.match(request.body.messages[0].content, /播音腔/)
  assert.deepEqual(request.body.messages[1], { role: 'assistant', content: '你好' })
  assert.equal(request.body.model, 'mimo-v2.5-tts')
  assert.equal(request.body.audio.voice, 'zh_female_test')
  assert.equal(request.body.audio.format, 'mp3')
})

test('mimo：tone=none 不发送指令消息，只留 assistant 正文', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      body = JSON.parse(init.body)
      return jsonResponse({ choices: [{ message: { audio: { data: 'AAAA' } } }] })
    },
    getApiKey: async () => 'k',
  })
  await engine.synthesize({ text: '你好', voice: baseVoice({ toneDefault: 'none' }) })
  assert.deepEqual(body.messages, [{ role: 'assistant', content: '你好' }])
})

test('mimo：指定语气把对应指令放进 user 消息，正文仍只在 assistant', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      body = JSON.parse(init.body)
      return jsonResponse({ choices: [{ message: { audio: { data: 'AAAA' } } }] })
    },
    getApiKey: async () => 'k',
  })
  await engine.synthesize({ text: '晚安', voice: baseVoice(), tone: 'whisper' })
  assert.equal(body.messages.length, 2)
  assert.equal(body.messages[0].role, 'user')
  assert.equal(body.messages[0].content, findTone('whisper').instruction)
  assert.equal(body.messages[0].content.includes('晚安'), false, '指令里不能夹带正文')
  assert.deepEqual(body.messages[1], { role: 'assistant', content: '晚安' })
})

test('mimo：未知语气回落到默认语气，而不是静默丢弃', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      body = JSON.parse(init.body)
      return jsonResponse({ choices: [{ message: { audio: { data: 'AAAA' } } }] })
    },
    getApiKey: async () => 'k',
  })
  await engine.synthesize({ text: '你好', voice: baseVoice(), tone: 'nope' })
  assert.equal(body.messages[0].content, toneInstruction(DEFAULT_TONE_ID))
})

test('mimo：音色名留空回落到 mimo_default', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      body = JSON.parse(init.body)
      return jsonResponse({ choices: [{ message: { audio: { data: 'AAAA' } } }] })
    },
    getApiKey: async () => 'k',
  })
  await engine.synthesize({ text: '你好', voice: baseVoice({ voiceName: '' }) })
  assert.equal(body.audio.voice, 'mimo_default')
})

test('mimo：响应缺少音频字段时报错并带上服务端原因', async () => {
  const engine = createTtsEngine({
    fetch: async () => jsonResponse({ error: { message: 'invalid voice' } }),
    getApiKey: async () => 'k',
  })
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: baseVoice() }), /invalid voice/)
})

test('qwen 默认音色：input.text + input.voice，Bearer 鉴权，从 output.audio.url 下载', async () => {
  const calls = []
  let body
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      calls.push(url)
      if (calls.length === 1) {
        body = JSON.parse(init.body)
        assert.equal(init.headers.authorization, 'Bearer sk-qwen')
        return jsonResponse({ output: { audio: { url: 'https://cdn.example/a.wav' } } })
      }
      return new Response(Buffer.from([4, 5]), { status: 200, headers: { 'content-type': 'audio/wav' } })
    },
    getApiKey: async () => 'sk-qwen',
  })
  const result = await engine.synthesize({ text: '你好', voice: baseVoice({ script: 'qwen-audio-3.1-tts', voiceName: 'longanhuan_v3.1' }) })
  assert.equal(result.ext, 'wav')
  assert.deepEqual([...result.buffer], [4, 5])
  assert.equal(calls.length, 2)
  assert.equal(body.model, 'qwen-audio-3.1-tts-flash')
  assert.deepEqual(body.input.text, '你好')
  assert.equal(body.input.voice, 'longanhuan_v3.1')
  assert.equal(body.input.format, 'wav')
  // 默认语气走官方 input.instruction 字段
  assert.equal(body.input.instruction, toneInstruction(DEFAULT_TONE_ID))
})

test('qwen：tone 覆盖默认语气；tone=none 时不带 instruction 字段', async () => {
  const bodies = []
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      if (String(url).startsWith('https://cdn')) {
        return new Response(Buffer.from([1]), { status: 200, headers: { 'content-type': 'audio/wav' } })
      }
      bodies.push(JSON.parse(init.body))
      return jsonResponse({ output: { audio: { url: 'https://cdn.example/a.wav' } } })
    },
    getApiKey: async () => 'sk-qwen',
  })
  const voice = baseVoice({ script: 'qwen-audio-3.1-tts', voiceName: 'longanhuan_v3.1' })
  await engine.synthesize({ text: '你好', voice, tone: 'coquettish' })
  await engine.synthesize({ text: '你好', voice, tone: 'none' })
  assert.equal(bodies[0].input.instruction, toneInstruction('coquettish'))
  assert.equal('instruction' in bodies[1].input, false)
})

test('qwen 克隆：参考音频进 input.references[0].audio_data', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      if (String(url).startsWith('https://cdn')) {
        return new Response(Buffer.from([1]), { status: 200, headers: { 'content-type': 'audio/wav' } })
      }
      body = JSON.parse(init.body)
      return jsonResponse({ output: { audio: { url: 'https://cdn.example/c.wav' } } })
    },
    getApiKey: async () => 'sk-qwen',
  })
  const result = await engine.synthesize({
    text: '你好',
    voice: baseVoice({ mode: 'clone', script: 'qwen-audio-3.1-tts-next' }),
    audioRefs: { qwen: { name: 'ref.wav', data: 'BBBB', bytes: 3 } },
  })
  assert.equal(result.ext, 'wav')
  assert.equal(body.model, 'qwen-audio-3.1-tts-next')
  assert.equal(body.input.text_prompt, '你好')
  assert.deepEqual(body.input.references, [{ audio_data: 'data:audio/wav;base64,BBBB' }])
  // 该协议官方没有风格指令字段：即使传了 tone 也不能乱塞字段，否则可能 400
  assert.equal('instruction' in body.input, false)
})

test('克隆模式：缺少参考音频直接报错', async () => {
  const engine = createTtsEngine({ fetch: async () => audioResponse(), getApiKey: async () => 'k' })
  await assert.rejects(
    () => engine.synthesize({ text: '你好', voice: baseVoice({ mode: 'clone', script: 'mimo2.5tts-clone' }), audioRefs: {} }),
    /参考音频/,
  )
})

test('克隆模式：mimo 参考音频必须以 data URL 进 audio.voice', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      body = JSON.parse(init.body)
      return jsonResponse({ choices: [{ message: { audio: { data: 'AAAA' } } }] })
    },
    getApiKey: async () => 'k',
  })
  await engine.synthesize({
    text: '你好',
    voice: baseVoice({ mode: 'clone', script: 'mimo2.5tts-clone' }),
    audioRefs: { mimo: { name: 'ref.wav', data: 'BBBB', bytes: 3 } },
  })
  assert.equal(body.model, 'mimo-v2.5-tts-voiceclone')
  assert.equal(body.audio.voice, 'data:audio/wav;base64,BBBB')
})

test('克隆模式：mimo 不接受 flac 参考音频，报错说明可用格式', async () => {
  const engine = createTtsEngine({ fetch: async () => audioResponse(), getApiKey: async () => 'k' })
  await assert.rejects(
    () =>
      engine.synthesize({
        text: '你好',
        voice: baseVoice({ mode: 'clone', script: 'mimo2.5tts-clone' }),
        audioRefs: { mimo: { name: 'ref.flac', data: 'BBBB', bytes: 3 } },
      }),
    /wav \/ mp3/,
  )
})

// ── MiniMax 同步 ────────────────────────────────────────────────────────────

/** 假的 MiniMax 同步接口：一次 POST 返回 { data.audio(hex), base_resp }。 */
function minimaxFetch({ payload, onRequest } = {}) {
  const calls = []
  const body =
    payload ?? { data: { audio: mp3Bytes([9, 9]).toString('hex') }, base_resp: { status_code: 0, status_msg: 'success' } }
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    onRequest?.(String(url), init)
    return jsonResponse(body)
  }
  return { fetchImpl, calls }
}

test('minimax：同步请求直接拿 data.audio（十六进制），一次请求出音频', async () => {
  let request
  const { fetchImpl, calls } = minimaxFetch({
    onRequest: (url, init) => {
      request = { url, init, body: JSON.parse(init.body) }
    },
  })
  const engine = createTtsEngine({ fetch: fetchImpl, getApiKey: async () => 'mm-key' })
  const result = await engine.synthesize({ text: '你好呀', voice: baseVoice({ script: 'minimax', voiceName: '' }) })

  assert.deepEqual(result.buffer, mp3Bytes([9, 9]))
  assert.equal(result.ext, 'mp3')
  assert.equal(result.mime, 'audio/mpeg')
  assert.equal(calls.length, 1, '同步接口只发一次请求（不再轮询）')
  assert.equal(request.url, MINIMAX_ENDPOINT)
  assert.equal(request.init.headers.authorization, 'Bearer mm-key')
  assert.equal(request.body.model, 'speech-2.8-hd')
  assert.equal(request.body.text, '你好呀')
  assert.equal(request.body.stream, false)
  assert.equal(request.body.language_boost, 'auto')
  assert.equal(request.body.voice_setting.voice_id, MINIMAX_DEFAULT_VOICE, '音色留空时用官方默认系统音色')
  assert.equal(request.body.audio_setting.format, 'mp3')
  assert.equal(request.body.audio_setting.channel, 1)
})

test('minimax：data.audio 是 base64 时也认', async () => {
  const mp3 = mp3Bytes([5, 5])
  const { fetchImpl } = minimaxFetch({
    payload: { data: { audio: mp3.toString('base64') }, base_resp: { status_code: 0, status_msg: 'success' } },
  })
  const engine = createTtsEngine({ fetch: fetchImpl, getApiKey: async () => 'k' })
  const result = await engine.synthesize({ text: '你好', voice: baseVoice({ script: 'minimax' }) })
  assert.deepEqual(result.buffer, mp3)
})

test('minimax：语气走官方 emotion 枚举，2.8 不传 whisper', async () => {
  const bodies = []
  const { fetchImpl } = minimaxFetch({
    onRequest: (url, init) => bodies.push(JSON.parse(init.body)),
  })
  const engine = createTtsEngine({ fetch: fetchImpl, getApiKey: async () => 'k' })
  await engine.synthesize({ text: '好耶', voice: baseVoice({ script: 'minimax' }), tone: 'happy' })
  await engine.synthesize({ text: '晚安', voice: baseVoice({ script: 'minimax' }), tone: 'whisper' })
  await engine.synthesize({ text: '随便', voice: baseVoice({ script: 'minimax' }), tone: 'none' })
  assert.equal(bodies[0].voice_setting.emotion, 'happy')
  assert.equal('emotion' in bodies[1].voice_setting, false, 'speech-2.8 不支持 whisper，不能硬塞')
  assert.equal('emotion' in bodies[2].voice_setting, false, 'tone=none 时不发 emotion')
  assert.equal(toneEmotion('sad', 'speech-2.6-turbo'), 'sad')
  assert.equal(toneEmotion('whisper', 'speech-2.6-turbo'), 'whisper')
  assert.equal(toneEmotion('shy', 'speech-2.8-hd'), undefined, '没有对应枚举的语气不要硬映射')
})

test('minimax：base_resp 非 0 时把官方错误码带出来', async () => {
  const { fetchImpl } = minimaxFetch({ payload: { base_resp: { status_code: 1004, status_msg: 'invalid api key' } } })
  const engine = createTtsEngine({ fetch: fetchImpl, getApiKey: async () => 'k' })
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: baseVoice({ script: 'minimax' }) }), /1004.*invalid api key/)
})

test('minimax：没有 data.audio 时报错，不会落一个假文件', async () => {
  const { fetchImpl } = minimaxFetch({ payload: { data: {}, base_resp: { status_code: 0, status_msg: 'success' } } })
  const engine = createTtsEngine({ fetch: fetchImpl, getApiKey: async () => 'k' })
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: baseVoice({ script: 'minimax' }) }), /没有返回音频/)
})

// ── 自定义厂商（JSON 模板）──────────────────────────────────────────────────

test('自定义厂商：按 JSON 模板发请求，音色与 key 走占位符', async () => {
  const mp3 = mp3Bytes([7, 7])
  let request
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) }
      return jsonResponse({ result: { audio_b64: mp3.toString('base64') } })
    },
    getApiKey: async () => 'sk-custom',
  })
  const vendor = testVendor({
    voiceName: 'v-chan',
    json: JSON.stringify({
      name: 'my-tts',
      endpoint: 'http://127.0.0.1:8000/tts',
      headers: { 'X-Api-Key': '{{apiKey}}' },
      body: { input_text: '{{text}}', voice: '{{voice}}', speed: 1 },
      response: { kind: 'base64', path: 'result.audio_b64' },
    }),
  })
  const result = await engine.synthesize({ text: '你好', voice: vendorVoice(vendor) })
  assert.equal(request.url, 'http://127.0.0.1:8000/tts')
  assert.equal(request.init.headers['X-Api-Key'], 'sk-custom')
  assert.equal(request.init.headers.Authorization, undefined, '模板里写了 {{apiKey}} 就不再加 Bearer')
  assert.equal(request.body.input_text, '你好')
  assert.equal(request.body.voice, 'v-chan')
  assert.equal(request.body.speed, 1)
  assert.deepEqual(result.buffer, mp3)
  assert.equal(result.ext, 'mp3')
})

test('自定义厂商：没写 {{apiKey}} 时自动加 Bearer；binary 响应直接当音频', async () => {
  let headers
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      headers = init.headers
      return audioResponse([1, 2])
    },
    getApiKey: async () => 'sk-auto',
  })
  const result = await engine.synthesize({ text: '你好', voice: vendorVoice() })
  assert.equal(headers.Authorization, 'Bearer sk-auto')
  assert.deepEqual(result.buffer, mp3Bytes([1, 2]))
})

test('自定义厂商：下载回来是 zip / tar 包时自动解出音频', async () => {
  const mp3 = mp3Bytes([3, 3, 3])
  const engine = createTtsEngine({
    fetch: async (url) => {
      if (String(url).includes('/tts')) {
        return jsonResponse({ url: 'http://127.0.0.1:8000/out.tar' })
      }
      return new Response(buildTar([{ name: 'out.mp3', data: mp3 }]), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })
    },
    getApiKey: async () => 'k',
  })
  const vendor = testVendor({
    json: JSON.stringify({
      endpoint: 'http://127.0.0.1:8000/tts',
      body: { text: '{{text}}' },
      response: { kind: 'url', path: 'url' },
    }),
  })
  const result = await engine.synthesize({ text: '你好', voice: vendorVoice(vendor) })
  assert.deepEqual(result.buffer, mp3)
  assert.equal(result.ext, 'mp3')
})

test('自定义厂商：响应不是音频时给出可读错误，而不是落一个假文件', async () => {
  const engine = createTtsEngine({
    fetch: async () => new Response(Buffer.from('{"error":"bad key"}'), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    getApiKey: async () => 'k',
  })
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: vendorVoice() }), /不是可识别的音频/)
})

test('自定义厂商：音色留空时整条键被删掉，{{tone}} 同理', async () => {
  const bodies = []
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return audioResponse()
    },
    getApiKey: async () => 'k',
  })
  const vendor = testVendor({
    json: JSON.stringify({
      endpoint: 'http://127.0.0.1:8000/tts',
      body: { text: '{{text}}', voice: '{{voice}}', style: '{{tone}}' },
      response: 'binary',
    }),
  })
  await engine.synthesize({ text: '你好', voice: vendorVoice(vendor), tone: 'none' })
  assert.deepEqual(bodies[0], { text: '你好' })

  await engine.synthesize({ text: '你好', voice: vendorVoice(vendor), tone: 'sad' })
  assert.equal(bodies[1].style, toneInstruction('sad'))
})

test('自定义厂商：不需要 key 也能用，模板可以完全写死', async () => {
  let body
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      body = JSON.parse(init.body)
      return audioResponse()
    },
    getApiKey: async () => undefined,
  })
  const vendor = testVendor({
    json: JSON.stringify({
      endpoint: 'http://127.0.0.1:9000/tts',
      auth: 'none',
      body: { speech: '{{text}}', speaker: 'fixed-voice' },
    }),
  })
  await engine.synthesize({ text: '你好', voice: vendorVoice(vendor) })
  assert.deepEqual(body, { speech: '你好', speaker: 'fixed-voice' })
})

test('自定义厂商：JSON 写错 / 缺端点 / 缺 {{text}} 时给出可操作的错误', async () => {
  const engine = createTtsEngine({ fetch: async () => audioResponse(), getApiKey: async () => 'k' })
  const withJson = (json) => vendorVoice(testVendor({ json }))
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: withJson('') }), /还是空的/)
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: withJson('{"endpoint": }') }), /JSON 解析失败/)
  await assert.rejects(() => engine.synthesize({ text: '你好', voice: withJson('{"body": {"text": "{{text}}"}}') }), /缺少服务端点/)
  await assert.rejects(
    () => engine.synthesize({ text: '你好', voice: withJson('{"endpoint": "https://x.test/tts", "body": {"text": "hi"}}') }),
    /没有 \{\{text\}\}/,
  )
})

test('自定义厂商：厂商被删掉后合成时报可读错误', async () => {
  const engine = createTtsEngine({ fetch: async () => audioResponse(), getApiKey: async () => 'k' })
  await assert.rejects(
    () => engine.synthesize({ text: '你好', voice: baseVoice({ script: vendorScriptId('gone') }) }),
    /已被删除/,
  )
})

test('自定义厂商脚本 id：前缀与凭据 ref 都是稳定的', () => {
  assert.equal(isVendorScriptId(vendorScriptId('v_abc')), true)
  assert.equal(isVendorScriptId('minimax'), false)
  assert.equal(vendorKeyRef('v_abc'), 'TTS_CUSTOM_V_ABC_API_KEY')
  assert.deepEqual(keyChain(vendorScriptId('v_abc')), ['TTS_CUSTOM_V_ABC_API_KEY'])
  assert.deepEqual(keyChain('minimax'), ['TTS_MINIMAX_API_KEY', 'MINIMAX_API_KEY'])
  assert.ok(findVendor({ vendors: [{ id: 'v_abc' }] }, vendorScriptId('v_abc')))
})

test('语气预设：id 唯一、none 无指令、默认语气明确抵消播报腔', () => {
  const ids = toneIds()
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(isToneId('chat'), true)
  assert.equal(isToneId('nope'), false)
  assert.equal(findTone('nope').id, DEFAULT_TONE_ID)
  assert.equal(toneInstruction('none'), '')
  assert.match(toneInstruction(DEFAULT_TONE_ID), /不要播音腔/)
  for (const tone of TONES) {
    assert.ok(tone.label && tone.hint, `${tone.id} 缺少显示文案`)
    if (tone.id !== 'none') assert.ok(tone.instruction.length > 10, `${tone.id} 的指令太短`)
  }
})

test('参考音频校验：格式、体积、空数据', () => {
  assert.equal(validateRefAudio({ name: 'a.txt', data: 'AAAA' }).ok, false)
  assert.equal(validateRefAudio({ name: 'a.wav', data: '' }).ok, false)
  assert.equal(validateRefAudio({ name: 'a.WAV', data: 'A'.repeat(400) }).ok, true)
})

test('凭据 ref 覆盖所有内置脚本，且 mimo/qwen/minimax 可回落到通用 key', () => {
  for (const id of ['mimo-2.5tts', 'mimo2.5tts-clone', 'qwen-audio-3.1-tts', 'qwen-audio-3.1-tts-next', 'minimax']) {
    assert.ok(KEY_REFS[id], `缺少 ${id} 的凭据 ref`)
    assert.ok(findScript(id), `缺少脚本 ${id}`)
    assert.equal(keyChain(id)[0], KEY_REFS[id], `${id} 专用 ref 必须排第一`)
  }
  assert.ok(keyChain('mimo-2.5tts').includes('MIMO_API_KEY'))
  assert.ok(keyChain('qwen-audio-3.1-tts-next').includes('QIANWEN_API_KEY'))
  assert.ok(keyChain('minimax').includes('MINIMAX_API_KEY'))
})