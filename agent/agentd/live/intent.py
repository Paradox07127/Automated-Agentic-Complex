"""Resolve only the user's submitted words. Screen text and model output cannot launch anything."""
from dataclasses import dataclass
import re
import subprocess
from urllib.parse import urlencode, urlsplit

from brain.parser import parse_command
from infra.platform.launch import applications
from brain.request_bounds import outside

_ALIASES = {
    "天气": ("Weather", "MSN Weather"), "天気": ("Weather", "MSN Weather"),
    "计算器": ("Calculator",), "電卓": ("Calculator",), "文本编辑": ("TextEdit",),
    "テキストエディット": ("TextEdit",), "记事本": ("Notepad",), "メモ帳": ("Notepad",),
    "备忘录": ("Notes",), "日历": ("Calendar",), "设置": ("System Settings", "Settings"),
    "系统设置": ("System Settings", "Settings", "设置"), "system settings": ("Settings", "设置"),
    "chrome": ("Google Chrome",), "谷歌浏览器": ("Google Chrome",),
    "edge": ("Microsoft Edge",), "vscode": ("Visual Studio Code",), "火狐": ("Firefox",),
}
_PREFIX = r"(?:(?:请|麻烦|帮我|替我|给我|直接|你来|一下|please\b|for me\b|help me\b|could you\b|can you\b|would you\b|I (?:want|need) (?:you )?to\b)\s*)*"
_OPEN = re.compile(_PREFIX + r"(?:打开|启动|访问|前往|open\b|launch\b|visit\b|go to\b)\s*(?:一下)?\s*(.+)", re.I)
_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", re.I)
_FILE = re.compile(r"\.(?:json|csv|md|txt|pdf|docx?|xlsx?|pptx?|zip|png|jpe?g|py|js|ts|log|ya?ml|toml|ini|cfg)$", re.I)


@dataclass(frozen=True)
class Destination:
    kind: str
    value: str
    installed: tuple = ()


def app_names(name):
    return {s.casefold() for s in (name, *_ALIASES.get(name.casefold(), ()))}


def web_url(value):
    """Only HTTPS addresses with DNS names. No shell, credentials, local schemes or arbitrary ports."""
    if re.search(r'[\s\\<>"\x00-\x1f\x7f]', value):
        return None
    url = value if value.lower().startswith("https://") else "https://" + value
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return None
    if not host or not _HOST.fullmatch(host) or parts.netloc.lower() != host or host.endswith((".local", ".internal", ".localhost")):
        return None
    return url


def _address(value):
    url = web_url(value)
    return url if url and (re.match(r"https://|www\.", value, re.I) or not _FILE.search(value)) else None


def destination(text):
    """An address written out: the one request whose target needs no router."""
    text = text.strip().rstrip("。！!")
    opened = _OPEN.fullmatch(text) or re.fullmatch(r"(.+?)を(?:開いて|起動して)(?:ください)?", text)
    url = opened and _address(opened[1].strip())
    return Destination("website", url) if url else None


def targeted(text, kind, value):
    """The router's target when it is the user's own words and real on this computer; None: an ordinary act."""
    value = value.strip()
    if not value or value.casefold() not in text.casefold():
        return None
    if kind == "search":
        return search_for(value)
    if kind == "website":
        url = _address(value)
        return Destination("website", url) if url else None if re.search(r"[/\\:@]", value) or _FILE.search(value) else \
            Destination("site", value)
    try:
        installed = tuple(applications())
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    names = app_names(value)
    return Destination("app", value, installed) if any(name.casefold() in names for name, _, _ in installed) else None


def search_for(value):
    return Destination("search", "https://www.google.com/search?" + urlencode({"q": value}))


def proposed_homepage(value):
    if not _HOST.fullmatch(value) or any(label.startswith("xn--") for label in value.lower().split(".")):
        return None
    return web_url(value.lower() + "/")


# Screen text, a generated answer or a recent picture must never acquire another view.
_SEE = (r"(?:look(?:ing)? at|read(?:ing)?|us(?:e|ing)|view(?:ing)?|captur(?:e|ing)|shar(?:e|ing)|access(?:ing)?|see(?:ing)?|"
        r"check(?:ing)?|tak(?:e|ing)|send(?:ing)?|upload(?:ing)?|record(?:ing)?)")
_SEES = _SEE + r"(?:(?:\s*,\s*" + _SEE + r")*(?:(?:\s*,\s*|\s+)(?:or|and|nor)\s+" + _SEE + r")+)?"
_OF = r"(?:(?:a|an|any|anything|of|on|my|the|this|current|visible|computer|shared)\s+){0,6}"
_PICTURES = r"(?:(?:pictures?|images?|screenshots?)\s+of\s+" + _OF + r")?"
_SHOWN = (r"(?:(?:what(?:ever)?(?:['’]s|\s+is|\s+you\s+see)|everything|(?:the\s+)?contents?)\s+"
          r"(?:(?:shown|showing|displayed)\s+)?)?")
_SHOWN_JA = r"(?:の(?:内容|中身)|に(?:映って|表示されて)いる(?:もの|内容|こと))?"
_WORDS = r"再|先|去|给我|让你|你|对|把|它|自动|主动|直接|任何|我的?|这[个张页]?|电脑上?的?|当前|的|\s"
_LOOK = r"查看|读取|获取|读|看|访问|识别|使用|用|截取|截|分享|共享|采集|捕获|录制|录|上传|发送"
_NO_VIEW = re.compile(
    r"(?<![识分区辨级类特])(?!(?<=要)(?<!只要)不要|(?<=看)不看)"
    r"(?:别|不要|不许|不准|不允许|不用|无需|不必|不想|禁止|避免|不需要|(?P<bare>不))(?:"
    r"(?:" + _WORDS + r"){0,6}(?:" + _LOOK + r")(?:" + _WORDS + "|" + _LOOK + r"|或者|或|以及|和|、){0,8}"
    r"(?:屏|画面|截图|(?:窗口|桌面|页面|界面|这页)(?(bare)(?!了)))|(?:" + _WORDS + r"){0,6}(?:屏幕|画面|截图|截屏|录屏))|"
    r"(?:只|仅)(?:用|看|根据)?(?:文字|文本)|"
    r"\b(?:(?:(?<!\bi )(?:do not|don['’]?t)|never|without|avoid|no)\s+(?:" + _SEES + r"\s+" + _SHOWN + _OF + _PICTURES +
    r"(?:screen|display|desktop|window|page|screenshots?)|" + _OF + _PICTURES + r"(?:screen|display|screenshots?))|"
    r"ignore\s+" + _SHOWN + _OF + _PICTURES + r"(?:screen|display|desktop|window|page|screenshots?))\b|\btext[ -]only\b|"
    r"(?:画面|画面共有|ウィンドウ|スクリーン(?:ショット)?)" + _SHOWN_JA + r"(?:を|は)?"
    r"(?:見ない|見ず|使わず|使わない|読まない|読み取らず|読み取らない|共有しない|撮らず|撮らない|とらない|キャプチャしない|"
    r"(?:(?:見|使っ|読ん|読み取っ|共有し|撮っ|とっ|キャプチャし)たり、?)+(?:は|も)?(?:しない|せず))|テキスト(?:のみ|だけ)", re.I)
# Of what _NO_VIEW found: she must not see the screen herself. The rest is about a capture, a share or how to answer.
_UNSEEN = re.compile(r"看|读|获取|访问|识别|(?:使用|上传|发送|(?<!不)用).*(?:屏|画面|桌面|截图)|不用(?:" + _WORDS + r")*(?:屏幕|画面|桌面)|"
                     r"见|見|読|使[わっ]|\b(?:look|read|view|see)|"
                     r"\b(?:us|access|check|send|upload|ignor)\w*\b.*\b(?:screen|display|desktop|screenshots?)\b", re.I)
_MARK = re.compile(
    r"指向|指出|指给|指一下|圈|框|箭头|标记|标注|标出|高亮|画(?!面)|写上|加上|涂鸦|手绘|贴|便签|笔记|划线|小聪明|看向|走到|"
    r"\b(?:show|point|mark|draw|sketch|label|highlight|underline|circle|annotate|note|pin|outline|walk|look at)\b|"
    r"示して|描いて|囲んで|付箋|マーク", re.I)
_STOP_PHRASES = ("等等", "等一下", "等下", "先等等", "先别动", "别动", "先停", "算了", "不用了", "别弄了", "别做了", "不要了", "够了",
                 "先这样", "wait", "hold on", "hang on", "stop it", "never mind", "nevermind", "cancel that", "that's enough",
                 "leave it", "待って", "ちょっと待って", "止めて", "もういい")
_STOP_FILLER = r"(?:[\s。！!？?，,、.…~～]|啊|吧|了|呀|ね|よ)*"
_STOP = re.compile(
    r"(?:[^\s。！!？?，,、.]{1,4}[，,、]\s*)?" + _STOP_FILLER
    + "(?:(?:" + "|".join(map(re.escape, sorted(_STOP_PHRASES, key=len, reverse=True))) + ")" + _STOP_FILLER + ")+")


def stop_word(text):
    """Whether it is one of the chat's commands to stop or be quiet, which mean the same here."""
    return parse_command(text, names=()) in ({"action": "stop"}, {"action": "hush"})


def stops(text):
    return stop_word(text) or bool(_STOP.fullmatch(text.strip().lower().replace("’", "'")))


_TAKEOVER = re.compile(
    r"(?:(?:停|等等|好了?|行了?|算了|ok|okay|stop|wait)[\s，,。.、！!]*)?(?:"
    r"(?:我自己|(?:剩下|后面|接下来)的?(?:就?让?)?我(?:自己)?)来(?:吧|做|弄|操作)?|我来(?:吧|做|弄|操作)?|(?:让)?我接手(?:吧|了)?|"
    r"(?:i['’]?ll|let me) (?:take over(?: from here)?|do (?:it|the rest)(?: myself)?|take it from here)|"
    r"(?:あとは|残りは)?(?:自分で|私が)やり(?:ます|ますね)|(?:あとは|残りは)?(?:自分で|私が)やる(?:よ|ね)?|引き継ぎます)[\s。.！!]*", re.I)


def takes_over(text):
    return bool(_TAKEOVER.fullmatch(text.strip()))


def no_view(text, act=False):
    """Whether the user forbids her a picture of the screen. act: for something she does there, which a word against captures or
    sharing alone does not stop."""
    return any(not act or _UNSEEN.search(found[0]) for found in _NO_VIEW.finditer(outside(text)))


_VISUAL = re.compile(r"\b(?:(?:look|watch|view|inspect)(?:ing|ed|es)?|see(?:ing)?|screen(?:shot)?|display|picture|image|photo)s?\b|"
                     r"看|盯|监视|監視|屏|螢幕|画面|畫面|截图|截圖|图片|圖片|照片|画像|見|スクリーン|モニター|写真", re.I)
_NEGATIVE = re.compile(r"\b(?:no|not|never|without|avoid|stop|ignore|cannot|\w+n['’]?t)\b|"
                       r"不|别|別|勿|无|無|没|禁止|ない|なく|ず|ません|ぬ|やめ", re.I)


def may_forbid_view(text):
    """A reason to leave the first picture to the router, not a decision about permission."""
    return no_view(text) or bool(_VISUAL.search(text) and _NEGATIVE.search(text))


def wants_marks(text):
    return bool(_MARK.search(outside(text)))
