"""Resolve model intent against a pinned native window. No screen text is sent to another model."""
from dataclasses import dataclass, replace
from functools import cached_property
import re
import secrets
import time
import unicodedata

from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live.geometry import contains, overlaps, projection
from tool_gateway.gateway import SessionKey

_FIELDS = {"AXTextField", "AXTextArea", "AXComboBox"}
_TOGGLES = {"AXCheckBox", "AXRadioButton", "AXSwitch"}
_PRESS = _TOGGLES | {"AXButton", "AXMenuButton", "AXPopUpButton", "AXLink", "AXMenuItem"}
_ACCESS_KEY = re.compile(r"\s*[(（]&?[a-z][)）]|&&|&(?=\S)", re.I)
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
    def __init__(self, code, dispatched=None):
        super().__init__(code)
        self.code = code
        # False only when the shell refused before any native input began.
        self.dispatched = dispatched


def canonical(s):
    return "".join(unicodedata.normalize("NFKC", s).casefold().split())


def readings(text):
    spaced = re.sub(r"(?:\\n|\s)+", " ", text)
    return [t for s in (spaced, re.sub(r"(?<=[\u3040-\u9fff]) (?=[\u3040-\u9fff])", "", spaced))
            for t in (_ACCESS_KEY.sub(lambda m: " " if m[0] == "&&" else "", s), re.sub("&&?", " ", s))]


def heavy(pattern, text):
    return any(pattern.search(t) for t in {t for s in (text, unicodedata.normalize("NFKC", text)) for t in readings(s)})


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


def says(c):
    return c.label, c.description, c.value


class View(dict):
    """One reply of the desktop tool, parsed once."""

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
        for line in self["tree"].split("\n"):
            if m := _ROW.match(line):
                words = role_words(roles[m[2]]) if m[2] in roles else max(
                    (w for w in _ROLE_NAMES if re.match(re.escape(w) + "(?=[ ,]|$)", m[3])), key=len, default="")
                found.append(Row(m[2], len(m[1]), roles.get(m[2]) or _ROLE_NAMES.get(words), *fields(m[3], words)))
        return tuple(found)


@dataclass(frozen=True)
class Row:
    id: str
    depth: int
    role: str | None
    label: str
    description: str
    value: str


# What cannot be taken back, by kind: the one list of such words in the app. A control's label, then the words of a dialog.
_NOT_YET = r"(?<!已)(?<!最近)(?<!不)(?<!不再)"
_CANCELS = r"(?:order|subscription|plan|membership|account|booking|reservation|appointment|renewal)"
_WORDS = {
    "send": (rf"{_NOT_YET}(?:发送|发出|发表|发布|提交|群发)|(?:送信|送る|投稿|提出|(?<!非)公開)(?!済|しない|履歴)",
             r"(?:re)?send(?!\s+(?:to\s+)?back)|(?:re)?submit|post|publish",
             r"sending|submitting|publishing|will be (?:sent|submitted|posted|published)"),
    "pay": (rf"{_NOT_YET}(?:(?:付款|支付)(?!方式|记录|设置)|付费|充值|续费|转账|购买|下单|订购|订阅(?!源)|扣款)|"
            r"(?:支払う|支払い|購入|注文|決済|課金|購読|振込)(?!済|しない|履歴|方法)",
            r"pay|buy|purchase|subscribe|donate|transfer|(?:place|complete|confirm) (?:an |your |the |my )?order|order now|"
            r"^\W*order\W*$|"
            r"(?:complete|confirm|make) (?:a |the |my |your )?payment",
            r"paying|purchasing|will be charged|charge your"),
    "delete": (rf"{_NOT_YET}(?:删除|删掉|清空|卸载|抹掉|抹除|销毁|格式化(?!单元格|文档|代码|文本|选)|恢复出厂|"
               r"清除(?:所有|全部|浏览)?(?:数据|历史|记录)|放弃(?:更改|修改)|退订|取消(?:订单|预订|预约|会员|套餐|订阅))|不保存|"
               r"移[到至入](?:废纸篓|回收站)|(?:削除|消去|空にする|アンインストール|初期化|破棄|解約)(?!済|しない)|保存しない|ゴミ箱に入れる|"
               r"^\W*(?:移除|remove|覆盖|overwrite|empty)\W*$",
               r"delete|erase|uninstall|wipe|destroy|purge|discard|don['’]?t save|factory reset|"
               r"(?:empty|move to) (?:the )?(?:trash|bin|recycle bin)|clear (?:all |browsing |search )?(?:history|data)|"
               rf"cancel (?:an? |the |my |your |this )?{_CANCELS}s?",
               r"delet(?:es|ing|ion)|will be (?:\w+ )?(?:deleted|erased|removed|lost)|permanently|can(?:not|['’]?t) be undone|"
               r"already exists|replace it"),
    "allow": (rf"{_NOT_YET}(?:授权|允许|批准)|(?:許可|承認)(?!済|しない)", r"allow|approve|authori[sz]e|grant", r"allowing|authorizing"),
}
_FINAL_TEXT = r"无法撤销|不[可能](?:撤销|恢复)|无法恢复|永久|已(?:经)?存在|元に戻せません|完全に|すでに存在"
KINDS = tuple(_WORDS)


def _pattern(cjk, latin):
    # Letter boundaries rather than \b, so that an English word right after CJK text still matches.
    return re.compile(rf"{cjk}|(?<![a-z])(?<!don't )(?<!don’t )(?<!not )(?:{latin})(?![a-z])", re.I)


_LABELS = {kind: _pattern(cjk, latin) for kind, (cjk, latin, _) in _WORDS.items()}
_ACK = re.compile(r"^\W*(?:是|好|はい|确认|确定|继续|確認|続行|完成|完了|同意|接受|替换|実行|执行|了解|承諾|置き換え)|"
                  r"(?<![a-z])(?:ok|okay|confirm|yes|continue|proceed|finish|done|accept|agree|replace)(?![a-z])", re.I)
_LABELS["save"] = re.compile(r"(?<!不)(?<!已)(?<!自动)(?:保存|存储|存盘)(?!しない|しました|した|済|[为到])|(?<![a-z])(?<!don't )(?<!don’t )(?<!auto)(?<!auto-)save(?![a-z]|\s+as)", re.I)
_TEXTS = {**_LABELS, **{kind: _pattern(cjk + ("|" + _FINAL_TEXT if kind == "delete" else ""), latin + "|" + more)
                        for kind, (cjk, latin, more) in _WORDS.items()}}
_ASKS = re.compile(r"[?？]\s*$|[吗か][。.]?\s*$|" + _FINAL_TEXT + r"|permanently|can(?:not|['’]?t) be undone", re.I)
_SEARCH = re.compile(r"搜索|查找|検索|(?<![a-z])search|^\W*find\W*$", re.I)  # a browser's address bar says search too
_COMPOSE = re.compile(r"消息|信息|讯息|私信|聊天|回复|评论|弹幕|メッセージ|返信|コメント|チャット|message|chat|reply|comment|compose", re.I)
_BIN = re.compile(r"废纸篓|回收站|ゴミ箱|trash|recycle bin", re.I)
_DIALOGS = {"AXSheet", "AXDialog", "AXSystemDialog"}
_CAPTION_LENGTH = 60  # characters; a longer text in a row or a link is a title or a sentence, not a button's name
_TEXT_LENGTH = 24  # the same for a text that is no part of a button


def _said(table, texts):
    return {kind for kind, pattern in table.items() if any(heavy(pattern, t) for t in texts if t)}


def asked(names):
    """The kinds the names of buttons the user told her to press carry themselves."""
    return tuple(_said(_LABELS, names))


def _inside(rows, i):
    end = next((j for j in range(i + 1, len(rows)) if rows[j].depth <= rows[i].depth), len(rows))
    return rows[i + 1:end]


def _above(rows, i):
    depth = rows[i].depth
    for j in range(i - 1, -1, -1):
        if rows[j].depth < depth:
            depth = rows[j].depth
            yield j


def _texts(rows):
    return [t for r in rows for t in (r.label, r.description, r.value)]


def _captions(role, texts):
    return [t for t in texts if role == "AXButton" or len(t) <= _CAPTION_LENGTH]


def _named(rows, i):
    own = [t for t in (rows[i].label, rows[i].description) if t.strip()]
    if rows[i].role == "AXStaticText" and len(rows[i].value) <= _TEXT_LENGTH:
        own.append(rows[i].value)
    if not any(re.search(r"\w", t) for t in own):
        own += _captions(rows[i].role, _texts(_inside(rows, i)))
    return own


def _warned(rows, i):
    """What the dialog around row i, or for None the one in the window, is about; without one, what the window asks or warns of."""
    at = next((j for j in (range(len(rows)) if i is None else (i, *_above(rows, i))) if rows[j].role in _DIALOGS), None)
    if at is not None:
        said = [t for r in (rows[at], *_inside(rows, at)) if r.role not in _PRESS for t in (r.label, r.description, r.value)]
        return at, _said(_TEXTS, said)
    return None, _said(_TEXTS, [t for t in _texts(r for r in rows if r.role not in _FIELDS) if _ASKS.search(t)])


def _pressed(c):
    """Return and Space press control c when it has the focus."""
    return c.role in _PRESS or c.pressable and c.role not in _FIELDS


def weighs(view, key, *names):
    """The kinds of what cannot be taken back that a press on control key does, and "save"."""
    rows = view.rows
    i = next((n for n, r in enumerate(rows) if r.id == key), None)
    own = [n for n in names if n]
    if i is not None and rows[i].role not in _FIELDS:
        pressable = {c.id for c in view.controls if c.pressable or c.role in _PRESS}
        around = next((j for j in _above(rows, i) if rows[j].id in pressable), None) if key not in pressable else None
        own += _named(rows, i) + (_named(rows, around) if around is not None else [])
    found = _said(_LABELS, own)
    if any(heavy(_ACK, t) for t in own):
        found |= _warned(rows, i)[1]
    return frozenset(found)


def _return_weighs(view, field=None):
    """What Return does: a dialog's default button, a focused button, or a form or message sent from the field in focus."""
    rows, focus = view.rows, field or next((c for c in view.controls if c.id == view.get("focused")), None)
    i = next((n for n, r in enumerate(rows) if focus and r.id == focus.id), None)
    at, said = _warned(rows, i if focus and (focus.role in _FIELDS or _pressed(focus)) else None)
    if at is not None:
        buttons = [t for n, r in enumerate(_inside(rows, at), at + 1) if r.role in _PRESS for t in _named(rows, n)]
        return frozenset(said | _said(_LABELS, [t for t in buttons if not heavy(re.compile("不保存|保存しない|don['’]?t save", re.I), t)]))
    if focus is None or _pressed(focus):
        return frozenset(said) if focus is None else weighs(view, focus.id)
    if focus.role == "AXSearchField" or any(_SEARCH.search(t) for t in (focus.label, focus.description)):
        return frozenset()
    enabled = {c.id for c in view.controls if c.role in _PRESS and c.enabled}
    found = _said(_LABELS, [t for n, r in enumerate(rows) if r.id in enabled for t in _captions(r.role, _named(rows, n))]) & \
        {"send", "pay"}
    # In a multi-line text Return is a line break, unless it sends.
    return frozenset(found | (said if focus.role != "AXTextArea" else set()) |
                     ({"send"} if any(_COMPOSE.search(t) for t in (focus.label, focus.description)) else set()))


def named(view, title):
    name = canonical(title)
    return [c for c in view.controls if name and (c.role in _PRESS or c.pressable) and canonical(c.label) == name]


def visible(view, expected):
    """Do not match a substring, a button title, the input itself or a change to an unrelated node."""
    return any(c.role == "AXStaticText" and (c.value.strip() == expected or
               not c.value and c.label.strip() == expected) for c in view.controls)


@dataclass(frozen=True)
class Action:
    params: dict
    rect: dict | None
    title: str = ""
    already: bool = False
    review: bool = False
    kinds: frozenset = frozenset()  # of KINDS and "save"
    toggle: tuple | None = None
    switch: bool | None = None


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
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == action.switch


def format_controls(view, kind):
    return [c for c in view.controls if c.role in _TOGGLES and formatting(c.label) == kind]


def toggle_verified(action, before, after):
    kind, expected = action.toggle
    if not before.get("selected_text") or not same_selection(before, after):
        return False
    matches = format_controls(after, kind)
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == expected


def _button(view, label, point):
    matches = named(view, label)
    if len(matches) > 1 or view.get("truncated") and matches:
        raise Refused("ambiguous")
    if matches:
        c = matches[0]
        if not c.enabled or not c.rect:
            raise Refused("disabled")
        return c
    if point is None:
        raise Refused("not_found")
    # Never substitute a different labelled control under an inaccurate pixel estimate.
    if any(contains(c.rect, *point) and c.role in _PRESS for c in view.controls):
        raise Refused("not_found")
    return None


def window_title(view):
    names = [c.label for c in view.controls if c.role == "AXWindow" and c.label]
    return names[0] if len(names) == 1 else ""


def same_selection(before, now):
    return all(before.get(k) == now.get(k) for k in ("selected_text", "selection_start", "selection_length"))


def edit_anchor(view):
    return (view["target"], window_title(view), view.get("focused"), focused_field(view), view.get("selected_text"),
            view.get("selection_start"), view.get("selection_length"))


def edit_changes(before, now):
    names = ("target", "title", "focus", "field", "selection", "start", "length")
    return [key for key, a, b in zip(names, edit_anchor(before), edit_anchor(now)) if a != b]


_CLOCK = re.compile(r"(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d{1,6})?(?: [AP]M)?", re.I)


def same_review(before, after, action):
    return not edit_changes(before, after) and _same_controls(before, after, action)


def _same_controls(before, after, action):
    if before.get("truncated") or after.get("truncated"):
        return False
    old = {c.id: c for c in before.controls}
    new = {c.id: c for c in after.controls}
    if old.keys() != new.keys() or any(old[k] != new[k] for k in old
                                        if old[k].pressable or new[k].pressable or
                                        old[k].role in _FIELDS or new[k].role in _FIELDS):
        return False
    if before["tree"] == after["tree"]:
        return True
    if not action.rect or action.params["action"] not in ("click", "press"):
        return False
    first, second = before["tree"].splitlines(), after["tree"].splitlines()
    if len(first) != len(second):
        return False
    for a, b in zip(first, second):
        if a == b:
            continue
        m, n = _LINE.match(a), _LINE.match(b)
        if not m or not n or m[1] != n[1] or m[1] not in old or m.start(1) != n.start(1):
            return False
        for c in (old[m[1]], new[m[1]]):
            if c.role != "AXStaticText" or c.pressable or c.label or not c.rect or overlaps(action.rect, c.rect) or \
                    not _CLOCK.fullmatch(c.value):
                return False
    return True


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


VSCODE_APPS = frozenset(("com.microsoft.vscode", "com.microsoft.vscodeinsiders", "code.exe", "code - insiders.exe",
                         "com.vscodium", "vscodium.exe"))
_CODE_EDITORS = VSCODE_APPS | {"com.todesktop.230313mzl4w4u92", "cursor.exe"}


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


def _hits(view, point):
    return [c for c in view.controls if c.rect and contains(c.rect, *point)]


def _smallest(view, point):
    def area(c):
        return c.rect["width"] * c.rect["height"]
    hits = _hits(view, point)
    least = min(map(area, hits), default=0)
    return [c for c in hits if area(c) == least]


def under(view, point):
    """The one smallest control at point, None without it."""
    smallest = _smallest(view, point)
    return smallest[0] if len(smallest) == 1 else None


def resolve(command, frame, view):
    op, args = command.op, command.args
    if op == "format":
        return format_action(view, *args)
    if op == "key":
        *mods, key = args[0].split("+")
        if mods in (["cmd"], ["ctrl"]) and key in ("a", "s", "b", "i", "u") and mods[0] != SHORTCUT_MODIFIER:
            raise Refused("unsupported")
        focus = next((c for c in view.controls if c.id == view.get("focused")), None)
        kinds = _return_weighs(view) if key == "return" else \
            weighs(view, focus.id) if key == "space" and focus and _pressed(focus) else \
            frozenset(("delete",)) if key in ("delete", "backspace") and not (focus and focus.role in _FIELDS) else \
            frozenset(("save",)) if mods == [SHORTCUT_MODIFIER] and key == "s" else frozenset()
        return Action({"action": "key", "key": key, "modifiers": mods}, None, args[0], kinds=kinds)
    if op == "insert":
        focus = focused_field(view)
        if not focus or not focus.enabled:
            raise Refused("focus")
        if projected_editor(view, args[0]):
            raise Refused("manual")
        return Action({"action": "insert_text", "text": args[0]}, focus.rect)
    wanted, args = (args[1], args[:1]) if op == "click" and len(args) == 2 else (None, args)
    text = args[-1]
    point = _local(frame, *args[:2]) if len(args) > 1 else None
    if op == "fill":
        fields = [c for c in view.controls if c.role in _FIELDS and c.rect and (not point or contains(c.rect, *point))]
        if len(fields) != 1 or view.get("truncated"):
            raise Refused("ambiguous" if fields else "not_found")
        return fill_action(view, fields[0], text)
    if op in ("click", "right", "double"):
        button = _button(view, text, point)
        # A right click only opens a menu.
        kinds = frozenset() if op == "right" else \
            weighs(view, button.id) if button else \
            frozenset().union(*(weighs(view, key, text) for key in [c.id for c in _smallest(view, point)] or [None]))
        desired = None
        if op == "click" and button and button.role in _TOGGLES and (state := toggled(button)) is not None:
            desired = wanted if wanted is not None else button.role == "AXRadioButton" or not state
        satisfied = desired is not None and toggled(button) == desired
        if op == "click" and button and button.pressable:
            return Action({"action": "press", "element_id": button.id}, button.rect, text, satisfied, kinds=kinds, switch=desired)
        if button:
            box = button.rect
            point = (box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        action = {"click": "click", "double": "double_click", "right": "right_click"}[op]
        x, y = point
        return Action({"action": action, "x": x, "y": y}, button.rect if button else spot(x, y), text, satisfied,
                      kinds=kinds, switch=desired)
    x, y = point
    if op == "scroll":
        return Action({"action": "scroll", "x": x, "y": y, "delta_y": args[2]}, spot(x, y))
    if op == "drag":
        to_x, to_y = _local(frame, *args[2:])
        ends = [t for c in _hits(view, (to_x, to_y)) for t in (c.label, c.description, c.value if c.role == "AXStaticText" else "")]
        return Action({"action": "drag", "x": x, "y": y, "to_x": to_x, "to_y": to_y}, spot(to_x, to_y),
                      kinds=frozenset(("delete",)) if any(map(_BIN.search, ends)) else frozenset())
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
    # The helper confirms a combo box once it is set, as Return does.
    return Action({"action": "insert_text" if typed else "set_value", "element_id": field.id, "text": text}, field.rect, already=held(field.value, text),
                  kinds=_return_weighs(view, field) if field.role == "AXComboBox" else frozenset())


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
                   r"(\d{1,5})(?!\d)(?:\s*(?:/|of)\s*(\d{1,5}))?", re.I)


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


def spot(x, y):
    return {"x": max(0, x - 8), "y": max(0, y - 8), "width": 16, "height": 16}


class Desktop:
    """A single turn's native lease. Neither the engine nor a prompt may supply a pid or a snapshot id."""

    def __init__(self, controller, frame, current, *, read_only=False, journal=None):
        self.journal = journal
        self.read_only = read_only
        self.controller, self.current = controller, current
        self.key = SessionKey("live-" + secrets.token_hex(10), None)
        self.target = {k: frame[k] for k in ("pid", "window_id")}
        self.bounds = frame["focus"]
        self.view = None
        self._session = None

    def acquire(self):
        if not self.target["pid"] or self.controller is None or self.controller.busy():
            raise Refused("unavailable")
        session = self.controller.tools.session(self.key)
        session.__enter__()
        self._session = session
        self.observe()

    def close(self):
        if self._session:
            self._session.__exit__(None, None, None)
            self._session = None

    def cancel(self):
        if self._session:
            self.controller.tools.desktop.release(self.key.run_id, "user_spoke")

    def _call(self, method, **params):
        if not self.current():
            raise Refused("interrupted")
        tools = self.controller.tools
        started = time.monotonic()
        result = View(tools.desktop.call(self.key, method, params, timeout=5, is_current=self.current))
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
        if self.view:
            if target != self.view["target"]:
                raise Refused("target_changed")
            if result.get("user_inputs") != self.view.get("user_inputs") and not self.read_only:
                raise Refused("user_paused")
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
        if self.view.get("user_inputs") is None:
            raise Refused("input_monitor_unavailable")
        return self._call("desktop_act", snapshot_id=self.view["snapshot_id"], **action.params)
