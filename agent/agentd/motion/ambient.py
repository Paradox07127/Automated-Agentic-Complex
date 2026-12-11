"""Her ambient motions: with the generated backend, while the user is there and idle and the machine is on AC power,
she pre-generates one idle motion into her library now and then, never played at once; a restless fidget of the
Director's then plays one of them in place of the pack's fidget. The Director ticks it at each of Spatial's polls, which
stop while she is hidden; with motion_generation off it does nothing."""
import random
import time

from infra import plugins
from infra.platform import on_ac_power
from motion.performer import prompt_key
from traces.trace_store import new_trace_id

SOURCE = "ambient"  # the library rows it generates
AMBIENT_EVERY = 600.0  # seconds from one generation attempt, done or failed, to the next
AMBIENT_MAX = 4  # ambient rows of the current package version past which none is generated; under LIBRARY_LOOSE, so tries keep slots
AMBIENT_SHARE = 0.5  # share of restless fidgets that play a library motion
AMBIENT_SECONDS = (3.0, 4.0)
# Each moves the hands >= 0.25 m against the spine on two seeds; head-only, hands-on-hips and chin-rest prompts barely do.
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
        """performer: the Performer; driver() -> the current character's effective motion driver; generation() -> the
        current turn_generation; stage() -> user_now's stage now; power() -> on AC power, None when unknown."""
        self.performer, self.driver, self.generation, self.stage = performer, driver, generation, stage
        self.power, self.clock, self.rng = power, clock, rng or random.Random()
        self._tried = None  # clock time of the last generation attempt
        self._skipped = None  # the skip reason last traced, until a generation starts
        self._level = None  # the Director's level at the latest tick

    def _driver(self):
        try:
            return self.driver()
        except ValueError:  # no current character
            return None

    def _rows(self):
        return [row for row in self.performer.library_rows() if row["source"] == SOURCE]

    def tick(self, s, facts, level):
        """One of Spatial's polls: s its observe(), facts the server's situation(), level the Director's."""
        self._level = level
        if not plugins.on("motion_generation") or level == "offstage":
            return
        if self._tried is not None and self.clock() - self._tried < AMBIENT_EVERY:
            return
        reason = self._skip(s, facts)
        rows = self._rows() if reason is None else []
        if reason is None and len(rows) >= AMBIENT_MAX:
            reason = "library_full"
        if reason is None:
            counts = [sum(row["key"] == prompt_key(prompt) for row in rows) for prompt in AMBIENT_PROMPTS]
            prompt = AMBIENT_PROMPTS[counts.index(min(counts))]
            trace_id = new_trace_id()

            def done(motion_id, failed, ms):
                self._trace(trace_id, {"motion_id": motion_id, "ms": ms} if failed is None else {"failed": failed, "ms": ms})
            self._tried, self._skipped = self.clock(), None
            self._trace(trace_id, {"started": True})  # before the thread's own trace
            if self.performer.generate_variant(prompt, self.rng.uniform(*AMBIENT_SECONDS), SOURCE, done, self._kept):
                return
            reason = "generating"
        if reason != self._skipped:
            self._skipped = reason
            self._trace(new_trace_id(), {"skipped": reason})

    def _kept(self):
        """Whether a generation tick started may go on, asked while the service starts, which can take minutes, and
        once it is up."""
        return plugins.on("motion_generation") and self._level != "offstage" and self.stage() != "offstage" \
            and self._driver() == "generated" and self.performer.settings.ambient

    def _skip(self, s, facts):
        """Why no generation starts now, but for the library: None when none holds."""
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
        if facts["meeting"] or facts["category"] == "meeting" or s.get("activity") == "meeting":
            return "meeting"
        if facts["category"] == "game" or s.get("activity") == "gaming":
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
        """A restless fidget's library motion, with AMBIENT_SHARE: her ambient or kept row that passes the quality checks
        played longest ago (never played first), offered through offer(spec) -> (admitted, reason) as her own perform.
        Whether it went out; the Director plays the pack's fidget when the renderer rejects it."""
        if not plugins.on("motion_generation") or self._driver() != "generated" or not self.performer.settings.ambient:
            return False
        rows = [row for row in self.performer.library_rows()
                if (row["source"] == SOURCE or row["kept"]) and row["checks"] == []]
        if not rows or self.rng.random() >= AMBIENT_SHARE:
            return False
        row = min(rows, key=lambda row: (row["played"] is not None, row["played"] or row["created"]))
        played = self.performer.play_kept(row["id"], self.generation(), source="tick", offer=offer)
        return bool(played and played["accepted"])

    def _trace(self, trace_id, attrs):
        self.performer.trace("motion.ambient", trace_id, attrs=attrs)
