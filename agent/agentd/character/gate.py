import datetime
import json
import math
import random
import secrets
import threading
import time

from character.interactions import PRESETS
from character.moment import OWN, moment

# what a line she holds back for a better moment waits for; one refused for any other reason is not said later
WAITS_FOR = {"dnd": "dnd_ends", "dancing": "dance_ends", "card_table": "table_ends", "meeting": "meeting_ends", "offstage": "stage_normal", "quiet": "stage_normal", "focus": "focus_ends",
             "user_speaking": "user_speech_ends", "fullscreen": "fullscreen_ends", "unreadable": "screen_readable", "busy": "speech_ends",
             "engine_away": "engine_back"}
# The kinds grouped together for muting and daily counts; others are their own group.
GROUPS = {"activity": "thought", "started": "thought", "result": "thought",
          **dict.fromkeys(("needs_input", "error", "approval_wait", "check_failed", "session_error", "run_quiet", "turn_done"), "session")}
# break: she does not bring up a rest or a drink of water
MUTABLE = ("comment", "back", "break", "stuck", "thought", "session", "repeat")
# (on, [[start, end], ...]): local minutes of the day 0-1439; a range may cross midnight
NO_QUIET = (False, [[22 * 60, 8 * 60]])
UNSEEN = {"presence": "unknown", "typing": False, "doing": "other", "stage": "normal",
          "flags": {"fullscreen": False, "user_speaking": False}, "overrides": {"hidden": False}}


class Gate:
    def __init__(self, enabled=False, interaction=PRESETS["balanced"], db=None, clock=time.time):
        """db None: in memory."""
        self.user = lambda: UNSEEN  # -> UserNow.snapshot()
        self.dancing = lambda: False  # -> Spatial.dancing()
        self.at_table = lambda: False  # -> Spatial.at_table()
        self.held = lambda: False  # -> Outside.held()
        self.film = lambda: False  # -> Viewer.moving()
        self.said_today = lambda group: 0  # -> how many of her own lines of group were shown today
        self.enabled, self.dnd, self.focus = enabled, False, False
        self.interaction, self.clock = interaction, clock
        self.quiet_settings = NO_QUIET
        self.muted = frozenset()
        self._rests = {}  # kind -> the ISO day on which the user asked for less of it
        self._blocked = None, 0  # (ISO day, lines refused on it)
        self.on_decision = None
        self.db = db
        self._lock = threading.RLock() if db is None else db.lock
        if db is not None:
            self._store(("DELETE FROM proactive_settings WHERE key LIKE 'bar.%'", [()]))  # an earlier version's, which held a kind back for good
            with self._lock:
                # an earlier version muted drinks of water apart from breaks
                self.muted = frozenset("break" if kind == "water" else kind
                                       for (kind,) in db.execute("SELECT kind FROM gate_mute"))
                stored = dict(db.execute("SELECT key, value FROM proactive_settings WHERE key != 'quiet_minute_ranges'"
                                         " OR json_valid(value)").fetchall())
            self._rests = {key.removeprefix("rest."): day for key, day in stored.items() if key.startswith("rest.")}
            if "quiet_minute_ranges" in stored:
                self.quiet_settings = stored["quiet_enabled"] == "true", json.loads(stored["quiet_minute_ranges"])

    def _store(self, *statements):
        if self.db is not None:
            with self._lock, self.db:
                for sql, rows in statements:
                    self.db.executemany(sql, rows)

    def _set(self, **settings):
        self._store(("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES (?, ?)", list(settings.items())))

    def _day(self):
        return datetime.date.fromtimestamp(self.clock()).isoformat()

    def moment(self, level=OWN):
        return moment(level, self.user(), self.dnd, self.focus, self.dancing(), self.at_table(), self.held())

    def set_quiet(self, on, ranges):
        with self._lock:
            self._set(quiet_enabled="true" if on else "false", quiet_minute_ranges=json.dumps(ranges))
            self.quiet_settings = on, ranges

    def changed_settings(self):
        """The rows of the settings page whose saved value here is not the default."""
        return [row for row, changed in (("quiet_hours", self.quiet_settings != NO_QUIET),
                                         ("less", bool(self.muted) or self._day() in self._rests.values())) if changed]

    def reset_settings(self):
        with self._lock:
            self._store(("DELETE FROM proactive_settings", [()]), ("DELETE FROM gate_mute", [()]))
            self.quiet_settings, self._rests, self.muted = NO_QUIET, {}, frozenset()

    def set_interaction(self, enabled, interaction):
        self.enabled, self.interaction = enabled, interaction

    def set_muted(self, groups):
        muted = frozenset(groups)
        with self._lock:
            self._store(("DELETE FROM gate_mute", [()]),
                        ("INSERT INTO gate_mute (kind) VALUES (?)", [(kind,) for kind in sorted(muted)]))
            self.muted = muted

    def check(self, kind, level=OWN):
        """Why a line of this kind is not said now, or None; changes nothing."""
        group = GROUPS.get(kind, kind)
        if level == OWN and not self.enabled:
            return "disabled"
        if level == OWN and group in self.muted:
            return "muted"
        # What a program has her say and how a coding session stands are no words of her own.
        if level == OWN and self.held() and group != "session" and not kind.startswith("integration_"):
            return "held"
        why = self.moment(level).why
        if kind == "watch":  # the user has her watch the film or the game that makes these moments quiet
            why = [reason for reason in why if reason not in ("quiet", "fullscreen")]
        if why:
            return why[0]
        if level != OWN:
            return None
        if kind != "watch" and group != "session" and not kind.startswith("integration_") and self.film():
            return "quiet"
        return "enough" if self.said_today(group) >= self.interaction.day.get(group, math.inf) else None

    def admit(self, kind, level=OWN):
        """(True, None), or (False, why)."""
        reason = self.check(kind, level)
        if reason is None:
            self.report(kind, level, None)
        else:
            self.refuse(kind, reason, level)
        return reason is None, reason

    def refuse(self, kind, reason, level=OWN):
        with self._lock:
            day, count = self._blocked
            self._blocked = self._day(), count + 1 if day == self._day() else 1
        self.report(kind, level, reason)

    def report(self, kind, level, reason, key=None):
        if self.on_decision is not None:
            attrs = {"kind": kind, "level": level, "speak": reason is None, "reason": reason}
            if reason in WAITS_FOR:
                attrs["waits_for"] = WAITS_FOR[reason]
            self.on_decision("gate.decided", attrs, key or secrets.token_hex(8))

    def pick(self, kind):
        """Draw once per new idea, before it can wait for a better moment."""
        return self._rests.get(kind) != self._day() or random.random() < .5

    def feedback(self, kind, value):
        """less halves the chance of this kind until tomorrow. useful takes that back."""
        with self._lock:
            if value == "less":
                self._rests[kind] = self._day()
                self._set(**{f"rest.{kind}": self._rests[kind]})
            elif value == "useful" and self._rests.pop(kind, None) is not None:
                self._store(("DELETE FROM proactive_settings WHERE key = ?", [(f"rest.{kind}",)]))

    def diag(self):
        on, ranges = self.quiet_settings
        day, blocked = self._blocked
        return {"enabled": self.enabled, "quiet_hours": ranges if on else [], "why": [*self.moment().why, *["held"] * self.held()],
                "blocked_today": blocked if day == self._day() else 0}
