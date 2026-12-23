"""User-requested button steps. Transport retries never count towards a requested repetition."""
import re
import unicodedata

from live.desktop import (Refused, canonical, controls, explicit_result, named, named_field, quoted_values,
                          same_page_after_press, same_review, shows, window_title)
from brain.request_bounds import _LITERAL, NAVIGATION, click_words

_PAGE = re.compile(r"(?:\b(?:step|page)|步骤|ステップ|第(?=\s*\d{1,5}\s*[步页頁]))\s*"
                   r"(\d{1,5})(?!\d)(?:\s*(?:/|of)\s*(\d{1,5}))?", re.I)
# Only count repetitions attached to a button instruction. Do not infer a grant from a number in a title.
_COUNT = (r"(?:(?:[一二两三四五六七八九]?十[一二三四五六七八九]?|[二两三四五六七八九]|[2-9]|[1-9]\d)\s*[下次回]|一次|一回|"
          r"\b(?:once|twice|three times|(?:[2-9]|[1-9]\d) times)\b)")
_CLAUSE = re.compile(r"[，。；,;!\n]|(?<!\d)\.(?:\s+|$)|然后|接着|再(?=点|按)|\b(?:and then|then|and)\s+(?=click|press)|"
                     r"\b(?:and(?: then)?|then)\s+(?=stop\b)|(?:并|就|再)(?=停)|"
                     r"(?:(?<=クリック)|(?<=クリックして)|(?<=押して)|(?<=続けて))、", re.I)
_CLICK = re.compile(r"(?:点(?!击?到)(?:击)?|按(?!顺序|钮|照)(?:下(?!一[步页頁]|一个|载))?|"
                    r"(?<![\w-])(?:click|press|(?:(?<=^keep )|(?<=^please keep ))(?:click|press)ing)\s+(?:on\s+)?(?:the\s+)?)(?:一下)?\s*"
                    rf"(?P<before>{_COUNT})?\s*(?P<label>\s|.+?(?<!\s))\s*(?P<after>{_COUNT})?$", re.I)
_PRESS = re.compile(r"点|按(?!顺序|钮|照)|(?<![\w-])(?:click|press)|クリック|押し", re.I)
_JA = re.compile(rf"^(.+?)を\s*+({_COUNT})?\s*+(?:クリック|押し)(?:して|してください|て|てください|し続けて(?:ください)?)?$")
_DIGITS = dict(zip("一二两三四五六七八九", [1, 2, 2, 3, 4, 5, 6, 7, 8, 9]))


def _count(words):
    """How many presses a count says: 3 次, 十一次, 11 times, twice."""
    number = re.match(r"\d+|[一二两三四五六七八九十]+", words)
    if not number:
        return {"once": 1, "twice": 2}.get(words.casefold(), 3)
    if number[0].isdigit():
        return int(number[0])
    tens, ten, ones = number[0].partition("十")
    return (_DIGITS.get(tens, 1) * 10 if ten else 0) + _DIGITS.get(ones if ten else tens, 0)
# "Until X" leaves the number of presses to the view: the counted steps never end such a request.
_UNTIL = re.compile(r"直到|一直|为止|まで|\buntil\b", re.I)
# The words between an until and its sign stop at the next until, so that a long request is read in linear time.
_GAP = r"(?:(?!直到|一直|\buntil\b)[^，,。；;\n])"
# The text an "until" waits for, when the words name one: 直到显示 X, until it says X, 一直点 X 到显示 Y (never a place:
# 到显示器, 到出现的位置).
_UNTIL_TEXT = re.compile(
    rf"(?:一直(?:点(?!击?到)击?|按(?!顺序|钮|照)){_GAP}{{1,80}}?到(?:显示(?![器屏])|出现(?!的)|看到(?!的)|变成)|"
    rf"(?:直到|一直(?:点击?|按)?到|\buntil\b){_GAP}{{0,80}}?"
    r"(?:显示|出现|看到|变成|\b(?:says?|shows?(?! up)|reads?|displays?|see)\b))\s{0,8}"
    r"[「『“‘\"']?(?P<text>[^「」『』“”‘’\"'，,。；;\n]{1,80}?)[」』”’\"']?[.!！?？]{0,8}\s{0,8}(?:$|[，,。；;\n]|为止|然后|\bthen\b)",
    re.I)
# click Next until Finished appears; never a wait without a press, a pronoun, a thing in general, or a negated text.
_UNTIL_APPEARS = re.compile(
    r"(?<![\w-])(?:click|press)(?:ing)?\b(?:(?!(?<![\w-])(?:click|press))[^，,。；;\n]){1,80}?\buntil\s{1,8}"
    r"(?!(?:it|its|this|that|they|these|those|there|the|a|an|some\w*|any\w*|no|none|nothing|every\w*)\b)"
    r"[「『“‘\"']?(?P<text>(?:(?!\bnot?\b|n['’]t\b|\bnever\b)[^「」『』“”‘’\"'，,。；;\n]){1,80}?)[」』”’\"']?\s{1,8}"
    r"(?:appears?|shows\s{1,8}up|is\s{1,8}(?:shown|displayed))[.!！?？]{0,8}\s{0,8}(?:$|[，,。；;\n]|\bthen\b)", re.I)
# 完了と表示されるまで; with the button before it (次へを完了と表示されるまでクリック), the text after its を.
_SHOWN_UNTIL = r"(?:と|が)(?:表示|出)(?:され)?るまで"
_PRESS_SHOWN = re.compile(rf"(?P<button>[^「」『』“”\"'，,。、；;\nを]{{1,80}}を)[^を]{{0,80}}?{_SHOWN_UNTIL}(?=\s{{0,8}}(?:クリック|押し))")
_UNTIL_SHOWN = re.compile(rf"(?:[^「」『』“”\"'，,。、；;\nを]{{1,80}}を(?=[^を]{{0,80}}?{_SHOWN_UNTIL}\s{{0,8}}(?:クリック|押し)))?"
                          rf"[「『“\"']?(?P<text>[^「」『』“”\"'，,。、；;\n]{{1,80}}?)[」』”\"']?{_SHOWN_UNTIL}")
# An until text that is only a pronoun or a thing in general names nothing to wait for.
_VAGUE = {"it", "this", "that", "these", "those", "they", "them", "he", "she", "you", "we", "one", "ones", "all", "both",
          "any", "anything", "everything", "something", "none", "nothing", "someone", "anyone", "它", "它们", "他", "她",
          "这个", "那个", "这些", "那些", "什么", "东西", "某个", "それ", "これ", "あれ", "何か", "もの"}
_QUOTES = re.compile(r"[「」『』“”‘’\"'\x60]")
# A quote mark; an apostrophe between letters (don't, user’s) is none.
_MARK = re.compile(r"[「」『』“”\"\x60]|(?<!\w)['‘’]|['‘’](?!\w)")


def _stray(words):
    """The first quote mark in words that pairs with none."""
    return _MARK.search(_LITERAL.sub(lambda m: "\x00" * len(m[0]), words))


def _masked(words):
    """words with what each paired quote holds blanked, so that only its place and length remain. A quote holding
    another quote mark is not a pair: it stays as written."""
    return _LITERAL.sub(lambda m: m[0] if _QUOTES.search(m[0], 1, len(m[0]) - 1)
                        else m[0][0] + "\x00" * (len(m[0]) - 2) + m[0][-1], words)


def _split(words):
    """words cut into clauses, never inside a quoted name."""
    quoted = [m.span() for m in _LITERAL.finditer(words)]
    phrases, start = [], 0
    for cut in _CLAUSE.finditer(words):
        if not any(a < cut.start() < b for a, b in quoted):
            phrases.append(words[start:cut.start()])
            start = cut.end()
    return phrases + [words[start:]]


def _clauses(text):
    """click_words(text) cut into clauses, never inside a quoted button name."""
    return _split(click_words(text))


# An until's start; 看到 and 等到 are its verbs (直到看到显示完成).
_TWO = re.compile(r"直到|\buntil\b|(?<![看等])到(?=显示|出现|看到|变成|[^到]{1,80}?出现为止)", re.I)


def _before_until(phrase):
    """The phrase without its "until" words (click Next until X, X と表示されるまで), never cut inside a quoted name."""
    masked = _LITERAL.sub(lambda m: " " * len(m[0]), phrase)
    if shown := _PRESS_SHOWN.match(masked):
        return phrase[:shown.end("button")] + phrase[shown.end():]
    head = re.search(r"(?:直到|\buntil\b|到(?=显示|出现|看到|变成|[^到]{1,80}?出现为止)).*", masked, re.I)
    tail = re.match(r".*まで", masked[:head.start()] if head else masked)
    return phrase[tail.end() if tail else 0:head.start() if head else len(phrase)]


def _until(goal):
    """The text an "until" waits for, read within its own clause; a quote may hold that text, never the until words."""
    for clause in _split(goal):
        for pattern in (_UNTIL_TEXT, _UNTIL_APPEARS, _UNTIL_SHOWN):
            if match := pattern.search(_masked(clause)):
                return clause[match.start("text"):match.end("text")].strip()
    return None


def _spaced(name):
    return " ".join(unicodedata.normalize("NFKC", name).casefold().split())


def _part(name, label, view):
    """label (both _spaced) is the first or last words of the name, never a cut Latin word nor one character, and the
    other words name nothing else on the screen: 保存 of 保存按钮, Save of save button; not It of Wait, 到 of 等到, nor
    下载 of 下载到成功 while 成功 shows."""
    def letter(c):
        return c.isascii() and c.isalnum()
    if len(label) < 2 or name == label:
        return False
    if name.startswith(label) and not (letter(label[-1]) and letter(name[len(label)])):
        rest = name[len(label):]
    elif name.endswith(label) and not (letter(label[0]) and letter(name[-len(label) - 1])):
        rest = name[:-len(label)]
    else:
        return False
    return not any(len(other) > 1 and other != label and other in rest
                   for c in controls(view) for other in (_spaced(c.label), _spaced(c.value)))


def _read(text):
    """Each requested press, and whether an "until" in its clause (or in a clause of its own right after) repeats it;
    each press's name as written, by its key; and whether a part of the request that may name a press was not read."""
    steps, names, previous, follows = [], {}, None, False
    words = click_words(text)
    # A quote mark that pairs with none leaves its clause and every later one unread: they name no press.
    stray = _stray(words)
    unread = stray is not None
    for phrase in _split(words) if stray is None else _split(words[:stray.start()])[:-1]:
        # Two untils in one clause (一直点Wait until ready直到出现Wait) leave its press unread.
        if len(_TWO.findall(_LITERAL.sub(" ", phrase))) > 1:
            unread = True
            continue
        repeats = bool(_UNTIL.search(_masked(phrase)))
        phrase = _before_until(phrase).strip(" 。！")
        pressed, follows = follows, False
        match = _CLICK.search(phrase)
        if match:
            target, count = match["label"], match["before"] or match["after"]
        elif match := _JA.fullmatch(phrase):
            target, count = match.groups()
        else:
            if repeats and pressed and not phrase:
                steps[-1] = (steps[-1][0], True)
            continue
        # A quote that starts the name holds all of it: 「保存」按钮, "Save" button.
        # Only a word for the control itself may follow it (「保存」按钮); other words after it (「删除」旁边的按钮, 'Delete'
        # later) make the quote part of a longer name.
        quoted = _LITERAL.match(target.strip())
        if quoted and not re.fullmatch(r"\s*(?:按钮|按键|键|图标|button|icon|ボタン)?", target.strip()[quoted.end():], re.I):
            quoted = None
        name = quoted[0][1:-1] if quoted else target.strip(' 「」“”"『』‘’\'\x60')
        key = canonical(name)
        if key in ("一次", "一下", "again") and previous:
            key = previous
        # A count left in the label was not read as one: the phrase names no button.
        elif not key or "…" in target or re.search(rf"(?:{_COUNT}|(?<!\d)\d+\s*(?:times|[次回]))$", target.strip(), re.I):
            unread = True
            continue
        names.setdefault(key, _spaced(name))
        previous, follows = key, True
        steps += [(key, repeats)] * (_count(count) if count else 1)
    # Press words with no press read from them.
    unread = unread or not steps and bool(_PRESS.search(_masked(words)))
    return steps, names, unread


def _marked(text):
    return _read(text)[0]


def _steps(text):
    return (key for key, _ in _marked(text))


_POINT_FIRST = re.compile(
    r"(?:先|操作前|点击前|翻页前)\s*(?:请|帮我|先|用指针|用鼠标){0,8}(?:指向|指出|指一下)|"
    r"\b(?:first|before (?:clicking|pressing|moving on))[, ]+(?:please )?point\b|"
    r"(?:先に|まず|押す前に).{0,60}指し示", re.I)


def pointing_route(goal):
    """Limit a point-then-navigate request to its explicit navigation names in user order."""
    words = click_words(goal or "")
    if not _POINT_FIRST.search(words):
        return ()
    marked = _marked(goal)
    # An "until" asks for as many presses as the page needs, which no fixed route holds.
    if any(repeats for _, repeats in marked):
        return ()
    steps = tuple(key for key, _ in marked)
    return steps if steps and all(label in NAVIGATION for label in steps) else ()


def form_route(goal):
    """A finite form needs one quoted value, only named presses and a user-specified end state.
    Never truncate open-ended instructions, mixed edits, or a point before a press."""
    if not goal or not explicit_result(goal):
        return ()
    values = quoted_values(goal)
    # An escaped quote cuts the value short: never fill a part of it.
    if len(values) != 1 or "\\" in values[0] or values[0] not in (m[0][1:-1] for m in _LITERAL.finditer(goal)):
        return ()
    clauses = [phrase.strip() for phrase in _clauses(goal) if phrase.strip()]
    if len(clauses) < 3 or not re.fullmatch(
            r"(?:(?:请|帮我|请帮我)?(?:在|向|往)[^…]{1,80}(?:输入|填入|填写|写入)|"
            r"(?:please )?fill\b[^…]{1,80}\bwith|[^…]{1,80}に入力)\s*…", clauses[0], re.I):
        return ()
    if not re.fullmatch(r"(?:(?:最后|直到|确认)?(?:显示|看到|出现)|(?:check (?:the )?(?:page )?)?shows?|表示)\s*…", clauses[-1], re.I):
        return ()
    if not all(_CLICK.fullmatch(s) or _JA.fullmatch(s) for s in clauses[1:-1]):
        return ()
    try:
        field = named_field(goal)
    except Refused:
        return ()
    marked = _marked(goal)
    names = tuple(key for key, _ in marked)
    if not field or len(names) < len(clauses) - 2 or any(repeats for _, repeats in marked):
        return ()
    return (("fill", values[0]), *(("click", name) for name in names))


def _page(view):
    """An ordinal in an explicit page/step marker. A changed clock or generic tree diff is not progress."""
    if view.get("truncated"):
        return None
    markers = set()
    for c in controls(view):
        if c.role in ("AXWindow", "AXHeading", "AXStaticText"):
            for match in _PAGE.finditer(c.value or c.label):
                markers.add((int(match[1]), match[2]))
    return next(iter(markers)) if len(markers) == 1 else None


def _heading(view):
    headings = [c.value or c.label for c in controls(view) if c.role == "AXHeading"]
    return headings[0] if len(headings) == 1 else ""


def page_advanced(before, after, label):
    """A Next/Back step requires an independent indication that the wizard actually advanced."""
    direction = NAVIGATION.get(canonical(label))
    if not direction or before.get("truncated") or after.get("truncated"):
        return False
    prior, current = _page(before), _page(after)
    if prior or current:
        return bool(prior and current and current[1] == prior[1] and current[0] - prior[0] == direction and
                    (current[1] is None or current[0] <= int(current[1])))
    old, new = _heading(before), _heading(after)
    return bool(old and new and old != new and window_title(before) and window_title(before) == window_title(after))


def page_changed(before, after):
    """Any press moved the same titled window on: its step marker or its one heading changed, in either direction."""
    if before.get("truncated") or after.get("truncated") or not window_title(before) or \
            window_title(before) != window_title(after):
        return False
    prior, current = _page(before), _page(after)
    if prior or current:
        return bool(prior and current and prior != current)
    old, new = _heading(before), _heading(after)
    return bool(old and new and old != new)


def _repeatable(action, verified, prior):
    """Never repeat an opaque pixel action, an irreversible action, or an uncertain dispatch."""
    return bool(verified and not (action.review or action.toggle or action.switch is not None)
                and action.params["action"] == "press" and prior and prior.get("verified"))


class ClickSteps:
    """No model-supplied counter. Only a new command for an explicit, verified step may repeat a press."""

    def __init__(self, goal):
        marked, self.names, self.unread = _read(goal)
        self.requested = tuple(key for key, _ in marked)
        # The one press an "until" repeats, by its place in requested; None unless exactly one press is marked.
        repeated = [i for i, (_, repeats) in enumerate(marked) if repeats]
        self.repeated = repeated[0] if len(repeated) == 1 else None
        self.point_first = pointing_route(goal)
        self.form = form_route(goal)
        self.open_ended = any(_UNTIL.search(_masked(phrase)) for phrase in _clauses(goal or ""))
        self.until = _until(goal or "")  # the text that ends an "until", None when not named
        self.completed = 0
        self.previous = {}
        self.matched = False
        self.part = None  # (step, label) of a step pressed by a part of its name

    def missing(self):
        # With one requested button, also missing while no button at all was pressed.
        return (self.matched or bool(self.point_first) or len(self.requested) > 1 or not self.previous) and \
            self.completed < len(self.requested)

    def past_until(self):
        """A press follows the one an "until" repeats: the until text then lets that press start, and no longer ends
        the request by itself."""
        return self.repeated is not None and self.repeated + 1 < len(self.requested)

    def done(self):
        """The user's words alone say the request is complete."""
        return (not self.open_ended or self.past_until()) and self.completed >= len(self.requested)

    def _again(self, action, view, prior):
        """Another press of the one control an "until" repeats, once the view shows the last press took effect."""
        label = canonical(action.title)
        if self.repeated is None or label != self.requested[self.repeated] or label not in self.previous or \
                self.requested.count(label) > 1:
            return False
        old, verified, advanced, before = self.previous[label]
        if action.already or not _repeatable(action, verified, prior):
            return False
        if label in NAVIGATION:
            return advanced
        return action == old and before is not None and not before.get("truncated") and not view.get("truncated") \
            and not same_review(before, view, action)

    def another_button_follows(self, button):
        """For presentation only. A field preceding a named sequence is not its final press."""
        remaining = self.requested[self.completed:]
        if button is None:
            return bool(remaining)
        return len(remaining) > 1 and remaining[0] == canonical(button)

    def check(self, action, view, prior):
        label = canonical(action.title)
        expected = self.requested[self.completed] if self.completed < len(self.requested) else None
        again = self._again(action, view, prior)
        # The press an "until" repeats stays the step to take until the press after it starts.
        if again and self.repeated is not None and self.completed == self.repeated + 1 and \
                label == self.requested[self.repeated]:
            expected = label
        # A pronoun names no text: once a line shows it, the button pressed after the until does not go on, even when it
        # is also the repeated one.
        if self.past_until() and label == self.requested[self.repeated + 1] and self.until and \
                canonical(self.until) in _VAGUE and shows(view, self.until):
            raise Refused("missing_steps")
        # The press after the repeated one waits for the text the until names; a pronoun names none.
        if self.past_until() and self.completed == self.repeated + 1 and label == self.requested[self.completed] and \
                not again and not (self.until and canonical(self.until) not in _VAGUE and shows(view, self.until)):
            raise Refused("missing_steps")
        # The text an until waits for is not a press the user asked for, even when a button carries it.
        if self.until and label == canonical(self.until) and label not in self.requested:
            raise Refused("missing_steps")
        press = not (action.toggle or action.switch is not None)
        # A step named with more words (the Save button, 画布中间) is pressed once by its first or last words, while no
        # step was pressed by its exact name. A name holding a quote mark or an until word was not read.
        part = press and expected and label != expected and not self.matched and label not in self.previous and \
            not _QUOTES.search(self.names[expected]) and not _UNTIL.search(self.names[expected]) and \
            _part(self.names[expected], _spaced(action.title), view)
        # A press is one of the steps read from the request, never another name it only mentions; a request whose press
        # was not read grants none. Switches and styles keep their own checks.
        if press and not part and label not in self.requested and (self.requested or self.open_ended or self.unread):
            raise Refused("missing_steps")
        if self.requested and label in self.requested and label != expected and not again:
            raise Refused("duplicate" if label in self.previous else "missing_steps")
        if label in self.previous:
            old, verified, advanced, _ = self.previous[label]
            if not again:
                if label != expected or not _repeatable(action, verified, prior):
                    raise Refused("duplicate")
                if label in NAVIGATION:
                    if not advanced:
                        raise Refused("missing_steps")
                elif action != old:
                    raise Refused("target_changed")
            if len(named(view, action.title)) != 1 or view.get("truncated"):
                raise Refused("ambiguous")
        if expected == label:
            self.matched = True
        elif self.matched and expected:
            raise Refused("missing_steps")
        if part:
            self.part = (self.completed, label)

    def focus_returned_to_page(self, prior, before, after, now, action):
        """Require consecutive native presses on two distinct buttons in the user's explicit order."""
        if not 0 < self.completed < len(self.requested) or not prior or not before or \
                prior["op"] != "click" or prior["sent"] is not True or prior["actor"] != "assistant":
            return False
        previous, following = self.requested[self.completed - 1:self.completed + 1]
        if previous == following or canonical(action.title) != following or previous not in self.previous:
            return False
        pressed = self.previous[previous][0]
        if any(a.params["action"] != "press" or a.review or not a.rect for a in (pressed, action)):
            return False
        return same_page_after_press(before, after, now, pressed, action)

    def applied(self, action, verified, advanced=False, before=None):
        """before: the view the press was dispatched on; None when nothing was dispatched."""
        label = canonical(action.title)
        self.previous[label] = (action, verified, advanced, before)
        if self.completed < len(self.requested) and (self.requested[self.completed] == label or
                                                     self.part == (self.completed, label)):
            self.completed += 1
