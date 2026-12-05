/**
 * 自定义厂商 JSON 模板：编译、占位符替换、响应取值、名字推导、旧配置迁移。
 *
 * 这些用例不碰网络：模板层是纯函数，引擎层（lib/tts.js）另有测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  compileVendorTemplate,
  extractAudioFromPayload,
  hasPlaceholder,
  legacyVendorTemplate,
  pickPath,
  renderTemplate,
  VENDOR_TEMPLATE_EXAMPLE,
  vendorLabel,
} from '../lib/vendor.js'
import { normalizeStore } from '../lib/store.js'

test('模板：完整写法解析出端点/方法/头/请求体/响应配置', () => {
  const compiled = compileVendorTemplate(
    JSON.stringify({
      name: '某某云',
      endpoint: 'https://api.example.com/v1/tts',
      method: 'post',
      headers: { 'x-appid': 'abc', 'Content-Type': 'application/json' },
      body: { model: 'tts-1', input: { text: '{{text}}', voice: '{{voice}}' } },
      response: { kind: 'base64', path: 'data.audio', format: 'wav' },
    }),
  )
  assert.equal(compiled.name, '某某云')
  assert.equal(compiled.endpoint, 'https://api.example.com/v1/tts')
  assert.equal(compiled.method, 'POST')
  assert.equal(compiled.headers['x-appid'], 'abc')
  assert.equal(compiled.body.input.text, '{{text}}')
  assert.equal(compiled.response.kind, 'base64')
  assert.equal(compiled.response.path, 'data.audio')
  assert.equal(compiled.response.format, 'wav')
  assert.equal(compiled.usesApiKey, false)
  assert.equal(compiled.auth, 'auto')
})

test('模板：不写 body 时，顶层其余键就是请求体；url 是 endpoint 的别名', () => {
  const compiled = compileVendorTemplate(
    JSON.stringify({
      url: 'http://127.0.0.1:8000/tts',
      model: 'local',
      text: '{{text}}',
      speed: 1.2,
      auth: 'none',
    }),
  )
  assert.equal(compiled.endpoint, 'http://127.0.0.1:8000/tts')
  assert.deepEqual(compiled.body, { model: 'local', text: '{{text}}', speed: 1.2 })
  assert.equal(compiled.auth, 'none')
  assert.equal(compiled.response.kind, 'auto')
})

test('模板：{{apiKey}} 出现在任何位置都会关掉自动 Bearer', () => {
  const compiled = compileVendorTemplate(
    JSON.stringify({
      endpoint: 'https://api.example.com/tts',
      headers: { 'X-Api-Key': '{{apiKey}}' },
      body: { text: '{{text}}' },
    }),
  )
  assert.equal(compiled.usesApiKey, true)
  assert.equal(hasPlaceholder(compiled, 'voice'), false)
})

test('模板：各种写错都给可操作的中文错误', () => {
  assert.throws(() => compileVendorTemplate(''), /还是空的/)
  assert.throws(() => compileVendorTemplate('   '), /还是空的/)
  assert.throws(() => compileVendorTemplate('{"endpoint": }'), /JSON 解析失败/)
  assert.throws(() => compileVendorTemplate('["a"]'), /最外层必须是对象/)
  assert.throws(() => compileVendorTemplate('{"body": {"text": "{{text}}"}}'), /缺少服务端点/)
  assert.throws(() => compileVendorTemplate('{"endpoint": "ftp://x/tts", "body": {"t": "{{text}}"}}'), /http\(s\)/)
  assert.throws(() => compileVendorTemplate('{"endpoint": "https://x/tts", "body": {"t": "hi"}}'), /没有 \{\{text\}\}/)
  assert.throws(
    () => compileVendorTemplate('{"endpoint": "https://x/tts", "method": "DELETE", "body": {"t": "{{text}}"}}'),
    /暂不支持 DELETE/,
  )
  assert.throws(() => compileVendorTemplate(`{"endpoint": "https://x/tts", "body": {"t": "${'{{text}}'}${'x'.repeat(20001)}"}}`), /太长/)
})

test('替换：整串占位符值为空 → 整条键删掉；嵌在长串里 → 变成空串', () => {
  const node = {
    text: '{{text}}',
    voice: '{{voice}}',
    style: '风格：{{tone}}',
    keep: '语音-{{voice}}-end',
    list: ['{{voice}}', 'fixed'],
  }
  const rendered = renderTemplate(node, { text: '你好', voice: '', tone: '' })
  assert.deepEqual(rendered, { text: '你好', style: '风格：', keep: '语音--end', list: ['fixed'] })
})

test('替换：正文里的引号、换行、花括号不会破坏结构', () => {
  const text = '她说："别走"\n然后 {{text}} 也不算占位符 { x }'
  const rendered = renderTemplate({ input: { text: '{{text}}' } }, { text })
  assert.deepEqual(rendered, { input: { text } })
  // 渲染结果仍然能被 JSON.stringify 正常序列化
  assert.equal(JSON.parse(JSON.stringify(rendered)).input.text, text)
})

test('替换：数字/布尔值原样保留，{{text}} 可以是数字以外的类型不受影响', () => {
  const rendered = renderTemplate({ speed: 1.2, flag: true, text: '{{text}}' }, { text: 'hi' })
  assert.deepEqual(rendered, { speed: 1.2, flag: true, text: 'hi' })
})

test('响应取值：显式 kind + path（url / base64 / hex）', () => {
  assert.deepEqual(extractAudioFromPayload({ data: { audio_url: 'https://cdn/a.mp3' } }, { kind: 'url', path: 'data.audio_url' }), {
    type: 'url',
    value: 'https://cdn/a.mp3',
  })
  assert.deepEqual(extractAudioFromPayload({ r: { b64: 'QUJD' } }, { kind: 'base64', path: 'r.b64' }), {
    type: 'base64',
    value: 'QUJD',
  })
  assert.deepEqual(extractAudioFromPayload({ r: { hex: '00ff' } }, { kind: 'hex', path: 'r.hex' }), {
    type: 'hex',
    value: '00ff',
  })
  assert.throws(() => extractAudioFromPayload({}, { kind: 'url', path: 'data.audio_url' }), /找不到音频字段/)
  assert.equal(extractAudioFromPayload({ anything: 1 }, { kind: 'binary' }), undefined)
})

test('响应取值：auto 先试常见路径，再在响应里扫', () => {
  assert.equal(extractAudioFromPayload({ data: { audio_url: 'https://cdn/a.mp3' } }, { kind: 'auto' }).type, 'url')
  assert.equal(
    extractAudioFromPayload({ output: { audio: { url: 'https://cdn/a.wav' } } }, { kind: 'auto' }).value,
    'https://cdn/a.wav',
  )
  // 没有已知路径，但响应里有个像音频的 URL
  assert.equal(extractAudioFromPayload({ weird: { deep: [{ play: 'https://cdn/x.ogg?token=1' }] } }, { kind: 'auto' }).type, 'url')
  // 长 base64 在 audio 字段里
  const b64 = 'A'.repeat(256)
  assert.deepEqual(extractAudioFromPayload({ payload: { audio_b64: b64 } }, { kind: 'auto' }), { type: 'base64', value: b64 })
  assert.equal(extractAudioFromPayload({ ok: true, message: 'done' }, { kind: 'auto' }), undefined)
})

test('取值路径：点分路径支持数组下标', () => {
  assert.equal(pickPath({ choices: [{ message: { audio: { data: 'AAA' } } }] }, 'choices.0.message.audio.data'), 'AAA')
  assert.equal(pickPath({}, 'a.b.c'), undefined)
})

test('厂商名：优先 JSON 的 name，其次端点域名，最后按序号', () => {
  assert.equal(vendorLabel({ json: JSON.stringify({ name: '硅基流动', endpoint: 'https://api.siliconflow.cn/tts' }) }), '硅基流动')
  assert.equal(vendorLabel({ json: JSON.stringify({ endpoint: 'https://api.siliconflow.cn/v1/tts' }) }, 0), 'api.siliconflow.cn')
  assert.equal(vendorLabel({ json: 'not json' }, 2), '自定义厂商 3')
  assert.equal(vendorLabel({ json: '' }, 0), '自定义厂商 1')
})

test('模板示例本身是合法模板（用户点「填入示例」后能直接保存）', () => {
  const compiled = compileVendorTemplate(VENDOR_TEMPLATE_EXAMPLE)
  assert.equal(compiled.name, '我的厂商')
  assert.equal(compiled.usesApiKey, false)
  assert.equal(compiled.response.kind, 'url')
})

test('旧配置迁移：字段映射翻译成等价模板，鉴权方式保留', () => {
  const legacyHeader = legacyVendorTemplate({
    name: '老配置',
    endpoint: 'http://127.0.0.1:8000/tts',
    authType: 'header',
    authHeaderName: 'X-Api-Key',
    model: 'my-model',
    request: { textField: 'input_text', voiceField: 'voice', instructionField: 'style', extra: { speed: 1 } },
    response: { kind: 'url', path: 'data.audio_url' },
  })
  const compiled = compileVendorTemplate(legacyHeader)
  assert.equal(compiled.name, '老配置')
  assert.equal(compiled.headers['X-Api-Key'], '{{apiKey}}')
  assert.equal(compiled.usesApiKey, true)
  assert.deepEqual(compiled.body, { speed: 1, model: 'my-model', input_text: '{{text}}', voice: '{{voice}}', style: '{{tone}}' })

  const legacyNone = compileVendorTemplate(
    legacyVendorTemplate({ endpoint: 'http://127.0.0.1:8000/tts', authType: 'none', request: {}, response: {} }),
  )
  assert.equal(legacyNone.auth, 'none')
})

test('store 迁移：老的 voice.custom 变成第一家自定义厂商，key 也能继续读到', async () => {
  const { keyChain } = await import('../lib/tts.js')
  const normalized = normalizeStore({
    ui: {
      voice: {
        enabled: true,
        mode: 'default',
        script: 'custom',
        custom: {
          name: '老厂商',
          endpoint: 'http://127.0.0.1:8000/tts',
          authType: 'bearer',
          request: { textField: 'text', voiceField: 'voice', extra: { speed: 1 } },
          response: { kind: 'url', path: 'data.audio_url' },
        },
      },
    },
  })
  const vendors = normalized.ui.voice.vendors
  assert.equal(vendors.length, 1)
  assert.equal(vendors[0].id, 'v_legacy')
  assert.equal(normalized.ui.voice.script, 'vendor:v_legacy', '旧的 script=custom 要自动指向迁移出来的那一家')
  assert.equal(compileVendorTemplate(vendors[0].json).endpoint, 'http://127.0.0.1:8000/tts')
  assert.deepEqual(keyChain('vendor:v_legacy'), ['TTS_CUSTOM_V_LEGACY_API_KEY', 'TTS_CUSTOM_API_KEY'])
  // 存回去时不再保留旧的 custom 字段
  assert.equal('custom' in normalized.ui.voice, false)
})

test('store 归一：未知脚本 / 已删除的厂商 / 模式不匹配都不会留下死状态', () => {
  assert.equal(normalizeStore({ ui: { voice: { script: 'custom' } } }).ui.voice.script, 'mimo-2.5tts')
  assert.equal(normalizeStore({ ui: { voice: { script: 'vendor:v_gone' } } }).ui.voice.script, 'mimo-2.5tts')
  assert.equal(
    normalizeStore({ ui: { voice: { script: 'vendor:v_gone', vendors: [{ id: 'v_ok', json: '' }] } } }).ui.voice.script,
    'mimo-2.5tts',
    '厂商被删后不能偷偷换成另一家（那可能把文本发给别的厂商）',
  )
  assert.equal(
    normalizeStore({ ui: { voice: { script: 'minimax', mode: 'clone' } } }).ui.voice.mode,
    'default',
    'MiniMax 只做默认音色',
  )
  assert.equal(
    normalizeStore({ ui: { voice: { script: 'qwen-audio-3.1-tts-next', mode: 'default' } } }).ui.voice.mode,
    'clone',
    '克隆专用脚本自动进克隆模式',
  )
})

test('store 迁移：新数据里的 vendors 原样保留，非法 id 会被改名而不是丢掉', () => {
  const normalized = normalizeStore({
    ui: {
      voice: {
        enabled: true,
        vendors: [
          { id: 'v_ok', json: '{"endpoint":"https://a.test/tts","body":{"t":"{{text}}"}}', voiceName: 'v' },
          { id: '中文 id!', json: '' },
        ],
      },
    },
  })
  const vendors = normalized.ui.voice.vendors
  assert.equal(vendors.length, 2)
  assert.equal(vendors[0].id, 'v_ok')
  assert.equal(vendors[0].voiceName, 'v')
  assert.match(vendors[1].id, /^[a-z][a-z0-9_]{1,31}$/)
})