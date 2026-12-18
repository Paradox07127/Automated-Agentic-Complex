"""Rewrites a clause for a Chinese voice into text it reads better than the written one; each rule here read fewer words
wrong than leaving the text to the TTS frontend. The frontend reads English words through English G2P, which this
Chinese-trained voice reads badly, so words in WORDS become Chinese (unless the Chinese the entry ends with already follows
the word, as in GitHub 仓库), all-caps words and single letters are spelled with Chinese letter names, digits beside
letters are read one by one, - and . inside a word are read out and any other word stays as written. A number with a unit
or a currency sign gets the Chinese unit, a file name loses its extension, °C becomes ℃ and emoji go. The TTS server
cuts a clause at every : and . before the frontend sees it (gsv.cpp svc_core.h is_punct), digits on both sides too, so
times and decimals are spelled out here. Other digits, dates, % and ℃ the frontend reads correctly, so they stay.
spoken_breeze is the same without the English rewriting, for a voice that reads English words and spells letters itself:
every letter stays as written, and only a word with a digit has its digits and separators read out."""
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
UNITS = {"k": "千", "K": "千", "w": "万", "W": "瓦", "km": "公里", "kg": "公斤", "cm": "厘米", "mm": "毫米",
         "ms": "毫秒", "s": "秒", "min": "分钟", "h": "小时", "KB": "开", "MB": "兆", "GB": "吉", "TB": "提",
         "G": "吉", "T": "提"}
SEPARATORS = {"-": "杠", ".": "点", "_": ""}

_MARKDOWN = re.compile(r"[*`#]+")
_EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿️‍]")
_CURRENCY = re.compile(r"([$¥￥€£])\s?(\d+(?:\.\d+)?)(元?)")
_UNIT = re.compile(r"(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s?(" + "|".join(sorted(UNITS, key=len, reverse=True))
                   + r")(?![A-Za-z])")
_FILE = re.compile(r"([A-Za-z0-9_-]+)\.(?:json|ya?ml|toml|md|txt|py|js|ts|swift|csv|log|html|css|sh)(?![A-Za-z0-9])")
_DEGREE_C = re.compile(r"°C(?![A-Za-z])")
_TOKEN = re.compile(r"[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*")
_RUN = re.compile(r"[A-Za-z]+|[0-9]+|[-_.]")
_TIME = re.compile(r"(?<![\d:])(\d{1,2}):([0-5]\d)(?![\d:])")
_DECIMAL = re.compile(r"(?:(?<![\d.])(-))?(?<![\d.])(\d+)\.(\d+)(?![.\d])(%|℃)?")
_SOUNDED = re.compile(r"[0-9\u3400-\u9fff]")


def spoken_zh(written):
    return _shaped(written, _token)


def spoken_breeze(written):
    return _shaped(written, _breeze_token)


# EngineInfo.shaper -> its function
SHAPERS = {"spoken_zh": spoken_zh, "breeze": spoken_breeze}


def _shaped(written, token):
    """written with every rule applied, token(match) rewriting each word."""
    text = _EMOJI.sub("", _MARKDOWN.sub("", written))
    text = _CURRENCY.sub(lambda m: m[2] + (CURRENCY[m[1]] if m[3] != CURRENCY[m[1]] else "") + m[3], text)
    text = _UNIT.sub(lambda m: m[1] + UNITS[m[2]], text)
    text = _FILE.sub(lambda m: m[1], text)
    text = _TOKEN.sub(token, _DEGREE_C.sub("℃", text))
    text = _TIME.sub(_time, text)
    text = _DECIMAL.sub(_decimal, text)
    return text if _SOUNDED.search(text) else written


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
    if not re.search(r"[A-Za-z]", token):
        return token  # no letter: the time and decimal rules and the frontend read it
    known = WORDS.get(re.sub(r"[-_.]", "", token).lower())
    if known is not None:
        after = match.string[match.end():].lstrip()
        if any(after.startswith(known[i:]) for i in range(len(known) - 1)):
            return token  # GitHub 仓库: the Chinese the entry ends with follows already
        return known
    return _runs(token, _word)


def _breeze_token(match):
    token = match[0]
    if not any(c.isdigit() for c in token) or not re.search(r"[A-Za-z]", token):
        return token  # README, OK, pull-request: letters stay as written; no letter: as in spoken_zh
    return _runs(token, lambda word: word)


def _runs(token, word):
    """token read run by run: separators read out, digits one by one, each word as word(run) reads it."""
    out = []
    for run in _RUN.findall(token):
        if run in SEPARATORS:
            out.append(SEPARATORS[run])
        elif run.isdigit():
            out.append(_digits(run))
        else:
            out.append(word(run))
    return "".join(out)


def _word(word):
    known = WORDS.get(word.lower())
    if known is not None:
        return known
    if word.isupper() or len(word) == 1:
        return "".join(LETTERS[c] for c in word.upper())
    return word  # a word WORDS lacks stays as written: dropping it changes what the sentence says
