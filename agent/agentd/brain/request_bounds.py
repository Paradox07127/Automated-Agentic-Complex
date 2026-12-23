"""Request boundaries shared by the panel router and per-action checks."""
import re

NAVIGATION = {"next": 1, "nextpage": 1, "下一页": 1, "下一步": 1, "次へ": 1, "次のページ": 1,
        "back": -1, "previous": -1, "previouspage": -1, "上一步": -1, "上一页": -1, "戻る": -1, "前へ": -1}

# Literal text is data. Its verbs, question marks and takeover phrases grant no authority.
_LITERAL = re.compile(r'''(?<!「)「[^」]*」|(?<!『)『[^』]*』|(?<!“)“[^”]*”|(?<!‘)‘[^’]*’|"(?:\\.|[^"\\])*"|(?<!\w)'[^'\n]*'(?!\w)|\x60[^\x60]*\x60''')
_PENDING = re.compile(r"[\u300c\u300e\u201c\u2018\x22\x60]")
# A restriction on a pair of effects must block each individually, without suppressing a
# separate positive navigation instruction. Do not extend this to arbitrary negated verbs.
_NO_BOTH = re.compile(
    r"(?:别|不要|先不|禁止|不许|不得|不)(?:发送|提交|保存|存盘)(?:或|和|、|以及)(?:发送|提交|保存|存盘)(?!\s*(?:或|和|、|以及|及|并))|"
    r"\b(?:do not|don['’]?t|never|without)\s+(?:send(?:ing)?|submit(?:ting)?|sav(?:e|ing))\s+"
    r"(?:and|or|nor)\s+(?:send(?:ing)?|submit(?:ting)?|sav(?:e|ing))\b(?!\s+(?:and|or|nor)\b)|"
    r"(?:送信|保存)(?:も|や)(?:送信|保存)(?:も)?(?:しないで|せず)", re.I)
# A negation covers a whole list of effects: "don't send, submit or save", "不要发送、提交或保存", "送信も保存もしないで".
# An English list needs its final or/nor/and; a bare comma ("don't send, save it") ends the negation.
_EFFECT = r"(?:send(?:ing)?|submit(?:ting)?|publish(?:ing)?|(?:auto[- ]?)?sav(?:e|ing))"
_LAST = r"(?:\s*,\s*|\s+)(?:or|nor|and)\s+"
# A list ending in or/nor is a list whatever its other words ("don't send, save, or share"); after "and" a word outside
# the effects may start an instruction ("don't send, save and close").
_OR = r"(?:\s*,\s*|\s+)(?:or|nor)\s+"
_WORD = r"[a-z]+"
_JOIN_WORD = re.compile(r"or|nor|and|do|not|don['’]?t|never|without|avoid", re.I)
_ALSO_WORD = re.compile(r"shar(?:e|es|ed|ing)", re.I)
_EFFECT_ZH = r"(?:发送|发布|提交|保存|存盘)"
_AND_ZH = r"(?:、|或者|或|和|以及|及)"
_EFFECT_JA = r"(?:送信|提出|保存)"
_AND_JA = r"(?:も|や|、|と)"


def _negated(target, target_zh, target_ja):
    """The English, Chinese and Japanese lists of negated effects that contain the target."""
    english = (rf"(?:{_WORD}\s*,\s*)*{_WORD}{_OR}{target}|(?:{_WORD}\s*,\s*)*{target}(?:\s*,\s*{_WORD})*{_OR}{_WORD}|"
               rf"(?:{_EFFECT}\s*,\s*)*{_EFFECT}{_LAST}{target}|"
               rf"(?:{_EFFECT}\s*,\s*)*{target}(?:\s*,\s*{_EFFECT})*{_LAST}{_EFFECT}|{target}")
    chinese = rf"(?:{_EFFECT_ZH}{_AND_ZH})*{target_zh}(?:{_AND_ZH}{_EFFECT_ZH})*"
    japanese = rf"(?:{_EFFECT_JA}{_AND_JA})*{target_ja}(?:{_AND_JA}{_EFFECT_JA})*(?:も|は)?"
    return english, chinese, japanese


_SEND_EN, _SEND_ZH, _SEND_JA = _negated(r"(?:send(?:ing)?|submit(?:ting)?|publish(?:ing)?)", "(?:发送|发布|提交)", "送信")
_SAVE_EN, _SAVE_ZH, _SAVE_JA = _negated(r"(?:auto[- ]?)?sav(?:e|ing)", "(?:保存|存盘)", "保存")
_NO_SEND = re.compile(r"(?:别|不要|先不|禁止|不许|不得|不)(?:要)?(?:点(?:击)?)?(?:" + _SEND_ZH + r"|发|提交|发布|付款|分享)|"
                      r"\b(?:do not|don['’]?t|without)\s+(?:" + _SEND_EN + r")\b|" + _SEND_JA + "しないで", re.I)
_NO_SAVE = re.compile(
    r"(?:别|不要|不必|不用|无需|不需要|不|禁止)(?:自动|立即|直接|再|点(?:击)?)?" + _SAVE_ZH + "|"
    r"\b(?:do not|don['’]?t|never|without|avoid)\s+(?:" + _SAVE_EN + r")\b|" + _SAVE_JA + "(?:しないで|せず)", re.I)
_GUIDE = re.compile(r"怎么|如何|在哪|哪里|哪儿|带我|教我|指导|指给我|步骤|"
                    r"\b(?:how (?:do|can|to|should|would)|show me|guide me|teach me|where)\b|教えて|どこ|やり方", re.I)
_QUESTION = re.compile(
    r"[?？]|什么|会怎样|会发生|是否|为何|为什么|是不是|能否|能不能|可不可以|有没有|好不好|有啥|哪[个里些种]|"
    r"多少钱|多少|几个|[吗呢么][。！! ]*$|的作用|后果|有风险|有什么|值得|意思|"
    r"(?:^|[,.!]\s*)when\b|\b(?:why|what|who|whether|which|explain|describe|can i|should i|does this|tell me|is it)\b|"
    r"ですか|ますか|でしょうか|とは|何が|どうなる", re.I)
_NO = re.compile(
    r"(?<![识分区辨级类特])别(?!名)|不要|不用(?:你|帮我|替我)*(?:点|按|操作|动手|做|弄|管)|不用了|先不|不许|不必|禁止|暂不|"
    r"取消操作|我自己|我来[吧做点操作]|停下|住手|仅仅|"
    r"只(?:用|说|讲|告诉|看|指|教|解释|展示|演示)|"
    r"\b(?:do not|don['’]?t|never|just show|only explain|only tell|myself)\b|"
    # A Stop or Cancel button to click is not a prohibition; Cancel or Stop with an object (Cancel Subscription) still is.
    r"(?<!click )(?<!press )(?<!click the )(?<!press the )\b(?:stop|cancel)\b(?!\s+button)|"
    r"\b(?:stop|cancel)\s+(?!(?:button|in|on|at|inside|within|then|and|now|please|again|here|there)\b)\w|"
    r"しないで|やめて|自分で|しなくて|だけ", re.I)
_SAVE = re.compile(r"(?<!自动)保存(?!为|草稿|设置项|間隔)|(?<!auto)\bsave\b(?!\s+as\b)|存盘", re.I)
_CHANGED = re.compile(r"替换|改成|改为|填入|填写|写入|输入|插入|修改|编辑(?!器)|更新|変更|"
                      r"\b(?:type|fill|replace|edit|insert|write|modify|change|update|enter|set)\b|入力|置換|書い", re.I)
# A save word that is the text to type, not a request to save it.
_DICTATED = re.compile(r"(?:\b(?:type|write|enter)\s+(?:the\s+)?(?:(?:word|text)\s+)?|输入|写)\s*(?:\bsave\b|保存|存盘)",
                       re.I)


def outside(text):
    return _LITERAL.sub(" … ", text or "").strip()


_NO_LIVE = re.compile(
    r"(?:不要|别|不用|不许|禁止|无需|不必|不走|不想|不使用|不需要)(?:再|调用|走|用|使用|开启|转交给|转到|切到|切换到|\s)*"
    r"(?:实时|付费|realtime|api)|"
    r"\b(?:do not|don['’]?t|never|without|avoid|no)\s+(?:(?:use|using|start|switch to|send to|the|a|paid)\s+)*"
    r"(?:real[ -]?time|live|api)\b|(?:リアルタイム|API)[^。！？\n]{0,10}(?:使わず|使わない|しないで)", re.I)


def forbids_live(text):
    return bool(_NO_LIVE.search(outside(text)))


_PRESS_BEFORE = re.compile(r"(?:点(?:击)?|按(?:下)?|click|press)(?:一下|[两二三四五六七八九十2-9][次下])?$", re.I)
_PRESS_AFTER = re.compile(r"を(?:[2-9二三四五六七八九十]回)?(?:クリック|押し)")


def click_words(text):
    """Keep quoted button names only in button position. Never count verbs inside a literal to type."""
    text = text or ""

    def replace(match):
        # The verb is looked for next to the quote only, so that many quotes are read in one pass.
        left, right = match.start(), match.end()
        while left and text[left - 1].isspace():
            left -= 1
        while right < len(text) and text[right].isspace():
            right += 1
        if _PRESS_BEFORE.search(text, max(0, left - 7), left) or _PRESS_AFTER.match(text, right):
            return match[0]
        return " … "
    return _NO_BOTH.sub("", _LITERAL.sub(replace, text))


_RIGHT = (r"(?:右(?:边|侧|側)?(?:的|の)?(?:窗口|窗|ウィンドウ)?(?:的|の)?(?:名为)?|"
          r"\bright(?:[- ]hand)?\b(?:\s+(?:window|pane))?(?:\s+the)?)\s*")
_DRAFT = r"(?:草稿|下書き|\bdraft\b)"
_DRAFT_NAME = r"[\w .·-]{0,32}?" + _DRAFT


def draft_name(text):
    """Only a field label can come from quotes. Source, direction, verb and no-submit stay outside."""
    def label(match):
        value = match[0][1:-1].strip()
        if re.search(_RIGHT + r"$", text[:match.start()], re.I) and re.fullmatch(_DRAFT_NAME, value, re.I):
            return value
        return " … "
    words = _LITERAL.sub(label, text or "")
    names = re.findall(_RIGHT + "(" + _DRAFT_NAME + r")(?=$|[\s,，.。！!、]|里|中|内|に|へ|を|不|别)", words, re.I)
    names += re.findall(r"\b(?:to|into|in)\s+(?:the\s+)?(" + _DRAFT_NAME +
                        r")\s+(?:on|in)\s+(?:the\s+)?right\b", words, re.I)
    return names[0].strip() if len(names) == 1 else None


def wants_help(text):
    return bool(_GUIDE.search(outside(text)))


def _joined(s, m, other, other_effect):
    """Whether the negated list m of s also holds something it is not only a limit on: a word joined after it, an
    English word outside the effects (edit, automatically) or a first word that is not one (as before lists), a word
    joined before a Japanese list (編集や送信, 自動保存, 上書き、送信も), or an effect the other prohibition misses."""
    if re.match(r"\s*(?:或|和|、|以及|或者|及|并|and\b|or\b|nor\b)", s[m.end():], re.I):
        return True
    words = [w for w in re.findall(r"[a-z]+(?:[-'’][a-z]+)*", re.sub(r"\bauto\s+(?=sav)", "auto", m[0], flags=re.I), re.I)
             if not _JOIN_WORD.fullmatch(w)]
    if words and (not re.fullmatch(_EFFECT, words[0], re.I) or
                  not all(re.fullmatch(_EFFECT, w, re.I) or _ALSO_WORD.fullmatch(w) for w in words)):
        return True
    if re.match(_EFFECT_JA, m[0]):
        before = re.sub(r"(?:まだ|絶対に|決して|もう|一切|今は)+\s*$", "", s[:m.start()])
        # A bare て-form ends its clause too (入力して送信しないで), unless the clause lists a word (編集とPDFにして保存);
        # the と quoting what is typed (Bobと入力して) lists nothing.
        # A negation the prohibitions do not read (閉じないで, 消さずに) keeps the clause joined.
        bare = re.search(r"(?:て|んで|ください)\s*$", before) and not re.search(r"ない|ず|ません|禁止|だめ|ダメ|やめ", before) and \
            not re.search(r"[やも]|と(?!\s*(?:入力|書|記入))", re.split(r"[、,，。！!？?]", before)[-1])
        if before.strip() and not bare and not re.search(r"(?:(?:て|で|ください)\s*[、,，]|[。！!？?])\s*$", before):
            return True
    return bool(re.search(other_effect, m[0], re.I) and not other.search(m[0]))


def _unlimited(s):
    """s without its limits on sending and saving; None when such a limit is joined to another effect."""
    # A negative constraint on submission still permits preparing a draft.
    s = _NO_BOTH.sub("", s)
    for prohibition, other, other_effect in ((_NO_SEND, _NO_SAVE, r"保存|存盘|sav"),
                                             (_NO_SAVE, _NO_SEND, r"发送|发布|提交|送信|提出|send|submit|publish")):
        if any(_joined(s, m, other, other_effect) for m in prohibition.finditer(s)):
            return None
        s = prohibition.sub("", s)
    return re.sub(r"不要重复(?:点击)?|不要做其他操作|do not repeat|don't repeat", "", s, flags=re.I)


def read_only(text):
    s = outside(text)
    if not s or _PENDING.search(s) or _QUESTION.search(s) or _GUIDE.search(s):
        return True
    s = _unlimited(_THEN_STOP.sub("", s))
    if s is None:
        return True
    return bool(not s.strip("，。,. !！") or _NO.search(s) or re.match(r"(?:请)?(?:帮我看|看一下|看看|解释|分析|告诉我|说说)", s))


# Where to end the task, not a prohibition: "keep clicking Next until …, then stop".
_THEN_STOP = re.compile(r"[\s,，、;；]*(?:(?:然后|之后|再)就?|就)\s*停(?:下来?|止|住)?[\s。.!！]*$|"
                        r"[\s,，;]*(?:and\s+)?then\s+stop(?:\s+there)?[\s.!]*$|"
                        r"[\s、，,]*(?:そこ)?で止めて(?:ください)?[\s。！!]*$", re.I)


def forbids_action(text):
    """The user forbids her to act: an explicit negation outside quotes, other than a limit on sending or saving."""
    s = _unlimited(_THEN_STOP.sub("", outside(text)))
    return s is None or bool(_NO.search(s))


def _no_both(text, effect):
    return any(re.search(effect, m[0], re.I) for m in _NO_BOTH.finditer(outside(text)))


def forbids_save(text):
    return bool(_NO_SAVE.search(outside(text)) or _no_both(text, r"保存|存盘|sav"))


def needs_save(text):
    s = _DICTATED.sub(" ", outside(text))
    return bool(_SAVE.search(s) and not forbids_save(text) and not read_only(text))


def needs_edit(text):
    return bool(_CHANGED.search(outside(text)))


def forbids_send(text):
    return bool(_NO_SEND.search(outside(text)) or _no_both(text, r"发送|提交|送信|send|submit"))
