#!/usr/bin/env node
/**
 * 打印「本插件」真正注入模型请求的提示词，便于对照 [PROMPTS.md](../PROMPTS.md) 改动。
 *
 * 只包含 dsh-companion-qqbot 自己贡献的部分：
 *   - 稳定系统提示词片段 `companion:preset`（固定条目/人设/全工具说明/规则）
 *   - 动态运行时上下文 `companion:runtime`（状态/沉默/长期记忆/表情包）
 *   - 空闲分析请求（系统提示词 + user 消息骨架）
 *   - 两个工具定义（companion_speak / companion_sticker）
 * 宿主自带的系统提示词、工具定义、时间上下文都不在这个脚本的范围内。
 *
 * 用法（在仓库根目录）：
 *   node scripts/dump-prompt.mjs                 # 完整系统提示词（读真实 store.json）
 *   node scripts/dump-prompt.mjs --sections      # 逐层、逐段打印，带段名与字节数
 *   node scripts/dump-prompt.mjs --analysis      # 空闲分析的系统提示词 + user 消息骨架
 *   node scripts/dump-prompt.mjs --tools         # 两个工具的定义（description + 参数 JSON Schema）
 *   node scripts/dump-prompt.mjs --all           # 上面全部
 *   node scripts/dump-prompt.mjs --data-dir D:\x # 换一份数据目录（默认 $DSH_HOME/companion-mode）
 *   node scripts/dump-prompt.mjs --roll 0.5      # 指定本轮沉默骰子（默认 0.99 = 不命中加强句）
 *   node scripts/dump-prompt.mjs --user qqbot:…  # 按某个 QQ 用户的数据桶组装（默认本机桶）
 *   node scripts/dump-prompt.mjs --review        # 记忆复盘请求的系统提示词 + user 消息骨架
 *
 * 只读：`--tools` 会在临时目录挂一次插件的 `apply()`，不碰真实数据。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply as applyAgentPlugin } from '../agent.js'
import { buildAnalysisMessages } from '../lib/analyzer.js'
import { ANALYSIS_SYSTEM_PROMPT, MEMORY_REVIEW_SYSTEM_PROMPT } from '../lib/defaults.js'
import { buildMemoryReviewMessages } from '../lib/memory-review.js'
import { buildPromptSegments, buildRuntimeContextText, buildSystemPromptText } from '../lib/prompt.js'
import { createStore, resolveDataDir } from '../lib/store.js'

function parseArgs(argv) {
  const options = {
    dataDir: '',
    userKey: '',
    roll: 0.99,
    sections: false,
    analysis: false,
    review: false,
    tools: false,
    all: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--sections') options.sections = true
    else if (arg === '--analysis') options.analysis = true
    else if (arg === '--review') options.review = true
    else if (arg === '--tools') options.tools = true
    else if (arg === '--all') options.all = true
    else if (arg === '--data-dir') {
      options.dataDir = String(argv[index + 1] ?? '')
      index += 1
    } else if (arg === '--roll') {
      const value = Number(argv[index + 1])
      options.roll = Number.isFinite(value) ? value : options.roll
      index += 1
    } else if (arg === '--user') {
      options.userKey = String(argv[index + 1] ?? '')
      index += 1
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    }
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
if (options.all) {
  options.sections = true
  options.analysis = true
  options.review = true
  options.tools = true
}
if (options.help) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].split('/**')[1])
  process.exit(0)
}

const dir = options.dataDir ? path.resolve(options.dataDir) : resolveDataDir()
process.stderr.write(`# 数据目录：${dir}\n`)

const snapshot = createStore({ dir }).read()
const promptOptions = { silenceRoll: options.roll, userKey: options.userKey || undefined }

if (options.sections) {
  const segments = buildPromptSegments(snapshot, promptOptions)
  for (const section of segments) {
    const bytes = Buffer.byteLength(section.text, 'utf8')
    const layer = section.layer === 'system' ? '系统提示词' : '运行时上下文'
    process.stdout.write(`\n===== [${layer}] ${section.name}（${bytes} 字节）=====\n${section.text}\n`)
  }
  const total = Buffer.byteLength(segments.map((section) => section.text).join('\n\n'), 'utf8')
  process.stderr.write(`# 合计 ${total} 字节（空段落不输出，段间两个换行）\n`)
} else if (!options.analysis && !options.review && !options.tools) {
  process.stdout.write('===== 系统提示词 · companion:preset =====\n')
  process.stdout.write(`${buildSystemPromptText(snapshot, promptOptions)}\n`)
  process.stdout.write('\n===== 运行时上下文 · companion:runtime =====\n')
  process.stdout.write(`${buildRuntimeContextText(snapshot, promptOptions)}\n`)
  process.stderr.write('# 0.2.x 没有 systemPrompt.context 时，这两部分会合并到 companion:preset。\n')
}

if (options.analysis) {
  process.stdout.write('\n===== 空闲分析 · 系统提示词 =====\n')
  process.stdout.write(`${ANALYSIS_SYSTEM_PROMPT}\n`)
  process.stdout.write('\n===== 空闲分析 · user 消息骨架（占位符代表真实取值）=====\n')
  const sample = buildAnalysisMessages({
    transcript: '<这段对话，user 是对方，assistant 是你>',
    cardBody: '<当前人设卡正文>',
    cardName: '<人设卡名称>',
    state: { affection: 1, emotion: 2, broken: false },
    memories: [{ id: 'm1', content: '<既有长期记忆>' }],
  })
  process.stdout.write(`${sample.map((message) => message.content.map((part) => part.text).join('')).join('\n---\n')}\n`)
}

if (options.review) {
  process.stdout.write('\n===== 记忆复盘 · 系统提示词 =====\n')
  process.stdout.write(`${MEMORY_REVIEW_SYSTEM_PROMPT}\n`)
  process.stdout.write('\n===== 记忆复盘 · user 消息骨架（占位符代表真实取值）=====\n')
  const sample = buildMemoryReviewMessages({
    cardName: '<人设卡名称>',
    memories: [
      { content: '<既有长期记忆 m1>' },
      { content: '<既有长期记忆 m2>' },
    ],
  })
  process.stdout.write(`${sample.map((message) => message.content.map((part) => part.text).join('')).join('\n---\n')}\n`)
}

if (options.tools) {
  // 用假 ctx 挂一次预设插件，把 ctx.tools.register 收到的定义截下来：
  // 这样打印的是代码里的原文，不用在文档里手抄一份。两个开关默认关闭，
  // 0.2.3 起工具改为「开关打开才注册」，所以先往临时 store 里写一份打开的设置。
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-dump-'))
  const seed = createStore({ dir: tempDir })
  await seed.mutate((state) => {
    state.ui.voice.enabled = true
    state.ui.sticker = { enabled: true, dir: tempDir }
    return state
  })
  const captured = []
  const noop = () => () => {}
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    get: () => undefined,
    effect: (fn) => {
      try {
        fn()
      } catch {}
      return () => {}
    },
    on: noop,
    interval: noop,
    tools: {
      register: (definition) => {
        captured.push(definition)
        return () => {}
      },
    },
    systemPrompt: { section: noop, context: noop },
  }
  applyAgentPlugin(ctx, { dataDir: tempDir, home: tempDir })
  process.stdout.write('\n===== 本插件注册的工具定义 =====\n')
  for (const tool of captured) {
    process.stdout.write(`\n----- ${tool.name} -----\n${tool.description}\n\n参数：\n${JSON.stringify(tool.parameters, null, 2)}\n`)
  }
}
