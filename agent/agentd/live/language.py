"""Request boundaries shared by the panel router and per-action checks."""
import re

# Literal text is data. Its verbs, question marks and takeover phrases grant no authority.
_LITERAL = re.compile(r'''「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"(?:\\.|[^"\\])*"|(?<!\w)'[^'\n]*'(?!\w)|\x60[^\x60]*\x60''')
_PENDING = re.compile(r"[\u300c\u300e\u201c\u2018\x22\x60]")
_NO_SEND = re.compile(r"(?:别|不要|先不|不)(?:要)?(?:点(?:击)?)?(?:发(?:送)?|提交|发布|付款|分享)|"
                      r"\b(?:do not|don['’]?t|without)\s+(?:send(?:ing)?|submit(?:ting)?|publish(?:ing)?)\b|"
                      r"送信しないで", re.I)
_NO_SAVE = re.compile(
    r"(?:别|不要|不必|不用|无需|不需要|不|禁止)(?:自动|立即|直接|再|点(?:击)?)?(?:保存|存盘)|"
    r"\b(?:do not|don['’]?t|never|without|avoid)\s+(?:auto[- ]?)?sav(?:e|ing)\b|"
    r"保存しないで|保存せず", re.I)
_GUIDE = re.compile(r"怎么|如何|在哪|哪里|哪儿|带我|教我|指导|指给我|步骤|"
                    r"\b(?:how (?:do|can|to|should|would)|show me|guide me|teach me|where)\b|教えて|どこ|やり方", re.I)
_QUESTION = re.compile(
    r"[?？]|什么|会怎样|会发生|是否|为何|为什么|是不是|能否|能不能|可不可以|有没有|好不好|有啥|哪[个里些种]|"
    r"多少钱|多少|几个|[吗呢么][。！! ]*$|的作用|后果|有风险|有什么|值得|意思|"
    r"(?:^|[,.!]\s*)when\b|\b(?:why|what|who|whether|which|explain|describe|can i|should i|does this|tell me|is it)\b|"
    r"ですか|ますか|でしょうか|とは|何が|どうなる", re.I)
_NO = re.compile(
    r"(?<![识分区辨级类特])别(?!名)|不要|不用|先不|不许|不必|禁止|暂不|取消操作|我自己|我来[吧做点操作]|停下|住手|仅仅|"
    r"只(?:用|需|说|讲|告诉|看|指|教|解释|展示|演示)|"
    r"\b(?:do not|don['’]?t|never|stop|cancel|just show|only explain|only tell|myself)\b|"
    r"しないで|やめて|自分で|しなくて|だけ", re.I)
_SAVE = re.compile(r"(?<!自动)保存(?!为|草稿|设置项|間隔)|(?<!auto)\bsave\b(?!\s+as\b)|存盘", re.I)
_CHANGED = re.compile(r"替换|改成|改为|填入|填写|写入|输入|插入|修改|编辑(?!器)|"
                      r"\b(?:type|fill|replace|edit|insert|write|modify)\b|入力|置換|書い", re.I)


def outside(text):
    return _LITERAL.sub(" … ", text or "").strip()


_NO_LIVE = re.compile(
    r"(?:不要|别|不用|不许|禁止|无需|不必|不走|不想|不使用|不需要)(?:再|调用|走|用|使用|开启|转交给|转到|切到|切换到|\s)*"
    r"(?:实时|付费|realtime|api)|"
    r"\b(?:do not|don['’]?t|never|without|avoid|no)\s+(?:(?:use|using|start|switch to|send to|the|a|paid)\s+)*"
    r"(?:real[ -]?time|live|api)\b|(?:リアルタイム|API)[^。！？\n]{0,10}(?:使わず|使わない|しないで)", re.I)


def forbids_live(text):
    return bool(_NO_LIVE.search(outside(text)))


def click_words(text):
    """Keep quoted button names only in button position. Never count verbs inside a literal to type."""
    def replace(match):
        left, right = text[:match.start()].rstrip(), text[match.end():].lstrip()
        if re.search(r"(?:点(?:击)?|按(?:下)?|click|press)(?:一下|[两二三四五六七八九十2-9][次下])?$", left, re.I) or \
                re.match(r"を(?:[2-9二三四五六七八九十]回)?(?:クリック|押し)", right):
            return match[0] if not re.search(r"[,，。；;]|\b(?:then|and)\b", match[0], re.I) else " … "
        return " … "
    return _LITERAL.sub(replace, text or "")


def wants_help(text):
    return bool(_GUIDE.search(outside(text)))


def read_only(text):
    s = outside(text)
    if not s or _PENDING.search(s) or _QUESTION.search(s) or _GUIDE.search(s):
        return True
    # A negative constraint on submission still permits preparing a draft.
    s = _NO_SAVE.sub("", _NO_SEND.sub("", s))
    s = re.sub(r"不要重复(?:点击)?|不要做其他操作|do not repeat|don't repeat", "", s, flags=re.I)
    return bool(not s.strip("，。,. !！") or _NO.search(s) or re.match(r"(?:请)?(?:帮我看|看一下|看看|解释|分析|告诉我|说说)", s))


def forbids_save(text):
    return bool(_NO_SAVE.search(outside(text)))


def needs_save(text):
    s = outside(text)
    return bool(_SAVE.search(s) and not forbids_save(text) and not read_only(text))


def needs_edit(text):
    return bool(_CHANGED.search(outside(text)))


def forbids_send(text):
    return bool(_NO_SEND.search(outside(text)))
