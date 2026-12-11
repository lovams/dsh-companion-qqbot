/**
 * 自定义厂商 · 脚本适配器。
 *
 * 为什么在 JSON 模板之外再加一层：JSON 只能表达「一次 HTTP 请求 → 拿到音频」。
 * 真实厂商里有一大半不是这个形状 —— 腾讯云/阿里云要 HMAC 签名，火山引擎要
 * appid + cluster + 二进制帧，Fish Audio 收 msgpack，本地 GPT-SoVITS 要先把
 * 参考音频上传再轮询。把这些协议硬塞进 JSON，最后一定变成「字段永远对不上」。
 *
 * 所以这里把「怎么调厂商」交给用户自己的脚本，插件只负责三件事：
 *   1. 把请求写进 stdin（JSON），把输出文件路径告诉脚本；
 *   2. 在独立子进程里跑脚本，带超时、输出大小上限和干净的工作目录；
 *   3. 把脚本产出的文件 / stdout 收回来，统一走 lib/archive.js 的音频识别。
 *
 * 契约（设置页里也会显示）：
 *   stdin  {"text","voice","tone","apiKey","endpoint","model","output"}
 *   环境   COMPANION_TTS_OUTPUT = output
 *   成功   把音频写进 output（WAV / MP3 / OGG / M4A / FLAC 都认），退出码 0；
 *          也可以在 stdout 打印 {"ok":true,"file":...} / {"base64":...} / {"url":...}
 *   失败   退出码非 0，stderr 会原样显示在设置页（截断到 2KB）
 *
 * 注意：这是**用户自己的机器上、以用户自己的身份**运行的代码，不是沙箱。
 * 插件只保证不把 API-KEY 放进命令行/环境变量（走 stdin），不保证脚本不干别的。
 */
import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describePayload, extractAudio } from './archive.js'
import { clampInt, parseFirstJsonObject } from './util.js'

/** 单份脚本代码上限（字符）。 */
export const SCRIPT_CODE_MAX = 64 * 1024
/** 脚本产出的音频上限（字节）。 */
export const SCRIPT_OUTPUT_MAX_BYTES = 32 * 1024 * 1024
/** 单次合成默认超时。多步轮询的厂商可以在设置页调到 180 秒。 */
export const SCRIPT_TIMEOUT_DEFAULT_MS = 60 * 1000
export const SCRIPT_TIMEOUT_MIN_MS = 5 * 1000
export const SCRIPT_TIMEOUT_MAX_MS = 180 * 1000
/** stderr / stdout 报错时最多保留多少字节（防止刷屏）。 */
export const SCRIPT_STDIO_MAX_BYTES = 16 * 1024
/** 一次交给脚本的文本上限：语音本来就是一两句话。 */
export const SCRIPT_TEXT_MAX = 4000

/** 脚本模板（按运行时分）。 */
export const PYTHON_TEMPLATE = `# -*- coding: utf-8 -*-
"""伴侣模式 · 自定义语音适配器（Python）

输入：stdin 一段 JSON
  {"text": "...", "voice": "...", "tone": "...", "apiKey": "...",
   "endpoint": "...", "model": "...", "output": "/tmp/....audio"}

输出：把音频写进 output 指定的文件（WAV / MP3 都认），退出码 0 即成功。
失败：向 stderr 打印原因并 exit 1；设置页会显示最后一段 stderr。

换厂商只改 call_vendor()：可以用 urllib，也可以 import 厂商官方 SDK。
"""
import json
import os
import sys
import urllib.request

# ↓↓↓ 改成厂商文档里的地址、鉴权头和请求体 ↓↓↓
ENDPOINT = "https://api.example.com/v1/tts"


def call_vendor(req):
    body = json.dumps({
        "model": req.get("model") or "tts-1",
        "input": req["text"],
        "voice": req.get("voice") or "default",
    }).encode("utf-8")
    request = urllib.request.Request(
        req.get("endpoint") or ENDPOINT,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + (req.get("apiKey") or ""),
        },
    )
    with urllib.request.urlopen(request, timeout=45) as response:
        return response.read()  # 这里假设厂商直接返回音频字节


def main():
    req = json.load(sys.stdin)
    output = req.get("output") or os.environ["COMPANION_TTS_OUTPUT"]
    audio = call_vendor(req)
    with open(output, "wb") as handle:
        handle.write(audio)
    print(json.dumps({"ok": True, "bytes": len(audio)}))


if __name__ == "__main__":
    main()
`

export const NODE_TEMPLATE = `#!/usr/bin/env node
/**
 * 伴侣模式 · 自定义语音适配器（Node.js）
 *
 * 输入：stdin 一段 JSON（text / voice / tone / apiKey / endpoint / model / output）
 * 输出：把音频写进 output 指定的文件（WAV / MP3 都认），退出码 0 即成功。
 *
 * 插件把本文件写成 .mjs 再执行，所以这里用 ESM 的 import；不要用 require。
 */
import fs from 'node:fs'

const ENDPOINT = 'https://api.example.com/v1/tts'

async function callVendor(req) {
  const response = await fetch(req.endpoint || ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + (req.apiKey || ''),
    },
    body: JSON.stringify({
      model: req.model || 'tts-1',
      input: req.text,
      voice: req.voice || 'default',
    }),
  })
  if (!response.ok) {
    const detail = await response.text()
    throw new Error('厂商返回 ' + response.status + '：' + detail.slice(0, 300))
  }
  return Buffer.from(await response.arrayBuffer())
}

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const req = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const output = req.output || process.env.COMPANION_TTS_OUTPUT
  const audio = await callVendor(req)
  fs.writeFileSync(output, audio)
  console.log(JSON.stringify({ ok: true, bytes: audio.length }))
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})
`

/** 自检脚本：不联网，生成 1 秒 440Hz 正弦波，用来确认「子进程 → 音频落盘」链路通了。 */
export const PYTHON_SELF_TEST = `# -*- coding: utf-8 -*-
"""伴侣模式 · 自检脚本：生成 1 秒 440Hz 正弦波，不联网。"""
import json
import math
import struct
import sys


def main():
    req = json.load(sys.stdin)
    output = req.get("output")
    rate = 24000
    frames = rate
    samples = b"".join(
        struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * i / rate)))
        for i in range(frames)
    )
    header = (
        b"RIFF" + struct.pack("<I", 36 + len(samples)) + b"WAVE"
        + b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
        + b"data" + struct.pack("<I", len(samples))
    )
    with open(output, "wb") as handle:
        handle.write(header + samples)
    print(json.dumps({"ok": True, "bytes": len(header) + len(samples)}))


if __name__ == "__main__":
    main()
`

export const NODE_SELF_TEST = `#!/usr/bin/env node
/** 伴侣模式 · 自检脚本：生成 1 秒 440Hz 正弦波，不联网。 */
import fs from 'node:fs'

const req = JSON.parse(fs.readFileSync(0, 'utf8'))
const rate = 24000
const frames = rate
const samples = Buffer.alloc(frames * 2)
for (let index = 0; index < frames; index += 1) {
  samples.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 440 * index) / rate)), index * 2)
}
const header = Buffer.alloc(44)
header.write('RIFF', 0)
header.writeUInt32LE(36 + samples.length, 4)
header.write('WAVE', 8)
header.write('fmt ', 12)
header.writeUInt32LE(16, 16)
header.writeUInt16LE(1, 20)
header.writeUInt16LE(1, 22)
header.writeUInt32LE(rate, 24)
header.writeUInt32LE(rate * 2, 28)
header.writeUInt16LE(2, 32)
header.writeUInt16LE(16, 34)
header.write('data', 36)
header.writeUInt32LE(samples.length, 40)
fs.writeFileSync(req.output, Buffer.concat([header, samples]))
console.log(JSON.stringify({ ok: true, bytes: 44 + samples.length }))
`

export const SCRIPT_TEMPLATES = Object.freeze({
  python: PYTHON_TEMPLATE,
  node: NODE_TEMPLATE,
  pythonSelfTest: PYTHON_SELF_TEST,
  nodeSelfTest: NODE_SELF_TEST,
})

/** 解释器 → 语言类别。 */
export function interpreterKind(interpreter) {
  const base = String(interpreter ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase() ?? ''
  if (/^python(\d+(\.\d+)?)?(\.exe)?$/.test(base)) return 'python'
  if (/^py(\.exe)?$/.test(base)) return 'python'
  if (/^node(js)?(\.exe)?$/.test(base)) return 'node'
  if (/^(bash|sh)(\.exe)?$/.test(base)) return 'bash'
  return 'other'
}

/** 解释器 → 脚本文件扩展名。 */
export function scriptExtFor(interpreter) {
  const kind = interpreterKind(interpreter)
  if (kind === 'python') return 'py'
  if (kind === 'node') return 'mjs'
  if (kind === 'bash') return 'sh'
  return 'txt'
}

/**
 * 从文件名猜解释器（「从本机文件导入」用）。
 * 只做建议；用户仍可以在设置页改。
 */
export function interpreterForScriptFile(file, interpreters = []) {
  const ext = path.extname(String(file ?? '')).toLowerCase()
  const list = Array.isArray(interpreters) ? interpreters : []
  const pick = (kind, fallback) => list.find((entry) => entry?.kind === kind)?.path ?? fallback
  if (ext === '.py' || ext === '.pyw') return pick('python', 'python3')
  // 我们的 Node 适配器统一按 ESM 写临时文件；.js 也当 ESM 处理。
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') return pick('node', 'node')
  if (ext === '.sh' || ext === '.bash') return pick('bash', 'bash')
  return ''
}

/** 选择与解释器匹配的模板。 */
export function scriptTemplate(interpreter, { selfTest = false } = {}) {
  const kind = interpreterKind(interpreter) === 'node' ? 'node' : 'python'
  if (selfTest) return kind === 'node' ? NODE_SELF_TEST : PYTHON_SELF_TEST
  return kind === 'node' ? NODE_TEMPLATE : PYTHON_TEMPLATE
}

function shellExts(platform, env) {
  const raw = String(env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
  return platform === 'win32' ? raw.split(';').filter(Boolean) : ['']
}

function defaultExists(target, platform = process.platform) {
  try {
    if (platform === 'win32') return fs.existsSync(target)
    fs.accessSync(target, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 解释器解析：绝对路径直接用；命令名走 PATH。
 * @returns {string|undefined} 实际可执行的路径
 */
export function resolveInterpreter(
  interpreter,
  { platform = process.platform, env = process.env, exists = defaultExists } = {},
) {
  const wanted = String(interpreter ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
  if (!wanted) return undefined
  if (wanted.includes('/') || wanted.includes('\\')) {
    return exists(wanted, platform) ? wanted : undefined
  }
  const pathVar = String(env?.PATH ?? env?.Path ?? '')
  const dirs = pathVar.split(platform === 'win32' ? ';' : ':').filter(Boolean)
  // Windows 上用户可能已经写了 python.exe：先按原样找，再补 PATHEXT。
  const exts = platform === 'win32' ? ['', ...shellExts(platform, env)] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, wanted + ext)
      if (exists(candidate, platform)) return candidate
    }
  }
  return undefined
}

/**
 * 探测本机可用的解释器（设置页展示 + 新建脚本厂商时选默认值）。
 * Node 单独处理：Web 模式下 process.execPath 就是 node；Desktop 的 Electron
 * 二进制不能直接当 node 用，优先读 DSH_NODE_EXECUTABLE。
 */
export function detectInterpreters({
  platform = process.platform,
  env = process.env,
  exists = defaultExists,
  includeRuntimeNode = true,
} = {}) {
  const names = platform === 'win32' ? ['python', 'py', 'node', 'bash'] : ['python3', 'python', 'node', 'bash']
  const found = []
  const seen = new Set()
  const push = (name, resolved, kind) => {
    if (!resolved || seen.has(resolved)) return
    seen.add(resolved)
    found.push({ name, path: resolved, kind })
  }
  for (const name of names) {
    push(name, resolveInterpreter(name, { platform, env, exists }), interpreterKind(name))
  }
  if (includeRuntimeNode) {
    const runtimeNode = String(env?.DSH_NODE_EXECUTABLE ?? '').trim()
    const fallback = !process.versions?.electron ? process.execPath : ''
    const nodePath = runtimeNode || fallback
    if (nodePath && exists(nodePath, platform)) push('node（DSH 自带）', nodePath, 'node')
  }
  return found
}

/**
 * 新建脚本厂商时的默认解释器：Python 优先，没装 Python 就落到 Node。
 * 只影响「新建时选哪个运行时 + 预填哪份模板」，不会把 Python 代码交给 Node 执行。
 */
export function pickDefaultInterpreter(interpreters) {
  const list = Array.isArray(interpreters) ? interpreters : []
  return (
    list.find((entry) => entry?.kind === 'python') ??
    list.find((entry) => entry?.kind === 'node') ??
    undefined
  )
}

/** 设置页里镜像脚本的路径（只用于给用户看/本地调试，不是运行时路径）。 */
export function scriptFilePath(dir, vendorId, interpreter) {
  const safe = String(vendorId ?? '').trim().replace(/[^a-zA-Z0-9_]/g, '_') || 'vendor'
  return path.join(dir, 'scripts', `${safe}.${scriptExtFor(interpreter)}`)
}

/** 脚本厂商的可用性检查（保存草稿可以空，但合成前必须有解释器和代码）。 */
export function validateScriptVendor(vendor) {
  if (vendor?.kind !== 'script') return { ok: true }
  const interpreter = String(vendor?.script?.interpreter ?? '').trim()
  if (!interpreter) {
    return { ok: false, error: '脚本厂商还没有填解释器：写 python3 / node，或填可执行文件的绝对路径' }
  }
  if (!String(vendor?.script?.code ?? '').trim()) {
    return { ok: false, error: '脚本厂商的代码是空的：把调用厂商的 Python / Node 代码粘进设置页' }
  }
  return { ok: true }
}

/** 归一化脚本配置（存储层与桥共用）。 */
export function normalizeScriptSettings(raw, fallback = {}) {
  const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const base = fallback !== null && typeof fallback === 'object' ? fallback : {}
  const timeoutNumber = Number(value.timeoutMs)
  const fallbackTimeout = Number(base.timeoutMs)
  const interpreterSource = value.interpreter === undefined ? base.interpreter : value.interpreter
  return {
    interpreter: String(interpreterSource ?? '')
      .replace(/[\r\n\0]+/g, ' ')
      .trim()
      .slice(0, 260),
    timeoutMs: Number.isFinite(timeoutNumber)
      ? clampInt(timeoutNumber, SCRIPT_TIMEOUT_MIN_MS, SCRIPT_TIMEOUT_MAX_MS)
      : Number.isFinite(fallbackTimeout)
        ? clampInt(fallbackTimeout, SCRIPT_TIMEOUT_MIN_MS, SCRIPT_TIMEOUT_MAX_MS)
        : SCRIPT_TIMEOUT_DEFAULT_MS,
    code:
      value.code === undefined
        ? String(base.code ?? '').slice(0, SCRIPT_CODE_MAX)
        : String(value.code ?? '').slice(0, SCRIPT_CODE_MAX),
  }
}

/**
 * 把脚本写到 dataDir/scripts，方便用户用编辑器打开调试。
 * 空代码时删掉镜像，避免留下一个「看起来还在跑」的旧文件。
 */
export function writeScriptMirror({ dir, vendor, fs: fsImpl = fs } = {}) {
  const target = scriptFilePath(dir, vendor?.id, vendor?.script?.interpreter)
  const folder = path.dirname(target)
  if (!String(vendor?.script?.code ?? '').trim()) {
    removeScriptMirror({ dir, vendorId: vendor?.id, fs: fsImpl })
    return target
  }
  fsImpl.mkdirSync(folder, { recursive: true })
  const temp = `${target}.tmp`
  fsImpl.writeFileSync(temp, vendor.script.code, { mode: 0o600 })
  try {
    fsImpl.rmSync(target, { force: true })
  } catch {}
  fsImpl.renameSync(temp, target)
  try {
    fsImpl.chmodSync(target, 0o600)
  } catch {}
  for (const ext of ['py', 'mjs', 'sh', 'txt']) {
    if (ext === scriptExtFor(vendor?.script?.interpreter)) continue
    try {
      fsImpl.rmSync(path.join(folder, `${path.basename(target, path.extname(target))}.${ext}`), { force: true })
    } catch {}
  }
  return target
}

/** 删除某家厂商的脚本镜像（所有可能的扩展名）。 */
export function removeScriptMirror({ dir, vendorId, fs: fsImpl = fs } = {}) {
  const safe = String(vendorId ?? '').trim().replace(/[^a-zA-Z0-9_]/g, '_') || 'vendor'
  for (const ext of ['py', 'mjs', 'sh', 'txt']) {
    try {
      fsImpl.rmSync(path.join(dir, 'scripts', `${safe}.${ext}`), { force: true })
    } catch {}
  }
}

/**
 * 「检测环境」：只检查解释器与镜像文件，不执行用户代码。
 * `--version` 用于给用户一个确认（node / python3 都支持）。
 */
export function probeScriptVendor({
  dir,
  vendor,
  interpreter,
  spawnSync = childProcess.spawnSync,
  platform = process.platform,
  env = process.env,
} = {}) {
  const wanted = String(interpreter ?? vendor?.script?.interpreter ?? '').trim()
  const resolved = resolveInterpreter(wanted, { platform, env })
  const scriptPath = scriptFilePath(dir, vendor?.id, wanted)
  let scriptBytes = 0
  try {
    scriptBytes = fs.statSync(scriptPath).size
  } catch {}
  let version = ''
  if (resolved) {
    try {
      const output = spawnSync(resolved, ['--version'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      })
      version = `${output?.stdout ?? ''}${output?.stderr ?? ''}`.trim().split(/\r?\n/)[0]?.slice(0, 120) ?? ''
    } catch {}
  }
  return {
    ok: Boolean(resolved),
    interpreter: wanted,
    resolved: resolved ?? '',
    version,
    scriptPath,
    scriptExists: scriptBytes > 0,
    scriptBytes,
    codeBytes: String(vendor?.script?.code ?? '').length,
  }
}

/** stdout 里的结果对象：只在确实是文本时解析，避免把裸音频当 JSON。 */
export function parseScriptResult(stdout) {
  const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''))
  if (buffer.length === 0) return undefined
  if (buffer.subarray(0, 4096).includes(0)) return undefined
  const text = buffer.toString('utf8')
  if (text.includes('\uFFFD')) return undefined
  return parseFirstJsonObject(text)
}

function decodeBase64Loose(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return Buffer.alloc(0)
  const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1
  const payload = comma >= 0 ? raw.slice(comma + 1) : raw
  return Buffer.from(payload, 'base64')
}

function tailText(buffer, max = 900) {
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8').trim() : String(buffer ?? '').trim()
  if (!text) return ''
  return text.length <= max ? text : `…${text.slice(-max)}`
}

function limitLabel(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)}MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`
  return `${bytes} 字节`
}

function failureMessage({ code, signal, stderr, stdout }) {
  const parts = [`脚本退出码 ${code ?? 'null'}${signal ? `（信号 ${signal}）` : ''}`]
  const err = tailText(stderr)
  const out = tailText(stdout, 400)
  if (err) parts.push(`stderr：${err}`)
  if (out) parts.push(`stdout：${out}`)
  if (!err && !out) parts.push('脚本没有输出任何错误信息')
  return parts.join('；')
}

/** 有界缓冲：只保留最后 max 字节，防止脚本刷屏吃内存。 */
function createTailBuffer(max) {
  const chunks = []
  let size = 0
  return {
    push(chunk) {
      chunks.push(chunk)
      size += chunk.length
      while (size > max && chunks.length > 0) {
        const first = chunks[0]
        if (size - first.length >= max) {
          chunks.shift()
          size -= first.length
          continue
        }
        const drop = size - max
        chunks[0] = first.subarray(drop)
        size -= drop
        break
      }
    },
    buffer() {
      return Buffer.concat(chunks)
    },
  }
}

function killTree(child, platform, spawn) {
  if (!child?.pid) return
  try {
    if (platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

function runProcess({
  spawn,
  platform,
  resolved,
  scriptFile,
  cwd,
  env,
  payload,
  timeoutMs,
  stdoutMax,
  stderrMax,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(resolved, [scriptFile], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX 下单独一组，超时才能把脚本派生的 ffmpeg / 子进程一起杀掉。
        detached: platform !== 'win32',
      })
    } catch (error) {
      rejectPromise(error)
      return
    }

    const stdout = createTailBuffer(stdoutMax)
    const stderr = createTailBuffer(stderrMax)
    const timers = []
    let settled = false
    let timedOut = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      for (const handle of timers) clearTimeout(handle)
      fn(value)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child, platform, spawn)
    }, timeoutMs)
    timers.push(timer)
    // 万一 kill 失败（权限/平台差异），不能让一次语音请求永远挂着。
    const hardTimer = setTimeout(() => {
      finish(resolvePromise, {
        code: null,
        signal: '',
        timedOut: true,
        stdout: stdout.buffer(),
        stderr: stderr.buffer(),
      })
    }, timeoutMs + 5000)
    timers.push(hardTimer)

    child.stdout?.on('data', (chunk) => stdout.push(chunk))
    child.stderr?.on('data', (chunk) => stderr.push(chunk))
    child.on('error', (error) => {
      finish(rejectPromise, new Error(`启动解释器失败（${resolved}）：${error.message}`))
    })
    child.on('close', (code, signal) => {
      finish(resolvePromise, {
        code,
        signal,
        timedOut,
        stdout: stdout.buffer(),
        stderr: stderr.buffer(),
      })
    })
    try {
      child.stdin?.on('error', () => {})
      child.stdin?.end(JSON.stringify(payload), 'utf8')
    } catch {}
  })
}

/**
 * 创建脚本运行器。
 *
 * @param {object} [options]
 * @param {Function} [options.spawn] child_process.spawn（测试可注入）
 * @param {Function} [options.fetch] 下载脚本返回的 URL 时用
 * @param {Function} [options.logger]
 * @param {string} [options.tempRoot] 临时目录根（测试可注入）
 * @param {number} [options.maxOutputBytes]
 */
export function createScriptRunner({
  spawn = childProcess.spawn,
  fetch: fetchImpl = globalThis.fetch,
  logger = undefined,
  now = Date.now,
  platform = process.platform,
  env = process.env,
  tempRoot = os.tmpdir(),
  maxOutputBytes = SCRIPT_OUTPUT_MAX_BYTES,
  stdioMaxBytes = SCRIPT_STDIO_MAX_BYTES,
} = {}) {
  const log = (level, message) => {
    try {
      logger?.[level]?.(`companion-mode: ${message}`)
    } catch {}
  }

  const readLimitedFile = (file) => {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return undefined
    }
    if (!stat.isFile() || stat.size === 0) return undefined
    if (stat.size > maxOutputBytes) {
      throw new Error(`脚本产出的文件超过 ${limitLabel(maxOutputBytes)} 上限`)
    }
    return fs.readFileSync(file)
  }

  const download = async (url, timeoutMs) => {
    if (typeof fetchImpl !== 'function') throw new Error('当前环境没有 fetch，脚本返回 URL 时无法下载')
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`下载脚本返回的音频失败：HTTP ${response.status}${detail ? `：${detail.slice(0, 160)}` : ''}`)
    }
    const declared = Number(response.headers?.get?.('content-length') ?? 0)
    if (declared > maxOutputBytes) {
      throw new Error(`脚本返回的音频超过 ${limitLabel(maxOutputBytes)} 上限`)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > maxOutputBytes) {
      throw new Error(`脚本返回的音频超过 ${limitLabel(maxOutputBytes)} 上限`)
    }
    return buffer
  }

  const finalize = (buffer, mimeHint, extHint, source) => {
    const audio = extractAudio(buffer)
    if (!audio) {
      throw new Error(
        `脚本输出的不是可识别的音频（${describePayload(buffer)}）。` +
          'WAV 需要带 RIFF 头；如果拿到的是裸 PCM，请在脚本里补 44 字节 WAV 头再写文件。',
      )
    }
    return {
      buffer: audio.buffer,
      mime: audio.mime || mimeHint || 'audio/mpeg',
      ext: audio.ext || extHint || 'mp3',
      source,
    }
  }

  /**
   * 跑一次脚本。
   * @returns {Promise<{buffer: Buffer, mime: string, ext: string, meta: object}>}
   */
  const run = async ({
    vendor,
    text,
    voiceName = '',
    tone = '',
    apiKey = '',
    endpoint = '',
    model = '',
    // 调用方（引擎/设置桥）会显式传；直接调 runner 时按厂商自己的配置走。
    timeoutMs = vendor?.script?.timeoutMs ?? SCRIPT_TIMEOUT_DEFAULT_MS,
  }) => {
    const check = validateScriptVendor(vendor)
    if (!check.ok) throw new Error(check.error)
    const content = String(text ?? '').trim()
    if (!content) throw new Error('要合成的文本为空')
    if (content.length > SCRIPT_TEXT_MAX) {
      throw new Error(`脚本语音一次最多 ${SCRIPT_TEXT_MAX} 字，当前 ${content.length} 字`)
    }
    const interpreter = String(vendor.script.interpreter).trim()
    const resolved = resolveInterpreter(interpreter, { platform, env })
    if (!resolved) {
      throw new Error(
        `找不到解释器「${interpreter}」。请在设置页填可执行文件的绝对路径；` +
          'WSL 里要装 WSL 自己的 python3（Windows 的 python.exe 读不了 /home 路径），或者改用 node。',
      )
    }

    const limit = clampInt(timeoutMs, SCRIPT_TIMEOUT_MIN_MS, SCRIPT_TIMEOUT_MAX_MS)
    const dir = fs.mkdtempSync(path.join(tempRoot, 'dsh-companion-tts-'))
    const scriptFile = path.join(dir, `adapter.${scriptExtFor(interpreter)}`)
    const outputFile = path.join(dir, 'out.audio')
    const startedAt = now()
    try {
      fs.writeFileSync(scriptFile, vendor.script.code, { mode: 0o600 })
      const payload = {
        text: content,
        voice: String(voiceName ?? ''),
        tone: String(tone ?? ''),
        apiKey: String(apiKey ?? ''),
        endpoint: String(endpoint ?? ''),
        model: String(model ?? ''),
        output: outputFile,
      }
      const childEnv = {
        ...env,
        COMPANION_TTS_OUTPUT: outputFile,
        COMPANION_TTS_VENDOR_ID: String(vendor.id ?? ''),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        NO_COLOR: '1',
      }
      const result = await runProcess({
        spawn,
        platform,
        resolved,
        scriptFile,
        cwd: dir,
        env: childEnv,
        payload,
        timeoutMs: limit,
        stdoutMax: Math.ceil((maxOutputBytes * 4) / 3) + 64 * 1024,
        stderrMax: stdioMaxBytes,
      })
      const elapsedMs = Math.max(0, now() - startedAt)
      const meta = {
        interpreter,
        resolved,
        exitCode: result.code,
        signal: result.signal ?? '',
        elapsedMs,
        stdoutTail: tailText(result.stdout, 200),
        stderrTail: tailText(result.stderr, 200),
      }

      if (result.timedOut) {
        throw new Error(
          `脚本超过 ${Math.round(limit / 1000)} 秒没有结束，已强制终止。` +
            '需要多步轮询的厂商请把超时调大（最多 180 秒），或先检查网络。',
        )
      }
      if (result.code !== 0) throw new Error(failureMessage(result))

      const parsed = parseScriptResult(result.stdout)
      let buffer
      let mimeHint = ''
      let extHint = ''
      let source = ''

      if (parsed) {
        if (parsed.ok === false) {
          throw new Error(`脚本报告失败：${String(parsed.error ?? parsed.message ?? '未给出原因').slice(0, 900)}`)
        }
        const file = typeof parsed.file === 'string' ? parsed.file.trim() : ''
        const inline =
          typeof parsed.base64 === 'string'
            ? parsed.base64
            : typeof parsed.audio === 'string'
              ? parsed.audio
              : typeof parsed.audio?.data === 'string'
                ? parsed.audio.data
                : ''
        if (file) {
          const target = path.isAbsolute(file) ? file : path.resolve(dir, file)
          buffer = readLimitedFile(target)
          if (!buffer) throw new Error(`脚本返回的 file 不存在或为空：${target}`)
          source = 'file'
        } else if (inline.trim()) {
          buffer = decodeBase64Loose(inline)
          if (buffer.length > maxOutputBytes) {
            throw new Error(`脚本返回的 base64 音频超过 ${limitLabel(maxOutputBytes)} 上限`)
          }
          source = 'base64'
        } else if (typeof parsed.url === 'string' && parsed.url.trim()) {
          buffer = await download(parsed.url.trim(), limit)
          source = 'url'
        }
        mimeHint = String(parsed.mime ?? '').trim()
        extHint = String(parsed.ext ?? parsed.format ?? '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '')
      }

      if (!buffer) {
        buffer = readLimitedFile(outputFile)
        if (buffer) source = 'file'
      }
      if (!buffer && result.stdout.length > 0) {
        // 脚本直接把音频写到 stdout（不写文件、不打印 JSON）也认。
        if (extractAudio(result.stdout)) {
          buffer = result.stdout
          source = 'stdout'
        }
      }
      if (!buffer) {
        const stdoutTail = tailText(result.stdout, 300)
        throw new Error(
          '脚本正常结束，但没有生成音频：请把音频写进 output 指定的文件，' +
            `或在 stdout 返回 {"base64":"..."} / {"url":"..."}。${stdoutTail ? `stdout：${stdoutTail}` : ''}`,
        )
      }
      const finalized = finalize(buffer, mimeHint, extHint, source)
      log(
        'info',
        `脚本语音：vendor=${vendor.id} interpreter=${interpreter} source=${source} bytes=${finalized.buffer.length} 耗时=${elapsedMs}ms`,
      )
      return {
        buffer: finalized.buffer,
        mime: finalized.mime,
        ext: finalized.ext,
        meta: { ...meta, source, bytes: finalized.buffer.length },
      }
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  }

  return { run }
}
