/**
 * 脚本适配器：解释器解析、配置归一化、镜像文件、子进程契约。
 *
 * 这些用例全部用本机的 Node 当解释器，不依赖 Python：契约是语言无关的，
 * Python 只是设置页默认模板的一种。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createScriptRunner,
  detectInterpreters,
  interpreterForScriptFile,
  interpreterKind,
  normalizeScriptSettings,
  parseScriptResult,
  pickDefaultInterpreter,
  probeScriptVendor,
  removeScriptMirror,
  resolveInterpreter,
  SCRIPT_CODE_MAX,
  SCRIPT_OUTPUT_MAX_BYTES,
  SCRIPT_TIMEOUT_DEFAULT_MS,
  SCRIPT_TIMEOUT_MAX_MS,
  SCRIPT_TIMEOUT_MIN_MS,
  scriptExtFor,
  scriptFilePath,
  scriptTemplate,
  SCRIPT_TEMPLATES,
  validateScriptVendor,
  writeScriptMirror,
} from '../lib/script-vendor.js'
import { createTtsEngine, voiceReadiness, vendorScriptId } from '../lib/tts.js'

/** 44 字节、0 采样的合法 WAV（RIFF/WAVE 魔数足够让 extractAudio 认出来）。 */
const WAV_BASE64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='
const WAV = Buffer.from(WAV_BASE64, 'base64')

const nodeCode = (body) => `
import fs from 'node:fs'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'))
${body}
`

const scriptVendor = (code, overrides = {}) => ({
  id: 'v_test',
  kind: 'script',
  name: '测试脚本',
  voiceName: '',
  script: {
    interpreter: process.execPath,
    timeoutMs: 10_000,
    code,
    ...overrides,
  },
})

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `companion-${label}-`))
}

test('解释器：按 basename 识别 Python / Node / Bash，并给出对应扩展名', () => {
  assert.equal(interpreterKind('/usr/bin/python3'), 'python')
  assert.equal(interpreterKind('C:\\Python312\\python.exe'), 'python')
  assert.equal(interpreterKind('python3.13'), 'python')
  assert.equal(interpreterKind('/usr/local/bin/node'), 'node')
  assert.equal(interpreterKind('node.exe'), 'node')
  assert.equal(interpreterKind('/bin/bash'), 'bash')
  assert.equal(interpreterKind('/opt/custom-tts'), 'other')

  assert.equal(scriptExtFor('/usr/bin/python3'), 'py')
  assert.equal(scriptExtFor('/usr/bin/node'), 'mjs')
  assert.equal(scriptExtFor('/bin/sh'), 'sh')
  assert.equal(scriptExtFor('/opt/tts'), 'txt')
})

test('模板：Python / Node 各有可运行模板，自检脚本不联网', () => {
  assert.ok(SCRIPT_TEMPLATES.python.includes('urllib.request'))
  assert.ok(SCRIPT_TEMPLATES.node.includes('fetch'))
  assert.ok(SCRIPT_TEMPLATES.pythonSelfTest.includes('RIFF'))
  assert.ok(SCRIPT_TEMPLATES.nodeSelfTest.includes('writeFileSync'))
  assert.ok(scriptTemplate('/usr/bin/python3').includes('import json'))
  assert.ok(scriptTemplate('node').includes('import fs'))
  assert.ok(scriptTemplate('python3', { selfTest: true }).includes('440'))
  assert.ok(scriptTemplate('node', { selfTest: true }).includes('440'))
})

test('解释器解析：绝对路径、PATH 查找、找不到都返回可判断的结果', () => {
  const exists = (target) => target === '/opt/python3' || target === '/usr/bin/node'
  assert.equal(resolveInterpreter('/opt/python3', { platform: 'linux', exists }), '/opt/python3')
  assert.equal(resolveInterpreter('missing', { platform: 'linux', exists }), undefined)
  assert.equal(
    resolveInterpreter('node', { platform: 'linux', env: { PATH: '/usr/bin:/bin' }, exists }),
    '/usr/bin/node',
  )
  assert.equal(
    resolveInterpreter('python3', { platform: 'linux', env: { PATH: '/nope' }, exists }),
    undefined,
  )
})

test('导入文件：按扩展名建议 Python / Node / Bash 解释器', () => {
  const interpreters = [
    { name: 'python3', path: '/usr/bin/python3', kind: 'python' },
    { name: 'node', path: '/usr/bin/node', kind: 'node' },
    { name: 'bash', path: '/bin/bash', kind: 'bash' },
  ]
  assert.equal(interpreterForScriptFile('/tmp/a.py', interpreters), '/usr/bin/python3')
  assert.equal(interpreterForScriptFile('/tmp/a.mjs', interpreters), '/usr/bin/node')
  assert.equal(interpreterForScriptFile('/tmp/a.js', interpreters), '/usr/bin/node')
  assert.equal(interpreterForScriptFile('/tmp/a.sh', interpreters), '/bin/bash')
  assert.equal(interpreterForScriptFile('/tmp/a.py', []), 'python3')
  assert.equal(interpreterForScriptFile('/tmp/a.txt', interpreters), '')
})

test('解释器探测：列出 PATH 里的候选，并带上 DSH 自带的 Node', () => {
  const found = detectInterpreters({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: (target) => target === '/usr/bin/python3' || target === '/dsh/node',
    includeRuntimeNode: false,
  })
  assert.deepEqual(
    found.map((entry) => entry.name),
    ['python3'],
  )

  const withRuntime = detectInterpreters({
    platform: 'linux',
    env: { PATH: '/usr/bin', DSH_NODE_EXECUTABLE: '/dsh/node' },
    exists: (target) => target === '/usr/bin/python3' || target === '/dsh/node',
  })
  assert.ok(withRuntime.some((entry) => entry.name.includes('node') && entry.path === '/dsh/node'))
})

test('默认解释器：Python 优先；没装 Python 时自动落到 Node', () => {
  const python = { name: 'python3', path: '/usr/bin/python3', kind: 'python' }
  const node = { name: 'node', path: '/usr/bin/node', kind: 'node' }
  const bash = { name: 'bash', path: '/bin/bash', kind: 'bash' }
  assert.equal(pickDefaultInterpreter([bash, node, python]), python)
  assert.equal(pickDefaultInterpreter([bash, node]), node)
  assert.ok(scriptTemplate(node.path).includes('fetch'), '回落到 Node 时要给 Node 模板，不能给 Python 代码')
  assert.equal(pickDefaultInterpreter([bash]), undefined)
  assert.equal(pickDefaultInterpreter(undefined), undefined)
})

test('配置归一化：缺省 60 秒，越界夹取，代码超长截断', () => {
  const empty = normalizeScriptSettings(undefined, { interpreter: '', code: '' })
  assert.equal(empty.timeoutMs, SCRIPT_TIMEOUT_DEFAULT_MS)
  assert.equal(empty.interpreter, '')
  assert.equal(empty.code, '')

  assert.equal(normalizeScriptSettings({ timeoutMs: 100 }).timeoutMs, SCRIPT_TIMEOUT_MIN_MS)
  assert.equal(normalizeScriptSettings({ timeoutMs: 999_999 }).timeoutMs, SCRIPT_TIMEOUT_MAX_MS)
  assert.equal(normalizeScriptSettings({ timeoutMs: 'abc' }).timeoutMs, SCRIPT_TIMEOUT_DEFAULT_MS)

  const long = normalizeScriptSettings({ code: 'x'.repeat(SCRIPT_CODE_MAX + 10) })
  assert.equal(long.code.length, SCRIPT_CODE_MAX)
})

test('可用性：脚本厂商必须有解释器和代码，JSON 厂商不受影响', () => {
  assert.equal(validateScriptVendor({ kind: 'json' }).ok, true)
  assert.match(validateScriptVendor({ kind: 'script', script: { code: 'x' } }).error, /解释器/)
  assert.match(validateScriptVendor({ kind: 'script', script: { interpreter: 'node' } }).error, /代码/)
  assert.equal(validateScriptVendor(scriptVendor('console.log(1)')).ok, true)
})

test('镜像文件：按解释器写扩展名、切换解释器清掉旧文件、空代码删除', () => {
  const dir = tempDir('script-mirror')
  const vendor = scriptVendor('print(1)', { interpreter: '/usr/bin/python3' })
  const pyFile = writeScriptMirror({ dir, vendor })
  assert.equal(pyFile, scriptFilePath(dir, vendor.id, vendor.script.interpreter))
  assert.equal(fs.readFileSync(pyFile, 'utf8'), 'print(1)')
  assert.equal(fs.statSync(pyFile).mode & 0o777, 0o600)

  const jsFile = writeScriptMirror({
    dir,
    vendor: { ...vendor, script: { ...vendor.script, interpreter: '/usr/bin/node', code: 'console.log(1)' } },
  })
  assert.equal(fs.existsSync(jsFile), true)
  assert.equal(fs.existsSync(pyFile), false, '切换解释器后旧的 .py 镜像要清掉')

  writeScriptMirror({ dir, vendor: { ...vendor, script: { ...vendor.script, code: '   ' } } })
  assert.equal(fs.existsSync(jsFile), false, '清空代码后镜像也要删掉')

  const again = writeScriptMirror({ dir, vendor })
  assert.equal(fs.existsSync(again), true)
  removeScriptMirror({ dir, vendorId: vendor.id })
  assert.equal(fs.existsSync(again), false)
})

test('stdout 解析：只把文本当 JSON，二进制音频不会被误判', () => {
  assert.deepEqual(parseScriptResult(Buffer.from('{"ok":true,"base64":"abc"}')), { ok: true, base64: 'abc' })
  assert.deepEqual(parseScriptResult(Buffer.from('log line\n{"ok":true,"file":"x.wav"}')), { ok: true, file: 'x.wav' })
  assert.equal(parseScriptResult(Buffer.from([0, 1, 2, 3, 123, 125])), undefined)
  assert.equal(parseScriptResult(Buffer.from(WAV)), undefined)
})

test('运行器：脚本写 output 文件 → 识别出 WAV 并返回', async () => {
  const runner = createScriptRunner()
  const result = await runner.run({
    vendor: scriptVendor(
      nodeCode(`fs.writeFileSync(req.output, Buffer.from('${WAV_BASE64}', 'base64'))
console.log(JSON.stringify({ ok: true }))`),
    ),
    text: '你好',
    voiceName: 'v1',
    tone: '温柔',
    apiKey: 'sk-test',
  })
  assert.equal(result.ext, 'wav')
  assert.equal(result.mime, 'audio/wav')
  assert.equal(result.buffer.length, WAV.length)
  assert.equal(result.meta.source, 'file')
  assert.equal(result.meta.exitCode, 0)
})

test('运行器：stdout 返回 base64 / 裸音频 / 相对 file 都认', async () => {
  const runner = createScriptRunner()
  const base64 = await runner.run({
    vendor: scriptVendor(nodeCode(`console.log(JSON.stringify({ ok: true, base64: '${WAV_BASE64}' }))`)),
    text: '你好',
  })
  assert.equal(base64.ext, 'wav')
  assert.equal(base64.meta.source, 'base64')

  const raw = await runner.run({
    vendor: scriptVendor(nodeCode(`process.stdout.write(Buffer.from('${WAV_BASE64}', 'base64'))`)),
    text: '你好',
  })
  assert.equal(raw.ext, 'wav')
  assert.equal(raw.meta.source, 'stdout')

  const relative = await runner.run({
    vendor: scriptVendor(
      nodeCode(`fs.writeFileSync('out.wav', Buffer.from('${WAV_BASE64}', 'base64'))
console.log(JSON.stringify({ ok: true, file: 'out.wav' }))`),
    ),
    text: '你好',
  })
  assert.equal(relative.ext, 'wav')
  assert.equal(relative.meta.source, 'file')
})

test('运行器：URL 结果走注入的 fetch 下载', async () => {
  const calls = []
  const runner = createScriptRunner({
    fetch: async (url) => {
      calls.push(String(url))
      return new Response(WAV, { status: 200, headers: { 'content-type': 'audio/wav' } })
    },
  })
  const result = await runner.run({
    vendor: scriptVendor(nodeCode(`console.log(JSON.stringify({ ok: true, url: 'https://example.test/a.wav' }))`)),
    text: '你好',
  })
  assert.equal(result.ext, 'wav')
  assert.equal(result.meta.source, 'url')
  assert.deepEqual(calls, ['https://example.test/a.wav'])
})

test('运行器：非 0 退出 / 脚本报告失败 / 没产出音频都给可读错误', async () => {
  const runner = createScriptRunner()
  await assert.rejects(
    () =>
      runner.run({
        vendor: scriptVendor(`console.error('boom from adapter'); process.exit(3)`),
        text: '你好',
      }),
    /退出码 3.*boom from adapter/s,
  )
  await assert.rejects(
    () =>
      runner.run({
        vendor: scriptVendor(nodeCode(`console.log(JSON.stringify({ ok: false, error: '厂商拒绝' }))`)),
        text: '你好',
      }),
    /脚本报告失败：厂商拒绝/,
  )
  await assert.rejects(
    () =>
      runner.run({
        vendor: scriptVendor(nodeCode(`console.log('hello')`)),
        text: '你好',
      }),
    /没有生成音频.*hello/s,
  )
})

test('运行器：超时杀进程、输出超限、缺解释器都在合成前拦住', async () => {
  const runner = createScriptRunner()
  const started = Date.now()
  await assert.rejects(
    () =>
      runner.run({
        vendor: scriptVendor(`setTimeout(() => {}, 60000)`, { timeoutMs: SCRIPT_TIMEOUT_MIN_MS }),
        text: '你好',
      }),
    /秒没有结束/,
  )
  assert.ok(Date.now() - started >= SCRIPT_TIMEOUT_MIN_MS - 100, '超时应该真的等到了阈值')

  const small = createScriptRunner({ maxOutputBytes: 100 })
  await assert.rejects(
    () =>
      small.run({
        vendor: scriptVendor(
          nodeCode(`fs.writeFileSync(req.output, Buffer.alloc(200, 1)); console.log(JSON.stringify({ ok: true }))`),
        ),
        text: '你好',
      }),
    /超过/,
  )

  await assert.rejects(
    () =>
      runner.run({
        vendor: scriptVendor('print(1)', { interpreter: '/definitely/not/python3' }),
        text: '你好',
      }),
    /找不到解释器/,
  )
})

test('运行器：空代码 / 空文本在起子进程前就报错', async () => {
  const runner = createScriptRunner()
  await assert.rejects(
    () => runner.run({ vendor: scriptVendor('   '), text: '你好' }),
    /代码是空的/,
  )
  await assert.rejects(
    () => runner.run({ vendor: scriptVendor(nodeCode('')), text: '   ' }),
    /文本为空/,
  )
})

test('probe：报告解释器版本与镜像文件，不执行用户代码', () => {
  const dir = tempDir('script-probe')
  const vendor = scriptVendor(nodeCode(''))
  writeScriptMirror({ dir, vendor })
  const result = probeScriptVendor({ dir, vendor })
  assert.equal(result.ok, true)
  assert.equal(result.resolved, process.execPath)
  assert.match(result.version, /^v\d+/)
  assert.equal(result.scriptExists, true)
  assert.ok(result.scriptBytes > 0)
  assert.equal(result.codeBytes, vendor.script.code.length)
})

test('引擎：脚本厂商走 runScript，语气/音色/KEY 都从 stdin 传进去', async () => {
  const calls = []
  const vendor = scriptVendor('placeholder', { interpreter: 'python3' })
  const voice = {
    enabled: true,
    mode: 'default',
    script: vendorScriptId(vendor.id),
    vendors: [vendor],
  }
  const engine = createTtsEngine({
    runScript: {
      async run(request) {
        calls.push(request)
        return { buffer: WAV, mime: 'audio/wav', ext: 'wav', meta: { source: 'file' } }
      },
    },
    getApiKey: async () => 'sk-script',
  })
  const result = await engine.synthesize({ text: '你好', voice, tone: 'happy' })
  assert.equal(result.ext, 'wav')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, '你好')
  assert.equal(calls[0].apiKey, 'sk-script')
  assert.equal(calls[0].timeoutMs, 10_000)
  assert.match(calls[0].tone, /开心/)
})

test('引擎：脚本厂商没代码时 readiness 直接给出可读原因', () => {
  const vendor = scriptVendor('   ')
  const voice = {
    enabled: true,
    mode: 'default',
    script: vendorScriptId(vendor.id),
    vendors: [vendor],
  }
  const readiness = voiceReadiness(voice)
  assert.equal(readiness.ready, false)
  assert.match(readiness.reason, /代码是空的/)
})

test('常量：输出上限是 32MB，避免脚本把内存写爆', () => {
  assert.equal(SCRIPT_OUTPUT_MAX_BYTES, 32 * 1024 * 1024)
})
