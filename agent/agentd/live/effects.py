"""Constrain a model's streamed actions to the effects explicitly requested in this turn."""
import re

from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import FORMATS, Refused, canonical, format_at, formatting, quoted_values
from brain.request_bounds import needs_edit, needs_save, outside


def save_key(command):
    return command.op == "key" and command.args == (SHORTCUT_MODIFIER + "+s",)


def _saves(command):
    return save_key(command) or command.op == "click" and canonical(command.args[-1]) in ("save", "保存", "保存する")


def _formats_after(command):
    """A format by op, by its shortcut or by a click on its label."""
    return command.op == "format" or command.op == "key" and command.args in (
        (SHORTCUT_MODIFIER + "+b",), (SHORTCUT_MODIFIER + "+i",), (SHORTCUT_MODIFIER + "+u",)) or \
        command.op == "click" and bool(formatting(command.args[-1]))


# These verbs also turn on settings or press keys ("Set Dark Mode on", "Press Enter"): alone they edit nothing.
_SETTING = re.compile(r"\b(?:set|change|update|enter)\b", re.I)
_TARGET = re.compile(r"\b((?:click|press|tap|open)\s+(?:on\s+)?(?:the\s+)?)(\w[\w'’ -]*?)"
                     r"(?=\s*(?:$|[,.;:!?，。；！？]|\b(?:and|then|or|to|in|on)\b))", re.I)


# A request that switches something on or off, or presses Enter, writes no text.
_SWITCH = re.compile(r"\b(?:set|change|update)\b[^.!?。！？]*\b(?:on|off|enabled|disabled)\s*[.!。！]?\s*$|"
                     r"\b(?:press|hit|tap)\s+(?:the\s+)?enter\b", re.I)


def _edits(text):
    """An edit verb with text to write. A setting verb that only switches or presses a key is none; spoken requests
    carry no quotes, so "Change the title to Hello" stays an edit."""
    plain = outside(text)
    return needs_edit(text) and (bool(quoted_values(text)) or not _SWITCH.search(plain.strip()) or
                                 needs_edit(_SETTING.sub(" ", plain)) or needs_edit(_SWITCH.sub(" ", plain.strip())))


def _unnamed(text):
    """Text without clicked or opened names that only contain a style word, such as "Bold Fonts folder"."""
    def name(match):
        label = re.sub(r"\s+(?:button|icon|control)$", "", match[2], flags=re.I)
        if formatting(label):
            return match[0]
        # A style button named before "for", "with" or "at" (Click Bold for the selection) is still that style.
        head = re.match(r"(.+?)\s+(?:for|with|at)\b", match[2], re.I)
        return match[1] + head[1] + " … " if head and formatting(head[1]) else match[1] + " … "
    return _TARGET.sub(name, text)


def _formats(text):
    text = _unnamed(text)
    found = []
    for kind, names in FORMATS.items():
        at = next((at for name in names if (at := format_at(name, text)) is not None), None)
        if at is not None:
            found.append((at, kind))
    return tuple(kind for _, kind in sorted(found))


class Effects:
    """Only independent style changes on one selection can be reordered. Never invent a style or repeat a write."""

    def __init__(self, text):
        words = outside(text)
        self.styles = _formats(words)
        self.edit = _edits(text)
        self.save = needs_save(text) and (self.edit or bool(self.styles))
        self.saved = False
        self.edits = max(1, len(quoted_values(text))) if self.edit else 0
        self.edited = 0
        self.completed = set()
        self.pending = {}

    def missing(self):
        return not set(self.styles) <= self.completed or self.edited < self.edits

    def before(self, command):
        if _saves(command) and self.save and self.missing():
            raise Refused("missing_steps")
        if self.saved and (command.op in ("insert", "fill") or _formats_after(command) or _saves(command)):
            raise Refused("missing_steps")
        if command.op != "format" or len(self.styles) < 2:
            if self.pending and command.op not in ("say", "wait"):
                raise Refused("missing_steps")
            yield command
            return
        kind = command.args[0]
        if kind not in self.styles:
            raise Refused("read_only")
        if kind in self.completed:
            return
        self.pending[kind] = command
        for wanted in self.styles:
            if wanted in self.completed:
                continue
            if wanted not in self.pending:
                break
            yield self.pending.pop(wanted)

    def applied(self, command, receipt):
        if _saves(command) and receipt.get("sent"):
            self.saved = True
        if not receipt.get("verified"):
            return
        if receipt.get("format"):
            self.completed.add(receipt["format"])
        if command.op in ("insert", "fill"):
            self.edited += 1

    def final_save(self, frame_seq, revision):
        # Only an explicit save after verified changes. The caller re-observes the active document,
        # checks the user-input counter and obtains a fresh snapshot before dispatch.
        if self.save and not self.saved and not self.missing() and (self.edited or self.completed):
            return Command("key", (SHORTCUT_MODIFIER + "+s",), frame_seq, revision)
        return None
