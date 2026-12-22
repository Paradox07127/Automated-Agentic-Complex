"""User-requested button steps. Transport retries never count towards a requested repetition."""
import re

from live.desktop import (Refused, canonical, controls, explicit_result, named, named_field, quoted_values,
                          same_page_after_press, same_review, shows, window_title)
from live.language import _LITERAL, NAVIGATION, click_words

_PAGE = re.compile(r"(?:\b(?:step|page)|步骤|ステップ|第(?=\s*\d{1,5}\s*[步页頁]))\s*"
                   r"(\d{1,5})(?!\d)(?:\s*(?:/|of)\s*(\d{1,5}))?", re.I)
# Only count repetitions attached to a button instruction. Do not infer a grant from a number in a title.
_COUNT = (r"(?:(?:[一二两三四五六七八九]?十[一二三四五六七八九]?|[二两三四五六七八九]|[2-9]|[1-9]\d)\s*[下次回]|一次|一回|"
          r"\b(?:once|twice|three times|(?:[2-9]|[1-9]\d) times)\b)")
_CLAUSE = re.compile(r"[，。；,;!\n]|(?<!\d)\.(?:\s+|$)|然后|接着|再(?=点|按)|\b(?:and then|then|and)\s+(?=click|press)|"
                     r"\b(?:and(?: then)?|then)\s+(?=stop\b)|(?:并|就|再)(?=停)", re.I)
_CLICK = re.compile(r"(?:点(?!击?到)(?:击)?|按(?!顺序|钮|照)(?:下(?!一[步页頁]|一个))?|(?<![\w-])(?:click|press)\s+(?:the\s+)?)(?:一下)?\s*"
                    rf"(?P<before>{_COUNT})?\s*(?P<label>.+?)\s*(?P<after>{_COUNT})?$", re.I)
_JA = re.compile(rf"(.+?)を\s*({_COUNT})?\s*(?:クリック|押し)(?:して|してください|て|てください)?$")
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
# The text an "until" waits for, when the words name one: 直到显示 X, until it says X.
_UNTIL_TEXT = re.compile(
    r"(?:直到|一直(?:点击?|按)?到|\buntil\b)[^，,。；;\n]*?(?:显示|出现|看到|变成|\b(?:says?|shows?(?! up)|reads?|displays?|see)\b)\s*"
    r"[「“‘\"']?(?P<text>[^「」“”‘’\"'，,。；;\n]+?)[」”’\"']?[.!！?？]*\s*(?:$|[，,。；;\n]|为止|然后|\bthen\b)", re.I)
_UNTIL_SHOWN = re.compile(r"[「『“\"']?(?P<text>[^「」『』“”\"'，,。、；;\n]+?)[」』”\"']?(?:と|が)(?:表示|出)(?:され)?るまで")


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


def _before_until(phrase):
    """The phrase without its "until" words (click Next until X, X と表示されるまで), never cut inside a quoted name."""
    masked = _LITERAL.sub(lambda m: " " * len(m[0]), phrase)
    head = re.search(r"(?:直到|\buntil\b|到(?=显示|出现|看到|变成)).*", masked, re.I)
    tail = re.match(r".*まで", masked[:head.start()] if head else masked)
    return phrase[tail.end() if tail else 0:head.start() if head else len(phrase)]


def _until(goal):
    """The text an "until" waits for, read within its own clause, never one inside a quoted text to type."""
    for clause in _split(goal):
        quoted = [m.span() for m in _LITERAL.finditer(clause)]
        for pattern in (_UNTIL_TEXT, _UNTIL_SHOWN):
            start = 0
            while match := pattern.search(clause, start):
                if not any(a < match.start() < b for a, b in quoted):
                    return match["text"].strip()
                start = match.start() + 1
    return None


def _marked(text):
    """Each requested press, and whether an "until" in its clause (or in a clause of its own right after) repeats it."""
    steps, previous, follows = [], None, False
    for phrase in _clauses(text):
        repeats = bool(_UNTIL.search(phrase))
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
        key = canonical(target.strip(' 「」“”"『』‘’'))
        if key in ("一次", "一下", "again") and previous:
            key = previous
        # A count left in the label was not read as one: the phrase names no button.
        elif not key or "…" in target or re.search(rf"(?:{_COUNT}|\d+\s*(?:times|[次回]))$", target.strip(), re.I):
            continue
        previous, follows = key, True
        steps += [(key, repeats)] * (_count(count) if count else 1)
    return steps


def _steps(text):
    return (key for key, _ in _marked(text))


_POINT_FIRST = re.compile(
    r"(?:先|操作前|点击前|翻页前)\s*(?:请|帮我|先|用指针|用鼠标)*(?:指向|指出|指一下)|"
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
        marked = _marked(goal)
        self.requested = tuple(key for key, _ in marked)
        # The one press an "until" repeats, by its place in requested; None unless exactly one press is marked.
        repeated = [i for i, (_, repeats) in enumerate(marked) if repeats]
        self.repeated = repeated[0] if len(repeated) == 1 else None
        self.point_first = pointing_route(goal)
        self.form = form_route(goal)
        self.open_ended = bool(_UNTIL.search(click_words(goal or "")))
        self.until = _until(goal or "")  # the text that ends an "until", None when not named
        self.completed = 0
        self.previous = {}
        self.matched = False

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
        """Another press of a control the user did not count, once the view shows the last press took effect."""
        label = canonical(action.title)
        if label not in self.previous or self.requested.count(label) > 1:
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
        # The press after the repeated one waits for the text the until names.
        if self.past_until() and self.completed == self.repeated + 1 and label == self.requested[self.completed] and \
                not again and not (self.until and shows(view, self.until)):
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
        if self.completed < len(self.requested) and self.requested[self.completed] == label:
            self.completed += 1
