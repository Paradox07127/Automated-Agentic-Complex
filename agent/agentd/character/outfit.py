"""What of her clothes is off, and what the user's hand did to them of late. It is kept in memory alone."""
from collections import deque
from functools import lru_cache
import json
from pathlib import Path
import random
import re
import threading
import time

from character.routes import looks_settings_of
from character_library import PackageError

AGENTD = Path(__file__).resolve().parents[1]
AGAIN = 5 * 60.0  # seconds without a pull after which the next one surprises her
TUGS, TUGS_IN = 5, 120.0  # so many pulls in so many seconds are enough for her, and so are
TUGGED_FOR = 30.0  # as many seconds of pulling since the one that surprised her
STILL = 8.0  # seconds the hand is still before she says something
SAYS_EVERY, SAYS_SHARE = 10 * 60.0, 1 / 3
PAIRS = ("sock", "shoe", "glove", "sleeve")
NAMED = (*PAIRS, "coat")
SIDES = {frozenset({"left_arm"}): "left arm", frozenset({"right_arm"}): "right arm", frozenset({"left_arm", "right_arm"}): "arms",
         frozenset({"left_leg"}): "left leg", frozenset({"right_leg"}): "right leg", frozenset({"left_leg", "right_leg"}): "legs"}
# an engine's session keeps what earlier messages were told
TOLD = "As of this message, this is off of what you wear: {}. The rest is on, and a message without such a line finds all of it on. You answer by this " \
       "when the user asks what you wear or speaks of it; otherwise it goes without saying."


@lru_cache(maxsize=1)
def _kinds():
    """(kind, what names it) of the tool that finds the garments in a model; its first word for a name holds."""
    folder = next(p for p in (AGENTD.parent / "content", AGENTD.parents[1] / "characters" / "agentic_complex_build") if p.is_dir())
    rules = json.loads((folder / "garments" / "rules.json").read_text(encoding="utf-8"))
    return tuple((kind, re.compile(pattern, re.I)) for kind, pattern in rules["garmentNames"].items())


def kind_of(name):
    """One of NAMED, None for any other name."""
    kind = next((kind for kind, pattern in _kinds() if pattern.search(name)), None)
    return kind if kind in NAMED else None


def kinds(server, character, appearance):
    """{switch id: its kind} of that look of hers."""
    try:
        table = looks_settings_of(server, server.characters.package(character))[1]
    except (PackageError, ValueError):
        return {}
    return {s["id"]: kind for s in table["appearances"].get(appearance, {}).get("settings", ()) if (kind := kind_of(s.get("name", "")))}


def _name(kind, garments):
    """What a pair, or several of the same kind and place, are called."""
    limbs = frozenset(limb for g in garments for limb in g["limbs"])
    if kind in PAIRS:
        sides = {limb.partition("_")[0] for limb in limbs}
        return f"your {sides.pop()} {kind}" if len(sides) == 1 else f"both your {kind}s" if sides else f"your {kind}"
    if kind is not None:
        return f"your {kind}"
    place = f" on your {SIDES[limbs]}" if limbs in SIDES else ""
    return ("a piece" if len(garments) == 1 else "pieces") + " of clothing" + place


def named(garments, kinds):
    """[(what a model is told it is, its garments)], a pair as one. No name by the model's author is passed on."""
    groups = {}
    for g in garments:
        kind = kinds.get(g["switch"])
        groups.setdefault((kind, g["switch"]) if kind else (None, *g["limbs"]), []).append(g)
    return [(_name(key[0], group), group) for key, group in groups.items()]


def listed(off, kinds):
    """The words for off, as C3's garments has it."""
    return ", ".join(f"{what}{' (on the floor)' if floor else ''}"
                     for floor in (True, False) for what, _ in named([o["garment"] for o in off if o["floor"] == floor], kinds))


class Outfit:
    def __init__(self, on_stage, clock=time.time, rng=random):
        """on_stage() -> the character whose clothes the user can take, None while none is shown or the plug-in is off."""
        self._on_stage, self._clock, self._rng = on_stage, clock, rng
        self._lock = threading.Lock()
        self._said_at = float("-inf")
        self._clear(None)

    def _clear(self, character):
        self.character, self.appearance, self.off, self._kinds = character, None, [], {}
        self._pulls, self._last_pull = deque(maxlen=TUGS), float("-inf")
        self._pulling_since, self._pulled_for, self._had_enough = None, 0.0, False
        self._held, self._touched_at, self._changed = None, float("-inf"), {}

    def take(self, character, body, kinds):
        """body: C3's garments of the character who runs. kinds: of its look. What her mood takes of it, oldest first; nothing
        while she is not on stage, and then only how her clothes are is kept."""
        with self._lock:
            now = self._clock()
            if character != self.character:
                self._clear(character)
            self.appearance, self.off, self._kinds = body["appearance"], body["off"], kinds
            before, self._held = self._held, body["held"]
            hand = [c for c in body["changes"] if c["by"] == "hand"]
            if self._on_stage() != character:
                self._pulling_since, self._changed = None, {}
                return []
            if hand or self._held != before:
                self._touched_at = now
            felt = []
            for change in hand:
                if change["what"] == "pulled":
                    self._stop_pulling(now)
                    if now - self._last_pull >= AGAIN:
                        felt.append("tug")
                        self._pulls.clear()
                        self._pulled_for, self._had_enough = 0.0, False
                    self._pulls.append(now)
                    self._last_pull = self._pulling_since = now
                else:
                    self._changed[change["garment"]["id"]] = change
            if any(c["what"] == "on" for c in hand):
                felt.append("dressed")
            if self._held is None or self._held in {o["garment"]["id"] for o in self.off}:
                self._stop_pulling(now)
            return felt + self._enough(now)

    def _stop_pulling(self, now):
        if self._pulling_since is not None:
            self._pulled_for += now - self._pulling_since
            self._pulling_since = None

    def _enough(self, now):
        """Once until AGAIN has passed without a pull."""
        pulled = self._pulled_for + (0 if self._pulling_since is None else now - self._pulling_since)
        if self._had_enough or not (len(self._pulls) == TUGS and now - self._pulls[0] <= TUGS_IN or pulled >= TUGGED_FOR):
            return []
        self._had_enough = True
        return ["tug_annoyed"]

    def tick(self):
        """What her mood takes of a pull that goes on."""
        with self._lock:
            return [] if self.character is None or self._on_stage() != self.character or self._pulling_since is None else self._enough(self._clock())

    def remark(self):
        """(the words for what came off, for what is back on) since she last had an answer, once the hand is still; None for none, and when she
        lets it pass."""
        with self._lock:
            now = self._clock()
            if not self._changed or self._held is not None or now - self._touched_at < STILL:
                return None
            changed, self._changed = self._changed, {}
            off = [o for o in self.off if changed.get(o["garment"]["id"], {}).get("what") == "off"]
            gone = {o["garment"]["id"] for o in self.off}
            on = [{"garment": c["garment"], "floor": False} for ident, c in changed.items() if c["what"] == "on" and ident not in gone]
            if self._on_stage() != self.character or not (off or on) or now - self._said_at < SAYS_EVERY or self._rng.random() >= SAYS_SHARE:
                return None
            return listed(off, self._kinds), listed(on, self._kinds)

    def said(self):
        """She says it."""
        with self._lock:
            self._said_at = self._clock()

    def told(self):
        """What a model is told of it in a talk; "" while all of it is on."""
        with self._lock:
            return TOLD.format(listed(self.off, self._kinds)) if self._on() and self.off else ""

    def lacks(self, character, appearance):
        """[(what it is, whether it lies on the floor, its garments)] of what is off, for that look of hers."""
        with self._lock:
            if not self._on() or (character, appearance) != (self.character, self.appearance):
                return []
            return [(what, floor, garments) for floor in (True, False)
                    for what, garments in named([o["garment"] for o in self.off if o["floor"] == floor], self._kinds)]

    def _on(self):
        return self.character is not None and self._on_stage() == self.character
