# 语音（可选）

> 返回[主文档](../README.md)。表情包见[表情包](./STICKERS.md)；数据外发范围见[数据与隐私](./PRIVACY.md)。

总开关默认关闭。关着的时候不会加载任何语音实现，模型也看不到语音工具。

打开方式：**设置 → 伴侣模式 → 语音** → 打开「启用语音」→ 选脚本、填音色名称和 API-KEY → 点「试听」。

点「合成」会生成一个播放器，按播放键试听。厂商返回 tar / zip / gz 包时（有的异步接口会把音频打在归档里）会自动解出音频再落盘，不会把整包存成 `.mp3`。

| 模式 | 说明 |
| --- | --- |
| **默认音色** | 用厂商现成的音色。音色名称要按厂商官方文档填；设置页「音色名称」下面那句提示后面就跟着厂商的「官方音色文档 ↗」外链。 |
| **克隆语音** | 上传一段参考音频（3～15 秒、单人、无背景音乐），用这个声音说话。 |

内置 5 个厂商脚本：`mimo-2.5tts`、`mimo2.5tts-clone`（小米 MiMo）、`qwen-audio-3.1-tts`、`qwen-audio-3.1-tts-next`（通义千问）、`minimax`（MiniMax 同步合成）。

音色文档：

| 厂商 | 音色说明 | 文档 |
| --- | --- | --- |
| 小米 MiMo | `mimo-v2.5-tts` 只有 4 个中文预置音色：**冰糖 / 茉莉 / 苏打 / 白桦**，从里面选一个；留空按官方默认 `mimo_default` 合成 | <https://mimo.mi.com/docs/zh-CN/api/audio/tts-post> |
| 通义千问 | 填官方音色 ID（如 `longanhuan_v3.1`），各语种各一套列表 | <https://platform.qianwenai.com/docs/developer-guides/speech/voice-list/qwen-audio-tts> |
| MiniMax | 官方系统音色 ID，留空默认 `Chinese (Mandarin)_Lyrical_Voice` | <https://platform.minimax.cn/docs/faq/system-voice-id> |

**MiniMax（speech-2.8-hd）**：走官方**同步**接口 `POST /v1/t2a_v2`（`stream:false`），一次请求直接拿 `data.audio`（十六进制，解码即 mp3），正常 0.6～1 秒出结果。只用系统音色（不做复刻/设计），音色名称按官方系统音色列表填，留空默认 `Chinese (Mandarin)_Lyrical_Voice`；模型默认 `speech-2.8-hd`。它没有自然语言风格指令字段，语气走官方 `voice_setting.emotion` 枚举：只有语义明确的几档会映射（开心/俏皮→happy、难过/委屈/感慨→sad、温柔/认真→calm、耳语→whisper），其余按中性处理；`whisper` 只在 speech-2.6 系列生效。

> 为什么不用官方异步接口：`/v1/t2a_async_v2` 是给长文本/文件用的。2026-12-05 实测该账号下建出来的任务会**一直停在 `Processing`**（换音色、换模型、换国内外域名共 5 种组合都一样），插件轮询 72 秒也拿不到结果，设置页「试听」表现为卡死；同一套 key/音色/模型走同步接口 0.6 秒就有音频。所以内置脚本固定用同步接口。

## 自定义厂商

可以加多家。新建时有两种接入方式：

| 方式 | 适合 | 你要做什么 |
| --- | --- | --- |
| **脚本适配器（推荐）** | 要签名、要多步轮询、要调官方 SDK、私有协议、本地模型 | 粘一段 Python / Node 代码 |
| **JSON 模板** | 一次 HTTP 请求就返回音频的简单接口 | 粘一份 JSON |

### 脚本适配器（推荐）

设置页点「＋ 新建脚本厂商」。插件会先找 `python3` / `python`，**没装 Python 就自动用 Node**（DSH 自带，不用额外安装），并填好对应语言的模板。点「填入自检」→「试听」会生成 1 秒正弦波：能听到就说明「子进程 → 音频落盘」链路通了，再点「填入示例」改成厂商的真实请求。

契约只有一份，和语言无关：

```text
stdin: {"text":"要念的文本","voice":"设置页的音色","tone":"语气指令",
        "apiKey":"设置页的 KEY","endpoint":"","model":"",
        "output":"/tmp/.../out.audio"}
环境:  COMPANION_TTS_OUTPUT = output

成功:  把音频写进 output（WAV / MP3 / OGG / M4A / FLAC 都认），退出码 0
       或 stdout 打印 {"ok":true,"file":"…"} / {"base64":"…"} / {"url":"…"}
失败:  退出码非 0，stderr 会显示在「试听」的报错里（最后 2KB）
```

- 解释器填命令名（`python3`、`node`）或绝对路径；用哪个环境，就在哪个环境 `pip install` 厂商 SDK。
- **WSL 里运行 DSH 时不要填 Windows 的 `python.exe`**：它读不了 `/home/...` 这类 WSL 路径。要么在 WSL 里 `sudo apt install python3`，要么直接用 Node。
- 保存后代码会镜像到 `~/.dsh/companion-mode/scripts/<厂商>.<py|mjs>`，可以用编辑器打开调试；运行时仍以设置页保存的代码为准。
- 已经有现成的 Python / Node 文件：点「从本机文件导入」填绝对路径，导入只读取一次，仍要点「保存脚本」；按扩展名自动换解释器（`.py` → Python，`.mjs` / `.js` → Node，`.sh` → Bash），Node 按 ESM 运行。
- 超时默认 60 秒，可调 5～180 秒；输出上限 32MB；每次运行用独立临时目录，不经过 shell。
- 脚本要**自包含**：运行时的工作目录是临时目录，只有这份脚本本身；需要额外文件的用绝对路径，或者把依赖装进解释器环境 / 打成包。
- 脚本里可以直接 import 厂商官方 SDK（腾讯云、阿里云、火山引擎等），也可以自己实现签名、token 交换、建任务 → 轮询 → 下载、格式转换。
- **安全边界**：脚本会以运行 DSH 的系统用户身份直接执行，**不是沙箱**。只粘贴你信任的代码；API-KEY 通过 stdin 传入，不要写死在代码里，也不要从网上直接下载来路不明的脚本。

**可直接导入的真实测试样例**：仓库里 [TTS 样例目录](../examples/tts/)（`examples/tts/`）放了两份已经真实跑通的最小适配器，用来验证「真实服务 → 子进程 → 音频落盘」：

| 样例 | 要不要 key | 说明 |
| --- | --- | --- |
| `windows_sapi.py` | 不要 | Windows 本机语音（WSL + PowerShell），完全离线；本机实测 176804 字节 WAV |
| `baidu_fanyi.py` | 不要 | 百度翻译公开网页接口，国内可直连；本机实测 31392 字节 MP3；非官方 API |

这两份都只做「文本 → 音频」，不处理语气；百度接口随时可能限流/失效，只用于本地测试，不要直接当生产方案。详细用法和注意事项见 [TTS 样例说明](../examples/tts/README.md)。

### JSON 模板（只适合简单接口）

点「＋ JSON 模板」，脚本列表里就会多出一项。选中后只留两个**选填**字段（音色名称、API-KEY），其余全部照厂商官方文档粘进一个 JSON 文本框，例如：

```json
{
  "name": "我的厂商",
  "endpoint": "https://api.example.com/v1/tts",
  "headers": { "Content-Type": "application/json" },
  "body": { "model": "tts-1", "input": { "text": "{{text}}", "voice": "{{voice}}" } },
  "response": { "kind": "url", "path": "data.audio_url" }
}
```

- `endpoint` 必填（也可写 `url`）；`method` 默认 POST，可写 PUT / GET；`headers` 原样带上。
- 不写 `body` 时，顶层除 `name / endpoint / method / headers / auth / response` 之外的键就是请求体 —— 可以照 `curl --data` 的形状直接抄。
- 占位符：`{{text}}` 必须有；`{{voice}}` 用上面填的音色（留空则整条键被省略）；`{{apiKey}}` 用上面的 key（写了它就**不再**自动加 `Authorization: Bearer`，适合 key 要放 body 或自定义 header 的厂商）；`{{tone}}` 是语气指令文本（`tone=none` 时整条键被省略）。
- 没写 `{{apiKey}}` 时，填了 key 就自动加 `Authorization: Bearer <key>`；服务不要鉴权就写 `"auth": "none"`。
- `response` 决定怎么取音频：`kind` 取 `url`（取到地址再下载）/ `base64` / `hex` / `binary` / `auto`（默认，先试常见路径再扫响应），`path` 是点分路径，如 `data.audio_url`、`output.audio.url`、`choices.0.message.audio.data`。
- **不同厂商的字段规定差别很大**：有的要 `input.text`，有的要 `messages[]`，有的把 key 塞在 header 里。拼不通就把音色、API-KEY 直接写死在 JSON 里（除了 `{{text}}`，其它字段都写固定值），再点「试听」验证。
- 每家厂商的 key 分开存在凭据中心（ref 形如 `TTS_CUSTOM_<厂商ID>_API_KEY`，设置页会显示具体值）；删厂商时顺手清掉。0.3.0 那个单槽自定义配置升级后会自动变成第一家厂商（`v_legacy`），旧 key 仍然有效。
- JSON 模板**只发一次请求**（同步返回音频），不能签名/轮询。需要「建任务 → 轮询 → 下载」的异步厂商，请改用上面的脚本适配器。

<details>
<summary>自定义厂商 JSON 的三种常见写法</summary>

直接返回音频二进制（OpenAI 风格）：

```json
{
  "name": "OpenAI 兼容 TTS",
  "endpoint": "https://api.example.com/v1/audio/speech",
  "headers": { "Authorization": "Bearer {{apiKey}}" },
  "body": { "model": "tts-1", "input": "{{text}}", "voice": "{{voice}}" },
  "response": { "kind": "binary" }
}
```

返回 JSON、音频在 base64 字段里：

```json
{
  "name": "某云 TTS",
  "endpoint": "https://tts.example.com/synthesize",
  "headers": { "X-Token": "{{apiKey}}" },
  "body": { "text": "{{text}}", "speaker": "{{voice}}" },
  "response": { "kind": "base64", "path": "data.audio", "format": "mp3" }
}
```

本机服务、不要鉴权、字段全写死：

```json
{
  "name": "本机 GPT-SoVITS",
  "endpoint": "http://127.0.0.1:8000/tts",
  "auth": "none",
  "body": { "text": "{{text}}", "speaker": "小满", "speed": 1.1 }
}
```

</details>

## 凭据与文件去向

- **API-KEY 存在 DSH 凭据中心**，不写进配置文件、不回显、不进日志，设置页只显示「已配置 / 未配置」。
- 每个脚本可以有独立 key；没填时回退到已配置的通用 key（`MIMO_API_KEY` / `QIANWEN_API_KEY` / `DASHSCOPE_API_KEY` / `MINIMAX_API_KEY`）。
- 语音**只生成不发送**：写进 `~/.dsh-qqbot/media/audio/`（QQ 发送白名单目录），再把路径交给模型，由模型自己调 `qqbot_send_file` 发出去。没有 QQ 插件时退回 `~/.dsh/companion-mode/audio/`。

<details>
<summary>语气、音频格式、常见坑</summary>

**语气**：默认音色下，什么都不说时厂商会给一种偏中性的「播报腔」。插件预置了 13 种中文语气指令（日常 / 温柔 / 撒娇 / 俏皮 / 开心 / 害羞 / 委屈 / 难过 / 冷淡 / 慵懒 / 认真 / 耳语 / 感慨），由模型按情境自己选，默认「日常」。指令走的是各厂商「不会被念出来」的指令字段，所以正文里**不要**写 `(笑)`、`[叹气]` 这类标注 —— 那些会被念出来。

**参考音频**：支持 `wav / mp3 / m4a / ogg / flac / aac`，单文件 ≤10MB；MiMo 只接受 `wav / mp3`。参考音频只存一份，换脚本不用重传。它以 base64 存在 `audio-refs.json` 里（旧版内联在 `store.json` 的会自动迁出），**没有加密**，敏感素材请自行加密磁盘。

**Qwen 克隆协议**没有风格指令字段，选它时 `tone` 会被忽略（设置页会提示）。想克隆又要有语气，用 `mimo2.5tts-clone`。**MiniMax 脚本**同理不做克隆：它只用系统音色，语气只能走 `emotion` 枚举。

**自定义厂商的语气**：JSON 模板只有出现 `{{tone}}` 才会发语气指令，否则 `tone` 对它是空操作（设置页会如实说明）；想让它支持语气，把指令字段写成 `"style": "{{tone}}"` 这一类即可。脚本适配器则会把语气指令放进 stdin 的 `tone` 字段，由脚本自己决定映射到厂商的哪个参数（比如 `emotion` / `style` / `instruction`），不使用就忽略。

**报「file_path 不在允许的目录内」**：正常不会遇到 —— 插件返回路径前会检查文件是否在 QQ 白名单目录里，越界会自动复制进去。真遇到就先重启 DSH 再发一次。

</details>
