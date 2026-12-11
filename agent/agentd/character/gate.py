"""Proactive speech gate: P0 always passes. Every other line is a candidate (category, subject, value): it passes when
the user is available, its subject was not said since the user's last turn and was not dismissed, and its value
clears the bar of the 主动程度 preset. A refused candidate waits for the context event that would change the answer."""
import collections
import datetime
import json
import secrets
import threading

from character.interactions import preset

# The context event each refusal waits for; the gate wakes the candidate on it, never on a timer.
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
    """A context fact the gate reads; a change to a value for which free(value) holds wakes the candidates waiting
    for event."""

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


class Gate:
    """Local datetimes select quiet hours and the day's count."""

    COMPANION = ("comment", "stuck")
    enabled = _Fact("proactive_on", bool)
    # user_now's meeting (or sharing), fullscreen, user_speaking and typing as of the latest coarse beat
    user_speaking = _Fact("user_speech_ends", _off)
    fullscreen = _Fact("fullscreen_ends", _off)
    meeting = _Fact("meeting_ends", _off)
    typing = _Fact("typing_stops", _off)
    meeting_manual = _Fact("meeting_ends", _off)  # PUT /observation/meeting; coarse beats set only meeting
    stage = _Fact("stage_normal", lambda stage: stage in AVAILABLE_STAGES, "normal")  # user_now's stage
    focus = _Fact("focus_ends", _off)  # a focus session runs: only P0 and P1 pass

    def __init__(self, enabled=False, state_scale=None, interaction_preset="balanced", db=None, db_lock=None,
                 spawn=None):
        """state_scale: None, or a callable giving her state's divisor on a comment's value; below 1 counts as 1.
        db: a store connection the day's count and refusals (gate_day), the muted categories (gate_mute) and the
        raised bars (proactive_settings) are kept in; None keeps them in memory only. spawn(fn) runs a woken
        candidate's retry; None runs it on a thread of its own, as the setter that woke it may hold a lock it takes."""
        self._waiting = collections.OrderedDict()  # (category, subject) -> (event it waits for, retry or None)
        self._settings_lock = threading.Lock()  # one decision reads one setting and one set of subjects
        self.spawn = spawn or (lambda fn: threading.Thread(target=fn, daemon=True).start())
        self._speaking = False  # what the last refresh() was told
        self.interaction = preset(interaction_preset)
        self.enabled = enabled and self.interaction.proactive_speech
        # (on, [[start, end], ...]): local minutes of the day 0-1439; a range may cross midnight
        self._quiet = (False, [[22 * 60, 8 * 60]])
        self.muted = frozenset()  # categories the user turned off; their P0 and P1 lines still pass
        self._said = collections.OrderedDict()  # (category, subject) said since the user's last turn -> key
        self._lines = collections.OrderedDict()  # key -> (category, subject) of an admitted candidate
        self._dismissed = collections.OrderedDict()  # (category, subject) the user dismissed or asked less of
        self._raised = {}  # category -> what 少说点 added to its bar
        self._day, self._count = None, 0
        self._blocked = 0  # non-P0 lines refused on self._day
        self.state_scale = state_scale
        self.on_decision = None  # callable(kind, attrs, key); whatever it raises is dropped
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
                self._raised = {key.removeprefix("bar."): float(value) for key, value in db.execute(
                    "SELECT key, value FROM proactive_settings WHERE key LIKE 'bar.%'")}

    @property
    def companion(self):
        """The stored choice; without one, on with proactive speech."""
        with self._db_lock:
            if self.db is None:
                stored = self._companion
            else:
                row = self.db.execute("SELECT value FROM proactive_settings WHERE key = 'companion_mode'").fetchone()
                stored = None if row is None else row[0] == "true"
        return self.enabled if stored is None else stored

    def set_companion(self, on):
        with self._db_lock:
            if self.db is not None:
                with self.db:
                    self.db.execute("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES ('companion_mode', ?)",
                                    ("true" if on else "false",))
            self._companion = on
        if on:
            self.wake("companion_on")

    @property
    def quiet_settings(self):
        """(quiet hours on, their ranges) as stored, else off with [[1320, 480]] (22:00-08:00)."""
        with self._db_lock:
            if self.db is None:
                return self._quiet
            rows = dict(self.db.execute("SELECT key, value FROM proactive_settings"
                                        " WHERE key IN ('quiet_enabled', 'quiet_minute_ranges')").fetchall())
        if "quiet_minute_ranges" not in rows:  # set_quiet writes both keys; a store without the ranges reads as unset
            return self._quiet
        return rows["quiet_enabled"] == "true", json.loads(rows["quiet_minute_ranges"])

    @property
    def quiet(self):
        """The ranges that hold lines now: the stored ones while quiet hours are on, else []."""
        on, ranges = self.quiet_settings
        return ranges if on else []

    def set_quiet(self, on, ranges):
        with self._db_lock:
            if self.db is not None:
                with self.db:
                    self.db.executemany("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES (?, ?)",
                                        [("quiet_enabled", "true" if on else "false"),
                                         ("quiet_minute_ranges", json.dumps(ranges))])
            self._quiet = (on, ranges)
        self.refresh()

    def set_interaction(self, enabled, interaction_preset):
        """Proactive speech and the interaction preset, as the constructor takes them."""
        interaction = preset(interaction_preset)
        with self._settings_lock:
            self.interaction = interaction
        self.enabled = enabled and interaction.proactive_speech
        self.wake("subject_changes")  # a lower bar may now admit what it refused

    def set_muted(self, categories):
        """The categories whose P2 and lower lines are refused from now on, replacing the ones before."""
        muted = frozenset(categories)
        with self._db_lock:
            if self.db is not None:
                with self.db:
                    self.db.execute("DELETE FROM gate_mute")
                    self.db.executemany("INSERT INTO gate_mute (kind) VALUES (?)", [(kind,) for kind in sorted(muted)])
            self.muted = muted
        self.wake("unmuted")

    def bar(self, category):
        """The value a P2 candidate of category must reach: the preset's, raised by 少说点."""
        return min(1.0, self.interaction.threshold + self._raised.get(category, 0.0))

    def admit(self, category, level, now=None, key=None, commit=True, subject=None, value=1.0, retry=None):
        """Return (True, None) and count it, or (False, reason) and count only the refusal (non-P0).
        subject: what the line is about (hashable), which once voiced is not said again before the user's next
        turn; None: no novelty rule. value: how much the line matters now, 0-1, against bar(category) for P2 and
        lower. key: groups this decision with the events of what it is for, and names the line for voiced() and
        feedback(); None gives it its own. commit False: an admitted line is counted, and its subject taken, later
        by commit() and voiced(). A refused candidate is held until the event WAITS_FOR names; retry() then runs
        once, through spawn."""
        now = now or datetime.datetime.now()
        key = key or secrets.token_hex(8)
        with self._settings_lock:
            reason = None if level == "P0" else self._settled_reason(category, now, level, subject, value)
            if reason is None and level != "P0":
                self._remember(category, subject, key)
                if commit:
                    self._commit_locked(now)
                    self._take(key)
            if reason is not None:
                self._hold(category, subject, reason, retry)
                if self._day != now.date():
                    self._day, self._count, self._blocked = now.date(), 0, 0
                self._blocked += 1
                self._save()
        self.report(category, level, reason, key)
        return reason is None, reason

    def refuse(self, category, level, reason, key=None, subject=None, retry=None):
        """A candidate its source refused for a reason the gate does not read (busy, cannot_interrupt): held and
        recorded as admit() holds and records its own refusals; counts nothing. An admission of key is undone."""
        with self._settings_lock:
            taken = self._lines.pop(key, None) if key is not None else None
            if taken is not None and self._said.get(taken) == key:
                del self._said[taken]
            self._hold(category, subject, reason, retry)
        self.report(category, level, reason, key)

    def report(self, category, level, reason, key=None):
        """Records a decision on a line of category, refused for reason or (None) admitted; counts nothing."""
        if self.on_decision is not None:
            attrs = {"kind": category, "level": level, "speak": reason is None, "reason": reason}
            if reason in WAITS_FOR:
                attrs["waits_for"] = WAITS_FOR[reason]
            try:
                self.on_decision("gate.decided", attrs, key or secrets.token_hex(8))
            except Exception:  # a decision record never changes the decision
                pass

    def commit(self, now=None):
        """Add a voiced non-P0 line to the day's count."""
        now = now or datetime.datetime.now()
        with self._settings_lock:
            self._commit_locked(now)

    def voiced(self, key):
        """The line or thought admitted as key was voiced or shown: its subject is said until the user's next turn."""
        with self._settings_lock:
            self._take(key)

    def waiting(self, category, subject):
        """The event a refused candidate on subject waits for, or None; its source does not offer it again before."""
        with self._settings_lock:
            held = self._waiting.get((category, subject))
        return held and held[0]

    def wake(self, event):
        """event happened: the candidates waiting for it are let go and their retries run."""
        with self._settings_lock:
            woken = [key for key, (waits, _) in self._waiting.items() if waits == event]
            retries = [self._waiting.pop(key)[1] for key in woken]
        for retry in retries:
            if retry is not None:
                self.spawn(retry)

    def refresh(self, speaking=None, now=None):
        """Facts no setter reports, read on the caller's beat: quiet hours ended, and (speaking False after a beat
        that was told True) her speech ended."""
        if not self._in_quiet_hours(now or datetime.datetime.now()):
            self.wake("quiet_hours_end")
        if speaking is not None:
            ended, self._speaking = self._speaking and not speaking, speaking
            if ended:
                self.wake("speech_ends")

    def seen_speaking(self):
        """A source saw her mouth busy between two beats: the next refresh(speaking=False) is the end of that speech."""
        self._speaking = True

    def user_turn(self):
        """The user spoke to her: what was said before may be said again."""
        with self._settings_lock:
            self._said.clear()
        self.wake("user_turn")

    def reset(self):
        """POST /reset: no subject counts as said and no line admitted before is known."""
        with self._settings_lock:
            self._said.clear()
            self._lines.clear()

    def feedback(self, key, value):
        """The user's answer to the admitted line or thought key: dismissed, dont_disturb and less dismiss its
        subject; less raises its category's bar by LESS_STEP and useful lowers it again."""
        with self._settings_lock:
            line = self._lines.get(key)
            if line is None:
                return
            category, subject = line
            if value in ("dismissed", "dont_disturb", "less") and subject is not None:
                self._dismissed[line] = True
                while len(self._dismissed) > KEPT:
                    self._dismissed.popitem(last=False)
            if value in ("less", "useful"):
                raised = self._raised.get(category, 0.0) + (LESS_STEP if value == "less" else -LESS_STEP)
                self._raised[category] = raised = round(min(1.0, max(0.0, raised)), 6)
                with self._db_lock:
                    if self.db is not None:
                        with self.db:
                            self.db.execute("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES (?, ?)",
                                            (f"bar.{category}", repr(raised)))
        if value == "useful":
            self.wake("subject_changes")

    def diag(self, now=None):
        """GET /diag/state's gate block. waiting: held(); today and blocked_today: the lines counted and refused
        on now's date."""
        now = now or datetime.datetime.now()
        with self._settings_lock:
            today, count, blocked = self._day == now.date(), self._count, self._blocked
        return {"enabled": self.enabled, "companion_mode": bool(self.companion),
                "quiet_hours": self.quiet, "quiet_now": self._in_quiet_hours(now),
                "meeting": self.meeting or self.meeting_manual, "focus": self.focus, "typing": self.typing,
                "stage": self.stage, "fullscreen": self.fullscreen, "user_speaking": self.user_speaking,
                "threshold": self.interaction.threshold, "waiting": self.held(),
                "today": count if today else 0, "blocked_today": blocked if today else 0}

    def held(self):
        """{category: [the events its waiting candidates wait for]}."""
        with self._settings_lock:
            out = {}
            for (category, _), (waits, _) in self._waiting.items():
                out.setdefault(category, []).append(waits)
        return out

    def _remember(self, category, subject, key):
        self._lines[key] = (category, subject)
        while len(self._lines) > KEPT:
            self._lines.popitem(last=False)
        self._waiting.pop((category, subject), None)

    def _take(self, key):
        line = self._lines.get(key)
        if line is not None and line[1] is not None:
            self._said[line] = key
            while len(self._said) > KEPT:
                self._said.popitem(last=False)

    def _hold(self, category, subject, reason, retry):
        """A candidate refused for what it is (said, dismissed, low_value) or while she is hidden is not retried: its
        source offers it again, if it still comes up, once the event lets it go."""
        self._waiting.pop((category, subject), None)
        self._waiting[(category, subject)] = (WAITS_FOR.get(reason, "subject_changes"),
                                              None if reason in NOT_RETRIED else retry)
        while len(self._waiting) > KEPT:
            self._waiting.popitem(last=False)

    def _commit_locked(self, now):
        if self._day != now.date():
            self._day, self._count, self._blocked = now.date(), 0, 0
        self._count += 1
        self._save()

    def _save(self):
        """Writes self._day's row and drops the rows of days before the 7 that end on it."""
        if self.db is None:
            return
        with self._db_lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO gate_day (day, count, blocked) VALUES (?, ?, ?)",
                            (self._day.isoformat(), self._count, self._blocked))
            self.db.execute("DELETE FROM gate_day WHERE day < ?",
                            ((self._day - datetime.timedelta(days=6)).isoformat(),))

    def check(self, category, now=None, level=None, subject=None, value=1.0):
        """The reason a non-P0 admit at level would give now, or None; counts, holds and reports nothing."""
        with self._settings_lock:
            return self._settled_reason(category, now or datetime.datetime.now(), level, subject, value)

    def _in_quiet_hours(self, now):
        minute = now.hour * 60 + now.minute
        return any((start <= minute or minute < end) if start > end else start <= minute < end
                   for start, end in self.quiet)

    def _settled_reason(self, category, now, level, subject, value):
        if not self.enabled:
            return "disabled"
        if category in self.COMPANION and not self.companion:
            return "companion_off"
        if category in self.muted and level != "P1":
            return "muted"
        reason = self._user_reason(level)
        if reason is not None:
            return reason
        if self._in_quiet_hours(now):
            return "quiet_hours"
        return self._own_reason(category, level, subject, value)

    def user_reason(self, level=None):
        """The reason a non-P0 candidate at level is refused for what the user is doing or where she stands (meeting,
        stage, focus, speaking, typing, fullscreen), or None; counts, holds and reports nothing."""
        with self._settings_lock:
            return self._user_reason(level)

    def _user_reason(self, level):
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
        """The reason a non-P0 candidate is refused for what it is (dismissed, said, low_value), whatever the user
        is doing, or None; counts, holds and reports nothing."""
        with self._settings_lock:
            return self._own_reason(category, level, subject, value)

    def _own_reason(self, category, level, subject, value):
        if subject is not None and (category, subject) in self._dismissed:
            return "dismissed"
        if subject is not None and (category, subject) in self._said:
            return "said"
        if level != "P1":
            if category == "comment" and self.state_scale is not None:
                value /= max(1, self.state_scale())
            if value < self.bar(category):
                return "low_value"
        return None
