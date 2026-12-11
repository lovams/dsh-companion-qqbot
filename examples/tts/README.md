# 真实 TTS 测试样例

这里只保留两份**已经真实跑通**的最小适配器，用来验证「真实服务 → 子进程 → 音频落盘」：

| 样例 | 输出 | 需要 key | 联网 | 说明 |
| --- | --- | --- | --- | --- |
| `windows_sapi.py` | WAV | 否 | 否 | Windows 本机语音（WSL + PowerShell），本机实测 176804 字节 |
| `baidu_fanyi.py` | MP3 | 否 | 是 | 百度翻译公开网页接口，本机实测 31392 字节；非官方 API，可能限流/失效 |

两份都只做「文本 → 音频」，不处理语气（`tone` 会被忽略）。

## 怎么用

1. 设置 → 伴侣模式 → 语音 → 打开「启用语音」。
2. 点「＋ 新建脚本厂商」。
3. 解释器填 `/usr/bin/python3`。
4. 点「从本机文件导入」，填这个目录下文件的**绝对路径**，点「导入」。
5. 点「保存脚本」，再点「试听」。

`windows_sapi.py` 的音色填 `Microsoft Huihui Desktop`（或你 Windows 上已安装的其他中文语音）；
`baidu_fanyi.py` 的音色留空。

## 注意

- `baidu_fanyi.py` 用的是公开网页接口，不是百度官方 TTS API；只用于本地验证，不要直接用于生产。
- `windows_sapi.py` 依赖 WSL 的 `wslpath` / `powershell.exe`，只能在 WSL + Windows 下用；完全离线。
- 生成的文件位置：设置页「试听」写在 `~/.dsh/companion-mode/audio/`；QQ 里用 `companion_speak` 时写在 `~/.dsh-qqbot/media/audio/`（没装 QQ 插件则同上）。