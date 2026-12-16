"""Local feedback on the user's step. Native reads stay here and never enter the provider's history."""
from live.desktop import FORMATS, format_controls, formatting, same_selection, toggled, wants_off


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


def progress(receipts, language):
    done = [_name(r["format"], language) for r in receipts if r.get("verified") and r.get("format") in _LABELS]
    if done:
        return "✓ " + " · ".join(dict.fromkeys(done))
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
        self.desired = not wants_off(goal)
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
