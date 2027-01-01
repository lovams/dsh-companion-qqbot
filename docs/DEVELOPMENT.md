# 开发与发布

> 返回[主文档](../README.md)。兼容性记录见[兼容性](./COMPATIBILITY.md)，提示词对照见[提示词总表](../PROMPTS.md)，历史实现与验证记录见[开发历史](../HISTORY.md)。

## 目录结构

```
dsh-companion-qqbot/
  package.json           # dsh.bundle.patch / dsh.client / engines.dsh / MIT
  cordis.patch.yml       # 两行：宿主插件 + 「伴侣模式」预设（默认聊天向工具 + 全工具模式遮罩）
  index.js               # 宿主插件：存储、会话采集、调度、设置页桥
  agent.js               # 预设内插件：稳定系统提示词 + 运行时上下文 + 语音 / 表情包工具 + 全工具模式遮罩
  client.js              # 设置页 UI（settings.section），七个标签页
  lib/
    analyzer.js          # 空闲分析与记忆复盘：输入拼装、严格 JSON、重试、应用
    archive.js           # 音频容器解包：厂商返回 tar / zip / gz 时取出真正的音频
    bridge.js            # /api/companion-mode/* 路由与全部动作
    buckets.js           # 数据桶键：userKey::cardId（本机桶是裸卡片 id）
    cards.js             # 人设卡与内置模板的统一查询（模板不占自定义卡名额）
    defaults.js          # 固定条目、回复长度、档位文案、内置模板、堆叠规则、上限、全工具名单
    identity.js          # 只读 qqbot 的 model-prefs.json / members-*.json 解析会话属于谁
    memory.js            # 记忆写入、近似去重、淘汰、注入预算
    memory-review.js     # 记忆复盘：请求拼装、输出解析、应用与安全阀、退避
    migrate.js           # 0.3.x → 0.4.0：补会话身份、把旧共享数据复制给最近活跃的私聊用户
    prompt.js            # 两层提示词组装：稳定系统提示词 + 动态运行时上下文（固定顺序）
    scheduler.js         # 每分钟扫描：每日情绪重掷 + 到期补跑
    script-vendor.js     # 自定义厂商脚本适配器：解释器探测、子进程契约、Python/Node 模板
    session-events.js    # 会话记录归一化与事件回放（实时采集和日志恢复共用同一套规则）
    silence.js           # 沉默开关：阈值、概率表、提示词块
    state.js             # 好感 / 破裂 / 情绪纯状态机（含 4/5 档门控与按人设卡的初始状态配置）
    sticker.js           # 表情包：扫描目录、按名字选图、复制进发送目录
    store.js             # JSON 快照 + 会话日志 + 参考音频分文件 + 原子写/损坏容错
    timestamp.js         # QQ 用户消息时间戳（只追加，不破坏前缀缓存）
    timer.js             # 可选的宿主 timer 服务，缺失时回退到 Node setInterval
    tones.js             # 13 种预制语气 + MiniMax emotion 映射
    tools-diag.js        # 全工具挂载自检：读活 agent 作用域里实际可见的工具名
    tts.js               # 5 个内置脚本 + 合成引擎（含 MiniMax 同步链路）
    util.js              # 无第三方依赖的小工具
    vendor.js            # 自定义厂商 JSON 模板：编译、占位符、响应取值、旧配置迁移
    voice.js             # 落盘目录与交给模型的下一步指令
  scripts/
    dump-prompt.mjs      # 打印本插件真实注入的提示词（--sections / --tools / --analysis / --review / --user 等）
  docs/                  # 主题文档（安装、更新、排障、兼容性、工具、语音等）
  examples/tts/          # 真实 TTS 测试样例与说明
  PROMPTS.md             # 本插件注入的提示词总表（哪一段、来自哪、何时出现）
  test/                  # node:test，假时钟 / 假随机 / 假模型，全程离线
```

## 测试与调试

```bash
npm test                              # node --test test/*.test.mjs
node scripts/dump-prompt.mjs --sections   # 看系统提示词与运行时上下文两层的真实分段
```

测试覆盖状态机边界、4/5 档门控、破裂两步回暖、每日重掷、记忆去重与容量、分析触发与跳过、非法输出重试、提示词顺序与长度/表情包块、沉默概率表与提示词条件、表情包扫描与复制、卡片 CRUD 与级联删除、TTS 字段映射与语气落位、MiniMax 同步接口（hex/base64 两种返回）与 tar 解包、自定义厂商 JSON 模板（编译/占位符/响应取值/旧配置迁移）、投递通道探测，以及 0.4.0 的桶键与回落、身份解析与缓存、旧数据迁移、记忆复盘（触发/契约/安全阀/退避/并发写入）、按用户取提示词、设置页按 `bucketId` 操作与宿主插件启动链路；0.4.3 另覆盖内置模板（启用、档位覆盖与恢复、不可删除、不占自定义卡名额）和全工具模式（agent 作用域 deny / 撤罩、运行中切换、补丁不再挂载 workflow / tool-office 的静态守卫、设置页入口）；0.4.4 另覆盖两层提示词组装与旧宿主单片段回落、沉默骰子只改运行时上下文、挂载自检的过滤/作用域/错误分支、设置页完整模板预览与自检入口；0.4.5 另覆盖初始好感 1、按默认桶 / 自定义卡 / 内置模板覆盖初始好感与情绪分布、每日重掷按卡配置、已有桶不改写、store 规整与设置页入口；0.4.6 另覆盖设置页不再出现桶 / 隔离 / 当前倾向 / 默认语气等表述，以及内置厂商不再回退通用 API-KEY。全部离线，不需要 key。

`scripts/dump-prompt.mjs` 只包含本插件自己贡献的部分：系统提示词片段 `companion:preset`、运行时上下文 `companion:runtime`、空闲分析请求、记忆复盘请求，以及 `companion_speak` / `companion_sticker` 两个工具的定义；宿主自带的系统提示词、完整工具定义和模型响应不在范围内。

- 直接运行：输出系统提示词与运行时上下文两层（读取真实 `store.json`）；宿主没有 `systemPrompt.context` 时两层会合并在 `companion:preset`。
- `--sections`：逐层、逐段打印，带层级、段名与字节数。
- `--tools`：打印两个伴侣工具的定义（`description` + 参数 JSON Schema）；看起来像挂载了一次 apply，但会在临时目录执行，不碰真实数据。
- `--analysis` / `--review`：打印空闲分析 / 记忆复盘的请求骨架。
- `--all`：上面全部。
- 数据与参数：默认读 `$DSH_HOME/companion-mode`（即 `~/.dsh/companion-mode`）；`--data-dir` 换一份数据目录；`--roll 0.5` 指定本轮沉默骰子（默认 0.99）；`--user qqbot:<appId>:c2c:<openid>` 按某个 QQ 用户的数据桶组装（默认本机桶）；`--help` 查看脚本头部说明。

## 数据目录（调试用）

默认数据目录是 `$DSH_HOME/companion-mode`（未设 `DSH_HOME` 时为 `~/.dsh/companion-mode`）。各文件的用途、写入方式与外发范围见[数据与隐私](./PRIVACY.md)。调试时不建议直接改 `store.json`，可用 `scripts/dump-prompt.mjs` 只读查看；`--data-dir` 可指向一份独立数据目录。

## 发布到 npm（维护者）

GitHub 和 npm 是两条独立渠道：`git push` 只更新仓库，**不会**改 npm 上的包。npm 用户（以及插件页的「更新」按钮）读的是 npm registry，所以每次想让用户拿到新版本，都得重新 `npm publish`。

```bash
# 1. 改完先跑测试
npm test

# 2. 提交并推送 GitHub
git add -A
git commit -m "feat: ..."
git push

# 3. 升版本号（patch / minor / major），会改 package.json 并打 git tag
npm version patch
git push --follow-tags

# 4. 发布到 npm
npm publish
```

- 版本号必须比 npm 上已有的最新版大，否则 `npm publish` 会拒绝（版本已存在）；发之前可用 `npm view dsh-companion-qqbot version` 看线上版本。
- npm 包页面和 README 来自发布的 tarball，所以**改了 README 也要重新 publish**，npm 页面才会更新。`docs/` 与 `PROMPTS.md` 现在也会进入 npm 包，改这些文档同样需要重新 publish 才会上 npm。
- 只在 GitHub 上更新、不 publish，npm 用户就停在旧版；想让人先试新代码，可以让他们装 `github:lovams/dsh-companion-qqbot` 或本地 tgz。
- `package.json` 的 `files` 决定包里带什么；`test/`、`STATE.md`、`HISTORY.md`、`scripts/` 不会进 npm 包（以 `package.json` 的 `files` 为准）。
