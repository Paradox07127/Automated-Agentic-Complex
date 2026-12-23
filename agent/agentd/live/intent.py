"""Resolve only the user's submitted words. Screen text and model output cannot launch anything."""
from dataclasses import dataclass
import re
from urllib.parse import urlencode, urlsplit

from brain.parser import parse_command
from live import editor
from live.desktop import background_request, permits, title_transfer
from brain.request_bounds import forbids_action, outside, read_only, wants_help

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
_SEARCH = re.compile(_PREFIX + r"(?:上网搜|搜索|搜一下|搜一搜|查找网页|search (?:the web )?for\b|"
                     r"google\s+(?!chrome\b|drive\b|docs\b|maps\b|meet\b|sheets\b))\s*(.+)", re.I)
_ACTION = re.compile(_PREFIX + r"(?:把|将|在|对|给|用|先|修改|编辑|调整|设为|设置为|点|按|运行|执行|输入|填|写入|插入|改|替换|打开|关闭|勾选|加粗|居中|斜体|"
                     r"对齐|保存|选|滚|拖|翻页|向[上下]|发送|提交|删除|取消|移除|"
                     r"(?:set|modify|edit|change|configure|update|adjust|make|click|press|type|write|select|fill|open|close|run|enter|save|insert|replace|bold|italic|"
                     r"underline|align|center|scroll|drag|check|uncheck|enable|disable|turn|send|submit|delete)\b)", re.I)
_OFFICIAL = re.compile(r"(?:的?官网|的?官方网站|公式サイト|official (?:website|site)|website)$", re.I)
_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", re.I)
# Some of these are also top-level domains: a bare name with one is a file, not a website.
_FILE = re.compile(r"\.(?:json|csv|md|txt|pdf|docx?|xlsx?|pptx?|zip|png|jpe?g|py|js|ts|log|ya?ml|toml|ini|cfg)$", re.I)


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
    if search:
        # Only the words around the query can forbid it: the query itself may be a question.
        if value.startswith(".") or forbids_action(text[:search.start(1)] + text[search.end(1):]):
            return None
        return search_for(value)
    if not value.endswith(("?", "？")):
        url = web_url(value)
        if url and not re.match(r"https://|www\.", value, re.I) and _FILE.search(value):
            return None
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
            if editor.eligible(text):
                return None
            name = re.sub(r"^the\s+|\s+please$", "", value, flags=re.I)
            return Destination("app", re.sub(r"\s+app(?:lication)?$", "", name, flags=re.I))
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


# Unquoted user words determine the initial evidence. A screen sentence, a generated answer or a
# recent picture must never acquire another view. Ambiguous conversation stays text-only.
_SEE = (r"(?:look(?:ing)? at|read(?:ing)?|us(?:e|ing)|view(?:ing)?|captur(?:e|ing)|shar(?:e|ing)|access(?:ing)?|see(?:ing)?|"
        r"check(?:ing)?|tak(?:e|ing)|send(?:ing)?|upload(?:ing)?|record(?:ing)?)")
# A negation covers a list ending in or/and/nor: "don't look at, read or capture"; a bare comma ends it.
_SEES = _SEE + r"(?:(?:\s*,\s*" + _SEE + r")*(?:(?:\s*,\s*|\s+)(?:or|and|nor)\s+" + _SEE + r")+)?"
_OF = r"(?:(?:a|an|any|anything|of|on|my|the|this|current|visible|computer|shared)\s+){0,6}"
# What the screen shows, as the object of a negated verb: "don't read what's on my screen", "画面の内容を読まないで".
_SHOWN = (r"(?:(?:what(?:ever)?(?:['’]s|\s+is|\s+you\s+see)|everything|(?:the\s+)?contents?)\s+"
          r"(?:(?:shown|showing|displayed)\s+)?)?")
_SHOWN_JA = r"(?:の(?:内容|中身)|に(?:映って|表示されて)いる(?:もの|内容|こと))?"
_NO_VIEW = re.compile(
    r"(?:(?<![识分区辨级类特])别|不要|不许|不准|不允许|不用|无需|不必|不想|禁止|避免|不需要|不)"
    r"(?:再|先|去|给我|让你|你|对|自动|主动|直接|任何|我的?|这[个张页]?|电脑上?的?|当前|的|\s|"
    r"分享|查看|读取|获取|读|看|截取|截|使用|用|共享|访问|打开|采集|捕获|上传|发送|或者|或|以及|和|、){0,10}"
    r"(?:屏幕|画面|窗口|桌面|截图|截屏|页面|界面|屏|这页)|"
    r"(?:只|仅)(?:用|看|根据)?(?:文字|文本)|"
    r"\b(?:(?:do not|don['’]?t|never|without|avoid|no)\s+(?:" + _SEES + r"\s+" + _SHOWN + r")?|ignore\s+" + _SHOWN + ")" +
    _OF + r"(?:(?:pictures?|images?|screenshots?)\s+of\s+" + _OF + r")?"
    r"(?:screen|display|desktop|window|page|screenshots?)\b|\btext[ -]only\b|"
    r"(?:画面|画面共有|ウィンドウ|スクリーン(?:ショット)?)" + _SHOWN_JA + r"(?:を|は)?"
    r"(?:見ない|見ず|使わず|使わない|読まない|読み取らず|読み取らない|共有しない|撮らず|撮らない|とらない|キャプチャしない|"
    r"(?:(?:見|使っ|読ん|読み取っ|共有し|撮っ|とっ|キャプチャし)たり、?)+(?:は|も)?(?:しない|せず))|テキスト(?:のみ|だけ)", re.I)
# Generating an example or explaining a UI term needs no picture. Explicit references to
# the user's own content still count, unless they also gave a no-view instruction.
_SELF_CONTAINED = re.compile(
    r"^(?:请|帮我|给我|能否|麻烦|你能|可以|请你|please\s+|can you\s+)*"
    r"(?:(?:写|编|创作|起草|生成)(?:一?[首篇封段份个])[^，。！？\n]{0,32}(?:诗|信|邮件|文案|故事|文章|笑话|总结|脚本|代码)|"
    r"(?:用|给|举|写)(?:一?个)?(?:例子|示例)|"
    r"(?:write|compose|draft|make|give|generate)\s+(?:me\s+)?(?:an? |some )?(?:short |brief |simple |sample )?"
    r"(?:story|poem|email|letter|song|joke|recipe|example|script|code)\b|"
    r"(?:什么是|解释一下|介绍一下)(?:桌面|窗口|屏幕|按钮|表格|图表)|"
    r"(?:桌面|窗口|屏幕|按钮|表格|图表)(?:这个词)?(?:是什么意思|指的是什么|怎么翻译)|"
    r"what (?:is|are) (?:a |an )?(?:desktop|screen|window|button|chart|table)s?\b)", re.I)
_VIEW = re.compile(
    r"屏幕|桌面上|(?:当前|我的|看|在|整个)桌面|窗口|画面|界面|页面|选中|选区|选段|鼠标|光标|按钮|"
    r"这[张幅页行列边项里图块处]|(?:读取|识别|看|描述)图片上|这个(?:是|怎么|哪里|报错|错误|弹窗|应用|软件|网页|控件|文件|界面|图标|菜单|表|框|图)|"
    r"这是什么|这里|那里|左边|右边|左侧|右侧|报表|图里|图上|柱子|图表|表格|表里|哪里点|点哪|图标|工具栏|"
    r"(?:这周|本周|本季度|这季度|本月).{0,12}(?:上周|上季度|上月).{0,8}(?:差多少|相比|对比|比较)|"
    r"(?:查看|看看|读|总结|翻译|解释|对比|指出|标出|看).{0,6}(?:当前|这[个段些份篇]|那个)|"
    r"标注|标记|圈出|画[一出个]|便签|贴[一张]|指向|指给|划线|涂鸦|手绘|刚才.{0,6}变|"
    r"\b(?:screen|window|desktop|here|selected|selection|visible|highlight|draw|sketch|point to|toolbar|button|cursor|"
    r"annotate|mark|sticky note|on (?:the |my )?page|(?:this|these|the|current|visible) (?:charts?|tables?|rows?|"
    r"columns?|pages?|apps?|dialogs?|documents?|images?|icons?|fields?|menus?|errors?)|what(?: is|'s) this(?=[?.! ]*$)|"
    r"(?:read|describe|summarize|look at|explain) this(?=[?.! ]*$))\b|"
    r"ウィンドウ|デスクトップ|この(?:ページ|表|アプリ|図|項目|部分|エラー)|これは何|ここ|選択|表の|グラフ|ボタン|描いて|示して|囲んで|付箋", re.I)
_MARK = re.compile(
    r"指向|指出|指给|指一下|圈|框|箭头|标记|标注|标出|高亮|画(?!面)|写上|加上|涂鸦|手绘|贴|便签|笔记|划线|小聪明|看向|走到|"
    r"\b(?:show|point|mark|draw|sketch|label|highlight|underline|circle|annotate|note|pin|outline|walk|look at)\b|"
    r"示して|描いて|囲んで|付箋|マーク", re.I)
_DESCRIPTION = re.compile(
    r"(?:简述|概括|总结|描述|一句话|简要说明|读出|念出|是什么页面|"
    r"\b(?:summarize|describe|in one sentence|read out|briefly explain)\b|要約|説明して|一言で|読み上げ)", re.I)


# Only for a live session: in ordinary chat "算了" or "等等" are things people say, so brain.parser stays narrower.
_STOP_PHRASES = ("等等", "等一下", "等下", "先等等", "先别动", "别动", "先停", "算了", "不用了", "别弄了", "别做了", "不要了", "够了",
                 "先这样", "wait", "hold on", "hang on", "stop it", "never mind", "nevermind", "cancel that", "that's enough",
                 "leave it", "待って", "ちょっと待って", "止めて", "もういい")
_STOP_FILLER = r"(?:[\s。！!？?，,、.…~～]|啊|吧|了|呀|ね|よ)*"
_STOP = re.compile(
    r"(?:[^\s。！!？?，,、.]{1,4}[，,、]\s*)?" + _STOP_FILLER
    + "(?:(?:" + "|".join(map(re.escape, sorted(_STOP_PHRASES, key=len, reverse=True))) + ")" + _STOP_FILLER + ")+")


def stops(text):
    """The whole utterance asks her to stop: phrases only, repeated or joined, after at most a short vocative."""
    if parse_command(text, names=()) == {"action": "stop"}:
        return True
    return bool(_STOP.fullmatch(text.strip().lower().replace("’", "'")))


def no_view(text):
    words = outside(text)
    if _NO_VIEW.search(words):
        return True
    return bool(_SELF_CONTAINED.match(words) and not re.search(
        r"根据|这[张个页]|选中|帮我点|当前|屏幕上|\b(?:this|selected|my screen|on screen|visible|click|in the field)\b", words, re.I))


def needs_view(text, mode):
    if no_view(text):
        return False
    words = outside(text)
    if mode == "act" or (mode == "guide" and re.search(
            r"加粗|居中|下划线|斜体|格式工具|另存为|\b(?:bold|underline|italic|align|save as)\b|太字|中央揃え|下線", words, re.I)):
        return True
    if words != text.strip() and re.search(r"翻译|改写|润色|translate|rewrite|翻訳", words, re.I) and not re.search(
            r"屏幕|选中|选区|当前|画面|\b(?:selection|selected|on screen)\b", words, re.I):
        return False
    return bool(_VIEW.search(words))


def wants_marks(text):
    return bool(_MARK.search(outside(text)))


def description_only(text):
    return bool(_DESCRIPTION.search(outside(text)) and not wants_marks(text))
