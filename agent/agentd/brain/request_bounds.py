"""The few phrases of a request that are read on this computer: what it quotes, what it asks to be spared, and whether it is
about the screen."""
import re

# Literal text is data. Its verbs, question marks and takeover phrases grant no authority. A closing quote is an
# apostrophe only between Latin letters: beside Chinese ones it ends the quote.
LITERAL = re.compile(r'''(?<!「)「[^」]*」|(?<!『)『[^』]*』|(?<!“)“[^”]*”|(?<!‘)‘(?:[^’]|(?<=[A-Za-zÀ-ɏ])’(?=[A-Za-zÀ-ɏ]))*’|'''
                     r'''"(?:\\.|[^"\\])*"|(?<![A-Za-zÀ-ɏ\d])'(?:[^'\n]|(?<=[A-Za-zÀ-ɏ])'(?=[A-Za-zÀ-ɏ]))*'(?![A-Za-zÀ-ɏ\d])|\x60[^\x60]*\x60''')


def outside(text):
    return LITERAL.sub(" … ", text or "").strip()


_NO_LIVE = re.compile(
    r"(?:不要|别|不用|不许|禁止|无需|不必|不走|不想|不使用|不需要)(?:再|调用|走|用|使用|开启|转交给|转到|切到|切换到|\s)*"
    r"(?:实时|付费|realtime|api)|"
    r"\b(?:do not|don['’]?t|never|without|avoid|no)\s+(?:(?:use|using|start|switch to|send to|the|a|an|any|paid)\s+)*"
    r"(?:real[ -]?time|live|api)\b|(?:リアルタイム|API)[^。！？\n]{0,10}(?:使わず|使わない|しないで)", re.I)


def forbids_live(text):
    return bool(_NO_LIVE.search(outside(text)))


_NO_SCREEN = re.compile(
    r"(?<!要)(?:不要|别|不许|不准|不用|无需|不必|不想|不需要|禁止|不)(?:再|去|让你|自动|直接|\s)*"
    r"(?:看|查看|读|用|使用|访问|截)[^，。！？,;.!?\n]*(?:屏|窗口|画面|桌面|界面|页面)|"
    r"\bno (?:screen|window) reading\b|\b(?:do not|don['’]?t|never|without|avoid|no)\s+(?:(?:want you|need) to )?"
    r"(?:look(?:ing)? at|read(?:ing)?|view(?:ing)?|check(?:ing)?|us(?:e|ing)|access(?:ing)?|captur(?:e|ing))\b"
    r"[^,;.!?\n]*\b(?:screen|window|desktop|display|page)s?\b|"
    r"(?:画面|ウィンドウ|スクリーン|ページ)[^、。！？,;.!?\n]*(?:見ない|見ず|読まない|読まず|読み取らない|使わない|使わず)", re.I)

_SCREEN = re.compile(
    r"这(?:个(?!月|星期|礼拜|周|季度|学期|时候|点|小时)|是|段|页|张|条|行|封|句|些|份|篇|道|题|块|上面|东西|(?:里|儿)怎么弄)|"
    r"按钮|按键|图标|菜单|窗口|屏幕|画面|页面|网页|网站|界面|选项|弹窗|对话框|输入框|标签|表格|文档|文件|邮件|代码|报错|错误|"
    r"看(?:一?下|看|到|得|见)|看我|翻译|总结|读一?下|念一?下|导出|点击|点开|点哪|选中|勾选|拖动|"
    r"\bthis\b(?! (?:morning|afternoon|evening|week|weekend|month|year|summer|winter|time)\b)|\bthese\b(?! days\b)|"
    r"\bthat (?:line|one|word|thing|box|option|setting)\b|\b(?:what(?:['’]s| is| does| did)|read|open|explain) that\b|"
    r"\b(?:screen|window|page|website|button|icon|menu|tab|dialog|popup|checkbox|field|link|error|document|spreadsheet|email|code)s?\b|"
    r"\b(?:click|press|scroll|export|summari[sz]e|translate)\b|\blook at\b|\btake a look\b|\bcan you see\b|\bread (?:it|the)\b|"
    r"この(?!前|間|頃|後|先|時間|調子)|これ(?!から|まで)|"
    r"画面|ボタン|アイコン|メニュー|ウィンドウ|ページ|サイト|ダイアログ|エラー|クリック|エクスポート|保存(?:する|して)|"
    r"見て|見える|読んで|訳して|翻訳|要約", re.I)


def about_screen(text):
    """Whether the words point at what is on the screen; a miss costs a tool call, a false hit a read of the window."""
    words = outside(text)
    return not _NO_SCREEN.search(words) and bool(_SCREEN.search(words))
