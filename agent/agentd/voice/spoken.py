"""The text of a clause as its voice gets it. spoken_breeze, for a voice that reads English itself: as written, without
Markdown marks and emoji. spoken_zh, for a Chinese voice: rewritten into text it reads better than the written one; each
rule here read fewer words wrong than leaving the text to the TTS frontend, which reads other digits, dates, % and ℃
correctly. That TTS server cuts a clause at every : and . before the frontend sees it (gsv.cpp svc_core.h is_punct),
digits on both sides too, so times and decimals are spelled out here."""
import json
from pathlib import Path
import re

WORDS = {  # lower case, separators removed
    "ok": "好的", "okay": "好的", "hi": "你好", "hello": "你好", "bye": "再见", "thanks": "谢谢", "sorry": "抱歉",
    "api": "接口", "qps": "每秒请求数", "pr": "合并请求", "github": "代码仓库", "chrome": "谷歌浏览器",
    "safari": "浏览器", "google": "谷歌", "config": "配置", "bug": "问题", "debug": "调试", "build": "构建",
    "deploy": "部署", "commit": "提交", "merge": "合并", "push": "推送", "code": "代码", "log": "日志",
    "test": "测试", "server": "服务器", "database": "数据库", "app": "应用", "ui": "界面", "url": "链接",
    "email": "邮件", "wifi": "无线网", "meeting": "会议", "laptop": "笔记本电脑", "version": "版本",
    "update": "更新", "download": "下载", "upload": "上传", "login": "登录", "online": "在线", "offline": "离线",
    "iphone": "苹果手机", "mac": "苹果电脑", "windows": "视窗系统", "vs": "对比",
    "claude": "克劳德", "codex": "扣德克斯", "gemini": "杰米奈",  # the agents whose sessions agentd announces
}
LETTERS = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (
    "诶", "必", "西", "迪", "伊", "艾弗", "吉", "艾尺", "艾", "杰", "开", "艾勒", "艾姆", "艾恩", "欧", "披", "丘", "阿尔",
    "艾斯", "提", "优", "维", "达布溜", "艾克斯", "歪", "贼")))
DIGITS = "零一二三四五六七八九"
CURRENCY = {"$": "美元", "¥": "元", "￥": "元", "€": "欧元", "£": "英镑"}
UNITS = {"k": "千", "w": "万", "W": "瓦", "km": "公里", "kg": "公斤", "cm": "厘米", "mm": "毫米",
         "ms": "毫秒", "s": "秒", "min": "分钟", "h": "小时", "KB": "开", "MB": "兆", "GB": "吉", "TB": "提"}
SEPARATORS = {"-": "杠", ".": "点", "_": ""}
SUITS = {"♠": "黑桃", "♥": "红桃", "♣": "梅花", "♦": "方块"}

_STAR = re.compile(r"(?<=[A-Za-z0-9])\*(?=[A-Za-z0-9])|(?<!\S)\*(?!\S)")  # 2 * 3, a*b: times, not emphasis
_SHARP = re.compile(r"(?<=[A-Za-z])#(?![A-Za-z0-9])")  # C#, F#
_MARKDOWN = re.compile(r"[*`#]+")
# A heading or list mark, a backtick, and stars other than between two letters or digits or two spaces.
_MARKS = re.compile(r"(?m:^[ \t]*(?:#{1,6}|\*)[ \t]+)|`+"
                    r"|(?!(?<=[A-Za-z0-9])\*+[A-Za-z0-9]|(?<!\S)\*+(?!\S))(?<!\*)\*+")
_SYMBOL = re.compile(r"[♠♥♣♦]|([★☆])\1*")
_EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿️‍]")
_CURRENCY = re.compile(r"([$¥￥€£])\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
                       r"(?:\s?([kw](?![A-Za-z])|[十百千万亿兆]+))?")
# 1990s, '90s and a bare 50s to 90s are decades unless a timer word stands beside them; every other Ns is seconds.
_TIMER = r"(?:等待?|倒计时|超时|(?i:wait|timer|timeout))"
_DECADE = re.compile(rf"({_TIMER}\s?)?(?<![A-Za-z0-9.])['’]?((?:1\d|20)\d0|[5-9]0|(?<=['’])\d0)s(?![A-Za-z])(\s?{_TIMER})?")
_UNIT = re.compile(r"(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s?(" + "|".join(sorted(UNITS, key=len, reverse=True))
                   + r")(?![A-Za-z])")
_FILE = re.compile(r"([A-Za-z0-9_-]+)\.(?:json|ya?ml|toml|md|txt|py|js|ts|swift|csv|log|html|css|sh)(?![A-Za-z0-9])")
_DEGREE_C = re.compile(r"°C(?![A-Za-z])")
# 4K, 5G, 3 T 恤, 3-4K: the letter is a name rather than a unit, so all of it stays as written
_LETTERED = re.compile(r"\d+(?:[-.]\d+)*\s?[KGT](?![A-Za-z])")
_VS_CODE = re.compile(r"(?i:vs ?code)(?![A-Za-z0-9])")
_TOKEN = re.compile(_LETTERED.pattern + "|" + _VS_CODE.pattern + r"|[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*")
_RUN = re.compile(r"[A-Za-z]+|[0-9]+|[-_.]")
_CLOCK = r"(?<![\d:])([01]?\d|2[0-4]):([0-5]\d)"  # hours up to 24
_DURATION = re.compile(_CLOCK + r":([0-5]\d)(?![\d:])")
_TIME = re.compile(_CLOCK + r"(?![\d:])")
_DOTTED = re.compile(r"(?<![\d.])\d+(?:\.\d+){2,}(?!\.?\d)")  # 1.2.3, 127.0.0.1
_DECIMAL = re.compile(r"(?:(?<![\d.])(-))?(?<![\d.])(\d+)\.(\d+)(?![.\d])(%|℃)?")
_SOUNDED = re.compile(r"[A-Za-z0-9\u3400-\u9fff]")
# Words Breeze garbles, as its model holds each as one token; the space in each splits it into parts it says right.
BREEZE_BREAKS = Path(__file__).with_name("breeze_breaks.json")
_BROKEN = {word.replace(" ", ""): word for word in json.loads(BREEZE_BREAKS.read_text(encoding="utf-8"))}
_GARBLED = re.compile("|".join(sorted(_BROKEN, key=len, reverse=True)))


def spoken_breeze(written):
    text = _symbols(_MARKS.sub("", written))
    return text if _SOUNDED.search(text) else written


def broken(text):
    """text for breeze-server's request, with a space in each word it garbles whole."""
    return _GARBLED.sub(lambda m: _BROKEN[m[0]], text)


def spoken_zh(written):
    text = _symbols(_MARKDOWN.sub("", _SHARP.sub("升", _STAR.sub("乘", written))))
    text = _CURRENCY.sub(_amount, text)
    text = _DECADE.sub(lambda m: m[0] if m[1] or m[3] else m[2] + "年代", text)
    text = _UNIT.sub(lambda m: m[1] + UNITS[m[2]], text)
    text = _FILE.sub(lambda m: m[1], text)
    text = _TOKEN.sub(_token, _DEGREE_C.sub("℃", text))
    text = _DOTTED.sub(lambda m: m[0].replace(".", "点"), text)
    text = _TIME.sub(_time, _DURATION.sub(r"\1小时\2分\3秒", text))
    text = _DECIMAL.sub(_decimal, text)
    return text if _SOUNDED.search(text) else written


def _symbols(text):
    """text with card suits and stars read out and emoji removed."""
    return _EMOJI.sub("", _SYMBOL.sub(_symbol, text))


def _amount(m):
    currency, magnitude = CURRENCY[m[1]], m[3] or ""
    amount = m[2].replace(",", "") + UNITS.get(magnitude, magnitude)
    return amount if m.string.startswith(currency, m.end()) else amount + currency


def _symbol(m):
    if m[1] is None:
        return SUITS[m[0]]
    return "星" if len(m[0]) == 1 else f"{len(m[0])}星"


def _time(m):
    minutes = m[2]
    if minutes in ("00", "30"):
        return m[1] + "点" + ("半" if minutes == "30" else "")
    return m[1] + "点" + (_digits(minutes) if minutes[0] == "0" else minutes) + "分"


def _decimal(m):
    sign, number = m[1] or "", m[2] + "点" + _digits(m[3])
    if m[4] == "%":
        return ("负" if sign else "") + "百分之" + number
    if m[4]:
        return ("零下" if sign else "") + number + "度"
    return sign + number


def _digits(run):
    return "".join(DIGITS[int(d)] for d in run)


def _token(match):
    token = match[0]
    if _LETTERED.fullmatch(token) or not re.search(r"[A-Za-z]", token):
        return token  # no letter: the time and decimal rules and the frontend read it
    if _VS_CODE.fullmatch(token):
        return "维艾斯 Code"
    known = WORDS.get(re.sub(r"[-_.]", "", token).lower())
    if known is not None:
        after = match.string[match.end():].lstrip()
        if any(after.startswith(known[i:]) for i in range(len(known) - 1)):
            return token  # GitHub 仓库: the Chinese the entry ends with follows already
        return known
    out = []  # run by run: separators read out, digits one by one, each word as _word reads it
    for run in _RUN.findall(token):
        if run in SEPARATORS:
            out.append(SEPARATORS[run])
        elif run.isdigit():
            out.append(_digits(run))
        else:
            out.append(_word(run))
    return "".join(out)


def _word(word):
    known = WORDS.get(word.lower())
    if known is not None:
        return known
    if word.isupper() or len(word) == 1:
        return "".join(LETTERS[c] for c in word.upper())
    return word  # a word WORDS lacks stays as written: dropping it changes what the sentence says
