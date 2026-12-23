"""Proactive speech gate: P0 always passes; others need an available user, a new subject and value over the bar."""
import collections
import datetime
import json
import secrets
import threading

from character.interactions import PRESETS

# the context event each refusal waits for, never a timer
WAITS_FOR = {"disabled": "proactive_on", "companion_off": "companion_on", "muted": "unmuted",
             "meeting": "meeting_ends", "offstage": "stage_normal", "quiet": "stage_normal", "focus": "focus_ends",
             "user_speaking": "user_speech_ends", "typing": "typing_stops", "fullscreen": "fullscreen_ends",
             "quiet_hours": "quiet_hours_end", "said": "user_turn", "dismissed": "subject_changes",
             "low_value": "subject_changes", "busy": "speech_ends", "cannot_interrupt": "scene_changes"}
NOT_RETRIED = ("said", "dismissed", "low_value", "offstage")  # hidden: nothing she held back is said once shown
LESS_STEP = 0.15  # each 少说点 raises its category's bar by this, each 有用 lowers it again
KEPT = 256  # subjects said, dismissed or waiting that the gate remembers
AVAILABLE_STAGES = ("normal", "engaged")


class _Fact:
    """A context fact; a change to a value for which free(value) holds wakes the candidates waiting for event."""

    def __init__(self, event, free, initial=False):
        self.event, self.free, self.initial = event, free, initial

    def __set_name__(self, owner, name):
        self.slot = "_fact_" + name

    def __get__(self, gate, owner=None):
        return self if gate is None else gate.__dict__.get(self.slot, self.initial)

    def __set__(self, gate, value):
        was = gate.__dict__.get(self.slot, self.initial)
        gate.__dict__[self.slot] = value
        if value != was and self.free(value):
            gate.wake(self.event)


def _off(value):
    return not value


def _put(kept, key, value):
    """kept[key] = value as the newest of at most KEPT."""
    kept.pop(key, None)
    kept[key] = value
    while len(kept) > KEPT:
        kept.popitem(last=False)


class Gate:
    COMPANION = ("comment", "stuck")
    enabled = _Fact("proactive_on", bool)
    # user_now's, as of the latest coarse beat
    user_speaking = _Fact("user_speech_ends", _off)
    fullscreen = _Fact("fullscreen_ends", _off)
    meeting = _Fact("meeting_ends", _off)
    typing = _Fact("typing_stops", _off)
    meeting_manual = _Fact("meeting_ends", _off)  # PUT /observation/meeting; coarse beats set only meeting
    stage = _Fact("stage_normal", lambda stage: stage in AVAILABLE_STAGES, "normal")
    focus = _Fact("focus_ends", _off)  # a focus session runs: only P0 and P1 pass

    def __init__(self, enabled=False, state_scale=None, interaction=PRESETS["balanced"], db=None, db_lock=None,
                 spawn=None):
        """db None: in memory. spawn(fn) runs a woken retry, by default on a thread: its waker may hold a lock."""
        self._waiting = collections.OrderedDict()  # (category, subject) -> (event it waits for, retry or None)
        self._settings_lock = threading.RLock()
        self.spawn = spawn or (lambda fn: threading.Thread(target=fn, daemon=True).start())
        self._speaking = False
        self.interaction = interaction
        self.enabled = enabled and self.interaction.proactive_speech
        # (on, [[start, end], ...]): local minutes of the day 0-1439; a range may cross midnight
        self.quiet_settings = (False, [[22 * 60, 8 * 60]])
        self.muted = frozenset()  # categories the user turned off; their P0 and P1 lines still pass
        self._said = collections.OrderedDict()  # (category, subject) said since the user's last turn -> key
        self._lines = collections.OrderedDict()  # key -> (category, subject) of an admitted candidate
        self._dismissed = collections.OrderedDict()  # (category, subject) the user dismissed or asked less of
        self._raised = {}  # category -> what 少说点 added to its bar
        self._day, self._count = None, 0
        self._blocked = 0
        self.state_scale = state_scale
        self.on_decision = None  # callable(kind, attrs, key)
        self.db = db
        self._companion = None  # None: on with proactive speech
        self._db_lock = threading.RLock() if db_lock is None else db_lock
        if db is not None:
            today = datetime.date.today()
            with self._db_lock:
                row = db.execute("SELECT count, blocked FROM gate_day WHERE day = ?", (today.isoformat(),)).fetchone()
                if row is not None:
                    self._day, (self._count, self._blocked) = today, row
                self.muted = frozenset(kind for (kind,) in db.execute("SELECT kind FROM gate_mute"))
                stored = dict(db.execute("SELECT key, value FROM proactive_settings").fetchall())
                self._raised = {key.removeprefix("bar."): float(value) for key, value in stored.items()
                                if key.startswith("bar.")}
            if "companion_mode" in stored:
                self._companion = stored["companion_mode"] == "true"
            if "quiet_minute_ranges" in stored:  # set_quiet writes both keys; a store without the ranges reads as unset
                self.quiet_settings = stored["quiet_enabled"] == "true", json.loads(stored["quiet_minute_ranges"])

    def _store(self, *statements):
        """Runs each (sql, rows) in one transaction."""
        if self.db is not None:
            with self._db_lock, self.db:
                for sql, rows in statements:
                    self.db.executemany(sql, rows)

    def _set(self, **settings):
        self._store(("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES (?, ?)", list(settings.items())))

    @property
    def companion(self):
        """The stored choice; without one, on with proactive speech."""
        return self.enabled if self._companion is None else self._companion

    def set_companion(self, on):
        with self._settings_lock:
            self._set(companion_mode="true" if on else "false")
            self._companion = on
        if on:
            self.wake("companion_on")

    @property
    def quiet(self):
        """The ranges that hold lines now."""
        on, ranges = self.quiet_settings
        return ranges if on else []

    def set_quiet(self, on, ranges):
        with self._settings_lock:
            self._set(quiet_enabled="true" if on else "false", quiet_minute_ranges=json.dumps(ranges))
            self.quiet_settings = on, ranges
        self.refresh()

    def set_interaction(self, enabled, interaction):
        with self._settings_lock:
            self.interaction = interaction
        self.enabled = enabled and interaction.proactive_speech
        self.wake("subject_changes")  # a lower bar may now admit what it refused

    def set_muted(self, categories):
        muted = frozenset(categories)
        with self._settings_lock:
            self._store(("DELETE FROM gate_mute", [()]),
                        ("INSERT INTO gate_mute (kind) VALUES (?)", [(kind,) for kind in sorted(muted)]))
            self.muted = muted
        self.wake("unmuted")

    def bar(self, category):
        """The value a P2 candidate of category must reach."""
        return min(1.0, self.interaction.threshold + self._raised.get(category, 0.0))

    def admit(self, category, level, now=None, key=None, commit=True, subject=None, value=1.0, retry=None):
        """(True, None), or (False, reason) with retry held; commit False: commit() and voiced() count it."""
        now = now or datetime.datetime.now()
        key = key or secrets.token_hex(8)
        with self._settings_lock:
            reason = None if level == "P0" else self.check(category, now, level, subject, value)
            if reason is not None:
                self._hold(category, subject, reason, retry)
                self._tally(now, blocked=1)
            elif level != "P0":
                _put(self._lines, key, (category, subject))
                self._waiting.pop((category, subject), None)
                if commit:
                    self.commit(now)
                    self.voiced(key)
        self.report(category, level, reason, key)
        return reason is None, reason

    def refuse(self, category, level, reason, key=None, subject=None, retry=None):
        """A candidate its source refused; an admission of key is undone."""
        with self._settings_lock:
            taken = self._lines.pop(key, None) if key is not None else None
            if taken is not None and self._said.get(taken) == key:
                del self._said[taken]
            self._hold(category, subject, reason, retry)
        self.report(category, level, reason, key)

    def report(self, category, level, reason, key=None):
        """Records a decision on a line, refused for reason or (None) admitted; counts nothing."""
        if self.on_decision is not None:
            attrs = {"kind": category, "level": level, "speak": reason is None, "reason": reason}
            if reason in WAITS_FOR:
                attrs["waits_for"] = WAITS_FOR[reason]
            self.on_decision("gate.decided", attrs, key or secrets.token_hex(8))

    def commit(self, now=None):
        """Adds a voiced non-P0 line to the day's count."""
        with self._settings_lock:
            self._tally(now or datetime.datetime.now(), count=1)

    def voiced(self, key):
        """The line admitted as key was voiced: its subject is said until the user's next turn."""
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

    def refresh(self, speaking=None, now=None):
        """Facts no setter reports: quiet hours ended, and her speech ended."""
        if not self._in_quiet_hours(now or datetime.datetime.now()):
            self.wake("quiet_hours_end")
        if speaking is not None:
            ended, self._speaking = self._speaking and not speaking, speaking
            if ended:
                self.wake("speech_ends")

    def seen_speaking(self):
        """Her mouth was busy between two beats: the next refresh(speaking=False) ends that speech."""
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
        """The user's answer to the admitted line key."""
        with self._settings_lock:
            line = self._lines.get(key)
            if line is None:
                return
            category, subject = line
            if value in ("dismissed", "dont_disturb", "less") and subject is not None:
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
            today, count, blocked = self._day == now.date(), self._count, self._blocked
            waiting = {}  # category -> the events its candidates wait for
            for (category, _), (event, _) in self._waiting.items():
                waiting.setdefault(category, []).append(event)
        return {"enabled": self.enabled, "companion_mode": bool(self.companion),
                "quiet_hours": self.quiet, "quiet_now": self._in_quiet_hours(now),
                "meeting": self.meeting or self.meeting_manual, "focus": self.focus, "typing": self.typing,
                "stage": self.stage, "fullscreen": self.fullscreen, "user_speaking": self.user_speaking,
                "threshold": self.interaction.threshold, "waiting": waiting,
                "today": count if today else 0, "blocked_today": blocked if today else 0}

    def _hold(self, category, subject, reason, retry):
        _put(self._waiting, (category, subject), (WAITS_FOR.get(reason, "subject_changes"),
                                                  None if reason in NOT_RETRIED else retry))

    def _tally(self, now, count=0, blocked=0):
        """Counts the day's lines and refusals; the store keeps 7 days of them."""
        if self._day != now.date():
            self._day, self._count, self._blocked = now.date(), 0, 0
        self._count, self._blocked = self._count + count, self._blocked + blocked
        self._store(("INSERT OR REPLACE INTO gate_day (day, count, blocked) VALUES (?, ?, ?)",
                     [(self._day.isoformat(), self._count, self._blocked)]),
                    ("DELETE FROM gate_day WHERE day < ?", [((self._day - datetime.timedelta(days=6)).isoformat(),)]))

    def check(self, category, now=None, level=None, subject=None, value=1.0):
        """The reason a non-P0 admit would give now, or None; changes nothing."""
        with self._settings_lock:
            if not self.enabled:
                return "disabled"
            if category in self.COMPANION and not self.companion:
                return "companion_off"
            if category in self.muted and level != "P1":
                return "muted"
            reason = self.user_reason(level)
            if reason is not None:
                return reason
            if self._in_quiet_hours(now or datetime.datetime.now()):
                return "quiet_hours"
            return self.own_reason(category, level, subject, value)

    def _in_quiet_hours(self, now):
        minute = now.hour * 60 + now.minute
        return any((start <= minute or minute < end) if start > end else start <= minute < end
                   for start, end in self.quiet)

    def user_reason(self, level=None):
        """The reason for what the user is doing or where she stands, or None."""
        if self.meeting or self.meeting_manual:
            return "meeting"
        if self.stage in ("offstage", "quiet"):
            return self.stage
        if self.focus and level != "P1":
            return "focus"
        if self.user_speaking:
            return "user_speaking"
        if self.typing and level != "P1":
            return "typing"
        if self.fullscreen and level != "P1":
            return "fullscreen"
        return None

    def own_reason(self, category, level=None, subject=None, value=1.0):
        """The reason for what the candidate is (dismissed, said, low_value), or None."""
        if (category, subject) in self._dismissed:
            return "dismissed"
        if (category, subject) in self._said:
            return "said"
        if level != "P1":
            if category == "comment" and self.state_scale is not None:
                value /= max(1, self.state_scale())
            if value < self.bar(category):
                return "low_value"
        return None
