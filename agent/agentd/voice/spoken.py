"""Rewrites a clause for a Chinese voice into text it reads better than the written one; each rule here read fewer words
wrong than leaving the text to the TTS frontend. The frontend reads English words through English G2P, which this
Chinese-trained voice reads badly, so words in WORDS become Chinese (unless the Chinese the entry ends with already follows
the word, as in GitHub 仓库), all-caps words and single letters are spelled with Chinese letter names, digits beside
letters are read one by one, - and . inside a word are read out and any other word stays as written. A number with a unit
or a currency sign gets the Chinese unit, a file name loses its extension, °C becomes ℃, card suits and stars
are read and other emoji go; a lone * between blanks or letters is 乘 and the # of C# is read. The TTS server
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
SUITS = {"♠": "黑桃", "♥": "红桃", "♣": "梅花", "♦": "方块"}

_STAR = re.compile(r"(?<=[A-Za-z0-9])\*(?=[A-Za-z0-9])|(?<!\S)\*(?!\S)")  # 2 * 3, a*b: times, not emphasis
_SHARP = re.compile(r"(?<=[A-Za-z])#(?![A-Za-z0-9])")  # C#, F#
_MARKDOWN = re.compile(r"[*`#]+")
_SYMBOL = re.compile(r"[♠♥♣♦]|([★☆])\1*")
_EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿️‍]")
_CURRENCY = re.compile(r"([$¥￥€£])\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(元?)")
# 1990s and '90s are decades; a bare 30s is seconds unless what is beside it names a decade. Judged in this order:
# a timer or music word after it, what precedes says seconds, what precedes says decade, any other word after it
# that says seconds, then decade, joined to a decade (80s 和 90s); otherwise seconds.
_DECADE = re.compile(r"(?<![A-Za-z0-9.])(['’]?)(\d{3}0|\d0)s(?![A-Za-z])")
_TIMER_AFTER = re.compile(r"\s?(?:(?i:timeout|delay|wait|timer|interval|countdown)(?![a-z])|超时|延迟|等待|倒计时)")
_MUSIC_AFTER = re.compile(r"\s?(?:(?i:music|songs?|(?:rock|pop(?![- ]?up)|jazz|style|fashion)(?![a-z]))"
                          r"|的?(?:歌|音乐|摇滚|流行|风格)|の(?:音楽|曲|歌))")
_SECONDS_AFTER = re.compile(r"\s?(?:(?i:timeout|delay|wait|timer|interval|countdown|cooldown|later|ago|left|remaining"
                            r"|long|each|per|max|tops)(?![a-z])|超时|延迟|等待|倒计时|后|之后|以后|过后|内|之内|以内|左右"
                            r"|上下|就|才|再|一次|一下|以上|以下|後|待|の(?:動画|待ち|タイマー|遅延|間隔|CM)"
                            r"|的(?:视频|短视频|短片|片子|广告|片段|录音|语音|音频|延迟|间隔|倒计时|冷却|超时|等待|时长|时间|休息"
                            r"|停顿|空档|缓冲|曝光|长度|片头|开场|冲刺|热身|拉伸|训练|运动|憋气))")
_SECONDS_BEFORE = re.compile(r"(?:等|等待|等了|等上|过|再|跑了|跑|跑步|用了|用|花了|花|耗时|只要|需要|要|大概|大约|约|最多|至少"
                             r"|超过|不到|每|每隔|隔|倒计时|超时|延迟|间隔|持续|时长|计时|停|休息|坚持|还剩|剩|快进|跳过|前|给我"
                             r"|冷却|开场|仅|只|才|就|(?i:\b(?:in|after|for|every|wait|within|takes?|took|about|around|under"
                             r"|over|than|only|just|another|next|last|of|at))|[~≈+]|\d\s?(?:h|m|min))\s?$")
_DECADE_AFTER = re.compile(r"\s?(?:(?i:music|songs?|(?:rock|pop(?![- ]?up)|jazz|style|fashion|movies?|films?|cinema|kids"
                           r"|nostalgia|anime|cartoons?|hip[- ]?hop|r&b|grunge|disco|punk|tv|television|sitcoms?|shows?"
                           r"|bands?|hits|vibes?|aesthetics?|icons?|classics?|culture|trends?|clothes|clothing|outfits?|era"
                           r"|generation|childhood)(?![a-z]))"
                           r"|的?(?:歌|音乐|摇滚|流行|风格|电影|港片|老歌|金曲|动画|动漫|漫画|电视剧|日剧|韩剧|美剧|港剧|偶像|明星|文化|审美|时尚"
                           r"|服装|穿搭|发型|复古|怀旧|经典|游戏|歌手|乐队|港风|爵士|迪斯科|朋克|嘻哈|那会儿|那时候|时期|出生)"
                           r"|の(?:音楽|曲|歌|映画|アニメ|ドラマ|ファッション|アイドル|ゲーム)|っぽい)")
_DECADE_BEFORE = re.compile(r"(?i:\b(?:the|late|early|mid))[\s-]$")
_JOINED = re.compile(r"\s*(?:和|与|跟|或|及|到|至|、|/|,|，|-|–|&|(?i:and|or|to))\s*")
_UNIT = re.compile(r"(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s?(" + "|".join(sorted(UNITS, key=len, reverse=True))
                   + r")(?![A-Za-z])")
_FILE = re.compile(r"([A-Za-z0-9_-]+)\.(?:json|ya?ml|toml|md|txt|py|js|ts|swift|csv|log|html|css|sh)(?![A-Za-z0-9])")
_DEGREE_C = re.compile(r"°C(?![A-Za-z])")
_TOKEN = re.compile(r"[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*")
_RUN = re.compile(r"[A-Za-z]+|[0-9]+|[-_.]")
_CLOCK = r"(?<![\d:])([01]?\d|2[0-4]):([0-5]\d)"  # hours up to 24
_DURATION = re.compile(_CLOCK + r":([0-5]\d)(?![\d:])")
_TIME = re.compile(_CLOCK + r"(?![\d:])")
_DOTTED = re.compile(r"(?<![\d.])\d+(?:\.\d+){2,}(?!\.?\d)")  # 1.2.3, 127.0.0.1
_DECIMAL = re.compile(r"(?:(?<![\d.])(-))?(?<![\d.])(\d+)\.(\d+)(?![.\d])(%|℃)?")
_SOUNDED = re.compile(r"[A-Za-z0-9\u3400-\u9fff]")


def spoken_zh(written):
    return _shaped(written, _token, "升")


def spoken_breeze(written):
    return _shaped(written, _breeze_token, " sharp")


# EngineInfo.shaper -> its function
SHAPERS = {"spoken_zh": spoken_zh, "breeze": spoken_breeze}


def _shaped(written, token, sharp):
    """written with every rule applied, token(match) rewriting each word, sharp the reading of the # in C#."""
    text = _SHARP.sub(sharp, _STAR.sub("乘", written))
    text = _EMOJI.sub("", _SYMBOL.sub(_symbol, _MARKDOWN.sub("", text)))
    text = _CURRENCY.sub(lambda m: m[2].replace(",", "") + (CURRENCY[m[1]] if m[3] != CURRENCY[m[1]] else "") + m[3],
                         text)
    text = _UNIT.sub(lambda m: m[1] + UNITS[m[2]], _decades(text))
    text = _FILE.sub(lambda m: m[1], text)
    text = _TOKEN.sub(token, _DEGREE_C.sub("℃", text))
    text = _DOTTED.sub(lambda m: m[0].replace(".", "点"), text)
    text = _TIME.sub(_time, _DURATION.sub(r"\1小时\2分\3秒", text))
    text = _DECIMAL.sub(_decimal, text)
    return text if _SOUNDED.search(text) else written


def _decades(text):
    """text with each Ns that names a decade read as N年代 (see _DECADE)."""
    found = list(_DECADE.finditer(text))
    decade = []  # True, False, or None when nothing beside it decided
    for m in found:
        before, after = text[:m.start()], text[m.end():]
        if m[1] or len(m[2]) == 4:
            decade.append(True)
        elif _TIMER_AFTER.match(after):
            decade.append(False)
        elif _MUSIC_AFTER.match(after):
            decade.append(True)
        elif _SECONDS_BEFORE.search(before):
            decade.append(False)
        elif _DECADE_BEFORE.search(before):
            decade.append(True)
        elif _SECONDS_AFTER.match(after):
            decade.append(False)
        else:
            decade.append(True if _DECADE_AFTER.match(after) else None)
    changed = True
    while changed:
        changed = False
        for i in range(len(found)):
            if decade[i] is None and any(
                    0 <= j < len(found) and decade[j] and _JOINED.fullmatch(text[found[min(i, j)].end():found[max(i, j)].start()])
                    for j in (i - 1, i + 1)):
                decade[i] = changed = True
    for i, m in enumerate(found):
        if decade[i] is None:
            decade[i] = False  # nothing beside it names a decade: seconds
    for m, named in zip(reversed(found), reversed(decade)):
        if named:
            text = text[:m.start()] + m[2] + "年代" + text[m.end():]
    return text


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
