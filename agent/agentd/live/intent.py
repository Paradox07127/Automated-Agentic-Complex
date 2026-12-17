"""Resolve only the user's submitted words. Screen text and model output cannot launch anything."""
from dataclasses import dataclass
import re
from urllib.parse import urlencode, urlsplit

from live.desktop import background_request, permits, title_transfer
from live.language import outside, read_only, wants_help

_ALIASES = {
    "天气": ("Weather", "MSN Weather"), "天気": ("Weather", "MSN Weather"),
    "计算器": ("Calculator",), "電卓": ("Calculator",), "文本编辑": ("TextEdit",),
    "テキストエディット": ("TextEdit",), "记事本": ("Notepad",), "メモ帳": ("Notepad",),
    "备忘录": ("Notes",), "日历": ("Calendar",), "设置": ("System Settings", "Settings"),
    "系统设置": ("System Settings",), "chrome": ("Google Chrome",), "谷歌浏览器": ("Google Chrome",),
    "edge": ("Microsoft Edge",), "vscode": ("Visual Studio Code",), "火狐": ("Firefox",),
}
_PREFIX = r"(?:(?:请|麻烦|帮我|替我|给我|直接|你来|一下|please\b|for me\b|help me\b|could you\b|can you\b|would you\b|I (?:want|need) (?:you )?to\b)\s*)*"
_OPEN = re.compile(_PREFIX + r"(?:打开|启动|访问|前往|open\b|launch\b|visit\b|go to\b)\s*(?:一下)?\s*(.+)", re.I)
_SEARCH = re.compile(_PREFIX + r"(?:上网搜|搜索|搜一下|搜一搜|查找网页|search (?:the web )?for\b|google\b)\s*(.+)", re.I)
_ACTION = re.compile(_PREFIX + r"(?:把|将|在|对|给|用|先|修改|编辑|调整|设为|设置为|点|按|运行|执行|输入|填|写入|插入|改|替换|打开|关闭|勾选|加粗|居中|斜体|"
                     r"对齐|保存|选|滚|拖|翻页|向[上下]|发送|提交|删除|取消|移除|"
                     r"(?:set|modify|edit|change|configure|update|adjust|make|click|press|type|write|select|fill|open|close|run|enter|save|insert|replace|bold|italic|"
                     r"underline|align|center|scroll|drag|check|uncheck|enable|disable|turn|send|submit|delete)\b)", re.I)
_OFFICIAL = re.compile(r"(?:的?官网|的?官方网站|公式サイト|official (?:website|site)|website)$", re.I)
_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", re.I)


@dataclass(frozen=True)
class Destination:
    kind: str
    value: str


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


_NAVIGATION = {
    "back": r"浏览器后退|返回上一页|网页后退|go back|前のページに戻って",
    "forward": r"浏览器前进|网页前进|go forward|次のページに進んで",
    "reload": r"刷新(?:当前)?(?:网页|页面)|(?:refresh|reload) (?:the )?page|ページを更新して",
    "down": r"(?:网页|页面)(?:向|往)?下(?:滚动?|翻)(?:一页)?|scroll (?:the )?page down|ページを下にスクロールして",
    "up": r"(?:网页|页面)(?:向|往)?上(?:滚动?|翻)(?:一页)?|scroll (?:the )?page up|ページを上にスクロールして",
}


def destination(text):
    text = text.strip().rstrip("。！!")
    for action, pattern in _NAVIGATION.items():
        if re.fullmatch(_PREFIX + "(?:" + pattern + ")", text, re.I):
            return Destination("browser", action)
    search = _SEARCH.fullmatch(text) or re.fullmatch(r"(.+?)を検索(?:して|してください)?", text)
    opened = _OPEN.fullmatch(text) or re.fullmatch(r"(.+?)を(?:開いて|起動して)(?:ください)?", text)
    if not (search or opened):
        return None
    value = (search or opened)[1].strip()
    if not value or "\n" in text:
        return None
    if opened and not value.endswith(("?", "？")):
        url = web_url(value)
        if url:
            return Destination("website", url)
    if read_only(text):
        return None
    if opened:
        name = _OFFICIAL.sub("", value).strip()
        if name and name != value:
            return Destination("site", value)
        if name == value:
            if re.search(r"\b(?:of|in|and|then|feature|option|button|menu|setting|tab|window|current|file)\b", value, re.I):
                return None
            if re.search(r"[/\\:@?#]|^[.-]|[。；，,;]|然后|并且|再点|当前|页面|这个|那个|按钮|链接|菜单|文件|窗口|选项|标签页", value):
                return None
            return Destination("app", value)
    return search_for(value)


def search_for(value):
    return Destination("search", "https://www.google.com/search?" + urlencode({"q": value}))


def proposed_homepage(value):
    """A suggestion can only name a host. Never accept a URL path, parameters or a login."""
    if not _HOST.fullmatch(value) or any(label.startswith("xn--") for label in value.lower().split(".")):
        return None
    return web_url(value.lower() + "/")


def classify(text):
    if wants_help(text):
        return "guide"
    instruction = outside(text)
    if _OPEN.fullmatch(text) and re.search(r"://|[/\\@]|file:|data:|javascript:", text, re.I):
        return "ask"
    if re.search(r"画个|画一|圈出|标出|标注|便签|画图|draw |annotate|highlight ", instruction, re.I):
        return "ask"
    if not permits(text):
        return "ask"
    if title_transfer(text) or background_request(text) or (
            _ACTION.match(instruction) or re.search(r"(?:して|してください|てください|お願いします)[。！!]*$", text)):
        return "act"
    return "ask"
