import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createTtsEngine,
  findScript,
  KEY_REFS,
  keyChain,
  scriptsForMode,
  validateRefAudio,
  voiceReadiness,
} from '../lib/tts.js'
import { DEFAULT_TONE_ID, findTone, isToneId, TONES, toneIds, toneInstruction } from '../lib/tones.js'

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}

function audioResponse(bytes = [1, 2, 3]) {
  return new Response(Buffer.from(bytes), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
}

const baseVoice = (overrides = {}) => ({
  enabled: true,
  mode: 'default',
  script: 'mimo-2.5tts',
  voiceName: 'zh_female_test',
  endpointOverrides: {},
  custom: {
    name: 'my-tts',
    endpoint: 'http://127.0.0.1:8000/tts',
    authType: 'bearer',
    authHeaderName: 'X-Api-Key',
    model: 'my-model',
    request: { method: 'POST', textField: 'text', voiceField: 'voice', refAudioField: 'ref_audio', refFormatField: 'ref_format', extra: { speed: 1 } },
    response: { kind: 'url', path: 'data.audio_url' },
  },
  ...overrides,
})

test('模式过滤：默认音色只有非克隆脚本，克隆模式全开', () => {
  const defaults = scriptsForMode('default').map((script) => script.id)
  assert.ok(defaults.includes('mimo-2.5tts'))
  assert.ok(defaults.includes('qwen-audio-3.1-tts'))
  assert.ok(defaults.includes('custom'))
  assert.equal(defaults.includes('mimo2.5tts-clone'), false)
  assert.equal(defaults.includes('qwen-audio-3.1-tts-next'), false)

  const clone = scriptsForMode('clone').map((script) => script.id)
  assert.deepEqual(clone.sort(), ['custom', 'mimo-2.5tts', 'mimo2.5tts-clone', 'qwen-audio-3.1-tts', 'qwen-audio-3.1-tts-next'].sort())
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

  for (const script of [mimo, mimoClone, qwen, qwenClone]) {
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

test('自定义厂商：字段映射、额外字段、自定义 Header 鉴权、base64 响应', async () => {
  let request
  const engine = createTtsEngine({
    fetch: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) }
      return jsonResponse({ result: { audio_b64: Buffer.from([7, 7]).toString('base64') } })
    },
    getApiKey: async () => 'sk-custom',
  })
  const voice = baseVoice({
    script: 'custom',
    custom: {
      ...baseVoice().custom,
      authType: 'header',
      authHeaderName: 'X-Api-Key',
      request: { ...baseVoice().custom.request, textField: 'input_text' },
      response: { kind: 'base64', path: 'result.audio_b64' },
    },
  })
  const result = await engine.synthesize({ text: '你好', voice })
  assert.equal(request.url, 'http://127.0.0.1:8000/tts')
  assert.equal(request.init.headers['X-Api-Key'], 'sk-custom')
  assert.equal(request.body.input_text, '你好')
  assert.equal(request.body.speed, 1)
  assert.deepEqual([...result.buffer], [7, 7])
})

test('自定义厂商：binary 响应类型', async () => {
  const engine = createTtsEngine({ fetch: async () => audioResponse([1, 2]), getApiKey: async () => 'k' })
  const voice = baseVoice({ script: 'custom' })
  voice.custom.response = { kind: 'binary', path: '' }
  const result = await engine.synthesize({ text: '你好', voice })
  assert.deepEqual([...result.buffer], [1, 2])
})

test('自定义厂商：instructionField 映射语气指令，留空则不发送', async () => {
  const bodies = []
  const engine = createTtsEngine({
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return audioResponse()
    },
    getApiKey: async () => 'k',
  })
  const mapped = baseVoice({ script: 'custom', toneDefault: 'sad' })
  mapped.custom.request.instructionField = 'style'
  await engine.synthesize({ text: '你好', voice: mapped })
  assert.equal(bodies[0].style, toneInstruction('sad'))

  const plain = baseVoice({ script: 'custom' })
  await engine.synthesize({ text: '你好', voice: plain })
  assert.equal('style' in bodies[1], false)
  assert.equal('instruction' in bodies[1], false)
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

test('凭据 ref 覆盖所有脚本，且 mimo/qwen 可回落到通用 key', () => {
  for (const id of ['mimo-2.5tts', 'mimo2.5tts-clone', 'qwen-audio-3.1-tts', 'qwen-audio-3.1-tts-next', 'custom']) {
    assert.ok(KEY_REFS[id], `缺少 ${id} 的凭据 ref`)
    assert.ok(findScript(id), `缺少脚本 ${id}`)
    assert.equal(keyChain(id)[0], KEY_REFS[id], `${id} 专用 ref 必须排第一`)
  }
  assert.ok(keyChain('mimo-2.5tts').includes('MIMO_API_KEY'))
  assert.ok(keyChain('qwen-audio-3.1-tts-next').includes('QIANWEN_API_KEY'))
})