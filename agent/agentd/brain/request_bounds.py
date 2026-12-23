"""The few phrases of a request that are read on this computer: what it quotes, what it asks to be spared or asked, and
whether it is about the screen."""
import re

# Literal text is data. Its verbs, question marks and takeover phrases grant no authority.
LITERAL = re.compile(r'''(?<!「)「[^」]*」|(?<!『)『[^』]*』|(?<!“)“[^”]*”|(?<!‘)‘[^’]*’|"(?:\\.|[^"\\])*"|(?<!\w)'[^'\n]*'(?!\w)|\x60[^\x60]*\x60''')


def outside(text):
    return LITERAL.sub(" … ", text or "").strip()


_NO_LIVE = re.compile(
    r"(?:不要|别|不用|不许|禁止|无需|不必|不走|不想|不使用|不需要)(?:再|调用|走|用|使用|开启|转交给|转到|切到|切换到|\s)*"
    r"(?:实时|付费|realtime|api)|"
    r"\b(?:do not|don['’]?t|never|without|avoid|no)\s+(?:(?:use|using|start|switch to|send to|the|a|paid)\s+)*"
    r"(?:real[ -]?time|live|api)\b|(?:リアルタイム|API)[^。！？\n]{0,10}(?:使わず|使わない|しないで)", re.I)


def forbids_live(text):
    return bool(_NO_LIVE.search(outside(text)))


_ASK_FIRST = re.compile(r"先(?:问|跟|和|让)(?:一?下|过|问)?我|问过我|问我一下再|(?:经|等)(?:过)?我(?:确认|同意)|我确认了再|(?<![点按击])确认后再|"
                        r"\bask me first\b|\bask (?:me )?before\b|\b(?:check|confirm) with me\b|\bafter i confirm\b|"
                        r"先に(?:聞い|確認)|確認してから", re.I)


def wants_confirmation(text):
    return bool(_ASK_FIRST.search(outside(text)))


_SCREEN = re.compile(
    r"这(?:个(?!月|星期|礼拜|周|季度|学期|时候|点|小时)|里|儿|边|是|段|页|张|条|行|封|句|些|种|份|篇|道|题|块|上面|东西|怎么)|那(?:个(?!时候)|里|边|些)|"
    r"按钮|按键|图标|菜单|窗口|屏幕|画面|页面|网页|网站|界面|选项|弹窗|对话框|输入框|标签|表格|文档|文件|邮件|代码|报错|错误|"
    r"怎么(?!样|了|还|这么|那么|不|会|回事|办公)|如何|哪里|在哪|哪儿|哪个|看(?:一?下|看|到|得|见|不)|看我|"
    r"(?:点|选|勾|滑|翻|拖|填)(?:一?下|击|中|开|到|哪)|翻译|总结|读一?下|念一?下|教我|教教|帮我(?:看|改|找|读|点|填|选|弄)|选中|"
    r"\bthis\b(?! (?:morning|afternoon|evening|week|weekend|month|year|summer|winter|time)\b)|\bthese\b(?! days\b)|\bhere\b|"
    r"\bthat (?:button|icon|menu|window|page|tab|link|box|field|word|line|one|option|setting|thing)\b|"
    r"\b(?:what(?:['’]s| is| does| did)|read|open|click|explain) that\b|"
    r"\b(?:screen|window|page|website|button|icon|menu|tab|dialog|popup|checkbox|field|link|error|document|spreadsheet|email|code)s?\b|"
    r"\bhow (?:do|can|could|should|would) (?:i|we|you)\b|\bhow to\b|\bwhere(?:['’]s| is| are| do| can)\b|\bwhich one\b|"
    r"\blook at\b|\btake a look\b|\bcan you see\b|\b(?:click|press|scroll|summari[sz]e|translate)\b|\bread (?:it|the)\b|\bshow me\b|\bhelp me\b|"
    r"この(?!前|間|頃|後|先|時間|調子)|これ(?!から|まで)|ここ(?!数|最近|の?ところ)|その(?:ボタン|画面|ページ|欄)|あの(?:ボタン|画面|ページ)|"
    r"画面|ボタン|アイコン|メニュー|ウィンドウ|ページ|サイト|ダイアログ|エラー|どうやって|どうすれば|どうやれば|どこ|やり方|使い方|方法|"
    r"見て|見える|読んで|訳して|翻訳|要約|クリック|手伝って", re.I)


def about_screen(text):
    """Whether the words point at what is on the screen; a miss costs a tool call, a false hit a read of the window."""
    return bool(_SCREEN.search(outside(text)))
