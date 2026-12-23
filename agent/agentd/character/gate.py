import collections
import datetime
import json
import secrets
import threading

from character.interactions import PRESETS
from character.moment import OWN, moment

WAITS_FOR = {"disabled": "proactive_on", "muted": "unmuted", "dnd": "dnd_ends", "meeting": "meeting_ends", "offstage": "stage_normal", "quiet": "stage_normal", "focus": "focus_ends",
             "user_speaking": "user_speech_ends", "fullscreen": "fullscreen_ends", "away": "user_returns", "unreadable": "screen_readable",
             "said": "user_turn", "dismissed": "subject_changes", "low_value": "subject_changes", "busy": "speech_ends"}
NOT_RETRIED = ("said", "dismissed", "low_value", "offstage")
LESS_STEP = 0.15
KEPT = 256
# (on, [[start, end], ...]): local minutes of the day 0-1439; a range may cross midnight
NO_QUIET = (False, [[22 * 60, 8 * 60]])
UNSEEN = {"presence": "unknown", "typing": False, "doing": "other", "stage": "normal",
          "flags": {"fullscreen": False, "user_speaking": False}, "overrides": {"hidden": False}}


class _Fact:
    def __init__(self, event, free):
        self.event, self.free = event, free

    def __set_name__(self, owner, name):
        self.slot = "_fact_" + name

    def __get__(self, gate, owner=None):
        return self if gate is None else gate.__dict__.get(self.slot, False)

    def __set__(self, gate, value):
        was = gate.__dict__.get(self.slot, False)
        gate.__dict__[self.slot] = value
        if value != was and self.free(value):
            gate.wake(self.event)


def _off(value):
    return not value


def _put(kept, key, value):
    kept.pop(key, None)
    kept[key] = value
    while len(kept) > KEPT:
        kept.popitem(last=False)


class Gate:
    enabled = _Fact("proactive_on", bool)
    dnd = _Fact("dnd_ends", _off)
    focus = _Fact("focus_ends", _off)

    def __init__(self, enabled=False, state_scale=None, interaction=PRESETS["balanced"], db=None, db_lock=None,
                 spawn=None):
        """db None: in memory. spawn(fn) runs a woken retry, by default on a thread: its waker may hold a lock."""
        self.user = lambda: UNSEEN  # -> UserNow.snapshot()
        self._waiting = collections.OrderedDict()  # (category, subject) -> (event it waits for, retry or None)
        self._settings_lock = threading.RLock()
        self.spawn = spawn or (lambda fn: threading.Thread(target=fn, daemon=True).start())
        self._speaking = False
        self.interaction = interaction
        self.enabled = enabled
        self.quiet_settings = NO_QUIET
        self.muted = frozenset()
        self._said = collections.OrderedDict()
        self._lines = collections.OrderedDict()
        self._dismissed = collections.OrderedDict()
        self._raised = {}
        self._blocked = None, 0  # (day, lines refused on it)
        self.state_scale = state_scale
        self.on_decision = None
        self.db = db
        self._db_lock = threading.RLock() if db_lock is None else db_lock
        if db is not None:
            with self._db_lock:
                # an earlier version muted drinks of water apart from breaks
                self.muted = frozenset("break" if kind == "water" else kind
                                       for (kind,) in db.execute("SELECT kind FROM gate_mute"))
                stored = dict(db.execute("SELECT key, value FROM proactive_settings").fetchall())
                self._raised = {key.removeprefix("bar."): float(value) for key, value in stored.items()
                                if key.startswith("bar.")}
            if "quiet_minute_ranges" in stored:
                self.quiet_settings = stored["quiet_enabled"] == "true", json.loads(stored["quiet_minute_ranges"])

    def _store(self, *statements):
        if self.db is not None:
            with self._db_lock, self.db:
                for sql, rows in statements:
                    self.db.executemany(sql, rows)

    def _set(self, **settings):
        self._store(("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES (?, ?)", list(settings.items())))

    def moment(self, level=OWN):
        return moment(level, self.user(), self.dnd, self.focus)

    def set_quiet(self, on, ranges):
        with self._settings_lock:
            self._set(quiet_enabled="true" if on else "false", quiet_minute_ranges=json.dumps(ranges))
            self.quiet_settings = on, ranges

    def changed_settings(self):
        """The rows of the settings page whose saved value here is not the default."""
        return [row for row, changed in (("quiet_hours", self.quiet_settings != NO_QUIET), ("less", bool(self.muted or any(self._raised.values())))) if changed]

    def reset_settings(self):
        with self._settings_lock:
            self._store(("DELETE FROM proactive_settings", [()]), ("DELETE FROM gate_mute", [()]))
            self.quiet_settings, self._raised, self.muted = NO_QUIET, {}, frozenset()
        for event in ("unmuted", "subject_changes"):
            self.wake(event)

    def set_interaction(self, enabled, interaction):
        with self._settings_lock:
            self.interaction = interaction
        self.enabled = enabled
        self.wake("subject_changes")

    def set_muted(self, categories):
        muted = frozenset(categories)
        with self._settings_lock:
            self._store(("DELETE FROM gate_mute", [()]),
                        ("INSERT INTO gate_mute (kind) VALUES (?)", [(kind,) for kind in sorted(muted)]))
            self.muted = muted
        self.wake("unmuted")

    def bar(self, category):
        return min(1.0, self.interaction.threshold + self._raised.get(category, 0.0))

    def admit(self, category, level, now=None, key=None, subject=None, value=1.0, retry=None):
        """(True, None), or (False, reason) with retry held; voiced() keeps the line from being said again."""
        now = now or datetime.datetime.now()
        key = key or secrets.token_hex(8)
        with self._settings_lock:
            reason = self.check(category, level, subject, value)
            if reason is not None:
                self._hold(category, subject, reason, retry)
                self._blocked = now.date(), self._blocked_on(now) + 1
            else:
                _put(self._lines, key, (category, subject))
                self._waiting.pop((category, subject), None)
        self.report(category, level, reason, key)
        return reason is None, reason

    def refuse(self, category, level, reason, key=None, subject=None, retry=None):
        with self._settings_lock:
            taken = self._lines.pop(key, None) if key is not None else None
            if taken is not None and self._said.get(taken) == key:
                del self._said[taken]
            self._hold(category, subject, reason, retry)
        self.report(category, level, reason, key)

    def report(self, category, level, reason, key=None):
        if self.on_decision is not None:
            attrs = {"kind": category, "level": level, "speak": reason is None, "reason": reason}
            if reason in WAITS_FOR:
                attrs["waits_for"] = WAITS_FOR[reason]
            self.on_decision("gate.decided", attrs, key or secrets.token_hex(8))

    def voiced(self, key):
        with self._settings_lock:
            line = self._lines.get(key)
            if line is not None and line[1] is not None:
                _put(self._said, line, key)

    def waiting(self, category, subject):
        """The event a refused candidate on subject waits for, or None."""
        with self._settings_lock:
            held = self._waiting.get((category, subject))
        return held and held[0]

    def wake(self, event):
        with self._settings_lock:
            woken = [key for key, (waits, _) in self._waiting.items() if waits == event]
            retries = [self._waiting.pop(key)[1] for key in woken]
        for retry in retries:
            if retry is not None:
                self.spawn(retry)

    def refresh(self, speaking):
        ended, self._speaking = self._speaking and not speaking, speaking
        if ended:
            self.wake("speech_ends")

    def seen_speaking(self):
        self._speaking = True

    def user_turn(self):
        with self._settings_lock:
            self._said.clear()
        self.wake("user_turn")

    def reset(self):
        with self._settings_lock:
            self._said.clear()
            self._lines.clear()

    def feedback(self, key, value):
        with self._settings_lock:
            line = self._lines.get(key)
            if line is None:
                return
            category, subject = line
            if value in ("dismissed", "less") and subject is not None:
                _put(self._dismissed, line, True)
            if value in ("less", "useful"):
                raised = self._raised.get(category, 0.0) + (LESS_STEP if value == "less" else -LESS_STEP)
                self._raised[category] = raised = round(min(1.0, max(0.0, raised)), 6)
                self._set(**{f"bar.{category}": repr(raised)})
        if value == "useful":
            self.wake("subject_changes")

    def diag(self, now=None):
        now = now or datetime.datetime.now()
        with self._settings_lock:
            blocked = self._blocked_on(now)
            waiting = {}
            for (category, _), (event, _) in self._waiting.items():
                waiting.setdefault(category, []).append(event)
        on, ranges = self.quiet_settings
        return {"enabled": self.enabled, "quiet_hours": ranges if on else [], "why": list(self.moment().why),
                "threshold": self.interaction.threshold, "waiting": waiting,
                "blocked_today": blocked}

    def _hold(self, category, subject, reason, retry):
        _put(self._waiting, (category, subject), (WAITS_FOR.get(reason, "subject_changes"),
                                                  None if reason in NOT_RETRIED else retry))

    def _blocked_on(self, now):
        day, count = self._blocked
        return count if day == now.date() else 0

    def check(self, category, level=OWN, subject=None, value=1.0):
        """The reason an admit would give now, or None; changes nothing."""
        with self._settings_lock:
            if level == OWN and not self.enabled:
                return "disabled"
            if level == OWN and category in self.muted:
                return "muted"
            why = self.moment(level).why
            return why[0] if why else self.own_reason(category, subject, value) if level == OWN else None

    def own_reason(self, category, subject=None, value=1.0):
        """The reason for what the candidate is (dismissed, said, low_value), or None."""
        if (category, subject) in self._dismissed:
            return "dismissed"
        if (category, subject) in self._said:
            return "said"
        if category == "comment" and self.state_scale is not None:
            value /= max(1, self.state_scale())
        return "low_value" if value < self.bar(category) else None
