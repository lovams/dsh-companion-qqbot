# 工具集与全工具模式

> 返回[主文档](../README.md)。本页列出聊天模式的工具、0.4.3 新增的全工具模式开关、0.4.4 的挂载自检与兼容性说明，以及聊天模式默认隐藏的工程向工具。相关配置在[预设配置](../cordis.patch.yml)（`cordis.patch.yml`）。

## 聊天模式（默认）

预设默认只向模型展示聊天向工具；工程向工具由 agent 作用域的 deny 名单隐藏，工具定义不会进入每次请求（0.4.3 起这些插件仍挂在预设里，见下一节）。

**默认可见**

| 工具 | 用途 |
| --- | --- |
| 终端（`bash` / `pwsh`，按平台二选一） | 跑命令、看输出；已关掉后台任务 |
| 文件（`read` / `write` / `edit`） | 读写、修改本地文件 |
| 文件检索（`glob` / `grep`） | 按路径找文件、按内容搜 |
| 定时（`schedule_create` / `list` / `view` / `edit`） | 建提醒、查提醒、改提醒 |
| 网页（`web_search` / `web_fetch`） | 搜网页、抓正文 |
| 文件展示（`present`） | 非 QQ 会话里把语音等文件作为交付物展示 |
| 语音（`companion_speak`） | 合成语音，交给 QQ 插件发送；语音总开关关着时不出现 |
| 表情包（`companion_sticker`） | 从本地表情包文件夹挑一张，交给 QQ 插件发送；开关关着或没填目录时不出现 |

## 全工具模式（0.4.3 新增）

**在哪里**：**设置 → 伴侣模式 → 工具** → 打开「全工具模式」。默认关闭，保持聊天向工具。

打开后，伴侣预设像标准预设一样拥有完整工具：

| 工具组 | 工具 / 能力 |
| --- | --- |
| 子 agent / 编排 | `subagent`、`subagent_fork`、`list_agents`、`list_subagent_models`、`wait_agent`、`send_message` |
| 计划模式 | `exit_plan_mode` 与计划规则 |
| goal | `create_goal`、`get_goal`、`update_goal` |
| 后台任务 | `job_output`、`job_list`、`job_kill` |
| todo | `todo_write` |
| 文档 | `document_render`、`document_convert`、`document_recalculate` |
| 技能系统 | `skill` 与技能清单 |
| 插件管理 | `plugin_manager`（宿主有 `profileContext` 时） |
| Cordis 检查 | `cordis_inspect` |
| 其它 | `ask_user_question`、`apply_patch` 等 |

当前标准预设没有启用 `interrupt_agent`（`tool-subagent-control` 配置 `interrupt: false`），也没有挂载 `plugin_market`；本预设与标准保持一致，因此这两个工具不会出现在全工具模式里。`FULL_ONLY_TOOLS` 仍保留它们，作为宿主以后提供时的防御性 deny。

完整名单在[默认配置](../lib/defaults.js)（`lib/defaults.js`）的 `FULL_ONLY_TOOLS`。

### 挂载自检（0.4.4）

设置页只能看到「全工具模式」这个开关，看不到宿主 agent 的作用域里工具到底挂没挂。0.4.4 在「工具」页增加了**挂载自检**：

1. 打开一个伴侣会话并发送一条消息（让它成为运行中的会话），设置页保持打开；
2. 在 **设置 → 伴侣模式 → 工具** 里点 **检查当前挂载**；
3. 结果会列出每个运行中的伴侣会话、实际可见的工具数量，以及 `apply_patch` / `todo_write` / `skill` 等工程向工具是否真的可见。

它读取的是宿主 `agents` 服务里每个 agent 当前的 `ctx.tools.getAll(agent)`，与模型步骤使用的 `ToolStep.capture` 是同一份作用域视图；只读，不调用工具，也不改开关。打开/关闭全工具模式后，等一次模型步骤再检查。

也可以直接在会话里验证：请伴侣调用 `todo_write` 建一个测试待办，或让它在全工具开关关闭再打开后看下一轮是否出现「工具已更新」。自检失败时会把宿主版本或服务错误显示出来，便于排查。

**行为与边界**

- **默认关闭时**：上述工程向工具由 agent 作用域的 deny 名单隐藏，工具定义不进请求。
- **即时切换**：为了即时切换，工程向工具插件仍挂载在预设里。这是全局开关，打开后所有伴侣会话约 1 秒内同步，下一个模型步骤生效，**不需要重启**。
- **提示词里可能残留的固定说明**：因为插件照挂，聊天模式下少数插件自带的固定说明（例如 goal 用法段、技能目录）仍可能出现在提示词里。
- **终端后台任务仍关闭**：两个终端工具保持 `enableRunInBackground: false`；即使打开了全工具模式，终端也不会在后台跑任务。
- **不改变权限**：全工具模式不改变 DSH 的权限模式、审批策略或沙箱设置；写文件、执行命令仍受会话权限设置约束。`plugin_manager` 等强能力请只在信任的会话开启。

**兼容性说明（0.4.3 / 0.4.4）**

- 本版最低支持 DSH 0.3.0-rc.1，不再支持 0.2.x；`tool-document` / `tool-cordis` 随 0.3.x 宿主提供。DSH 0.3.0-rc.3 已移除 workflow / Ralph，预设不再挂载 `workflow-ptc` / `tool-workflow`。
- 0.4.3 的全工具模式曾在 DSH 0.3.0-rc.2 上确认：一个开启全工具模式的伴侣会话，其请求头里包含 `apply_patch`、`todo_write`、`skill`、`workflow` 等 35 个工具（0.4.8 起 workflow 已随宿主移除）。0.4.4 的挂载自检与提示词分层由代码 / 离线用例覆盖，重启后可用这一节的自检复核。0.4.8 的预设加载修复待 DSH 0.4.0-rc.2 重启验收；验证记录见[兼容性](./COMPATIBILITY.md)。

## 聊天模式默认隐藏的工程向工具

下表是 0.4.2 时记录的「不挂」工具与提示词开销，方便对照。0.4.3 起这些工具仍默认隐藏，但改为「挂载 + agent 作用域 deny」：0.4.2 及之前它们直接不挂；0.4.3 起工具定义仍不会进入聊天模式请求，可是上节提到的少数插件固定说明可能留在提示词里，所以实际省下的字符数会比下表估算少一些（未重新统计）。

| 工具组 | 具体工具 | 定义字符（0.4.2 记录） | 为什么聊天模式不需要 |
| --- | --- | ---: | --- |
| 子 agent / 编排 | `subagent`、`subagent_fork`、`list_agents`、`wait_agent`、`send_message`、`list_subagent_models`、`workflow`（0.4.8 已随宿主移除） | 9,339 | 单人聊天用不到委派和编排 |
| 计划模式 | `exit_plan_mode` + 一整段计划规则 | 437 + 2,477 | 伴侣不写代码计划 |
| goal | `create_goal`、`get_goal`、`update_goal` | 1,731 | 跨轮长期目标；聊天由好感 / 记忆承接 |
| 后台任务 | `job_output`、`job_list`、`job_kill` | 1,153 | 已同时关掉终端的后台执行，避免「能起、读不到」的残缺能力 |
| todo | `todo_write` | 856 | 多步任务清单，聊天用不到 |
| 文档 | `document_render`、`document_convert`、`document_recalculate` | 1,813 | 工程向；0.4.8 起不再挂载 0.2.x 的 `office_*` |
| 插件管理 / 市场 | `plugin_manager` 等 | 2,675 | 改 profile 用的，聊天会话不需要 |
| 技能系统 | `skill` + 技能清单 | 332 + 清单 | 技能是开发文档入口，会额外注入一大段清单 |

这 8 组工具的定义 JSON 在 0.4.2 时共约 **1.83 万字符（≈5.1k tokens）**，全部不再进入每次请求的系统提示前缀；加上计划模式规则（2,477 字符）、子 agent 协作说明和技能清单，实际省得更多。0.4.2 测得工具定义总量大约从 3 万字符降到 1.1 万字符。

0.4.3 起另有默认隐藏的工具：`apply_patch`、`ask_user_question`、`cordis_inspect`，以及新宿主的 `document_*`；它们同样只在全工具模式下可见，字符数未重新统计。`FULL_ONLY_TOOLS` 里还保留 `plugin_market`、`interrupt_agent` 等名字，但当前预设不挂载它们。

## 怎么改

工具列表写在[预设配置](../cordis.patch.yml)（`cordis.patch.yml`）。想临时多给聊天会话一些能力，优先用设置页的「全工具模式」开关；确实要永久增减预设挂载的插件，按 DSH preset 的插件写法修改该文件，重启 DSH 后生效。全工具模式下可见的工具名由 `FULL_ONLY_TOOLS` 控制，改它属于插件开发，见[开发与发布](./DEVELOPMENT.md)。
