"""What is read of the user's own words on this computer, and what the system opens by name."""
from pathlib import PureWindowsPath
import re
from urllib.parse import urlsplit

from brain.parser import parse_command
from infra.platform.launch import applications
from brain.request_bounds import outside
from live.desktop import Refused

_ALIASES = {
    "天气": ("Weather", "MSN Weather"), "天気": ("Weather", "MSN Weather"),
    "计算器": ("Calculator",), "電卓": ("Calculator",), "文本编辑": ("TextEdit",),
    "テキストエディット": ("TextEdit",), "记事本": ("Notepad",), "メモ帳": ("Notepad",),
    "备忘录": ("Notes",), "日历": ("Calendar",), "设置": ("System Settings", "Settings"),
    "系统设置": ("System Settings", "Settings", "设置"), "system settings": ("Settings", "设置"),
    "chrome": ("Google Chrome",), "谷歌浏览器": ("Google Chrome",),
    "edge": ("Microsoft Edge",), "vscode": ("Visual Studio Code",), "火狐": ("Firefox",),
}
_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", re.I)
_FILE = re.compile(r"\.(?:json|csv|md|txt|pdf|docx?|xlsx?|pptx?|zip|png|jpe?g|py|js|ts|log|ya?ml|toml|ini|cfg)$", re.I)


def app_names(name):
    return {s.casefold() for s in (name, *_ALIASES.get(name.casefold(), ()))}


def _address(value):
    """The web address that value is; None for a name, a file or another scheme."""
    if re.search(r'[\s\\<>"\x00-\x1f\x7f]', value):
        return None
    given = re.match(r"https?://", value, re.I)
    url = value if given else "https://" + value
    try:
        host = urlsplit(url).hostname
    except ValueError:
        return None
    return url if host and (given or _HOST.fullmatch(host) and not _FILE.search(value)) else None


def launch_target(name, blacklist):
    """(what the system opens for it, whether that is a web address); None when no installed app has the name."""
    name = name.strip()
    url = _address(name)
    if url:
        if blacklist and blacklist.hides({"url_host": urlsplit(url).hostname}):
            raise Refused("blacklisted", False)
        return url, True
    installed, wanted = list(applications()), app_names(name)
    found = {target for shown, target, _ in installed if shown.casefold() in wanted} or \
        {target for shown, target, _ in installed if name.casefold() in shown.casefold()}
    if len(found) != 1:
        return None
    target = found.pop()
    # An app excluded by any of its names (Calculator) stays excluded under another (计算器).
    for shown, path, bundle in installed:
        if path == target and blacklist and any(blacklist.hides({"app": shown, "bundle_id": ident}) for ident in
                                                {bundle, PureWindowsPath(bundle).name.lower() if bundle and bundle.lower().endswith(".exe") else bundle}):
            raise Refused("blacklisted", False)
    return target, False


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
    r"\b(?:(?:(?<!\bi )(?:do not|don['’]?t)(?:\s+(?:need|have)\s+to)?|no\s+need\s+to|never|without|avoid|no)\s+(?:" + _SEES + r"\s+" + _SHOWN + _OF + _PICTURES +
    r"(?:screen|display|desktop|window|page|screenshots?)|" + _OF + _PICTURES + r"(?:screen|display|screenshots?))|"
    r"ignore\s+" + _SHOWN + _OF + _PICTURES + r"(?:screen|display|desktop|window|page|screenshots?))\b|\btext[ -]only\b|"
    r"(?:画面|画面共有|ウィンドウ|スクリーン(?:ショット)?)" + _SHOWN_JA + r"(?:を|は)?"
    r"(?:見ない|見ず|使わず|使わない|読まない|読み取らず|読み取らない|共有しない|撮らず|撮らない|とらない|キャプチャしない|"
    r"(?:(?:見|使っ|読ん|読み取っ|共有し|撮っ|とっ|キャプチャし)たり、?)+(?:は|も)?(?:しない|せず))|テキスト(?:のみ|だけ)", re.I)
_STOP_PHRASES = ("等等", "等一下", "等下", "先等等", "先别动", "别动", "先停", "算了", "不用了", "别弄了", "别做了", "不要了", "够了",
                 "先这样", "wait", "hold on", "hang on", "stop it", "never mind", "nevermind", "cancel that", "that's enough",
                 "leave it", "我自己来", "让我来", "我来吧", "我接手", "剩下的我来", "i'll do it myself", "i'll do it", "let me do it", "let me take over",
                 "i'll take over", "i'll take it from here", "自分でやる", "自分でやります", "あとは自分でやる", "待って", "ちょっと待って", "止めて", "もういい")
_STOP_FILLER = r"(?:[\s。！!？?，,、.…~～]|啊|吧|了|呀|ね|よ)*"
_STOP = re.compile(
    r"(?:[^\s。！!？?，,、.]{1,4}[，,、]\s*)?" + _STOP_FILLER
    + "(?:(?:" + "|".join(map(re.escape, sorted(_STOP_PHRASES, key=len, reverse=True))) + ")" + _STOP_FILLER + ")+")


def stop_word(text):
    """Whether it is one of the chat's commands to stop or be quiet, which mean the same here."""
    return parse_command(text, names=()) in ({"action": "stop"}, {"action": "hush"})


def stops(text):
    return stop_word(text) or bool(_STOP.fullmatch(text.strip().lower().replace("’", "'")))


def no_view(text):
    """Whether the user forbids her a picture of the screen."""
    return bool(_NO_VIEW.search(outside(text)))
