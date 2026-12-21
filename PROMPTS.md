# 本插件注入的提示词总表

> **范围**：只列 `dsh-companion-qqbot` 自己往模型请求里加的东西。
> 宿主的系统提示词、宿主自带工具（终端 / 文件 / 网络…）的定义、项目 `AGENTS.md`、时间上下文
> 都**不算**，也不在本表里。
>
> 本文件是仓库文档，也随 npm 包发布（`package.json` 的 `files` 包含它）。

## 0. 先看真实内容：一个命令

```bash
node scripts/dump-prompt.mjs                 # 系统提示词 + 运行时上下文（读真实 store.json）
node scripts/dump-prompt.mjs --sections      # 逐层、逐段 + 每段字节数
node scripts/dump-prompt.mjs --tools         # companion_speak / companion_sticker 的定义（原文）
node scripts/dump-prompt.mjs --analysis      # 空闲分析的系统提示词 + user 消息骨架
node scripts/dump-prompt.mjs --review        # 记忆复盘的系统提示词 + user 消息骨架
node scripts/dump-prompt.mjs --user 'qqbot:<appId>:c2c:<openid>'   # 按某个 QQ 用户的数据桶 dump
node scripts/dump-prompt.mjs --data-dir D:\x # 换一份数据目录（默认 $DSH_HOME/companion-mode）
node scripts/dump-prompt.mjs --roll 0.5      # 指定本轮沉默骰子（默认 0.99 = 不命中加强句）
```

0.4.0 起数据按「用户::人设卡」分桶，`--user` 用来指定看某个 QQ 用户（或 `qqbot:…:group:…` 的某个群）的提示词；不传就是本机桶。

脚本只读；`--tools` 会在临时目录挂一次插件、把 `ctx.tools.register` 收到的定义截下来，
所以打印的一定是代码里的原文，不需要在文档里手抄。

0.3.x 已把动态内容交给 DSH 的运行时上下文；脚本默认按「系统提示词 / 运行时上下文」两层分开打印。
0.2.x 没有 `systemPrompt.context()`，插件会自动把两层合并进 `companion:preset`，与 0.4.3 及更早版本的行为一致。

## 1. 五类注入点

| 注入点 | 何时进请求 | 注册位置 |
| --- | --- | --- |
| 系统提示词片段 `companion:preset`（order `10250`，关掉插值） | 该预设在的会话，**每次**模型请求 | [agent.js](./agent.js) `ctx.systemPrompt.section({ ... text: () => buildSystemPromptText(...) })`；0.2.x 没有 context() 时回落到 `buildPromptText(...)` |
| 运行时上下文 `companion:runtime`（order `300`，关掉插值，`required`） | 该预设在的会话，每次模型请求求值；DSH 只在内容变化时写入一条 user-role 快照 | [agent.js](./agent.js) `ctx.systemPrompt.context({ name: RUNTIME_CONTEXT_NAME, ... text: () => buildRuntimeContextText(...) })` |
| 工具定义 `companion_speak` / `companion_sticker` | 对应开关打开、工具已注册时（见 §3） | [agent.js](./agent.js) `ctx.tools.register(def)`（0.2.3 起没有 `{ when }`，由 `syncTools()` 按开关注册/注销） |
| 空闲分析请求（独立 system + user 消息） | 会话空闲触发，默认 20 分钟一次 | [lib/analyzer.js](./lib/analyzer.js) `buildAnalysisMessages()` + `ANALYSIS_SYSTEM_PROMPT` |
| 记忆复盘请求（独立 system + user 消息） | 该数据桶每新增 50 条记忆触发一次；也可在设置页手动触发 | [lib/analyzer.js](./lib/analyzer.js) `reviewBucket()` + `MEMORY_REVIEW_SYSTEM_PROMPT`（[lib/defaults.js](./lib/defaults.js)） |

## 2. 两层的分段（顺序固定）

稳定的固定条目、人设、全工具说明与规则放在**系统提示词**；状态、沉默骰子、长期记忆、表情包放在**运行时上下文**。
段间用两个换行连接，**空段不输出**。`buildPromptSegments()`（[lib/prompt.js](./lib/prompt.js)）返回每段的 `layer`（`system` / `context`）；
`buildSystemPromptText()` 与 `buildRuntimeContextText()` 分别拼两层；旧接口 `buildPromptSections()` / `buildPromptText()` 仍按原顺序拼出完整贡献。

| # | 层 | 段名 | 文案来源 | 出现条件 | 内容摘要 |
| --- | --- | --- | --- | --- | --- |
| 1 | 系统提示词 | 固定条目 + 回复长度 | `FIXED_ITEM` / `FIXED_ITEM_HOWTO` / `BREVITY_RULES`（[lib/defaults.js](./lib/defaults.js)） | 永远 | 两句之间真的执行 `sleep 1`；一轮 1~2 句 / 40 字，只有明确要长文才展开 |
| 2 | 系统提示词 | 人设卡 | `buildPersonaBlock()`（[lib/prompt.js](./lib/prompt.js)） | 选中的人设卡正文非空 | `## 人设（卡名）` + 卡正文**原样**（两层都关闭了 `{{…}}` 插值） |
| 3 | 系统提示词 | 全工具模式 | `buildFullToolsBlock()`（[lib/prompt.js](./lib/prompt.js)） | 设置页「工具 → 全工具模式」打开（`ui.tools.full === true`） | 全工具模式下「任务优先、日常仍守短句与人设」的边界；关闭时整段省略 |
| 4 | 运行时上下文 | 当前状态 | `buildStateBlock()` + `stateLines()`（[lib/state.js](./lib/state.js)） | 永远 | 好感度 / 情绪 / 关系三行；破裂时追加 `BROKEN_STATE_TEXT`（[lib/defaults.js](./lib/defaults.js)） |
| 5 | 运行时上下文 | 沉默 | `buildSilenceBlock()`（[lib/silence.js](./lib/silence.js)）+ `SILENCE_*`（[lib/defaults.js](./lib/defaults.js)） | 设置页「允许对方不回复」勾选（默认勾选） | 只输出一个半角空格；好感+情绪 ≤ 1 时追加 11 条场景清单；骰子命中再追加一句「【本轮】你不想接这句话」 |
| 6 | 运行时上下文 | 长期记忆 | `buildMemoryBlock()`（[lib/prompt.js](./lib/prompt.js)，选条策略在 [lib/memory.js](./lib/memory.js)） | 有记忆 | `【长期记忆】` + 按新→旧最多 20 条、总计 1000 字以内；桶里最多存 100 条，每新增 50 条触发一次记忆复盘（§5） |
| 7 | 运行时上下文 | 表情包 | `buildStickerPromptBlock()`（[lib/sticker.js](./lib/sticker.js)） | 表情包开启**且**目录里扫到图片 | `## 表情包` + 最多 60 个文件名 + 两步用法 + 「一轮最多一张」 |
| 8 | 系统提示词 | 规则块 | `STACKING_RULES` / `TIME_RULES` / `CONFIDENTIALITY_RULES`；语音开启时再加 `VOICE_TOOL_GUIDE` + `VOICE_TONE_HEAD` + 语气菜单（`toneMenuLines()`，[lib/tones.js](./lib/tones.js)）（[lib/defaults.js](./lib/defaults.js)） | 前三节永远；语音两节只在语音总开关打开时 | 好感×情绪堆叠规则与组合表；`[发送时间 …]` 的用法；保密与「永不输出机制名词」；语音两步流程；13 种语气菜单 |

**为什么分层**：DSH 只要发现某个系统提示词片段的文本变了，就会在会话历史里追加一条「系统提示词更新」；
0.4.3 及更早版本把每轮重掷的沉默骰子和状态、记忆都放进了同一个 `companion:preset`，所以看起来「每次对话都在改系统提示词」。
0.4.4 起，稳定的系统提示词只在改人设/规则/全工具开关时更新；状态、沉默、记忆、表情包变化只产生一条运行时上下文快照。

**什么时候不是插件加的**：宿主在两层之外还会注入它自己的系统提示词、工具列表、运行时上下文；
本插件只贡献一个系统片段（order 10250，部署人设后缀 10200 之后）和一个运行时上下文（order 300）。

## 3. 工具定义（只在注册后进请求）

| 工具 | 注册条件（= 可见条件） | 参数 | 文案位置 |
| --- | --- | --- | --- |
| `companion_speak` | `store.ui.voice.enabled === true` | `text`（必填）、`tone`（enum = [lib/tones.js](./lib/tones.js) 的 14 个 id，含 `none`） | [agent.js](./agent.js) `speakTool` |
| `companion_sticker` | `store.ui.sticker.enabled === true && Boolean(dir)` | `name`（必填，来自提示词里的文件名） | [agent.js](./agent.js) `stickerTool` |

0.2.3 起工具注册只有一个参数；插件挂载时同步一次、此后每秒对齐一次开关状态，
`agent/pre-step` 开头再兜底同步。关闭开关会调用 disposer 注销工具。

两个工具的 description 都强调**只准备文件、不负责发送**：拿到 `file_path` 后必须由模型自己调
`qqbot_send_file`（或非 QQ 会话用 `present`）。原因见 [HISTORY.md](./HISTORY.md) 第 2 节第 6 条。

预设里还挂载了标准预设的工程向工具（子 agent / workflow / plan / goal / todo / job / 文档 / skill / plugin / cordis 等）。聊天模式下，`agent.js` 在**每个 agent 的作用域**用 `ctx.tools.restrict({ deny: FULL_ONLY_TOOLS })` 隐藏这些名字；`ui.tools.full === true` 时撤销遮罩。`FULL_ONLY_TOOLS` 定义在 [lib/defaults.js](./lib/defaults.js)。工具定义与 guidance 会随遮罩变化；某些工具插件用 `systemPrompt.section()` 注册的固定说明（如 `tool:goal`、`tool:workflow`）和技能目录不随工具限制消失，这是聊天模式仍可能看到的内容。

设置页「工具 → 挂载自检」通过 [lib/tools-diag.js](./lib/tools-diag.js) 读取活 agent 的 `ctx.tools.getAll(agent)`，
显示每个顶层伴侣会话当前真正可见的工具名。它只读，不调用工具，也不改开关。

## 4. 空闲分析（独立请求，不写进任何会话）

| 部分 | 来源 | 说明 |
| --- | --- | --- |
| system | `ANALYSIS_SYSTEM_PROMPT`（[lib/defaults.js](./lib/defaults.js)） | JSON 契约、好感默认极慢、`relationship` 明牌判定、记忆写法 |
| user | `buildAnalysisMessages()`（[lib/analyzer.js](./lib/analyzer.js)） | 人设卡 / 当前状态 / 既有记忆 / 待分析对话 / 任务；单条 user 消息，内容自包含 |
| 参数 | `ANALYZE_TEMPERATURE = 0.3`、`ANALYZE_TIMEOUT_MS = 30s`、非法 JSON 只重试一次 | 同一文件 |

`--analysis` 会把 system 原文和 user 消息骨架打印出来（占位符代表真实取值）。

分析写进的新记忆会累加复盘进度（按去重后真正写入的条数）；每新增 50 条触发一次记忆复盘（见 §5）。单桶记忆上限 100 条，超出按时间淘汰最旧的。

## 5. 记忆复盘（独立请求）

把「流水账」整理成「长期档案」：这一节只描述**请求本身**，触发与应用的逻辑在 [lib/memory-review.js](./lib/memory-review.js) 与 [lib/analyzer.js](./lib/analyzer.js) `reviewBucket()`。

| 部分 | 来源 | 说明 |
| --- | --- | --- |
| system | `MEMORY_REVIEW_SYSTEM_PROMPT`（[lib/defaults.js](./lib/defaults.js)） | 只输出一个 JSON 对象；三条动作（删除 / 压缩 / 保留）与判断标准写死；输出契约 `{drop, merge, reason}` |
| user | `buildMemoryReviewMessages()`（[lib/memory-review.js](./lib/memory-review.js)） | `## 人设`（只有名称）+ `## 既有长期记忆（共 N 条，按时间从旧到新）`（`m1. …` 逐行）+ `## 任务`；**只有记忆列表**，没有对话原文、没有当前状态 |
| 参数 | `MEMORY_REVIEW_TEMPERATURE = 0.2`、`MEMORY_REVIEW_TIMEOUT_MS = 30s`、`MEMORY_REVIEW_MAX_TOKENS = 1200` | 非法 JSON 只重试一次（追加一条 assistant + 一条「只输出 JSON」的 user） |

**输出契约**：

```json
{"drop": ["m3"], "merge": [{"ids": ["m1", "m2"], "content": "合并后的一句话"}], "reason": "一句话说明"}
```

- `drop`：要直接删除的编号；`merge`：要合并 / 压缩的编号组与新内容（每组至少 1 个编号，content ≤ 80 字）；`reason` ≤ 60 字（应用时只用来展示）。
- 同一条最多出现在 `drop` 或 `merge` 其中一处；重复出现时按 `merge` 处理。
- 编号只对应**这次请求看到的列表**（按 id 映射，不按位置），复盘期间新写入的记忆原样保留。

**触发与安全阀**（写在这里是为了改文档时能对上）：

- 触发：`reviews[bucketId].sinceReview` 每新增一条记忆 +1，达到 50 到期；成功后扣掉请求开始时看过的进度；没有 `reviews` 记录但记忆已到 50 条的桶也算到期一次（升级后先整理存量）。
- 安全阀：自动复盘一次最多移除 80%、至少保留 3 条；手动「立即复盘」对小桶放宽到至少保留 1 条（`applyMemoryReview(..., {minKeep})`）。另有两条防「整篇重写」：单条改写上限 50%（`ceil(before × 0.5)`；手动 minKeep=1 时放宽到 `before - 1`），以及参与多条合并的条目上限 80%（`ceil(before × 0.8)`，防止 100 条拆成 50 组两两合并）。
- 合并结果与未参与整理的记忆重复时，整组按删除计入 `dropped`（条数、删除数、合并数三者对得上）。
- 手动复盘没有撤销：设置页在记忆数 > 20 时会再确认一次（模型最多删 80%），条数少的桶直接执行。
- 失败重试：5 分钟起，连续失败每次翻倍，封顶 6 小时；手动「立即复盘」不受退避限制。
- 关闭「空闲分析」后自动复盘停止；手动复盘仍可用。

`--review` 会把 system 原文和 user 消息骨架打印出来。

## 6. 哪些内容是动态的（影响提示词更新与前缀缓存）

| 每轮可能变化 | 所在层 | 说明 |
| --- | --- | --- |
| 状态块 | 运行时上下文 | 好感 / 情绪 / 关系（分析或手动改档后）；按当前会话所属用户的数据桶取 |
| 记忆块 | 运行时上下文 | 新增记忆后（或记忆复盘整理后）；按当前会话所属用户的数据桶取 |
| 表情包块 | 运行时上下文 | 目录里的文件增删后 |
| 沉默块 | 运行时上下文 | 勾选状态；低档时**每轮重掷骰子**，命中与否只改运行时上下文（不再让 `companion:preset` 整段更新） |
| 全工具模式段 + 工具集合 | 系统提示词 + 工具定义 | 设置页切换 `ui.tools.full` 后：系统提示词多/少「全工具模式」段，工程向工具的定义与 guidance 出现/隐藏（约 1 秒内同步，下一模型步骤生效） |
| 人设 / 规则 / 固定条目 | 系统提示词 | 改人设卡、固定常量或相关开关后才会变 |

对单个会话来说，稳定的 `companion:preset` 只要人设/规则/全工具开关不变，字节就保持稳定，有利于系统提示词前缀缓存。
DSH 只在运行时上下文内容变化时，于当前对话尾部追加一条 user-role 快照；它不会把上游历史里已经发出的 `companion:preset` 重写一遍。
`FIXED_ITEM` 等常量改动后系统提示词会变一次 → 该会话下一次请求的前缀缓存会重算。

**0.4.0 起：同一份模板、不同数据桶。** 同一张卡片的正文和规则对所有用户相同；状态块、记忆块按「当前会话所属用户」（`userKey::cardId`）从运行时上下文取，所以不同的 QQ 用户 / 群看到不同的状态与记忆。
0.2.x 没有运行时上下文接口时会回落到单个系统片段，行为回到 0.4.3 及更早版本。

## 7. 改文案的流程

1. 改对应常量 / 函数（上表的来源列）；
2. `node scripts/dump-prompt.mjs --sections` 看系统提示词与运行时上下文两层的实际效果；
3. `npm test`（[test/prompt.test.mjs](./test/prompt.test.mjs) 断言了段的顺序、关键字与分段视图一致性）；
4. **重启 DSH** —— `lib/*.js` 不热替换（见 [HISTORY.md](./HISTORY.md) 第 3 节）。

改动时的几个约定：

- `FIXED_ITEM` 是用户指定的**逐字原文**（两句之间挂 `sleep 1`），不要改。
- 保密块里的「机制名词」清单要和设置页、README 的用词同步，否则模型会换个词说出来。
- 语气菜单与 MiniMax 的 `emotion` 映射都来自同一份 `TONES`（[lib/tones.js](./lib/tones.js)），改一处两处一起变；设置页不再提供默认语气选项。
- 沉默的边界由 `SILENCE_SCORE_MAX` 决定，场景清单在 `SILENCE_LOW_SIGNALS`，概率表在 `SILENCE_NUDGE_P`。

## 8. 不在这里的东西

- 宿主自带工具的定义与说明（由预设挂载的宿主包提供）；聊天模式下工程向工具的定义会被 agent 作用域 deny 隐藏，但部分插件自己的固定说明/技能目录仍可能出现在提示词里。
- 宿主读取的 `AGENTS.md` / 项目说明。
- 设置页的提示文案（[client.js](./client.js) 里的 `S.hint` 等）：只给人看，不进模型请求。
- 时间戳本身：插件只负责往**用户消息末尾**追加 `[发送时间 …]`（[lib/timestamp.js](./lib/timestamp.js)），
  模型看到的说明文字是第 7 段里的 `TIME_RULES`。
