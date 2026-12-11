# -*- coding: utf-8 -*-
"""百度翻译 TTS 公开网页接口（非官方 API，仅用于本地测试）

设置页：
  解释器  /usr/bin/python3
  音色    留空
  API-KEY 留空

优点：国内可直连、不用注册；缺点：非官方接口，可能限流或失效，不要用于生产。
语气（tone）不生效。
"""
import json
import sys
import urllib.parse
import urllib.request


def main():
    req = json.load(sys.stdin)
    text = urllib.parse.quote(req["text"])
    # spd 是 1～15 的语速；想要更慢就改小。
    url = "https://fanyi.baidu.com/gettts?lan=zh&text=" + text + "&spd=5&source=web"
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        audio = response.read()
    with open(req["output"], "wb") as handle:
        handle.write(audio)
    print(json.dumps({"ok": True, "bytes": len(audio)}))


if __name__ == "__main__":
    main()
