"""The text of a clause as its voice gets it.

spoken_breeze, for a voice that reads English itself: without Markdown marks, emoji and faces, and with the notations of
RULES in words. Breeze reads each of those wrong as written; plain numbers, 2026 年 1 月 5 日, 85%, 16GB and most English
words it reads right, so they stay. spoken_english: the same for an English line, by EN_RULES.

spoken_zh, for a Chinese voice: rewritten into text it reads better than the written one; each rule here read fewer words
wrong than leaving the text to the TTS frontend, which reads other digits, dates, % and ℃ correctly. That TTS server cuts
a clause at every : and . before the frontend sees it (gsv.cpp svc_core.h is_punct), digits on both sides too, so times
and decimals are spelled out here."""
from functools import partial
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
# For Breeze, which reads K, G, GB, MB, W and dB itself.
MEASURES = {"km/h": "公里每小时", "m/s": "米每秒", "km": "公里", "cm": "厘米", "mm": "毫米", "m²": "平方米", "m³": "立方米",
            "m": "米", "kg": "公斤", "mg": "毫克", "g": "克", "L": "升", "mL": "毫升", "ml": "毫升", "ms": "毫秒", "s": "秒",
            "min": "分钟", "h": "小时", "fps": "帧", "Hz": "赫兹", "GHz": "G赫兹", "Mbps": "兆", "℃": "度", "°C": "度", "°": "度"}
SIGNS = {"*": "乘", "×": "乘", "/": "除以", "÷": "除以", "+": "加", "-": "减", "=": "等于", "==": "等于", "!=": "不等于",
         "≠": "不等于", ">": "大于", "<": "小于", ">=": "大于等于", "≥": "大于等于", "<=": "小于等于", "≤": "小于等于",
         "≈": "约等于", "→": "，"}
# The same in an English line.
EN_UNITS = {"m/s": "meters per second", "ms": "milliseconds", "s": "seconds", "min": "minutes", "h": "hours", "km/h": "kilometers per hour", "km": "kilometers",
            "cm": "centimeters", "mm": "millimeters", "kg": "kilograms", "KB": "kilobytes", "MB": "megabytes", "GB": "gigabytes",
            "TB": "terabytes", "MB/s": "megabytes per second", "GB/s": "gigabytes per second", "fps": "frames per second",
            "℃": "degrees", "°C": "degrees", "°F": "degrees Fahrenheit", "°": "degrees"}
EN_CURRENCY = {"$": ("dollars", "cents"), "€": ("euros", "cents"), "£": ("pounds", "pence"), "¥": ("yuan", None), "￥": ("yuan", None)}
EN_MAGNITUDES = {"k": "thousand", "K": "thousand", "M": "million", "B": "billion"}
EN_SIGNS = {"*": "times", "×": "times", "/": "divided by", "÷": "divided by", "+": "plus", "-": "minus", "=": "equals", "==": "equals",
            "!=": "is not", "≠": "is not", ">": "is greater than", "<": "is less than", ">=": "is at least", "≥": "is at least",
            "<=": "is at most", "≤": "is at most", "≈": "is about"}
EN_SUITS = {"♠": "spades", "♥": "hearts", "♣": "clubs", "♦": "diamonds"}
MONTHS = "January February March April May June July August September October November December".split()
# English words that Breeze garbles as written, and a spelling of each that it says right.
RESPELLED = {"macOS": "Mac OS", "JSON": "J S O N", "json": "J S O N", "YAML": "Y A M L", "yaml": "Y A M L", "SQL": "S Q L",
             "MySQL": "My S Q L", "C#": "C sharp", "Esc": "E S C", "Cmd": "CMD", "Android": "安卓", "deploy": "Deploy"}
# Units of which a range may join two: 30分钟-1小时, 1月3日-2月5日.
KINDS = ("秒|分钟?|刻钟|个?小时|天|周|个?星期|个月|年", "年|月|日|号", "点半?|分", "毫米|厘米|米|公里|千米", "克|斤|公斤|千克|吨", "毫升|升", "元|百|千|万|亿")
SEPARATORS = {"-": "杠", ".": "点", "_": ""}
SUITS = {"♠": "黑桃", "♥": "红桃", "♣": "梅花", "♦": "方块"}

_STAR = re.compile(r"(?<=[A-Za-z0-9])\*(?=[A-Za-z0-9])|(?<!\S)\*(?!\S)")  # 2 * 3, a*b: times, not emphasis
_SHARP = re.compile(r"(?<=[A-Za-z])#(?![A-Za-z0-9])")  # C#, F#
_MARKDOWN = re.compile(r"[*`#]+")
# A heading or list mark, a backtick, and stars other than between two letters, digits or brackets of a sum, or two spaces, or in (*).
_MARKS = re.compile(r"(?m:^[ \t]*(?:#{1,6}|\*)[ \t]+)|`+"
                    r"|(?!(?<=[A-Za-z0-9])\*+[A-Za-z0-9]|(?<=[\d)）])\*[-−]?[\d(（]|(?<!\S)\*+(?!\S)|(?<=[(（])\*[)）])(?<!\*)\*+")
# A suit alone is an emoji: Good night ♥
_CARD = re.compile(r"(?<![A-Za-z0-9])(10|[2-9AJQK])([♠♥♣♦])|([♠♥♣♦])(?=\s?(?:10|[2-9AJQK])(?![A-Za-z0-9]))")
_STARS = re.compile(r"[★☆]+")
_EN_CARD = re.compile(r"([♠♥♣♦])(10|[2-9AJQK])(?!\w)|(?<!\w)(10|[2-9AJQK])([♠♥♣♦])")
_TICKS = "✓✔✕✖✗✘♪♫➕➖"  # emoji that label a button: (✓) keeps them
_EMOJI = re.compile(rf"(?!(?<=[(（])[{_TICKS}]\ufe0f?[)）])[\U0001F000-\U0001FAFF☀-➿\ufe0f\u200d]")
_NUM = r"(?:\d{1,3}(?:,\d{3})+(?!,?\d)|\d+)(?:\.\d+)?"
_TO = r"\s?[-~～–—]\s?"
# A price or two: currency, number, magnitude, then the sign between them, currency, number, magnitude. HK$5 is none.
_PRICE, _EN_PRICE = (re.compile(rf"(?<![A-Za-z])(?:US)?([$¥￥€£])\s?({_NUM})(?:\s?({scale}))?"
                                rf"(?:({_TO}|到)([$¥￥€£])?\s?({_NUM})(?:\s?({scale}))?(?!/?\d|[A-Za-z:-]|\.\d|\s?[=%]))?")
                     for scale in (r"[kKwMB](?![A-Za-z])|[十百千万亿兆]+", r"[kKMB](?![A-Za-z])|(?:thousand|million|billion|trillion)\b"))
# Of a magnitude: its zeros, how many of them go into the number before the Chinese one, and that one. $1.5M is 150万.
_SCALES = {"k": (3, 0, "千"), "K": (3, 0, "千"), "w": (4, 0, "万"), "M": (6, 2, "万"), "B": (9, 1, "亿")}
# 1990s, '90s and a bare 50s to 90s are decades unless a timer word stands beside them; every other Ns is seconds.
_TIMER = r"(?:等待?|倒?计时|超时|延迟|间隔|冷却|(?i:wait|timer|timeout))"
_DECADE = re.compile(rf"({_TIMER}\s?)?(?<![A-Za-z0-9.])['’]?((?:1\d|20)\d0|[5-9]0|(?<=['’])\d0)s(?![A-Za-z])(\s?的?\s?{_TIMER})?")
# An English 20s is seconds only where the line speaks of a time; the low 20s, two Xbox 360s and a pair of 8s stay as written.
_EN_TIMER = r"(?i:timer|time-?out|delay|countdown|interval|cooldown|latency|duration)"
_EN_SO_FAR = r"(?:\d[\d.,-]* ?s?,? (?:to|or) )*"  # of a range or a choice
_EN_TIME_BEFORE = re.compile(rf"(?i:(?<!\w)(?:in|for|after|within|every|another|about|around|nearly|almost|than|takes?|took|waits?|waited|waiting|lasts?"
                             rf"|lasted|up to|set to) {_EN_SO_FAR}|\d ?(?:h|m|min|minutes?) )$")
_EN_TIME_NAMED = re.compile(rf"{_EN_TIMER}(?:[^.;!?]* (?:is|was|are|were|be|has|had|shows?|showed|says?|said|reads?|hits?|reached|of|to|at|from|by|under|over))?(?: |: ?| ?= ?| ?\()(?:(?:now|about|only) )?{_EN_SO_FAR}$")
_EN_TIME_AFTER = re.compile(rf" {_EN_TIMER}| (?i:left|remaining|ago|later|long|faster|slower)\b")
_EN_TIME_ENDS = re.compile(r"(?![ '’-]?\w)| (?i:to|and|or|before|after|then|at|on|while|until|each|by|per|if|when|so|but|with|please)\b")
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
_DECIMAL = re.compile(r"(?:(?<![\d.])(-))?(?<![\d.])(\d+)\.(\d+)(?!\.?\d)(%|℃)?")
_WORDS = r"A-Za-z0-9\u4e00-\u9fff"
# A face, as (^_^), ╮(╯▽╰)╭ or T_T: brackets round marks without a word (kana one by one are marks), with the odd marks that
# touch them (_JOINED), or one of the common ones without brackets. No face: one sign of a button, or only signs as in (->).
_KEYS = r"+＋−×÷*/=<>＜＞≤≥≠≈±~～%&|!！?？#@$¥￥€£,，;；:：'\"★☆▶◀\u2190-\u21ff\u2300-\u23ff\ufe0f\-"
_BUTTON = (rf"(?:[{_KEYS}{_TICKS}、。^_`\\\[\]{{}}]\ufe0f?"
           rf"|(?!/*>[^()（）]*</*\s*[)）]|(?:-\s*-|~\s*~|;\s*;|[!！?？]+|/{{3,}})\s*[)）])[\s{_KEYS}]+)\s*[)）]")
_JOINED = rf"[^\s{_WORDS}，。！？、；：…—“”「」『』《》()（）\"'@#$%&+*/=<>.,!?;:~～-]"
FACE = re.compile(rf"[ \t]*(?:{_JOINED}{{0,2}}[(（](?!\s*{_BUTTON})(?=[^)）]*[^\w\s.…)）])(?![^)）]*[ぁ-んァ-ヶ]{{2}})[^()（）{_WORDS}\n]+[)）]"
                   rf"(?:[od](?![A-Za-z]))?{_JOINED}*(?:[ \t][✧✿♡])?"
                   r"|(?<![A-Za-z0-9])(?:[Tt]_[Tt]|[QqTt][AaWw][QqTt]|[Oo]rz|>_?<|-_?-|\^_?\^)(?![A-Za-z0-9>-]))[ \t]*")
_GROUPED = re.compile(r"(?<![\d,])\d{1,3}(?:,\d{3}){1,4}(?![\d,])")
_MEASURE = "|".join(sorted(MEASURES, key=len, reverse=True))
_RESPELLED = re.compile(r"(?<![A-Za-z0-9])(?:" + "|".join(sorted(RESPELLED, key=len, reverse=True)) + r")(?![A-Za-z0-9])")
# A chain of numbers and signs with a + or = in it: there a hyphen is a minus, and a star between digits is a times. In 20+ a day
# the + belongs to the number, and two numbers alone after a = are left to the range rule: $1 = 7-8 元.
_TERM = rf"[(（]*(?:[-−]?[$¥￥€£]?{_NUM}(?:%|[KMGT]?B|{_MEASURE})?|(?<=[-−+*/×÷= ])(?![aAI] [a-z])[A-Za-z])(?![A-Za-z0-9_])[)）]*"
_SUM = re.compile(rf"(?<![A-Za-z0-9_.,:/-]){_TERM}(?:\s?(?:==?|[-−*/×÷]|\+(?!\s)|(?<=\s)\+)\s?{_TERM})+(?![.:/]?\d)")
_PAIR = r"\s?[-−]\s?".join([rf"[$¥￥€£]?{_NUM}(?:/\d+)?(?:%|[KMGT]?B|{_MEASURE})?"] * 2)
_SUM_SIGN = re.compile(rf"(?<=[^\s=+*/×÷(（−-])\s?(?:(==?)\s?({_PAIR})$|(==?|[-−+*×÷]|(?<= )/(?= ))\s?)")
# What stands right beside 16:10 when it is a ratio or a time that runs, beside 11:45:30 when it is a time of day, beside 9/11 when it is a date.
_RATIO_BEFORE = re.compile(r"(?:比例|宽高比|长宽比|画幅|比分)[是为成到：:]?\s?$")
_RATIO_AFTER = re.compile(r"\s?(?:的\s?)?(?:比例|宽高比|长宽比|画幅)")
_SCREEN = re.compile(r"(?:16|32):10\s?(?:(?:的\s?)?(?:宽屏|显示器|分辨率)|的\s?屏(?!幕?(?:截|快照|录|使用|时间|内容|记录|活动)))")
_RUNS_BEFORE = re.compile(r"(?:计时|还剩|剩余|剩下|用时|耗时|时长|历时)[是为：:]?\s?$")
_CLOCK_BEFORE = re.compile(r"(?:日|号|[上中下]午|[早晚]上|凌晨|[今明昨]天)\s?$")
_EN_CLOCK_BEFORE = re.compile(r"(?:\b(?i:at|by|until|since|now)|\d{4},?) $|\dT$")
_DATE_BEFORE = re.compile(r"(?:[今明后昨]天是|日期[是为：:]?|截止[到于：:]?|生日[是：:]?|(?:周|星期)[一二三四五六日天])\s?$")
_DATE_AFTER = re.compile(r"\s?(?:截止|到期|当天|那天|上午|下午|晚上|[(（]?(?:周|星期)[一二三四五六日天])")
_NUMBER = r"第?\s?\d[\d.,:]*\s?"
_HAN = re.compile(r"[\u4e00-\u9fff]")
_SOUNDED = re.compile(r"[A-Za-z0-9\u3400-\u9fff]")
# Words Breeze garbles, as its model holds each as one token; the space in each splits it into parts it says right.
BREEZE_BREAKS = Path(__file__).with_name("breeze_breaks.json")
_BROKEN = {word.replace(" ", ""): word for word in json.loads(BREEZE_BREAKS.read_text(encoding="utf-8"))}
_GARBLED = re.compile("|".join(sorted(_BROKEN, key=len, reverse=True)))


def spoken_breeze(written):
    text = _symbols(FACE.sub(_face, _MARKS.sub("", written)))
    for pattern, said in RULES:
        text = pattern.sub(said, text)
    return text if _SOUNDED.search(text) else written


def spoken_english(written):
    text = FACE.sub(lambda m: _face(m) and ", ", _MARKS.sub("", written))
    text = _EN_CARD.sub(lambda m: f"{m[2] or m[3]} of {EN_SUITS[m[1] or m[4]]}", text)
    text = _EMOJI.sub("", re.sub("[★☆]+", _en_stars, text))
    for pattern, said in EN_RULES:
        text = pattern.sub(said, text)
    return text if _SOUNDED.search(text) else written


def broken(text):
    """text for breeze-server's request, with what it garbles whole spelled so that it says it right in a Chinese sentence."""
    if not _HAN.search(text):
        return text
    return _GARBLED.sub(lambda m: _BROKEN[m[0]], _RESPELLED.sub(lambda m: RESPELLED[m[0]], text))


def spoken_zh(written):
    text = _symbols(_MARKDOWN.sub("", _SHARP.sub("升", _STAR.sub("乘", written))))
    text = _PRICE.sub(_price, text)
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
    text = _CARD.sub(lambda m: (m[1] or "") + SUITS[m[2] or m[3]], text)
    return _EMOJI.sub("", _STARS.sub(_symbol, text))


def _prices(m, amount, to):
    """One price, or two joined by to; amount gives a price as its number and the words after it."""
    currency, low, scale, sign, other, high, scale2 = m.groups()
    if not sign:
        return "".join(amount(currency, low, scale))
    rising = float(low.replace(",", "")) < float(high.replace(",", ""))
    if sign.strip() in "-–—" and not rising and scale2 in (None, scale):  # no range
        return "".join(amount(currency, low, scale)) + sign + ("".join(amount(other, high, scale2)) if other else m.string[m.start(6):m.end()])
    if rising and not scale and other in (None, currency):  # $5-10k
        scale = scale2
    (first, its), (second, words) = amount(currency, low, scale), amount(other or currency, high, scale2)
    return first + (its if its != words else "") + to + second + words


def _price(m):
    said, currency = _prices(m, _amount, "到"), CURRENCY[m[5] or m[1]]
    return said.removesuffix(currency) if m.string.startswith(currency, m.end()) else said


def _amount(currency, number, scale):
    zeros, moved, name = _SCALES.get(scale, (0, 0, scale or ""))
    said = _shifted(number, moved)
    if zeros and len(said.partition(".")[0]) > 4:
        said, name = _shifted(number, zeros), ""
    if (zeros or "," in number) and said.isdigit() and 4 < len(said) < 17:
        said = _count(int(said))
    return said, name + CURRENCY[currency]


def _shifted(number, places):
    """number with its point moved right by places, without grouping and idle zeros."""
    whole, _, rest = number.replace(",", "").partition(".")
    rest = rest.ljust(places, "0")
    whole, rest = (whole + rest[:places]).lstrip("0") or "0", rest[places:].rstrip("0")
    return whole + (rest and "." + rest)


def _symbol(m):
    return "星" if len(m[0]) == 1 else f"{m[0].count('★') or len(m[0])}星"


def _en_stars(m):
    return "star" if len(m[0]) == 1 else _en_count(str(m[0].count("★") or len(m[0])), "stars")


def _en_count(number, unit):
    """number of unit, given in the plural: 1 hour, 2 hours."""
    return f"{number} " + (re.sub(r"s\b", "", unit, count=1).replace("pence", "penny") if number == "1" else unit)


def _seconds(m):
    """Whether the number before an s counts seconds: m[1] its digits, m the whole of it or a range that starts with it."""
    before, after = m.string[:m.start()], m.string[m.end():].removeprefix("s")
    if "." in m[1] or re.search(r"\d\s+s", m[0]):  # 60 s
        return True
    if re.fullmatch(r"(?:1[6-9]|20)\d0", m[1]):
        return False
    return bool(_EN_TIME_AFTER.match(after) or _EN_TIME_BEFORE.search(before) and _EN_TIME_ENDS.match(after)
                or _EN_TIME_NAMED.search(before))


def _en_amount(currency, number, scale):
    money, cents = EN_CURRENCY[currency]
    if scale:
        return number, f" {EN_MAGNITUDES.get(scale, scale)} {money}"
    whole, _, rest = number.partition(".")
    if len(rest) != 2 or cents is None:
        return number, _en_count(number, money).removeprefix(number)
    change = _en_count(str(int(rest)), cents) if int(rest) else ""
    return change if change and not whole.strip("0,") else " and ".join(filter(None, (_en_count(whole, money), change))), ""


def _en_duration(m):
    if re.match(r"\s?[AaPp]\.?[Mm]\b|[.,]\d", m.string[m.end():]) or _EN_CLOCK_BEFORE.search(m.string[:m.start()]):
        return m[0]
    return " ".join(_en_count(str(int(n)), unit) for n, unit in zip(m.groups(), ("hours", "minutes", "seconds")) if int(n)) or "0 seconds"


def _sum(signs, m):
    return _SUM_SIGN.sub(lambda sign: signs[(sign[1] or sign[3]).replace("−", "-")] + (sign[2] or ""), m[0]) if re.search("[+=]", m[0]) else m[0]


def _face(m):
    beside = m.string[m.start() - 1:m.start()], m.string[m.end():m.end() + 1]
    return "，" if all(map(_SOUNDED.match, beside)) else ""


def _grouped(m):
    """1,299 as 1299, 12,846 as 一万二千八百四十六: Breeze loses its way in more than four digits."""
    number = int(m[0].replace(",", ""))
    return str(number) if number < 10000 or re.match(r"\.\d", m.string[m.end():]) else _count(number)


def _count(number):
    said, gap = "", False
    for size, name in ((10**8, "亿"), (10**4, "万"), (1000, "千"), (100, "百"), (10, "十"), (1, "")):
        times, number = divmod(number, size)
        if times:
            said += "零" * gap + (re.sub("^一十", "十", _count(times)) if times > 9 else DIGITS[times]) + name
        gap = not times and said != ""
    return said


def _decimals(m):
    """99.99% as 百分之99点九九: Breeze repeats or drops a digit after the point."""
    return ("百分之" if m[3] else "") + m[1] + "点" + _digits(m[2])


def _minus(m):
    return "零下" if re.match(r"\d+(?:\.\d+)?(?:到[-−]\d+(?:\.\d+)?)?\s?(?:℃|°C)", m.string[m.end():]) else "负"


def _range(m, to="到"):
    first, unit, mark, second, unit2 = m.groups()
    if mark == "-" and ":" not in first:  # after a hyphen the larger number, and a short one: 2-1 is a score
        low, high = (float(n.replace(":", ".").replace(",", "")) for n in (first, second))
        if re.match(r"0\d", first) or re.match(r"\d{6}", second) or low >= high:
            return m[0]
    return first + (unit if unit == "%" or unit != unit2 else "") + to + m.string[m.start(4):m.end()]  # 3km-5km


def _colon(m):
    before, after, (first, second) = m.string[:m.start()], m.string[m.end():], map(int, m.groups())
    runs = _RUNS_BEFORE.search(before) and not after.startswith("到")
    if _RATIO_BEFORE.search(before) or _RATIO_AFTER.match(after) or _SCREEN.match(m.string, m.start()) or first + second == 100 and not runs:  # 50:50
        return f"{first}比{second}"
    if not runs and first <= 24:
        return _time(m)
    return (f"{first}分" if first else "") + f"{second}秒" if second else f"{first}分钟"


def _duration(m):
    hours, minutes, seconds = map(int, m.groups())
    if _CLOCK_BEFORE.search(m.string[:m.start()]):
        return f"{hours}点{minutes}分{seconds}秒"
    return (f"{hours}小时" if hours else "") + f"{minutes}分{seconds}秒"


def _slash(m):
    first, second = map(int, m.groups())
    if first <= 12 and second <= 31 and (_DATE_BEFORE.search(m.string[:m.start()]) or _DATE_AFTER.match(m.string[m.end():])):
        return f"{first}月{second}日"
    return f"{second}分之{first}" if first < second else m[0]


def _time(m):
    hours, minutes = int(m[1]), m[2]
    if minutes in ("00", "30"):
        return f"{hours}点" + ("半" if minutes == "30" else "")
    return f"{hours}点" + (_digits(minutes) if minutes[0] == "0" else minutes) + "分"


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


_DATE = r"(?<![A-Za-z\d./-])(?!(?:(?<=版本)|(?<=版本[ ：:是为])|(?<=版本号[ ：:是为])|(?<=版本[：:是为] )|(?<=(?i:version) )|(?<=(?i:build) ))\d+\.)((?:19|20)\d\d)([-/.])(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])日?(?![\d/-]|\.\d)"
# x = 5, n >= 10, a + b, 1+1=2, 设置 → 语音. Between words a sign is none: iOS / Android, File > Open, a title - a name.
_SIGN = (r"(?<=[\d)）]) ([-/]) (?=[\d(（])|(?<=[\d)）]) (\*|\+|==?|>=?|<=?|!=) (?=[-−]?[\w(（])|(?<=\w) (\*|\+|==?|>=?|<=?|!=) (?=[-−]?[\d(（$¥￥€£])"
         r"|(?<=(?<![A-Za-z0-9])[A-Za-z]) (\*|\+|-|==?|>=?|<=?|!=) (?=[A-Za-z](?![A-Za-z0-9]))"
         r"|(?<=[\d)）])([+=×÷]) ?(?=[\d(（负])|\s?(?<![(（])([×÷≥≤≠≈→])(?![)）])\s?")
_NAMES = (  # getUserInfo(), src/main, ~/Desktop, 0.10.0-beta
    (r"(?<![A-Za-z0-9])([a-z]{2,}(?:[A-Z][a-z]+)+)(?:\(\))?",
     lambda m: re.sub(r"[A-Z]", lambda c: " " + c[0].lower(), m[1])),
    (r"~/(?=\w)", ""),
    (r"(?<=[A-Za-z])/(?=[A-Za-z])(?!(?:s|sec|m|min|h|hr|day|week|month|year|L|kg|GB|MB)(?![A-Za-z0-9_/.]))|(?<=\d)-(?=[A-Za-z]{2})", " "),
)
_LOW = rf"(?<![A-Za-z0-9_./:$¥￥€£-])(?<![$¥￥€£] )(?<!\d,(?=\d{{3}}))(\d+:\d\d|{_NUM})"
_HIGH = rf"\s?([-~～–—])\s?(\d+:\d\d|{_NUM})"
# What Breeze reads wrong as written, and its words, in order: a rule gets the text as those before it left it.
RULES = tuple((re.compile(pattern), said) for pattern, said in (
    (r"(?m)^(\s*)【([^【】\n]*)】[ \t：:，]*(?=\S)", r"\1\2，"),  # 【提醒】 at the start of a line
    (r"([①-⑳])\s*", lambda m: f"{ord(m[1]) - 0x245F}、"),
    (r"#(\d+)", r"\1号"),
    (r"(?<![\w-])7-11(?=\s?便利店)", "Seven Eleven"),
    # a telephone number: 400-820-8820, 010-62345678
    (r"(?<![\w-])(?:0\d{2,3}-\d{7,8}|\d{3,4}-\d{3,4}-\d{4})(?![\w-])", lambda m: m[0].replace("-", "")),
    (_DATE, lambda m: f"{m[1]}年{int(m[3])}月{int(m[4])}日"),
    (_SUM, partial(_sum, SIGNS)),
    *((rf"(?<=[\d半])(\s?(?:{kind})){_TO}(?={_NUMBER}(?:{kind}))", r"\1到") for kind in KINDS),
    (rf"(?<=\d)(\s?([\u4e00-\u9fff]{{1,4}})){_TO}(?={_NUMBER}\2)", r"\1到"),  # 1楼-3楼, not 3栋-502
    # 周一-周五, 9点-下午5点, -10~-5℃
    (rf"(?<=[周期拜][一二三四五六日天]){_TO}(?=周|星期|礼拜)|(?<=[\d点半分]){_TO}(?=(?:上午|下午|早上|晚上|中午|傍晚|凌晨|次日|第二天)\s?\d)"
     rf"|(?<=[\d℃C%度]) ?[~～–—] ?(?=[-−]\d)", "到"),
    # -12, 降到-5, 体力-1, 气温-3.5℃; after another word a hyphen belongs to a name: 歼-20
    (r"(?:(?<![A-Za-z\d)）%℃°²³.\u4e00-\u9fff])|(?<=[到是为于力量值数偏差跌降加减乘以]))[-−](?=[$¥￥€£]?\d)"
     r"|(?<=[\u4e00-\u9fff])[-−](?=[$¥￥€£]|\d+(?:\.\d+)?\s?(?:℃|°C|度|%))", _minus),
    # 3-5 天, 90%-95%, 3:30-4:15, 10-20 MB/s
    (rf"{_LOW}\s?((?:%|[KMGT]B/s|[kKwWMGTB]B?|{_MEASURE})?){_HIGH}(?:\s?([KMGT]B/s|[kKwWMGTB]B?|{_MEASURE})(?![A-Za-z]))?(?!/?\d|[:-]|\s?=)", _range),
    (_SIGN, lambda m: SIGNS[m[m.lastindex]]),
    (r"(?<![\d.])100%", "百分之百"),
    (_PRICE, _price),
    (_GROUPED, _grouped),
    (_DURATION, _duration),
    (r"(?<![\d:])([0-5]?\d):([0-5]\d)(?![\d:])", _colon),
    (r"(?<![\d:.])(\d+):(\d(?:\.\d+)?)(?![\d:])", r"\1比\2"),  # 16:9
    # 1990s, '80s, 90s 的歌, not 60s 的倒计时
    (rf"(?<![A-Za-z0-9.])(?:['’](\d0)|((?:1\d|20)\d0|[5-9]0(?=s\s?[的风])))s(?![A-Za-z]|\s?的\s?{_TIMER})", r"\1\2年代"),
    (rf"(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s?({_MEASURE})(?![A-Za-z²³/]|(?<=g)\s?的?[内显运]存)", lambda m: m[1] + MEASURES[m[2]]),
    (r"(?<=[KMGT]B)/s(?![A-Za-z])", "每秒"),
    (r"(?:(?<![\w/.])|(?<=[加减乘以于是到至占止]))([1-9]\d?)/([1-9]\d{0,2})(?![\d/]|\.\d)", _slash),
    (r"(?<![\d.])(\d+)\.(\d{2,})(%?)(?!\.?\d)", _decimals),
    *_NAMES,
))
_EN_UNIT = "|".join(sorted(EN_UNITS, key=len, reverse=True))
EN_RULES = tuple((re.compile(pattern), said) for pattern, said in (
    (_DATE, lambda m: f"{MONTHS[int(m[3]) - 1]} {int(m[4])}, {m[1]}"),
    (r"([$¥￥€£]\s?\d[\d,.]*[kKMB]?(?:\s?[-~～–—]\s?[$¥￥€£]?\d[\d,.]*[kKMB]?)?)/(?=[A-Za-z])", r"\1 per "),
    # 3-5 days, 5km-8km, 90%-95%, 9:00-18:00, but not 555-1234
    (_SUM, partial(_sum, {sign: f" {said} " for sign, said in EN_SIGNS.items()})),
    (rf"(?<!\w)(?!\d{{3}}-\d{{4}}(?!\d)){_LOW}\s?((?:%|[kKMB]|{_EN_UNIT})?){_HIGH}(?:\s?([kKMB]|{_EN_UNIT})(?![A-Za-z]))?(?!/?\d|[:-]|\s?=)",
     lambda m: m[0] if m[2] == "s" and not _seconds(m) else _range(m, " to ")),
    (_SIGN, lambda m: ", " if m[m.lastindex] == "→" else m[0] if m[4] == "-" else f" {EN_SIGNS[m[m.lastindex]]} "),  # I - I see
    (_EN_PRICE, lambda m: _prices(m, _en_amount, " to ")),
    (r"(?:\b[Vv]ersion )?(?<![\w.])(?:v(?=\d)|V(?=\d+\.\d))", "version "),  # V8 is an engine
    (_DOTTED, lambda m: m[0].replace(".", " point ")),
    (_DURATION, _en_duration),
    (r"(?<![\d:])0(?=[1-9]:[0-5]\d(?![\d:]))", ""),  # 07:05
    (r"(?<![\w)）.])[-−](?=\d)", "minus "),
    (rf"(?<![\w.,])(\d+(?:,\d{{3}})*(?:\.\d+)?)\s?({_EN_UNIT})(?![\w/²³])", lambda m: m[0] if m[2] == "s" and not _seconds(m) else _en_count(m[1], EN_UNITS[m[2]])),
    *_NAMES,
))
