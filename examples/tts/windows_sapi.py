# -*- coding: utf-8 -*-
"""Windows 本机 SAPI 语音（离线；仅适用于 WSL + Windows 互操作）

设置页：
  解释器  /usr/bin/python3
  音色    Microsoft Huihui Desktop（或你 Windows 上已装的其他中文语音）
  API-KEY 留空

要求 DSH 跑在 WSL 里、PATH 上有 powershell.exe 和 wslpath。
优点：完全离线、不用注册；缺点：音质一般、只支持 Windows 已安装的语音。
语气（tone）不生效。
"""
import json
import subprocess
import sys


def main():
    req = json.load(sys.stdin)
    # 把 WSL 的临时输出路径翻成 Windows 路径，PowerShell 才写得进去。
    win_out = subprocess.check_output(["wslpath", "-w", req["output"]], text=True).strip()
    voice = (req.get("voice") or "Microsoft Huihui Desktop").replace("'", "''")
    text = req["text"].replace("'", "''")
    script = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$s.SelectVoice('" + voice + "'); "
        "$s.SetOutputToWaveFile('" + win_out + "'); "
        "$s.Speak('" + text + "'); "
        "$s.Dispose()"
    )
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", script], check=True)
    print(json.dumps({"ok": True}))


if __name__ == "__main__":
    main()
