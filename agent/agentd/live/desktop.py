"""Resolve model intent against a pinned native window. No screen text is sent to another model."""
from dataclasses import dataclass
import re
import secrets
import time
import unicodedata

from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live.geometry import contains, overlaps, projection
from live.language import (NAVIGATION, click_words, draft_name, forbids_action, forbids_save, forbids_send, needs_save,
                           outside, read_only)
from tool_gateway.gateway import SessionKey

_FIELDS = {"AXTextField", "AXTextArea", "AXComboBox"}
_TOGGLES = {"AXCheckBox", "AXRadioButton", "AXSwitch"}
_PRESS = _TOGGLES | {"AXButton", "AXMenuButton", "AXPopUpButton", "AXLink", "AXMenuItem"}
_POSITIVE = re.compile(
    r"点|按|运行|执行|输入|填写|填入|填上|填进|填到|写入|插入|修改|编辑|设置为|设为|调整|改成|改为|替换|打开|关闭|勾选|加粗|粗体|居中|斜体|对齐|下划线|保存|选择|选中|滚|拖|翻页|"
    r"\b(?:click|press|type|write|select|fill|open|close|run|enter|save|insert|replace|bold|italic|underline|align|center|scroll|drag|"
    r"check|uncheck|enable|disable|turn on|turn off|set|change|modify|edit|update|configure|adjust|make)\b|"
    r"押し|クリック|書い|入力|実行|選択|置換|太字|下線|中央|開い|閉じ|保存|スクロール|ドラッグ", re.I)
_RISK = re.compile(
    r"发送|发出|发表|分享|外发|提交|发布|付款|支付|转账|购买|下单|订阅|删除|清空|移除|卸载|抹掉|销毁|授权|允许|"
    r"送信|投稿|支払|購入|注文|削除|消去|許可|"
    r"\b(?:send|submit|share|post|publish|buy|pay|purchase|place an order|transfer|checkout|delete|remove|erase|"
    r"trash|empty|uninstall|allow|approve|authorize|subscribe)\b", re.I)
_VALUE = re.compile(r", (?:Value|Title): (.*)$")
_LINE = re.compile(r"^\s*(\S+) (.+)$")


class Refused(Exception):
    """A reason safe to show or return to the engine."""

    def __init__(self, code, dispatched=None):
        super().__init__(code)
        self.code = code
        # False only when the shell refused before any native input began.
        self.dispatched = dispatched


# Never grant a write solely because the panel says 'act'. A draft can explicitly exclude submission.
_WRITE = re.compile(r"输入|填写|填入|填上|填进|填到|写入|草稿|插入|改成|改为|替换|编辑|修改|"
                    r"\b(?:type|write|draft|fill|enter|insert|replace|edit|modify|change|update)\b|入力|書い|置換", re.I)
_CLICK = re.compile(r"点|按|打开|关闭|加粗|居中|保存|选中|切换|选择|勾选|运行|"
                    r"\b(?:click|press|open|close|bold|center|select|save|toggle|run|check|uncheck|enable|disable|turn on|turn off)\b|"
                    r"クリック|押し|開い|閉じ|保存|選択", re.I)
_HANDOFF = re.compile(r"在后台|交给后台|转[到去]后台|后台帮我|\bin the background\b|バックグラウンドで", re.I)
_TAKEOVER = re.compile(r"我自己来|我来[吧做点操作]|(?:剩下|后面|接下来|居中).{0,6}我来|我接手|"
                       r"\b(?:i['’]?ll take over|let me (?:do it|take over)|i['’]?ll do (?:it|the rest) myself)\b|"
                       r"自分でや|私がや|引き継ぎます", re.I)


def takes_over(text):
    return bool(_TAKEOVER.search(outside(text)))


def background_request(text):
    return bool(_HANDOFF.search(outside(text)) and not read_only(text) and not takes_over(text))


def permits(text):
    goal = outside(text)
    return bool(goal and not read_only(text) and not takes_over(text) and
                (_POSITIVE.search(goal) or _RISK.search(goal) or background_request(text)))


def title_transfer(goal):
    """Recognize the two-window request even when its direction or destination is unsafe."""
    words = outside(goal)
    return bool(re.search(r"左|\bleft\b", words, re.I) and re.search(r"右|\bright\b", words, re.I)
                and re.search(r"标题|タイトル|\btitle\b", words, re.I)
                and re.search(r"填入|写入|复制|抄|填到|填进|输入|移入|転記|入力|コピー|"
                              r"\b(?:copy|type|write|fill|put|insert|paste)\b", words, re.I))


def copies_title(goal):
    """Only an explicitly unsent draft, with the source title before the destination."""
    if not title_transfer(goal) or not forbids_send(goal) or not draft_name(goal):
        return False
    words = outside(goal)
    title = re.search(r"(?:左|\bleft\b)[^左右,，。]{0,32}(?:标题|タイトル|\btitle\b)|"
                      r"\btitle\s+(?:of|from)\s+(?:the\s+)?left\b", words, re.I)
    target = re.search(r"右|\bright\b", words, re.I)
    return bool(title and target and title.end() <= target.start())


def check_intent(command, goal, granted=False):
    """granted: the router said act, so no verb in goal is needed; every prohibition in it still holds."""
    if not (granted or permits(goal)) or background_request(goal) or granted and (takes_over(goal) or forbids_action(goal)):
        raise Refused("read_only")
    if title_transfer(goal) and not copies_title(goal):
        raise Refused("source")
    named_request = click_words(goal)
    op = command.op
    if op in ("insert", "fill") and not granted and not _WRITE.search(outside(goal)) and not copies_title(goal):
        raise Refused("read_only")
    goal = outside(goal)
    if op in ("click", "right", "double") and forbids_save(goal):
        # The only exception is an explicitly named navigation button, bound by AX.
        label = canonical(command.args[-1])
        if op != "click" or len(command.args) != 1 or label not in NAVIGATION or label not in canonical(named_request):
            raise Refused("read_only")
    if op in ("click", "right", "double") and (not granted and not _CLICK.search(goal) and not _RISK.search(goal) or
            forbids_send(goal) and _RISK.search(command.args[-1])):
        raise Refused("read_only")
    if op == "key":
        key = command.args[0]
        if key in ("cmd+a", "ctrl+a") and not re.search(r"全选|すべて選択|select all", goal, re.I):
            raise Refused("read_only")
        if (forbids_send(goal) or forbids_save(goal)) and key.endswith("return"):
            raise Refused("read_only")
        if key.endswith("+s") and not needs_save(goal):
            raise Refused("read_only")
    if (op == "drag" or op == "scroll" and not granted) and not re.search(r"滚|拖|翻页|\b(?:drag|scroll)\b|スクロール|ドラッグ", goal, re.I):
        raise Refused("read_only")


def explicit_result(goal):
    match = re.search(r"""(?:显示|看到|出现|shows?|see|表示)\s*[「“‘"']([^」”’"'\n]{1,80})[」”’"']""",
                      goal or "", re.I)
    return match[1] if match else None


def canonical(s):
    return "".join(unicodedata.normalize("NFKC", s).casefold().split())


def quoted_values(goal):
    quoted = re.findall(r"(?:改成|改为|替换(?:为|成)|输入|填入|填写|写入|插入|置換|入力|(?:\b(?:type|enter|write|insert|with)))\s*"
                        r"(?:「([^」]+)」|“([^”]+)”|\"([^\"]+)\")", goal, re.I)
    return tuple(part for captures in quoted for part in captures if part)


def literal(text, goal):
    """Compare a dictated literal with independently transcribed spelling. Disagreement needs review."""
    quoted = quoted_values(goal)
    if quoted:
        return text in quoted
    if text and text in goal and not re.fullmatch("[a-zA-Z0-9-]+", text):
        return True
    if re.search(r"大写|大文字|\buppercase\b", goal, re.I) and text.upper() != text:
        return False
    if re.search(r"小写|小文字|\blowercase\b", goal, re.I) and text.lower() != text:
        return False
    parts = {"hyphen": "-", "dash": "-", "短横线": "-", "减号": "-", "横杠": "-", "space": " ", "空格": " "}
    for number, word in enumerate("zero one two three four five six seven eight nine".split()):
        parts[word] = parts["零一二三四五六七八九"[number]] = str(number)
    normalized = unicodedata.normalize("NFKC", goal).casefold()
    normalized = re.sub(r"\b[a-z]+\b|短横线|减号|横杠|空格|[零一二三四五六七八九]",
                        lambda m: parts.get(m[0], m[0]), normalized)
    normalized = re.sub(r"(?:\s*[,、]\s*|\s*-\s*)", lambda m: "-" if "-" in m[0] else "", normalized)
    normalized = re.sub(r"(?<=\d)\s+(?=\d)", "", normalized)
    s = canonical(text)
    return bool(re.fullmatch("[a-z0-9-]+", s)) and re.search(
        rf"(?<![a-z0-9-]){re.escape(s)}(?![a-z0-9-])", normalized) is not None


def _local(frame, x, y):
    transform = projection(frame, x, y, input_point=True)
    if not transform:
        raise Refused("outside_target")
    ox, oy, sx, sy = transform
    x, y = ox + x * sx, oy + y * sy
    focus = frame.get("focus") or frame["bounds"]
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


def controls(view):
    """Use only full, redacted native observations. Line numbers are scoped to their own snapshot."""
    lines = {m[1]: m[2] for line in view["tree"].splitlines() if (m := _LINE.match(line))}
    for e in view["elements"]:
        key = e["element_id"]
        line = re.sub(r"(?: \((?:collapsed|expanded|selected|disabled)\))+$", "", lines.get(key, ""))
        line = line.partition(", Description: ")[0]
        value = _VALUE.search(line)
        head = line[:value.start()] if value else line
        role = re.sub(r"(?<!^)([A-Z])", r" \1", e["role"].removeprefix("AX")).lower()
        label = head.removeprefix(role + " ") if head != role else ""
        yield Control(key, e["role"], e.get("bounds"), label, value[1] if value else "",
                      e.get("enabled", True), "AXPress" in e.get("actions", []))


def named(view, title):
    return _named(controls(view), title)


def _named(items, title):
    name = canonical(title)
    return [c for c in items if name and (c.role in _PRESS or c.pressable) and canonical(c.label) == name]


def peak_target(view, frame, goal, bars):
    """Bind a single measured plot to its visible native title, never to later button text."""
    if not bars or view.get("truncated"):
        raise Refused("chart_uncertain")
    chart, peak = bars
    if not contains(dict(x=0, y=0, width=frame["width"], height=frame["height"]), **chart) or \
            not contains(chart, **peak) or peak["width"] > chart["width"] / 3 or peak["height"] < chart["height"] * .85:
        raise Refused("chart_uncertain")
    x, y = _local(frame, chart["x"], chart["y"])
    right, bottom = _local(frame, chart["x"] + chart["width"] - .25, chart["y"] + chart["height"] - .25)
    captions = []
    for item in controls(view):
        if item.role not in ("AXStaticText", "AXHeading") or not item.rect:
            continue
        title = re.split(r"\s*[/／|:：]\s*", item.value or item.label, maxsplit=1)[0].strip()
        header = item.rect
        if len(title) >= 2 and not title.isdecimal() and canonical(title) in canonical(goal) and \
                header["x"] <= right and x < header["x"] + header["width"] and \
                0 <= y - header["y"] <= 6 * header["height"]:
            captions.append(header)
    if len(captions) != 1:
        raise Refused("chart_uncertain")
    header = captions[0]
    guard = dict(x=min(header["x"], x), y=header["y"], to_x=right, to_y=bottom)
    return (peak["x"] + peak["width"] / 2, peak["y"] + peak["height"] / 2), guard


def mentioned(view, goal):
    """A local name from the request may correct a loose explanation, never break a tie."""
    query = canonical(goal or "")
    return [c for c in controls(view) if c.role in _PRESS and canonical(c.label) and canonical(c.label) in query and c.rect]


def visible(view, expected):
    """Do not match a substring, a button title, the input itself or a change to an unrelated node."""
    return any(c.role == "AXStaticText" and (c.value.strip() == expected or
               not c.value and c.label.strip() == expected) for c in controls(view))


def shows(view, text):
    """A static text or heading shows `text`, alone or as whole words of a longer line; never a button title."""
    found = re.compile(r"(?<!\w)" + r"\s+".join(map(re.escape, text.split())) + r"(?!\w)", re.I)
    return any(c.role in ("AXStaticText", "AXHeading") and found.search(c.value or c.label) for c in controls(view))


@dataclass(frozen=True)
class Action:
    params: dict
    rect: dict | None
    title: str = ""
    already: bool = False
    review: bool = False
    toggle: tuple | None = None
    switch: bool | None = None


# The helpers describe native controls with their own localized accessibility titles.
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


def format_requested(kind, goal):
    words = outside(goal)
    return any((re.search(r"\b" + re.escape(name) + r"\b", words, re.I) if name.isascii()
                else canonical(name) in canonical(words)) for name in FORMATS[kind])


def toggled(c):
    if c.value.casefold() in ("true", "1", "on", "yes"):
        return True
    if c.value.casefold() in ("false", "0", "off", "no"):
        return False
    return None


def switch_verified(action, after):
    matches = named(after, action.title)
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == action.switch


def wants_off(goal):
    return bool(re.search(r"取消|关闭|关掉|去掉|停用|オフ|解除|\b(?:turn off|uncheck|disable|switch off)\b", goal or "", re.I))


def format_controls(view, kind):
    return [c for c in controls(view) if c.role in _TOGGLES and formatting(c.label) == kind]


def format_action(view, kind, desired, goal):
    if not format_requested(kind, goal):
        raise Refused("read_only")
    if not view.get("selected_text"):
        raise Refused("focus")
    remove = bool(re.search(r"取消|去掉|解除|移除|去除|\b(?:remove|unbold|uncheck|disable)\b", goal, re.I))
    if desired == remove or not desired and kind in ("left", "right", "center"):
        raise Refused("read_only")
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
    if any(contains(c.rect, *point) and c.role in _PRESS for c in controls(view)):
        raise Refused("not_found")
    return None


def window_title(view):
    names = [c.label for c in controls(view) if c.role == "AXWindow" and c.label]
    return names[0] if len(names) == 1 else ""


def draft_field(view, goal):
    name = canonical(draft_name(goal) or "")
    aliases = {"草稿", "下書き", "draft"}
    allowed = aliases if name in aliases else {name}
    fields = [c for c in controls(view) if c.role in ("AXTextField", "AXTextArea")]
    candidates = [c for c in fields if canonical(c.label) in allowed]
    if not name or len(candidates) != 1 or view.get("truncated"):
        raise Refused("ambiguous")
    field = candidates[0]
    if not field.enabled or not field.rect or re.search(r"搜索|筛选|検索|\b(?:search|filter)\b", field.label, re.I):
        raise Refused("source")
    return field


def same_selection(before, now):
    return all(before.get(k) == now.get(k) for k in ("selected_text", "selection_start", "selection_length"))


def edit_anchor(view):
    """The editor and selection the user referred to. Keep unrelated timers and selection highlights out of the comparison."""
    focused = view.get("focused")
    field = next((c for c in controls(view) if c.id == focused and c.role in _FIELDS), None)
    return (view["target"], window_title(view), focused, field, view.get("selected_text"),
            view.get("selection_start"), view.get("selection_length"))


def edit_changes(before, now):
    names = ("target", "title", "focus", "field", "selection", "start", "length")
    return [key for key, a, b in zip(names, edit_anchor(before), edit_anchor(now)) if a != b]


def same_edit(before, now):
    return not edit_changes(before, now)


_CLOCK = re.compile(r"(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d{1,6})?(?: [AP]M)?", re.I)


def same_review(before, after, action):
    """Keep full authority over controls and selection. A distant ticking clock is not a new canvas."""
    return same_edit(before, after) and _same_controls(before, after, action)


def _same_controls(before, after, action):
    """Compare the visible controls independently of the caller's focus checks."""
    if before.get("truncated") or after.get("truncated"):
        return False
    old = {c.id: c for c in controls(before)}
    new = {c.id: c for c in controls(after)}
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


def same_page_after_press(before, after, now, pressed, action):
    """A button that disables itself can return focus to its page just after readback.
    Check all three snapshots and the opposite change on the next named button."""
    # The first read can still show the pre-press caret, or briefly the disabled button.
    # Never accept a new editor, selection, user input or a change to the field's value.
    if after.get("focused") == pressed.params["element_id"]:
        if edit_changes(after, now) != ["focus"]:
            return False
    elif not edit_anchor(after)[3] or not same_edit(before, after) or now.get("selection_start") not in (None, 0):
        return False
    inputs = before.get("user_inputs")
    title = window_title(before)
    if inputs is None or not title or title != window_title(after):
        return False
    context = None
    for view, initial in ((before, True), (after, False), (now, False)):
        if view.get("truncated") or view.get("selected_text") or view.get("selection_length") or \
                view.get("user_inputs") != inputs or view["target"] != before["target"]:
            return False
        items = list(controls(view))
        pages = [c for c in items if c.role == "AXWebArea"]
        if len(pages) != 1 or pages[0].pressable or pages[0].id != now.get("focused"):
            return False
        current = pages[0], [c for c in items if c.role in _FIELDS]
        if context and current != context:
            return False
        context = current
        for step, enabled in ((pressed, initial), (action, not initial)):
            candidates = _named(items, step.title)
            if len(candidates) != 1:
                return False
            button = candidates[0]
            if button.role != "AXButton" or button.id != step.params["element_id"] or \
                    button.rect != step.rect or button.enabled != enabled:
                return False
    return _same_controls(after, now, action)


def same_document_after_edit(before, now):
    """AX element numbers are snapshot-local. Rebind only for a verified edit's Save,
    with an exact and unique focused editor in each fresh observation."""
    if not window_title(before) or any(v.get("truncated") or v.get("user_inputs") is None for v in (before, now)):
        return False
    if before["user_inputs"] != now["user_inputs"] or set(edit_changes(before, now)) - {"field", "focus"}:
        return False
    fields = []
    for v in (before, now):
        field = edit_anchor(v)[3]
        if not field or not field.rect or field.role != "AXTextArea" or not field.enabled:
            return False
        # Never use an old element id to send the action.
        peers = [c for c in controls(v) if (c.role, c.label, c.rect) == (field.role, field.label, field.rect)]
        if len(peers) != 1:
            return False
        fields.append((field.role, field.label, field.rect, field.value, field.pressable))
    return fields[0] == fields[1]


def projected_editor(view, text):
    """Code editors can auto-pair delimiters and indent even a single multi-character keyboard event.
    Their projected accessibility text is not an editable representation of the document."""
    application = view["target"].get("bundle_id", "").casefold()
    return application in ("com.microsoft.vscode", "com.microsoft.vscodeinsiders", "code.exe", "code - insiders.exe",
                           "com.todesktop.230313mzl4w4u92", "cursor.exe", "com.vscodium", "vscodium.exe") and \
        any(c in text for c in "\n\r\t{}[]()\"'" + chr(96))


def named_field(goal):
    """Only the name in an explicit field instruction. Neither replacement text nor screen content can select a field."""
    matches = re.findall(
        r"(?:在|向|往)\s*([^，。；,;\n…]{1,80}?)\s*(?:输入框中?|栏中?|字段中?)?\s*(?:输入|填入|填写|写入)|"
        r"\bfill\s+(?:in\s+)?(?:the\s+)?([^,.;\n…]{1,80}?)\s+(?:field\s+)?with\b|"
        r"(?:^|[、。])\s*([^、。\n…]{1,80}?)\s*(?:欄)?に(?:入力|記入)", outside(goal), re.I)
    names = [canonical(value) for match in matches for value in match if value.strip()]
    if len(names) > 1:
        raise Refused("ambiguous")
    return names[0] if names else None


def resolve(command, frame, view, goal):
    """Point replies can snap to a unique title. Input coordinates are always local to the granted window."""
    op, args = command.op, command.args
    text = args[-1]
    if op == "format":
        return format_action(view, *args, goal)
    if op == "click" and (kind := formatting(text)) and format_requested(kind, goal):
        return format_action(view, kind, not re.search(r"取消|去掉|解除|remove|unbold", goal, re.I), goal)
    if op == "key":
        *mods, key = args[0].split("+")
        if mods in (["cmd"], ["ctrl"]) and key in ("a", "s", "b", "i", "u") and mods[0] != SHORTCUT_MODIFIER:
            raise Refused("unsupported")
        if mods == [SHORTCUT_MODIFIER] and key in ("b", "i", "u"):
            kind = {"b": "bold", "i": "italic", "u": "underline"}[key]
            return format_action(view, kind, not re.search(r"取消|去掉|解除|移除|去除|remove|unbold", goal, re.I), goal)
        risk = not (mods == [SHORTCUT_MODIFIER] and key in ("a", "s"))
        return Action({"action": "key", "key": key, "modifiers": mods}, None, args[0], review=risk)
    if op == "insert":
        focus = next((c for c in controls(view) if c.id == view.get("focused")), None)
        if not focus or not focus.enabled or focus.role not in _FIELDS:
            raise Refused("focus")
        if not view.get("selected_text") and re.search(r"选区|选中|选段|替换|选择的|selection|selected|replace|選択|置換", goal, re.I):
            raise Refused("focus")
        if projected_editor(view, text):
            raise Refused("manual")
        return Action({"action": "insert_text", "text": text}, focus.rect, review=not literal(text, goal))
    point = _local(frame, *args[:2]) if len(args) > 1 else None
    if op == "fill":
        fields = [c for c in controls(view) if c.role in _FIELDS and c.rect]
        name = named_field(goal)
        if name:
            fields = [field for field in fields if canonical(field.label) == name]
            if len(fields) == 1 and point and not contains(fields[0].rect, *point):
                raise Refused("target_changed")
        elif len(fields) > 1 and point:
            fields = [c for c in fields if contains(c.rect, *point)]
        if len(fields) != 1 or view.get("truncated"):
            raise Refused("ambiguous" if fields else "not_found")
        field = fields[0]
        if field.role == "AXTextArea" and projected_editor(view, text):
            raise Refused("manual")
        if field.role == "AXTextArea" and (view.get("selected_text") or field.value):
            raise Refused("focus")
        if not field.enabled:
            raise Refused("disabled")
        return Action({"action": "set_value", "element_id": field.id, "text": text}, field.rect,
                      already=field.value == text, review=not literal(text, goal) or bool(field.value) or field.role == "AXComboBox")
    if op in ("click", "right", "double"):
        button = _button(view, text, point)
        if button:
            label = button.label
            if forbids_send(goal) and _RISK.search(label):
                raise Refused("read_only")
            direct = mentioned(view, goal)
            if direct and button not in direct:
                raise Refused("read_only")
            desired = None
            if button.role in _TOGGLES:
                state = toggled(button)
                if state is None:
                    raise Refused("ambiguous")
                desired = not state if re.search(r"切换|\btoggle\b", goal, re.I) else not wants_off(goal)
            satisfied = desired is not None and toggled(button) == desired
            review = bool(canonical(label) not in canonical(goal) or _RISK.search(label) or _RISK.search(goal) and
                          re.search(r"确认|确定|確認|続行|\b(?:ok|confirm|yes|continue)\b", label, re.I))
            if op == "click" and button.pressable:
                return Action({"action": "press", "element_id": button.id}, button.rect, text, satisfied, review,
                              switch=desired)
            box = button.rect
            point = (box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        else:
            box, review = None, True
        action = {"click": "click", "double": "double_click", "right": "right_click"}[op]
        x, y = point
        return Action({"action": action, "x": x, "y": y}, box or spot(x, y), text,
                      already=bool(button and satisfied), review=review, switch=desired if button else None)
    x, y = point
    if op == "scroll":
        return Action({"action": "scroll", "x": x, "y": y, "delta_y": args[2]}, spot(x, y))
    if op == "drag":
        to_x, to_y = _local(frame, *args[2:])
        return Action({"action": "drag", "x": x, "y": y, "to_x": to_x, "to_y": to_y}, spot(to_x, to_y),
                      review=True)
    raise Refused("unsupported")


def insertion_verified(before, after, text):
    """An editor can rebuild its accessibility view, including the line IDs, during insertion."""
    def focus(view):
        return next((c for c in controls(view) if c.id == view.get("focused") and c.role in _FIELDS), None)
    old, new = focus(before), focus(after)
    selected = before.get("selected_text")
    if not old or not new or old.role != new.role or old.label != new.label or after.get("selected_text"):
        return False
    if not selected:
        return not old.value and new.value == text.replace("\n", "\\n")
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
        self.key = SessionKey("character", "live-" + secrets.token_hex(10), None)
        self.target = {k: frame[k] for k in ("pid", "window_id")}
        self.bounds = frame.get("focus") or frame["bounds"]
        self.view = None
        self.entered = False

    def acquire(self):
        if not self.target["pid"] or self.controller is None or self.controller.busy():
            raise Refused("unavailable")
        self._session = self.controller.tools.session(self.key)
        self._session.__enter__()
        self.entered = True
        self.observe()

    def close(self):
        if self.entered:
            self._session.__exit__(None, None, None)
            self.entered = False

    def cancel(self):
        if self.entered:
            self.controller.tools.desktop.release(self.key.run_id, "user_spoke")

    def _call(self, method, **params):
        if not self.current():
            raise Refused("interrupted")
        tools = self.controller.tools
        tools.verdict(self.key.run_id, method, tools.policy.desktop("character", method))
        started = time.monotonic()
        result = tools.desktop.computer_call(self.key, method, params, timeout=5, is_current=self.current)
        if self.journal:
            if method == "desktop_observe":
                self.journal.elapsed("native_observe", started)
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
                          watch_input=True, include_text=True)

    def perform(self, action):
        if self.read_only:
            raise Refused("read_only")
        if not plugins.on("computer_use"):
            raise Refused("computer_use_off")
        if self.view.get("user_inputs") is None:
            raise Refused("input_monitor_unavailable")
        return self._call("desktop_act", snapshot_id=self.view["snapshot_id"], **action.params)
