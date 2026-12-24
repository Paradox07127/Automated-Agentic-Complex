import random
import time

from infra.platform import on_ac_power
from motion.catalog import prompt_key
from motion.performer import longest_ago
from traces.trace_store import new_trace_id

SOURCE = "ambient"
AMBIENT_EVERY = 600.0  # seconds from one generation attempt, done or failed, to the next
AMBIENT_MAX = 4
AMBIENT_SHARE = 0.5
AMBIENT_SECONDS = (3.0, 4.0)
AMBIENT_PROMPTS = (
    "A person stretches both arms up over the head, then lowers them.",
    "A person clasps the hands behind the back and sways from side to side.",
    "A person clasps the hands together in front of the chest and sways.",
    "A person raises the right hand to the back of the head.",
    "A person rubs the hands together in front of the body.",
    "A person raises both hands to the chest and bounces on the toes.",
    "A person dances happily in place.",
)


class Ambient:
    def __init__(self, performer, driver, generation, stage, *, power=on_ac_power, clock=time.monotonic, rng=None):
        """power() -> on AC power, None when unknown."""
        self.performer, self.driver, self.generation, self.stage = performer, driver, generation, stage
        self.power, self.clock, self.rng = power, clock, rng or random.Random()
        self._tried = None  # clock time of the last generation attempt
        self._skipped = None
        self._level = None

    def _driver(self):
        try:
            return self.driver()
        except ValueError:
            return None

    def tick(self, s, facts, level):
        self._level = level
        if level == "offstage":
            return
        if self._tried is not None and self.clock() - self._tried < AMBIENT_EVERY:
            return
        reason = self._skip(s, facts)
        rows = [row for row in self.performer.library_rows() if row["source"] == SOURCE] if reason is None else []
        if reason is None and sum(not row["kept"] for row in rows) >= AMBIENT_MAX:
            reason = "library_full"
        if reason is None:
            counts = [sum(row["key"] == prompt_key(prompt) for row in rows) for prompt in AMBIENT_PROMPTS]
            prompt = AMBIENT_PROMPTS[counts.index(min(counts))]
            trace_id = new_trace_id()

            def done(motion_id, failed, ms):
                self._trace(trace_id, {"motion_id": motion_id, "ms": ms} if failed is None else {"failed": failed, "ms": ms})
            self._tried, self._skipped = self.clock(), None
            self._trace(trace_id, {"started": True})  # before the thread's own trace
            parts = [(prompt, self.rng.uniform(*AMBIENT_SECONDS))]
            if self.performer.generate_variant(parts, SOURCE, done, self._kept):
                return
            reason = "generating"
        if reason != self._skipped:
            self._skipped = reason
            self._trace(new_trace_id(), {"skipped": reason})

    def _kept(self):
        return self._level != "offstage" and self.stage() != "offstage" \
            and self._driver() == "generated" and self.performer.settings.ambient

    def _skip(self, s, facts):
        if self._driver() != "generated":
            return "backend"
        if not self.performer.settings.ambient:
            return "setting_off"
        if self.performer.service_url is None:
            return "no_service"
        if facts["presence"] != "active":
            return "away"
        if s["typing"] or facts["typing"]:
            return "typing"
        if facts["meeting"]:
            return "meeting"
        if s["activity"] == "gaming":
            return "game"
        if s["fullscreen"]:
            return "fullscreen"
        if s["speaking"] or s["voicing"] or s["user_speaking"]:
            return "turn"
        if self.performer.generating():
            return "generating"
        if self.power() is not True:
            return "power"
        return None

    def play(self, offer):
        """A favorite taken from a video needs no motion generation."""
        generated = self._driver() == "generated" and self.performer.settings.ambient
        rows = [row for row in self.performer.library_rows()
                if (row["kept"] and row["source"] == "capture" or generated and (row["source"] == SOURCE or row["kept"]))
                and row["checks"] == [] and self.performer.fits(row.get("path"))]
        if not rows or self.rng.random() >= AMBIENT_SHARE:
            return False
        row = min(rows, key=longest_ago)
        played = self.performer.play_kept(row["id"], self.generation(), source="tick", offer=offer)
        return bool(played and played["accepted"])

    def _trace(self, trace_id, attrs):
        self.performer.trace("motion.ambient", trace_id, attrs=attrs)
