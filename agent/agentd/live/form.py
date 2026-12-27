"""A form the user dictated in full. Its quoted value never leaves the computer: no router and no model is asked."""
from dataclasses import dataclass
import re

from brain.request_bounds import LITERAL
from live.desktop import Refused, canonical

_SPLIT = re.compile(r"[，。；,;!！\n]|\.(?:\s+|$)|、|然后|接着|再(?=点|按)|\b(?:and then|then|and)\s+(?=click|press|check)", re.I)
_Q = "\x00(\\d+)\x00"
_FIELD = re.compile(
    rf"(?:请|帮我|请帮我)?\s*(?:在|向|往)\s*(?P<zh>.{{1,80}}?)\s*(?:输入框|栏|字段)?[里中]?\s*(?:输入|填入|填写|写入)\s*{_Q}|"
    rf"(?:please\s+)?fill\s+(?:in\s+)?(?:the\s+)?(?P<en>.{{1,80}}?)\s+(?:(?:field|box)\s+)?with\s*{_Q}|"
    rf"(?P<ja>.{{1,80}}?)\s*欄?に\s*{_Q}\s*を?(?:入力|記入)(?:して(?:ください)?)?", re.I)
_TIMES = r"(?:([二两三四五六七八九十]|\d{1,2})\s*(?:次|下|回|times)|(twice))"
_PRESS = re.compile(
    rf"(?:点击?|按下?|(?:click|press)\s+(?:on\s+)?(?:the\s+)?)(?:一下)?\s*(?P<name>.{{1,80}}?)\s*(?:按钮|button)?(?:\s*{_TIMES})?|"
    rf"(?P<ja>.{{1,80}}?)\s*(?:ボタン)?を(?:クリック|押)(?:し|して|してください)", re.I)
_SHOWN = re.compile(rf"(?:最后|直到|确认)?(?:显示|看到|出现)\s*{_Q}|(?:check\s+)?(?:that\s+)?(?:the\s+)?(?:page\s+)?shows?\s*{_Q}|"
                    rf"(?:最後に)?\s*{_Q}\s*(?:と|が)表示(?:される(?:(?:の|こと)?を?確認(?:して(?:ください)?)?)?)?", re.I)


@dataclass(frozen=True)
class Form:
    field: str  # canonical
    value: str
    presses: tuple
    shown: str


def partial_form(text):
    """The value may still be missing its closing quote or the rest of the form."""
    return bool(re.search(r"""(?:输入|填入|填写|写入|に)\s*["'「『“‘\x60]""", text) or
                re.search(r"\bfill\s", text, re.I) and re.search(r"""\bwith\s*["'「『“‘\x60]""", text, re.I))


def parse(goal):
    """None for every request that is not one field with one quoted value, named buttons and a quoted final text."""
    quoted = [m[0][1:-1] for m in LITERAL.finditer(goal)]
    marks = iter(range(len(quoted)))
    clauses = [c.strip() for c in _SPLIT.split(LITERAL.sub(lambda m: f"\x00{next(marks)}\x00", goal)) if c.strip()]
    if len(clauses) < 3:
        return None
    first, *middle, last = clauses
    field, shown, presses = _FIELD.fullmatch(first), _SHOWN.fullmatch(last), [_PRESS.fullmatch(c) for c in middle]
    if not field or not shown or not all(presses):
        return None

    def literal(m):
        return next(quoted[int(g)] for g in m.groups() if g and g.isdigit())

    def name(m):
        text = next(filter(None, (m.groupdict().get(k) for k in ("zh", "en", "name", "ja"))))
        return re.sub(_Q, lambda q: quoted[int(q[1])], text).strip()

    def times(m):
        count = m[2]
        return 2 if m[3] else 1 if not count else int(count) if count.isdigit() else "〇一二三四五六七八九十".find(count.replace("两", "二"))
    value = quoted[int(re.findall(_Q, first)[-1])]
    # An escaped quote cuts the value short: never fill a part of it.
    if not value or "\\" in value:
        return None
    return Form(canonical(name(field)), value, tuple(name(m) for m in presses for _ in range(times(m))), literal(shown))


def field_of(form, view):
    named = [c for c in view.controls if c.role in ("AXTextField", "AXTextArea", "AXComboBox") and c.rect and
             canonical(c.label) == form.field]
    if len(named) != 1 or view.get("truncated"):
        raise Refused("ambiguous" if named else "not_found")
    return named[0]
