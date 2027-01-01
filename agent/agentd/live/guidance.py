"""The short lines that name her steps."""


def localized(language, zh, en, ja):
    return {"en": en, "ja": ja}.get(language, zh)


_KINDS = {"click": "press", "double": "double", "right": "right", "type": "fill", "key": "key", "drag": "drag", "open": "open"}
DONE = {
    "press": ("点了「{}」", "Clicked “{}”", "「{}」を押しました"),
    "double": ("双击了「{}」", "Double-clicked “{}”", "「{}」をダブルクリックしました"),
    "right": ("右键点了「{}」", "Right-clicked “{}”", "「{}」を右クリックしました"),
    "fill": ("输入了文字", "Typed the text", "文字を入力しました"),
    "open": ("打开了「{}」", "Opened “{}”", "「{}」を開きました"),
    "key": ("按了{}", "Pressed {}", "{}を押しました"),
    "drag": ("拖好了", "Dragged it", "ドラッグしました"),
    None: ("这一步操作过了", "I did that step", "この操作をしました"),
}


def one_line(action, title):
    """What a step is at, as one short line."""
    title = " ".join("".join(c if c.isprintable() else " " for c in title or "").split())
    if action == "key":
        title = "+".join(part[:1].upper() + part[1:] for part in title.split("+"))
    return title if len(title) <= 24 else title[:23] + "…"


def narrated(action, title):
    """(kind, short one-line title); None for a step she does not name."""
    kind = _KINDS.get(action)
    return kind and (kind, one_line(action, title))


def progress(steps, language):
    return "✓ " + " · ".join(localized(language, *DONE[kind if title or kind in ("drag", "fill") else None]).format(title)
                             for kind, title in steps[-3:]) if steps else ""
