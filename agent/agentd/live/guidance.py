"""Local feedback on the user's step. Native reads stay here and never enter the provider's history."""
from live.desktop import FORMATS, desired_state, format_controls, formatting, same_selection, toggled


def _localized(language, zh, en, ja):
    return {"en": en, "ja": ja}.get(language, zh)


_LABELS = {
    "bold": ("加粗", "Bold", "太字"),
    "italic": ("斜体", "Italic", "斜体"),
    "underline": ("下划线", "Underline", "下線"),
    "left": ("左对齐", "Align left", "左揃え"),
    "center": ("居中", "Center", "中央揃え"),
    "right": ("右对齐", "Align right", "右揃え"),
}


def _name(kind, language):
    return _localized(language, *_LABELS[kind])


_KINDS = {"press": "press", "click": "press", "double_click": "double", "right_click": "right",
          "set_value": "fill", "insert_text": "fill", "key": "key", "drag": "drag"}
# Every line ends in one full stop; the bar drops it.
_ANNOUNCE = {
    "press": ("我来点「{}」。", "I'll click “{}”.", "「{}」を押します。"),
    "double": ("我来双击「{}」。", "I'll double-click “{}”.", "「{}」をダブルクリックします。"),
    "right": ("我来右键点「{}」。", "I'll right-click “{}”.", "「{}」を右クリックします。"),
    "fill": ("我来填「{}」。", "I'll fill in “{}”.", "「{}」に入力します。"),
    "key": ("我来按一下{}。", "I'll press {}.", "{}を押します。"),
    "drag": ("我来拖动一下。", "I'll drag it.", "ドラッグします。"),
    None: ("我来操作这一步。", "I'll do this step.", "この操作をします。"),
}
_DONE = {
    "press": ("点了「{}」。", "Clicked “{}”.", "「{}」を押しました。"),
    "double": ("双击了「{}」。", "Double-clicked “{}”.", "「{}」をダブルクリックしました。"),
    "right": ("右键点了「{}」。", "Right-clicked “{}”.", "「{}」を右クリックしました。"),
    "fill": ("填好了「{}」。", "Filled in “{}”.", "「{}」に入力しました。"),
    "key": ("按了{}。", "Pressed {}.", "{}を押しました。"),
    "drag": ("拖好了。", "Dragged it.", "ドラッグしました。"),
    None: ("这一步操作过了。", "I did that step.", "この操作をしました。"),
}


def narrated(action, title):
    """A desktop step as she names it: (kind, short one-line title), or None for a step she does not name."""
    kind = _KINDS.get(action)
    if kind is None:
        return None
    title = " ".join("".join(c if c.isprintable() else " " for c in title or "").split())
    if kind == "key":
        title = "+".join(part[:1].upper() + part[1:] for part in title.split("+"))
    return kind, title if len(title) <= 24 else title[:23] + "…"


def _line(table, step, language):
    kind, title = step
    return _localized(language, *table[kind if title or kind == "drag" else None]).format(title)


def announcement(step, language):
    return _line(_ANNOUNCE, step, language)


def done(step, language):
    return _line(_DONE, step, language)


def progress(receipts, language, steps=()):
    labels = [_name(r["format"], language) for r in receipts if r.get("verified") and r.get("format") in _LABELS]
    parts = [*dict.fromkeys(labels), *(done(step, language)[:-1] for step in steps[-3:])]
    if parts:
        return "✓ " + " · ".join(parts)
    return ""


def takeover_reply(receipts, language):
    verified = [r for r in receipts if r.get("verified") and r.get("sent") and r.get("actor") == "assistant"]
    pending = any(r.get("sent") is not False and not r.get("verified") for r in receipts)
    parts = []
    for step in verified:
        if step.get("format") in _LABELS:
            name = _name(step["format"], language)
            parts.append(_localized(language, f"「{name}」已经核对。", f"I verified {name}. ", f"「{name}」を確認しました。"))
    if verified and not parts:
        parts.append(_localized(language, "上一步已核对。", "I checked that step. ", "前の操作を確認しました。"))
    if pending:
        parts.append(_localized(language, "有一步还没核实。", "One or more steps are unconfirmed. ", "未確認の操作があります。"))
    parts.append(_localized(language, "接下来交给你。", "I'll leave the rest to you.", "続きはお任せします。"))
    return "".join(parts)


def _states(view):
    result = {}
    for kind in FORMATS:
        matches = format_controls(view, kind)
        if len(matches) == 1 and matches[0].rect and toggled(matches[0]) is not None:
            result[kind] = (matches[0].rect, toggled(matches[0]))
    return result


class Practice:
    """One formatting demonstration, checked only when the shell reports a user step."""

    def __init__(self, control, view, goal):
        self.kind = formatting(control.label)
        self.desired = desired_state(self.kind, goal)
        self.selection = {k: view.get(k) for k in ("selected_text", "selection_start", "selection_length")}
        self.inputs = view.get("user_inputs")
        self.before = _states(view)
        self.available = bool(self.selection["selected_text"] and self.inputs is not None and self.kind in self.before
                              and self.before[self.kind][1] != self.desired and not view.get("truncated"))

    def result(self, view, language):
        if not same_selection(self.selection, view) or view.get("truncated") or \
                view.get("user_inputs") in (None, self.inputs):
            return None
        after = _states(view)
        changed = [kind for kind, (rect, state) in self.before.items() if after.get(kind) == (rect, not state)]
        name = _name(self.kind, language)
        if self.kind in changed:
            return True, _localized(language, f"对了，「{name}」的状态已经变了。", f"That's it, {name} changed.",
                                    f"はい、「{name}」が切り替わりました。")
        if len(changed) == 1 and after.get(self.kind) == self.before[self.kind]:
            other = _name(changed[0], language)
            return False, _localized(language, f"刚才变的是「{other}」。「{name}」还没变，我标给你看。",
                                     f"{other} changed. {name} is still unchanged. I've marked it.",
                                     f"変わったのは「{other}」です。「{name}」はまだです。印を付けました。")
        return None
