"""Constrain a model's streamed actions to the effects explicitly requested in this turn."""
import re

from infra.platform import SHORTCUT_MODIFIER
from live.commands import Command
from live.desktop import FORMATS, Refused
from live.language import needs_edit, needs_save, outside


def save_key(command):
    return command.op == "key" and command.args == (SHORTCUT_MODIFIER + "+s",)


def _formats(text):
    found = []
    for kind, names in FORMATS.items():
        for name in names:
            pattern = re.escape(name)
            if name.isascii():
                pattern = r"\b" + pattern + r"\b"
            at = re.search(pattern, text, re.I)
            if at:
                found.append((at.start(), kind))
                break
    return tuple(kind for _, kind in sorted(found))


class Effects:
    """Only independent style changes on one selection can be reordered. Never invent a style or repeat a write."""

    def __init__(self, text):
        words = outside(text)
        self.styles = _formats(words)
        self.edit = needs_edit(text)
        self.save = needs_save(text) and (self.edit or bool(self.styles))
        self.saved = False
        self.edited = False
        self.completed = set()
        self.pending = {}

    def missing(self):
        return not set(self.styles) <= self.completed or (self.edit and not self.edited)

    def before(self, command):
        if save_key(command) and self.save and self.missing():
            raise Refused("missing_steps")
        if self.saved and (command.op in ("format", "insert", "fill") or save_key(command)):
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
        if save_key(command) and receipt.get("sent"):
            self.saved = True
        if not receipt.get("verified"):
            return
        if receipt.get("format"):
            self.completed.add(receipt["format"])
        if command.op in ("insert", "fill"):
            self.edited = True

    def final_save(self, frame_seq, revision):
        # Only an explicit save after verified changes. The caller re-observes the active document,
        # checks the user-input counter and obtains a fresh snapshot before dispatch.
        if self.save and not self.saved and not self.missing() and (self.edited or self.completed):
            return Command("key", (SHORTCUT_MODIFIER + "+s",), frame_seq, revision)
        return None
