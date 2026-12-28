"""Resolve model intent against a pinned native window. An act that is not plainly harmless is told to another model: the one that
judges what it does and whether the user asked for it."""
from collections import Counter
from dataclasses import dataclass, field, replace
from functools import cached_property
import re
import time
import unicodedata

from brain.egress import masked, named_masks, redact, tagged, untagged
from infra.platform import SHORTCUT_MODIFIER
from live.geometry import contains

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
    alike: bool = field(default=False, compare=False, repr=False)  # found to be as harmless on the pages after this one
    whole: bool = field(default=False, compare=False, repr=False)  # around is every line of the window

    def kept(self):
        """As the ledger holds it: of what was typed, now or before, only the length and first words, masked."""
        return {k: v for k, v in vars(self).items() if k not in ("text", "harmless", "twin", "around", "place", "alike", "whole")} | {k: _cut(getattr(self, k), _KEPT) for k in ("control", "part")}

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
        same but for that number."""
        old, new = ("\n".join((act.window, act.part, *act.around)) for act in (self, now))
        before, after = self.page(), now.page()

        def plain(act):
            return replace(act, window="", part="", around=())
        return not now.drawn and (self == now or plain(self) == plain(now) and self.alike and now.whole and \
            _PAGE.sub("\0", old) == _PAGE.sub("\0", new) and bool(before and after) and before[1] == after[1] and before[0] < after[0] < after[1])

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


def evidence(act, words, past, numbers, agreed=None):
    """What the model that judges an act gets of it. words: the user's, as (text, Unix seconds), oldest first; agreed: (the text of a card
    they said yes to, its Act), the masks of the card in numbers, as brain.egress.masked takes them."""
    allowed, numbers = set(numbers) if agreed else (), dict(numbers)

    def told(one, **more):
        shown = dict(window=one.window, control=one.control, beside=one.part, ends_on=one.to, types=one.text, **more)
        return {"act": one.way, "screen": {k: masked(v, numbers) if one.at >= _STARTED else untagged(v) for k, v in shown.items() if v}}
    now = {**told(act, around="\n".join(act.shown()[1])), "she_says": act.effect,
           **({"again_on": pages} if (pages := act.ahead()) else {})}
    since = min((at for _, at in words), default=0)
    before = [{**told(p.act), "effect": p.act.effect, "became": p.outcome,
               "said_before": sum(at <= p.at for _, at in words)} for p in past if p.at >= since][-10:]
    since_card = {}
    if agreed:
        old, new = (Counter(one.lines()) for one in (agreed[1], act))
        since_card = {"since_card": {key: [masked(_cut(line, _LINE_LENGTH), numbers) for line in lines][:40] for key, lines in (("gone", old - new), ("new", new - old))}}
    return {"user_words": [*(text for text, _ in words), *(["agreed: " + agreed[0]] if agreed else ())], **now, **since_card, "before": before,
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


def described(view, params, effect="none"):
    """The Act of a desktop_act's params. effect: what the acting model says it does.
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
               drawn, view["at"], effect == "none" and _harmless(view, params, takes, chosen, inside), twin, around, place,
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


def settled(step, known, judge, ask, look):
    """step, an Action, as it may go: plainly harmless, judged free or allowed on a card, and still the same in the window read after that.
    known: the acts found harmless before; judge(act, agreed): (the effect it was found
    to have, whether it may go, None without an answer, whether it is as harmless on the pages act.ahead() names), agreed: the text of the card they said yes to and its Act; ask(step): that text;
    look(step): the same step in the window as it is now."""
    agreed, going = None, set()
    for _ in range(4):
        said, plain = step.act, step.act.harmless or any(one.counted_on(step.act) for one in known)
        effect, free, alike = ("none", True, False) if plain else judge(said, agreed)
        if effect == "none" and not plain:
            known.add(replace(said, alike=alike))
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


@dataclass(frozen=True)
class Action:
    params: dict
    act: Act


def window_title(view):
    names = [c.label for c in view.controls if c.role == "AXWindow" and c.label]
    return names[0] if len(names) == 1 else ""


# A page's own place in a sequence, read from its text.
_PAGE = re.compile(r"(?:\b(?:step|page)|步骤|ステップ|第(?=\s*\d{1,5}\s*[步页頁]))\s*"
                   r"(\d{1,5})(?!\d)(?:\s*(?:/|of|[步页頁]\s*[，,、/]?\s*共)\s*(\d{1,5}))?", re.I)


def _page(text):
    """(its number, how many there are) of the one page text names; None when it names none or several, or not how many."""
    pages = set(_PAGE.findall(text))
    number, total = pages.pop() if len(pages) == 1 else ("", "")
    return (int(number), int(total)) if total else None
