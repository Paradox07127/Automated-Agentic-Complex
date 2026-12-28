"""Resolve model intent against a pinned native window. An act that is not plainly harmless is told to another model: the one that
judges what it does and whether the user asked for it."""
from collections import Counter
from dataclasses import dataclass, field, replace
from functools import cached_property
import re
import time
import unicodedata

from brain.egress import masked, named_masks, redact, tagged, untagged
from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live.geometry import contains, projection

_FIELDS = {"AXTextField", "AXTextArea", "AXComboBox"}
_TYPED = _FIELDS | {"AXSearchField"}
_TOGGLES = {"AXCheckBox", "AXRadioButton", "AXSwitch"}
_PRESS = _TOGGLES | {"AXButton", "AXMenuButton", "AXPopUpButton", "AXLink", "AXMenuItem"}
_ROLES = _PRESS | {
    "AXTab", "AXDisclosureTriangle", "AXIncrementor", "AXComboBox", "AXTextField", "AXSearchField", "AXTextArea", "AXSlider",
    "AXStaticText", "AXImage", "AXHeading", "AXOutlineRow",
    "AXApplication", "AXSystemWide", "AXWindow", "AXSheet", "AXDrawer", "AXGrowArea", "AXUnknown", "AXTabGroup", "AXTable",
    "AXColumn", "AXRow", "AXOutline", "AXBrowser", "AXScrollArea", "AXScrollBar", "AXRadioGroup", "AXList", "AXGroup",
    "AXValueIndicator", "AXBusyIndicator", "AXProgressIndicator", "AXRelevanceIndicator", "AXToolbar", "AXMenuBar",
    "AXMenuBarItem", "AXMenu", "AXSplitGroup", "AXSplitter", "AXColorWell", "AXTimeField", "AXDateField", "AXHelpTag",
    "AXMatte", "AXDockItem", "AXRuler", "AXRulerMarker", "AXGrid", "AXLevelIndicator", "AXCell", "AXLayoutArea",
    "AXLayoutItem", "AXHandle", "AXPopover", "AXPage", "AXWebArea", "AXImageMap", "AXListMarker", "AXVideo", "AXDialog",
    "AXSystemDialog", "AXSecureTextField"}
_VALUE = re.compile(r", (?:Value|Title): (.*)$")
_STATE = re.compile(r"(?: \((?:collapsed|expanded|selected|disabled|showing \d+-\d+ of \d+ items)\))+$")
_LINE = re.compile(r"^\s*(\S+) (.+)$")
_ROW = re.compile(r"^(\t*)(\d+) (.*)$")


class Refused(Exception):
    def __init__(self, code, dispatched=None, answer=None):
        super().__init__(code)
        self.code = code
        self.answer = answer  # of a card that was not allowed: (the error for the model that acts, the Act)
        # False only when the shell refused before any native input began.
        self.dispatched = dispatched


def canonical(s):
    return "".join(unicodedata.normalize("NFKC", s).casefold().split())


def _local(frame, x, y):
    transform = projection(frame, x, y, input_point=True)
    if not transform:
        raise Refused("outside_target")
    ox, oy, sx, sy = transform
    x, y = ox + x * sx, oy + y * sy
    focus = frame["focus"]
    if not contains(focus, x, y):
        raise Refused("outside_target")
    return x - focus["x"], y - focus["y"]


@dataclass(frozen=True)
class Control:
    id: str
    role: str
    rect: dict
    label: str
    value: str
    enabled: bool
    pressable: bool
    description: str = ""


def focused_field(view):
    return next((c for c in view.controls if c.id == view.get("focused") and c.role in _FIELDS), None)


def role_words(role):
    return re.sub(r"(?<!^)([A-Z])", r" \1", role.removeprefix("AX")).lower()


_ROLE_NAMES = {role_words(role): role for role in _ROLES}


def fields(line, role):
    line = _STATE.sub("", line)
    line, _, description = line.partition(", Description: ")
    value = _VALUE.search(line)
    head = line[:value.start()] if value else line
    label = head.removeprefix(role + " ") if head != role else ""
    return label, description, value[1] if value else ""


class View(dict):
    """One reply of the desktop tool, parsed once. at: Unix seconds of the read; tagged: its tree with the tags of its masks."""

    def __init__(self, *args, **more):
        super().__init__(*args, **more)
        self.setdefault("at", time.time())

    @cached_property
    def controls(self):
        lines = {m[1]: m[2] for line in self["tree"].split("\n") if (m := _LINE.match(line))}
        return tuple(Control(e["element_id"], e["role"], e.get("bounds"), label, value, e.get("enabled", True),
                             "AXPress" in e.get("actions", []), description)
                     for e in self["elements"]
                     for label, description, value in (fields(lines.get(e["element_id"], ""), role_words(e["role"])),))

    @cached_property
    def rows(self):
        """Every numbered line of the tree in order, those without an element too."""
        roles = {e["element_id"]: e["role"] for e in self["elements"]}
        found = []
        for line in self.get("tagged", self["tree"]).split("\n"):
            if m := _ROW.match(line):
                words = role_words(roles[m[2]]) if m[2] in roles else max(
                    (w for w in _ROLE_NAMES if re.match(re.escape(w) + "(?=[ ,]|$)", m[3])), key=len, default="")
                found.append(Row(m[2], len(m[1]), roles.get(m[2]) or _ROLE_NAMES.get(words), *fields(m[3], words), m[3]))
        return tuple(found)

    @cached_property
    def pressable(self):
        """The ids of the controls a press, a click or a Return on them sets off."""
        return {c.id for c in self.controls if c.role in _PRESS or c.pressable and c.role not in _FIELDS}


@dataclass(frozen=True)
class Row:
    id: str
    depth: int
    role: str | None
    label: str
    description: str
    value: str
    text: str  # its whole line


KINDS = ("send", "pay", "delete", "allow")
EFFECTS = ("none", *KINDS)  # what the acting model says of an act
MOVES = ("tab", "up", "down", "left", "right", "pageup", "pagedown", "home", "end")
# What is plainly harmless, by what it is. Nothing is added here for a word a page may show: another model is asked about all the rest.
_EDITS = frozenset("acvxzbiusfg0")  # with the shortcut modifier: select all, copy, paste, cut, undo, three styles, save, find, find next, zoom
_CHOICES = {"AXTab", "AXRow", "AXOutlineRow", "AXCell", "AXDisclosureTriangle", "AXMenuBarItem"}
# The whole names of buttons and links that only look, and of those that only leave.
_LOOKS = frozenset("""搜索 搜尋 查找 展开 展開 收起 更多 查看更多 加载更多 上一页 上一頁 下一页 下一頁 search find expand collapse more showmore showless
seemore readmore loadmore previouspage nextpage 検索 展開する 折りたたむ もっと見る さらに表示 前のページ 次のページ""".split())
_LEAVES = frozenset("""返回 后退 前进 关闭窗口 關閉視窗 关闭标签页 關閉分頁 back goback goforward closewindow closetab
戻る 前に戻る ウインドウを閉じる ウィンドウを閉じる タブを閉じる""".split())
DIALOGS = {"AXSheet", "AXDialog", "AXSystemDialog"}
_BUTTONS = {"AXButton", "AXMenuButton", "AXMenuItem"}
_PART, _AROUND = 240, 3000  # characters: telling an object from others, given to the model that judges
_LINE_LENGTH, _KEPT = 300, 80
_STARTED = time.time()  # the tags of a mask from before are of another process
_COUNT = re.compile(r"(?<![\d:])(?:(\d{1,2}):)?(\d{1,2}):(\d\d)(?![\d:])|(\d{1,5})(?=\s*(?:秒|(?:seconds?|secs?|s)(?![a-z])))", re.I)


def same_but_for_countdown(old, new, elapsed):
    """Whether only counts of seconds went down from old to new, by no more than the elapsed seconds between the two reads and 2."""
    if _COUNT.sub("\0", old) != _COUNT.sub("\0", new):
        return False
    before, after = ([int(m[4]) if m[4] else (int(m[1] or 0) * 60 + int(m[2])) * 60 + int(m[3]) for m in _COUNT.finditer(text)] for text in (old, new))
    return all(0 <= a - b <= elapsed + 2 for a, b in zip(before, after))


def _cut(text, length):
    return re.sub(r"\[已遮蔽:[^\]]*$", "", text[:length])


def _inside(rows, i):
    end = next((j for j in range(i + 1, len(rows)) if rows[j].depth <= rows[i].depth), len(rows))
    return range(i + 1, end)


def _above(rows, i):
    depth = rows[i].depth
    for j in range(i - 1, -1, -1):
        if rows[j].depth < depth:
            depth = rows[j].depth
            yield j


def _nearest(texts, i, limit, first=0):
    """texts: (row, text). The first of them and those nearest to row i until they hold limit characters, in their order."""
    kept, size = set(range(min(first, len(texts)))), 0
    for at in sorted(range(len(texts)), key=lambda n: abs(texts[n][0] - i)):
        if size >= limit:
            break
        kept.add(at)
        size += len(texts[at][1])
    return [texts[at][1] for at in sorted(kept)]


def _at(view, x, y):
    """The indexes in view.rows of the smallest control at a point."""
    hits = {c.id: c.rect["width"] * c.rect["height"] for c in view.controls if c.rect and contains(c.rect, x, y)}
    return [i for i, r in enumerate(view.rows) if r.id in hits and hits[r.id] == min(hits.values())]


def _reached(view, params):
    """The indexes in view.rows of what an act reaches: the focus for a key or text, else what lies on top at its point."""
    rows, key = view.rows, params.get("element_id")
    at = [i for i, r in enumerate(rows) if r.id == key]
    if params["action"] in ("key", "insert_text"):
        focus = [i for i, r in enumerate(rows) if r.id == view.get("focused")]
        # The helper moves the focus to the control the act names, unless it is inside that already.
        return focus if key is None or at and focus and focus[0] in _inside(rows, at[0]) else at
    if params["action"] in ("click", "double_click", "right_click", "drag"):
        box = next((c.rect for c in view.controls if key is not None and c.id == key and c.rect), None)
        point = (box["x"] + box["width"] / 2, box["y"] + box["height"] / 2) if box else (params.get("x"), params.get("y"))
        return None not in point and _at(view, *point) or at
    return at


def _tells(r, buttons):
    """What of a row tells one object from another: no title of the window, and of a button its name only where buttons are told apart."""
    if r.role in ("AXWindow", "AXPopUpButton") or r.role in _TYPED and not r.value or r.role in _BUTTONS and not buttons:
        return ""
    return _cut(": ".join(filter(str.strip, (r.label, r.description, "" if r.role in _TOGGLES else r.value))), _PART // 2)


def _object(view, i):
    """What tells the thing row i acts on from others of the window: (its texts, the lines around it, which of them is row i's, whether
    other controls have its name). Of several controls of one name each has the lines of its group and visual line, or without them those
    from the control before it on, else they are those of the window. A row, group or text that says what it is needs only the texts of its visual line."""
    rows, rect = view.rows, {c.id: c.rect for c in view.controls}
    me, above, own = {i, *_inside(rows, i)}, list(_above(rows, i)), rect.get(rows[i].id)
    names = [(r.role, r.label, r.description) for r in rows]
    twins = [k for k, name in enumerate(names) if k not in me and any(name[1:]) and name == names[i]]
    # In a list of things with the same buttons, a button of another name is the name of the thing.
    count = Counter(names)
    tells = [_tells(r, twins and count[name] == 1) for r, name in zip(rows, names)]

    def level(box):
        return own and box and (0 <= box["y"] + box["height"] / 2 - own["y"] < own["height"] or 0 <= own["y"] + own["height"] / 2 - box["y"] < box["height"])
    line = {k for k, r in enumerate(rows) if k not in me and k not in above and level(rect.get(r.id)) and tells[k]}
    itself = tells[i] and rows[i].role not in _FIELDS | _PRESS and not twins
    item = next((j for j in reversed(above) if not any(k in _inside(rows, j) for k in twins)), i)
    start = item if line or item != i else max((k for k in twins if k < i), default=-1) + 1
    lines = sorted({*range(start, _inside(rows, item).stop), *line}) if twins else list(range(len(rows)))
    holder = None if itself else next((j for j in above if any(tells[k] for k in (j, *_inside(rows, j)) if k not in me)), None)
    near = () if holder is None or line and any(k in _inside(rows, holder) for k in twins) else (holder, *_inside(rows, holder))
    texts = [(k, tells[k]) for k in sorted({*line, *(k for k in near if k in lines and k not in me)}) if tells[k]]
    return " · ".join(dict.fromkeys(_nearest(texts, i, _PART // 2, 1))), tuple(rows[k].text for k in lines), lines.index(i), bool(twins)


@dataclass(frozen=True)
class Act:
    """An act and what it is done to, as the window shows it: the one description that the judge, a card and the check after a yes
    use. All but way, effect and harmless is untrusted text of the screen, its masks with their tags (brain.egress.tagged)."""
    way: str  # "press" for all that presses a control, else the action, with its key
    effect: str = "none"  # one of KINDS, "save", or "unsure" when nobody could tell; at first what the acting model says of it
    window: str = ""
    control: str = ""  # its line; one without a name has its place in it
    name: str = ""  # the control's own words
    part: str = ""  # what tells its object from others: the texts beside it and of the group, row or dialog around it
    to: str = ""  # the same of where a drag ends
    text: str = ""  # what it types; not in an act read back from the ledger
    typed: int = 0  # the characters of that
    drawn: bool = False  # a point where the window lists no control
    at: float = field(default=0, compare=False)  # Unix seconds of the read
    harmless: bool = False  # by what it is, so nobody is asked what it does
    twin: bool = False  # other controls of the window have its name, so part says which one it is
    around: tuple = field(default=(), repr=False)  # the lines around the control; none in an act read back from the ledger
    place: int = field(default=0, repr=False)  # which of around is the control's
    named: str = field(default="", repr=False)  # what the acting model calls what is at a point, when the window does not name that
    alike: bool = field(default=False, compare=False, repr=False)  # found to be as harmless on the pages after this one
    whole: bool = field(default=False, compare=False, repr=False)  # around is every line of the window

    def kept(self):
        """As the ledger holds it: of what was typed, now or before, only the length and first words, masked."""
        return {k: v for k, v in vars(self).items() if k not in ("text", "harmless", "twin", "around", "place", "named", "alike", "whole")} | {k: _cut(getattr(self, k), _KEPT) for k in ("control", "part")}

    def was(self, before):
        """Whether before, an act read back from the ledger, is this very one, whatever each is said to do."""
        plain = untagged if before.at < _STARTED else str
        old, new = ({k: plain(v) if isinstance(v, str) else v for k, v in act.kept().items() if k not in ("effect", "at")} for act in (before, self))
        return old == new

    def still(self, now):
        """Whether now, read later, does the same with the same thing; what is around that may have changed."""
        def fixed(act):
            hidden = {}
            masked("".join((act.control, act.part, act.to, act.text)), hidden)
            return act.way, act.to, act.text, act.typed, act.drawn, self.twin and act.part, set(hidden)
        # A button may count down in its name, as in OK (3s): it is no other button.
        return fixed(self) == fixed(now) and same_but_for_countdown(self.control, now.control, now.at - self.at)

    def shown(self):
        """The lines around, and those of them the judge gets, each with its number."""
        lines = [(n, ("▶ " if n == self.place else "") + _cut(line, _LINE_LENGTH)) for n, line in enumerate(self.around)]
        return lines, _nearest(lines, self.place, _AROUND, 4)

    def page(self):
        return _page("\n".join((self.window, *self.around)))

    def ahead(self):
        """The pages after this one but the last, as the judge is told of them; empty when it does not get every word of the window or
        that does not name the one page it shows."""
        lines, page = self.shown()[0], self.page()
        seen = self.whole and self.shown()[1] == [line for _, line in lines] and max(map(len, self.around), default=0) <= _LINE_LENGTH
        return f"pages {page[0] + 1} to {page[1] - 1} of {page[1]}" if seen and page and page[0] + 1 < page[1] else ""

    def counted_on(self, now):
        """Whether now is this act once more, on one of the pages (Step 2 of 12) the judge was told of and in a window whose every line is the
        same but for that number. What is drawn may be at another place under the same name."""
        old, new = ("\n".join((act.window, act.part, *act.around)) for act in (self, now))
        before, after = self.page(), now.page()

        def plain(act):
            return replace(act, window="", part="", around=(), control=re.sub(r" at -?\d+, -?\d+$", "", act.control) if act.drawn else act.control)
        return self == now and not now.drawn or plain(self) == plain(now) and self.alike and now.whole and bool(now.named or not now.drawn) and \
            _PAGE.sub("\0", old) == _PAGE.sub("\0", new) and bool(before and after) and before[1] == after[1] and before[0] < after[0] < after[1]

    def lines(self):
        return [self.window, *self.around] if self.twin else self.around

    def changes(self, now):
        """The lines that are other ones in now, each without its digits."""
        old, new = Counter(self.lines()), Counter(now.lines())
        return {re.sub(r"\d+", "#", line) for line in (old - new) + (new - old)}


@dataclass(frozen=True)
class Past:
    """What became of an act before."""
    act: Act
    outcome: str  # "done", "lost" (it went out and its answer was lost) or "refused" by the user
    at: float  # Unix seconds
    run: str = ""


def unsettled(act, past):
    """The act before that the user refused, or whose answer was lost, and that makes this one theirs to decide, None without one."""
    same = next((p for p in reversed(past) if act.was(p.act)), None)
    if same and same.outcome in ("done", "lost"):
        return same if same.outcome == "lost" else None
    return same or next((p for p in reversed(past) if p.outcome != "done" and (
        p.act.effect == act.effect != "none" or p.act.drawn and act.drawn and p.act.window == act.window)), None)


def evidence(act, words, past, numbers, agreed=None, told_not_to=()):
    """What the model that judges an act gets of it. words: the user's, as (text, Unix seconds), oldest first; agreed: (the text of a card
    they said yes to, its Act), the masks of the card in numbers, as brain.egress.masked takes them."""
    allowed, numbers = set(numbers) if agreed else (), dict(numbers)

    def told(one, **more):
        shown = dict(window=one.window, control=one.control, beside=one.part, ends_on=one.to, types=one.text, **more)
        return {"act": one.way, "screen": {k: masked(v, numbers) if one.at >= _STARTED else untagged(v) for k, v in shown.items() if v}}
    now = {**told(act, around="\n".join(act.shown()[1])), "she_says": act.effect,
           **({"she_calls_it": masked(act.named, numbers)} if act.named else {}), **({"again_on": pages} if (pages := act.ahead()) else {})}
    since = min((at for _, at in words), default=0)
    before = [{**told(p.act), "effect": p.act.effect, "became": p.outcome,
               "said_before": sum(at <= p.at for _, at in words)} for p in past if p.at >= since][-10:]
    since_card = {}
    if agreed:
        old, new = (Counter(one.lines()) for one in (agreed[1], act))
        since_card = {"since_card": {key: [masked(_cut(line, _LINE_LENGTH), numbers) for line in lines][:40] for key, lines in (("gone", old - new), ("new", new - old))}}
    return {"user_words": [*(text for text, _ in words), *(["agreed: " + agreed[0]] if agreed else ())], **now, **since_card, "before": before,
            **({"told_not_to": sorted(told_not_to)} if told_not_to else {}),
            "masked": [{"mask": n, "user_named_it": tag in allowed or named} for tag, (n, named) in zip(numbers, named_masks(numbers, words))]}


def _harmless(view, params, takes, chosen, names):
    """Whether an act plainly leaves nothing behind, by what it is. takes: the row of the field or pressable control that gets it; chosen:
    the role of the control it names or, without one, of what lies at its point; names: every text of the control."""
    rows, action, key, mods = view.rows, params["action"], params.get("key", ""), set(params.get("modifiers", ()))
    role = None if takes is None else rows[takes].role
    if action in ("scroll", "select", "right_click"):
        return True
    if role in _TYPED:
        if key == "return" or action == "press":  # a press submits a text field on a Mac
            return role == "AXSearchField" and not mods
        if action in ("click", "double_click", "set_value", "insert_text"):
            return not {"\n", "\r"} & set(params.get("text", ""))
        if key in ("backspace", "delete") or (key == "space" or len(key) == 1) and not mods - {"shift"}:
            return True
    if action == "key" and key not in ("return", "space"):
        return key in MOVES and (role != "AXPopUpButton" or key == "tab") or mods == {SHORTCUT_MODIFIER} and key in _EDITS
    if action == "set_value":
        return chosen == "AXSlider"
    if mods or action in ("double_click", "drag"):
        return False
    if chosen in _CHOICES and (takes is None or role in _CHOICES):
        return action in ("press", "click")
    said = {"".join(filter(str.isalnum, canonical(name))) for name in names}
    if takes is None or not said:
        return False
    if said <= _LOOKS or role == "AXPopUpButton" and rows[takes].value:  # a chooser that shows its choice opens the others
        return True
    # Leaving may lose something, but not by a button of a toolbar.
    return said <= _LEAVES and any(rows[j].role == "AXToolbar" for j in _above(rows, takes))


def described(view, params, effect="none", title=""):
    """The Act of a desktop_act's params. effect: what the acting model says it does; title: its words for what it clicks.
    Refused when a Return or a space would go to a focus the window does not tell."""
    rows, action, key, mods = view.rows, params["action"], params.get("key", ""), params.get("modifiers", [])
    at, to = _reached(view, params), next(iter(_at(view, params["to_x"], params["to_y"])), None) if "to_x" in params else None
    # A button in focus takes these for a press, a field takes them for text.
    strikes = key in ("return", "space") or action == "insert_text" and any(map(str.isspace, params["text"]))
    if strikes and not at:
        raise Refused("focus_unknown", False)
    takes = next((j for i in at for j in (i, *_above(rows, i)) if rows[j].role in _TYPED or rows[j].id in view.pressable), None)
    in_field = takes is not None and rows[takes].role in _TYPED
    i = next((j for j in (takes, *at) if j is not None and rows[j].role != "AXWindow"), None)
    presses = not in_field and (strikes or action in ("press", "click", "double_click"))
    inside = [t for j in (() if i is None else (i, *_inside(rows, i))) for t in (rows[j].label, rows[j].description, rows[j].value) if t.strip()]
    own = [t for t in (() if i is None else (rows[i].label, rows[i].description, rows[i].value if rows[i].role == "AXStaticText" else "")) if t.strip()] or \
        (inside[:1] if i == takes and not in_field else [])
    chosen = next((r.role for r in rows if r.id == params.get("element_id")), None if i is None else rows[i].role)
    other = presses and action != "key" and title and canonical(title) not in map(canonical, own)  # she reads another thing there than the window lists
    part, around, place, twin = ("", tuple(r.text for r in rows), 0, False) if i is None else _object(view, i)
    spot = params if "x" in params and (i is None or i != takes) else \
        next((c.rect for c in view.controls if i is not None and not own and c.id == rows[i].id and c.rect), {})
    ends = "" if "to_x" not in params else f"{params['to_x']:.0f}, {params['to_y']:.0f}" if to is None or rows[to].role == "AXWindow" else \
        " · ".join(filter(None, (_cut(rows[to].text, _LINE_LENGTH), _object(view, to)[0])))
    text = params.get("text", "")
    drawn = "x" in params and not own and (i is None or not _tells(rows[i], True))
    return Act("press" if presses and not mods and not (strikes and takes is None) else "+".join((action, *mods, key)).rstrip("+"), effect, window_title(view),
               ("" if i is None else _cut(rows[i].text, _LINE_LENGTH)) + (f" at {spot['x']:.0f}, {spot['y']:.0f}" if spot else ""),
               _cut(next(iter(own), ""), _LINE_LENGTH), part, ends, _cut(tagged(text, redact(text)[0]), _LINE_LENGTH), len(text),
               drawn, view["at"], effect == "none" and not other and _harmless(view, params, takes, chosen, inside), twin, around, place,
               _cut(tagged(title, redact(title)[0]), _LINE_LENGTH) if drawn or other and "x" in params else "",
               # A line without a number stands for others that were left out.
               whole=not twin and view.get("truncated") is False and len(rows) == len(list(filter(str.strip, view["tree"].split("\n")))))


def found_again(step, old, view):
    """step, an Action on a control of the window old by its id, on view, a later read whose lines may have other numbers. Refused when
    the control is not there, or more than one could be it."""
    def on(ident):
        params = {**step.params, "element_id": ident} if ident else step.params
        return replace(step, params=params, act=described(view, params, step.act.effect))

    ident = step.params.get("element_id")
    plain = {r.id: re.sub(r"\d+", "#", r.text) for r in old.rows}.get(ident)
    if ident is None or any(r.id == ident for r in view.rows):
        same = on(ident)
        if step.act.still(same.act) and (ident is None or not step.act.changes(same.act)):
            return same
    found = [one for r in view.rows if plain is not None and re.sub(r"\d+", "#", r.text) == plain for one in (on(r.id),) if step.act.still(one.act)]
    if len(found) != 1:
        raise Refused("target_changed")
    return found[0]


def settled(step, known, each_step, judge, ask, look):
    """step, an Action, as it may go: plainly harmless, judged free or allowed on a card, and still the same in the window read after that.
    known: the acts found harmless before; each_step: the user wants a card for every act; judge(act, agreed): (the effect it was found
    to have, whether it may go, None without an answer, whether it is as harmless on the pages act.ahead() names), agreed: the text of the card they said yes to and its Act; ask(step): that text;
    look(step): the same step in the window as it is now."""
    agreed, going = None, set()
    for _ in range(4):
        said, plain = step.act, step.act.harmless or any(one.counted_on(step.act) for one in known)
        effect, free, alike = ("none", True, False) if plain else judge(said, agreed)
        if effect == "none" and not plain:
            known.add(replace(said, alike=alike))
        if free and not agreed and each_step:
            free = False
        if plain and free and not agreed:
            return step
        if not free:
            agreed, going = (ask(replace(step, act=replace(said, effect=effect))), said), set()
        now = look(step)
        changed = said.changes(now.act)
        # A clock goes on while the judge looks: what it let change once may change again. Without a judge only a clock may.
        if changed <= going or free is None and [_COUNT.sub("", line) for line in said.lines()] == [_COUNT.sub("", line) for line in now.act.lines()]:
            return replace(now, act=replace(now.act, effect=effect))
        going |= changed
        step = now
    raise Refused("target_changed")


def named(view, title):
    name = canonical(title)
    return [c for c in view.controls if name and (c.role in _PRESS or c.pressable) and canonical(c.label) == name]


def visible(view, expected):
    """Do not match a substring, a button title, the input itself or a change to an unrelated node."""
    return any(c.role in ("AXStaticText", "AXHeading") and (c.value.strip() == expected or
               not c.value and c.label.strip() == expected) for c in view.controls)


@dataclass(frozen=True)
class Action:
    params: dict
    rect: dict | None
    title: str = ""
    already: bool = False
    act: Act | None = field(default=None, compare=False)  # None of one there is no need for
    toggle: tuple | None = None
    switch: bool | None = None
    point: dict | None = None  # the picture chose among several native controls with the same name


FORMATS = {
    "bold": ("bold", "boldface", "加粗", "粗体", "太字"),
    "italic": ("italic", "italics", "斜体", "イタリック"),
    "underline": ("underline", "下划线", "下線"),
    "center": ("align center", "center align", "center", "居中", "居中对齐", "中央揃え", "中央寄せ"),
    "left": ("align left", "left align", "左对齐", "靠左", "左揃え"),
    "right": ("align right", "right align", "右对齐", "靠右", "右揃え"),
}


def formatting(label):
    return next((kind for kind, names in FORMATS.items() if label.casefold() in names), None)


def toggled(c):
    if c.value.casefold() in ("true", "1", "on", "yes"):
        return True
    if c.value.casefold() in ("false", "0", "off", "no"):
        return False
    return None


def switch_verified(action, after):
    matches = named(after, action.title)
    if action.point:
        matches = [c for c in matches if contains(c.rect, **action.point)]
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == action.switch


def format_controls(view, kind):
    return [c for c in view.controls if c.role in _TOGGLES and formatting(c.label) == kind]


def toggle_verified(action, before, after):
    kind, expected = action.toggle
    if not before.get("selected_text") or not same_selection(before, after):
        return False
    matches = format_controls(after, kind)
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == expected


def places(frame, controls):
    """The controls as the model can tell them apart and point at them: title, role, center in the pixels of its picture."""
    focus, screen, image = frame["focus"], frame["screens"][0], frame["views"][0]
    found = []
    for c in controls:
        x, y = focus["x"] + c.rect["x"] + c.rect["width"] / 2, focus["y"] + c.rect["y"] + c.rect["height"] / 2
        at = dict(x=round(image["x"] + (x - screen["x"]) * image["width"] / screen["width"]),
                  y=round(image["y"] + (y - screen["y"]) * image["height"] / screen["height"])) if contains(screen, x, y) else {}
        found.append({"title": c.label, "role": role_words(c.role), **at})
    return found


def _button(view, label, point, bound):
    matches = named(view, label)
    chosen = None
    if bound or len(matches) > 1 or view.get("truncated") and matches:
        chosen = bound or ({"x": point[0], "y": point[1]} if point else None)
        matches = [c for c in matches if chosen and contains(c.rect, **chosen)]
        if len(matches) != 1:
            raise Refused("target_changed" if bound else "ambiguous")
    if matches:
        c = matches[0]
        if not c.enabled or not c.rect:
            raise Refused("disabled")
        return c, chosen
    if point is None:
        raise Refused("not_found")
    # Never substitute a different labelled control under an inaccurate pixel estimate.
    if any(contains(c.rect, *point) and c.role in _PRESS for c in view.controls):
        raise Refused("not_found")
    return None, None


def window_title(view):
    names = [c.label for c in view.controls if c.role == "AXWindow" and c.label]
    return names[0] if len(names) == 1 else ""


def same_selection(before, now):
    return all(before.get(k) == now.get(k) for k in ("selected_text", "selection_start", "selection_length"))


def edit_anchor(view):
    return (view["target"], window_title(view), view.get("focused"), focused_field(view), view.get("selected_text"),
            view.get("selection_start"), view.get("selection_length"))


def window_only(anchor):
    """Whether a voice anchor names a window without the place of the caret in it."""
    return isinstance(anchor, dict) and "focus_id" not in anchor


def focus_moved(before, now):
    """Whether another control has the focus, by two edit_anchor, not told when either could not be read. A page may number its
    controls anew."""
    if None in (before[2], now[2]) or before[2] == now[2]:
        return False
    fields = [(a[3].role, a[3].label, a[3].rect) for a in (before, now) if a[3]]
    return len(fields) < 2 or fields[0] != fields[1]


def edit_changes(before, now):
    names = ("target", "title", "focus", "field", "selection", "start", "length")
    return [key for key, a, b in zip(names, edit_anchor(before), edit_anchor(now))
            if a != b and not (key == "title" and same_but_for_countdown(a, b, now["at"] - before["at"]))]


def same_review(before, after):
    """Nothing of the fields and controls changed."""
    old, new = ([c for c in v.controls if c.pressable or c.role in _FIELDS] for v in (before, after))
    return not edit_changes(before, after) and not before.get("truncated") and not after.get("truncated") and old == new


def same_document_after_edit(before, now):
    """Element numbers are snapshot-local: rebind only a verified edit's Save, by an exact, unique editor."""
    if not window_title(before) or any(v.get("truncated") or v.get("user_inputs") is None for v in (before, now)):
        return False
    if before["user_inputs"] != now["user_inputs"] or set(edit_changes(before, now)) - {"field", "focus"}:
        return False
    fields = []
    for v in (before, now):
        field = edit_anchor(v)[3]
        if not field or not field.rect or field.role != "AXTextArea" or not field.enabled:
            return False
        peers = [c for c in v.controls if (c.role, c.label, c.rect) == (field.role, field.label, field.rect)]
        if len(peers) != 1:
            return False
        fields.append((field.role, field.label, field.rect, field.value, field.pressable))
    return fields[0] == fields[1]


_CODE_EDITORS = frozenset(("com.microsoft.vscode", "com.microsoft.vscodeinsiders", "code.exe", "code - insiders.exe",
                           "com.vscodium", "vscodium.exe", "com.todesktop.230313mzl4w4u92", "cursor.exe"))


def projected_editor(view, text):
    application = view["target"].get("bundle_id", "").casefold()
    return application in _CODE_EDITORS and \
        any(c in text for c in "\n\r\t{}[]()\"'" + chr(96))


def format_action(view, kind, desired):
    if not view.get("selected_text"):
        raise Refused("focus")
    matches = format_controls(view, kind)
    if not matches:
        raise Refused("not_found")
    if len(matches) != 1 or view.get("truncated"):
        raise Refused("ambiguous")
    target = matches[0]
    if not target.enabled or not target.rect or not target.pressable or toggled(target) is None:
        raise Refused("disabled")
    return Action({"action": "press", "element_id": target.id}, target.rect, target.label,
                  already=toggled(target) == desired, toggle=(kind, desired))


def fields_at(frame, view, args):
    """The fields a fill with these args may mean: all of them, or with a place those there."""
    point = _local(frame, *args[:2]) if len(args) > 1 else None
    return [c for c in view.controls if c.role in _FIELDS and c.rect and (not point or contains(c.rect, *point))]


def resolve(command, frame, view, *, bound=None):
    op, args = command.op, command.args
    if op == "format":
        return format_action(view, *args)
    if op == "key":
        *mods, key = args[0].split("+")
        if mods in (["cmd"], ["ctrl"]) and key in ("a", "s", "b", "i", "u") and mods[0] != SHORTCUT_MODIFIER:
            raise Refused("unsupported")
        return Action({"action": "key", "key": key, "modifiers": mods}, None, args[0])
    if op == "insert":
        focus = focused_field(view)
        if not focus or not focus.enabled:
            raise Refused("focus")
        if projected_editor(view, args[0]):
            raise Refused("manual")
        return Action({"action": "insert_text", "text": args[0]}, focus.rect)
    if op == "type":
        if view.get("focused") is None:
            raise Refused("focus")
        return Action({"action": "insert_text", "text": args[0]}, None)
    wanted, args = (args[1], args[:1]) if op == "click" and len(args) == 2 else (None, args)
    text = args[-1]
    if op == "fill":
        fields = fields_at(frame, view, command.args)
        if len(fields) != 1 or view.get("truncated"):
            raise Refused("ambiguous" if fields else "not_found")
        return fill_action(view, fields[0], text)
    point = _local(frame, *args[:2]) if len(args) > 1 else None
    if op in ("click", "right", "double"):
        button, chosen = _button(view, text, point, bound)
        desired = None
        if op == "click" and button and button.role in _TOGGLES and (state := toggled(button)) is not None:
            desired = wanted if wanted is not None else button.role == "AXRadioButton" or not state
        satisfied = desired is not None and toggled(button) == desired
        if op == "click" and button and button.pressable:
            return Action({"action": "press", "element_id": button.id}, button.rect, text, satisfied, switch=desired, point=chosen)
        if button:
            box = button.rect
            point = (box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        action = {"click": "click", "double": "double_click", "right": "right_click"}[op]
        x, y = point
        return Action({"action": action, "x": x, "y": y}, button.rect if button else spot(x, y), text, satisfied,
                      switch=desired, point=chosen)
    x, y = point
    if op == "scroll":
        return Action({"action": "scroll", "x": x, "y": y, "delta_y": args[2]}, spot(x, y))
    if op == "drag":
        to_x, to_y = _local(frame, *args[2:])
        return Action({"action": "drag", "x": x, "y": y, "to_x": to_x, "to_y": to_y}, spot(to_x, to_y))
    raise Refused("unsupported")


def fill_action(view, field, text):
    if field.role == "AXTextArea" and projected_editor(view, text):
        raise Refused("manual")
    if field.role == "AXTextArea" and (view.get("selected_text") or field.value):
        raise Refused("focus")
    if not field.enabled:
        raise Refused("disabled")
    rows = view.rows
    at = next((i for i, r in enumerate(rows) if r.id == field.id), None)
    # The rich-text editors of pages keep what is typed into them.
    typed = field.role == "AXTextArea" and at is not None and any(rows[j].role == "AXWebArea" for j in _above(rows, at))
    return Action({"action": "insert_text" if typed else "set_value", "element_id": field.id, "text": text}, field.rect, already=held(field.value, text))


def held(value, text):
    """A field of the tree with value holds text. A page may end it with a line break or a character of no width."""
    return re.sub(r"[\u200b\ufeff]|(?:\\n)+$", "", value) == re.sub(r"(?:\\n)+$", "", text.replace("\n", "\\n"))


def filled(view, rect, text):
    """A page may number its controls anew, and its box may grow with the text."""
    return any(c.role in _FIELDS and c.rect and (c.rect["x"], c.rect["y"]) == (rect["x"], rect["y"]) and held(c.value, text)
               for c in view.controls)


def other_ways(action, before, now):
    """The actions that put the text of a fill in the other way, when the field is as it was before; none otherwise."""
    old = next((c for c in before.controls if c.id == action.params["element_id"]), None)
    fields = [c for c in now.controls if old and (c.role, c.label, c.rect, c.value) == (old.role, old.label, old.rect, old.value)]
    if len(fields) != 1 or old.role == "AXComboBox":
        return ()
    def put(kind, **params):
        return replace(action, params={"action": kind, "element_id": fields[0].id, **params})
    text = action.params["text"]
    if action.params["action"] == "insert_text":
        return (put("set_value", text=text),)
    # All of it is selected first, also when it looks empty: a page may still be putting the set text in.
    return put("key", key="a", modifiers=[SHORTCUT_MODIFIER]), put("insert_text", text=text)


# A page's own place in a sequence, read from its text.
_PAGE = re.compile(r"(?:\b(?:step|page)|步骤|ステップ|第(?=\s*\d{1,5}\s*[步页頁]))\s*"
                   r"(\d{1,5})(?!\d)(?:\s*(?:/|of|[步页頁]\s*[，,、/]?\s*共)\s*(\d{1,5}))?", re.I)


def _page(text):
    """(its number, how many there are) of the one page text names; None when it names none or several, or not how many."""
    pages = set(_PAGE.findall(text))
    number, total = pages.pop() if len(pages) == 1 else ("", "")
    return (int(number), int(total)) if total else None


def _shown(view):
    return [r.value or r.label for r in view.rows if r.role in ("AXWindow", "AXHeading", "AXStaticText")]


def page_turned(before, after):
    """The window is one page further. Unlike page_changed, no other input into it looks like that but a press of the same kind."""
    old, new = _page("\n".join(_shown(before))), _page("\n".join(_shown(after)))
    return bool(old and new) and new == (old[0] + 1, old[1])


def reads(view, text):
    """Whether text shows anywhere in the window but in a field, also as a part of a line: Step 1 is no part of Step 12."""
    find = re.compile(rf"(?<!\d){re.escape(text.strip())}(?!\d)").search
    return any(find(words) for r in view.rows if r.role not in _FIELDS for words in (r.label, r.value, r.description))


def _face(view):
    """What tells one state of a window from another: its title, headings, page numbers and the controls it offers."""
    shown = [c for c in view.controls if c.role in ("AXWindow", "AXHeading", "AXStaticText")]
    return ([c.value or c.label for c in shown if c.role != "AXStaticText"],
            {m.group() for c in shown for m in _PAGE.finditer(c.value or c.label)},
            [(c.role, c.label, c.enabled, toggled(c) if c.role in _TOGGLES else None) for c in view.controls
             if c.pressable and c.role != "AXStaticText" or c.role in _FIELDS])


def page_changed(before, after):
    """A press took effect. A clock, a caret or a typed character is no evidence."""
    return not before.get("truncated") and not after.get("truncated") and _face(before) != _face(after)


def insertion_verified(before, after, text):
    old, new = focused_field(before), focused_field(after)
    selected = before.get("selected_text")
    if not old or not new or old.role != new.role or old.label != new.label or after.get("selected_text"):
        return False
    if not selected:
        return held(old.value, "") and held(new.value, text)
    selected = selected.replace("\n", "\\n")
    if old.value.count(selected) != 1 or old.value == new.value:
        return False
    return old.value.replace(selected, text.replace("\n", "\\n")) == new.value


def typed_shown(before, after, text):
    """Whether each number and word of text shows in what is new in the window. A calculator groups the digits and shows x as ×."""
    old = {c.value for c in before.controls}
    new = " ".join(c.value for c in after.controls if c.value not in old).replace(",", "")
    words = re.findall(r"\d+|[^\W\d_]{2,}", text)
    return bool(words) and all(word in new for word in words)


def spot(x, y):
    return {"x": max(0, x - 8), "y": max(0, y - 8), "width": 16, "height": 16}


class Desktop:
    """One window as the run run_id reads and acts on it. Neither the engine nor a prompt may supply a pid or a snapshot id."""

    def __init__(self, controller, run_id, frame, current, *, read_only=False, journal=None):
        self.journal = journal
        self.read_only = read_only
        self.controller, self.current = controller, current
        self.run_id = run_id
        self.target = {k: frame[k] for k in ("pid", "window_id")}
        self.bounds = frame["focus"]
        self.view = None

    def acquire(self):
        if not self.target["pid"] or self.controller is None or self.controller.busy():
            raise Refused("unavailable")
        self.observe()

    def _call(self, method, **params):
        if not self.current():
            raise Refused("interrupted")
        tools = self.controller.tools
        started = time.monotonic()
        result = View(tools.desktop.call(self.run_id, method, params, timeout=5, is_current=self.current))
        if self.journal:
            if method == "desktop_observe":
                self.journal.add("native_observe", started)
            self.journal.native(result)
        if result.get("error"):
            raise Refused(result["error"]["code"], False if result["error"].get("dispatched") is False else None)
        if result.get("user_acted"):
            if method == "desktop_act" and result.get("action_id"):
                self.view = None
                return result
            raise Refused("user_paused", False if result.get("dispatched") is False else None)
        if not self.current():
            raise Refused("interrupted")
        if method == "desktop_act" and result.get("action_id") and result.get("readback_pending"):
            self.view = None
            return result
        if result.get("mode") != "full" or not result.get("snapshot_id"):
            raise Refused("stale_snapshot")
        target = result["target"]
        if target["bounds"] != self.bounds or any(target[k] != v for k, v in self.target.items()):
            raise Refused("target_changed")
        if self.view and target != self.view["target"]:
            raise Refused("target_changed")
        self.view = result
        return result

    def observe(self):
        return self._call("desktop_observe", target=self.target, fresh=True, streaming=True,
                          watch_input=True)

    def perform(self, action):
        if self.read_only:
            raise Refused("read_only")
        if not plugins.on("computer_use"):
            raise Refused("computer_use_off")
        return self._call("desktop_act", snapshot_id=self.view["snapshot_id"], **action.params)
