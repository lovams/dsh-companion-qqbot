# 本插件注入的提示词总表

> **范围**：只列 `dsh-companion-qqbot` 自己往模型请求里加的东西。
> 宿主的系统提示词、宿主自带工具（终端 / 文件 / 网络…）的定义、项目 `AGENTS.md`、时间上下文
> 都**不算**，也不在本表里。
>
> 本文件是仓库文档，`package.json` 的 `files` 未包含它，不会随 npm 包发布。

## 0. 先看真实内容：一个命令

```bash
node scripts/dump-prompt.mjs                 # 当前配置下完整的系统提示词片段（读真实 store.json）
node scripts/dump-prompt.mjs --sections      # 逐段 + 每段字节数
node scripts/dump-prompt.mjs --tools         # companion_speak / companion_sticker 的定义（原文）
node scripts/dump-prompt.mjs --analysis      # 空闲分析的系统提示词 + user 消息骨架
node scripts/dump-prompt.mjs --data-dir D:\x # 换一份数据目录（默认 $DSH_HOME/companion-mode）
node scripts/dump-prompt.mjs --roll 0.5      # 指定本轮沉默骰子（默认 0.99 = 不命中加强句）
```

脚本只读；`--tools` 会在临时目录挂一次插件、把 `ctx.tools.register` 收到的定义截下来，
所以打印的一定是代码里的原文，不需要在文档里手抄。

## 1. 三类注入点

| 注入点 | 何时进请求 | 注册位置 |
| --- | --- | --- |
| 系统提示词片段 `companion:preset`（order `10250`，关掉插值） | 该预设在的会话，**每次**模型请求 | [agent.js](../agent.js) `ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, interpolate: false, text: () => buildPromptText(...) })` |
| 工具定义 `companion_speak` / `companion_sticker` | 对应开关打开、工具已注册时（见 §3） | [agent.js](../agent.js) `ctx.tools.register(def)`（0.2.3 起没有 `{ when }`，由 `syncTools()` 按开关注册/注销） |
| 空闲分析请求（独立 system + user 消息） | 会话空闲触发，默认 20 分钟一次 | [lib/analyzer.js](../lib/analyzer.js) `buildAnalysisMessages()` + `ANALYSIS_SYSTEM_PROMPT` |

## 2. 系统提示词片段的分段（顺序固定）

段间用两个换行连接，**空段不输出**。分段视图由 `buildPromptSections()`（[lib/prompt.js](../lib/prompt.js)）提供，
拼回整段就是 `buildPromptText()`，两者有单测保证一致。

| # | 段名 | 文案来源 | 出现条件 | 内容摘要 |
| --- | --- | --- | --- | --- |
| 1 | 固定条目 + 回复长度 | `FIXED_ITEM` / `FIXED_ITEM_HOWTO` / `BREVITY_RULES`（[lib/defaults.js](../lib/defaults.js)） | 永远 | 两句之间真的执行 `sleep 1`；一轮 1~2 句 / 40 字，只有明确要长文才展开 |
| 2 | 人设卡 | `buildPersonaBlock()`（[lib/prompt.js](../lib/prompt.js)） | 选中的人设卡正文非空 | `## 人设（卡名）` + 卡正文**原样**（片段关闭了 `{{…}}` 插值） |
| 3 | 当前状态 | `buildStateBlock()` + `stateLines()`（[lib/state.js](../lib/state.js)） | 永远 | 好感度 / 情绪 / 关系三行；破裂时追加 `BROKEN_STATE_TEXT`（[lib/defaults.js](../lib/defaults.js)） |
| 4 | 沉默 | `buildSilenceBlock()`（[lib/silence.js](../lib/silence.js)）+ `SILENCE_*`（[lib/defaults.js](../lib/defaults.js)） | 设置页「允许对方不回复」勾选（默认勾选） | 只输出一个半角空格；好感+情绪 ≤ 1 时追加 11 条场景清单；骰子命中再追加一句「【本轮】你不想接这句话」 |
| 5 | 长期记忆 | `buildMemoryBlock()`（[lib/prompt.js](../lib/prompt.js)，选条策略在 [lib/memory.js](../lib/memory.js)） | 有记忆 | `【长期记忆】` + 按新→旧最多 20 条、总计 1000 字以内 |
| 6 | 表情包 | `buildStickerPromptBlock()`（[lib/sticker.js](../lib/sticker.js)） | 表情包开启**且**目录里扫到图片 | `## 表情包` + 最多 60 个文件名 + 两步用法 + 「一轮最多一张」 |
| 7 | 规则块 | `STACKING_RULES` / `TIME_RULES` / `CONFIDENTIALITY_RULES`；语音开启时再加 `VOICE_TOOL_GUIDE` + `VOICE_TONE_HEAD` + 语气菜单（`toneMenuLines()`，[lib/tones.js](../lib/tones.js)）（[lib/defaults.js](../lib/defaults.js)） | 前三节永远；语音两节只在语音总开关打开时 | 好感×情绪堆叠规则与组合表；`[发送时间 …]` 的用法；保密与「永不输出机制名词」；语音两步流程；13 种语气菜单 |

**什么时候不是插件加的**：宿主在片段之外还会注入它自己的系统提示词、工具列表、运行时上下文；
本片段只是其中 order 10250 的一段（部署人设后缀 10200 之后）。

## 3. 工具定义（只在注册后进请求）

| 工具 | 注册条件（= 可见条件） | 参数 | 文案位置 |
| --- | --- | --- | --- |
| `companion_speak` | `store.ui.voice.enabled === true` | `text`（必填）、`tone`（enum = [lib/tones.js](../lib/tones.js) 的 14 个 id，含 `none`） | [agent.js](../agent.js) `speakTool` |
| `companion_sticker` | `store.ui.sticker.enabled === true && Boolean(dir)` | `name`（必填，来自提示词里的文件名） | [agent.js](../agent.js) `stickerTool` |

0.2.3 起工具注册只有一个参数；插件挂载时同步一次、此后每秒对齐一次开关状态，
`agent/pre-step` 开头再兜底同步。关闭开关会调用 disposer 注销工具。

两个工具的 description 都强调**只准备文件、不负责发送**：拿到 `file_path` 后必须由模型自己调
`qqbot_send_file`（或非 QQ 会话用 `present`）。原因见 [STATE.md](../STATE.md) 第 2 节第 6 条。

## 4. 空闲分析（独立请求，不写进任何会话）

| 部分 | 来源 | 说明 |
| --- | --- | --- |
| system | `ANALYSIS_SYSTEM_PROMPT`（[lib/defaults.js](../lib/defaults.js)） | JSON 契约、好感默认极慢、`relationship` 明牌判定、记忆写法 |
| user | `buildAnalysisMessages()`（[lib/analyzer.js](../lib/analyzer.js)） | 人设卡 / 当前状态 / 既有记忆 / 待分析对话 / 任务；单条 user 消息，内容自包含 |
| 参数 | `ANALYZE_TEMPERATURE = 0.3`、`ANALYZE_TIMEOUT_MS = 30s`、非法 JSON 只重试一次 | 同一文件 |

`--analysis` 会把 system 原文和 user 消息骨架打印出来（占位符代表真实取值）。

## 5. 哪些内容是动态的（影响前缀缓存）

| 每轮可能变化 | 说明 |
| --- | --- |
| 状态块 | 好感 / 情绪 / 关系（分析或手动改档后） |
| 记忆块 | 新增记忆后 |
| 表情包块 | 目录里的文件增删后 |
| 沉默块 | 勾选状态；低档时**每轮重掷骰子**，命中与否会改一次提示词（只影响速度/费用，不影响回复内容） |

其余段落是静态文案。`FIXED_ITEM` 等常量改动后系统提示词会变一次 → 该会话下一次请求的前缀缓存会重算。

## 6. 改文案的流程

1. 改对应常量 / 函数（上表的来源列）；
2. `node scripts/dump-prompt.mjs --sections` 看拼出来的实际效果；
3. `npm test`（[test/prompt.test.mjs](../test/prompt.test.mjs) 断言了段的顺序、关键字与分段视图一致性）；
4. **重启 DSH** —— `lib/*.js` 不热替换（见 [STATE.md](../STATE.md) 第 3 节）。

改动时的几个约定：

- `FIXED_ITEM` 是用户指定的**逐字原文**（两句之间挂 `sleep 1`），不要改。
- 保密块里的「机制名词」清单要和设置页、README 的用词同步，否则模型会换个词说出来。
- 语气菜单、设置页下拉、MiniMax 的 `emotion` 映射都来自同一份 `TONES`（[lib/tones.js](../lib/tones.js)），改一处三处一起变。
- 沉默的边界由 `SILENCE_SCORE_MAX` 决定，场景清单在 `SILENCE_LOW_SIGNALS`，概率表在 `SILENCE_NUDGE_P`。

## 7. 不在这里的东西

- 宿主自带工具的定义与说明（由预设挂载的宿主包提供）。
- 宿主读取的 `AGENTS.md` / 项目说明。
- 设置页的提示文案（[client.js](../client.js) 里的 `S.hint` 等）：只给人看，不进模型请求。
- 时间戳本身：插件只负责往**用户消息末尾**追加 `[发送时间 …]`（[lib/timestamp.js](../lib/timestamp.js)），
  模型看到的说明文字是第 7 段里的 `TIME_RULES`。
