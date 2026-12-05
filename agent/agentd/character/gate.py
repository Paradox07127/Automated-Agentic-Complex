"""Proactive speech gate:P0 always passes; everything else must clear every rule."""
import datetime
import json
import secrets
import threading
import time

from character.interactions import preset


class Gate:
    """Local datetimes select quiet hours and the budget day. Cooldowns use monotonic seconds."""

    COMPANION = ("comment", "stuck")
    MAX_COMMENT_SCALE = 3.0
    BUBBLE_GAP = 45.0  # seconds between a thought bubble and a non-P1 spoken line, whichever came first

    def __init__(self, enabled=False, same_cooldown=None, cross_cooldown=30.0,
                 daily_limit=20, state_scale=None, interaction_preset="balanced", db=None, db_lock=None,
                 monotonic=time.monotonic):
        """state_scale: None, or a callable giving her state's factor on the comment cooldown; below 1 counts as 1.
        db: a store connection the day's count and refusals (gate_day) and the muted categories (gate_mute) are kept
        in; None keeps them in memory only."""
        self.interaction = preset(interaction_preset)
        self.enabled = enabled and self.interaction.proactive_speech
        # (on, [[start, end], ...]): local minutes of the day 0-1439; a range may cross midnight
        self._quiet = (False, [[22 * 60, 8 * 60]])
        self.same_cooldown = self.interaction.same_cooldown if same_cooldown is None else same_cooldown
        self.cross_cooldown = cross_cooldown
        self.daily_limit = daily_limit
        # user_now's meeting (or sharing), fullscreen, user_speaking and typing as of the latest coarse beat
        self.user_speaking = self.fullscreen = self.meeting = self.typing = False
        self.meeting_manual = False  # PUT /observation/meeting; coarse beats set only meeting
        self.stage = "normal"  # user_now's stage; offstage and quiet hold every non-P0 line
        self.focus = False  # a focus session runs: only P0 and P1 pass
        self.muted = frozenset()  # categories the user turned off; their P0 and P1 lines still pass
        self.monotonic = monotonic
        self._committed = {}
        self._last_commit = None
        self._spoken = self._thought = None  # last non-P0 line admitted or voiced, last thought shown
        self._day, self._count = None, 0
        self._blocked = 0  # non-P0 lines refused on self._day
        self.scale = {}  # category -> factor on same_cooldown
        self.cooldown = {}  # category -> its own cooldown in seconds, in place of same_cooldown
        self.state_scale = state_scale
        self.on_decision = None  # callable(kind, attrs, key); whatever it raises is dropped
        self.db = db
        self._companion = None  # None: on with proactive speech
        self._db_lock = threading.RLock() if db_lock is None else db_lock
        self._settings_lock = threading.Lock()  # one decision reads enabled and the cooldowns of one setting
        if db is not None:
            today = datetime.date.today()
            with self._db_lock:
                row = db.execute("SELECT count, blocked FROM gate_day WHERE day = ?", (today.isoformat(),)).fetchone()
                if row is not None:
                    self._day, (self._count, self._blocked) = today, row
                self.muted = frozenset(kind for (kind,) in db.execute("SELECT kind FROM gate_mute"))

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

    @property
    def quiet_settings(self):
        """(quiet hours on, their ranges) as stored, else off with [[1320, 480]] (22:00-08:00)."""
        with self._db_lock:
            if self.db is None:
                return self._quiet
            rows = dict(self.db.execute("SELECT key, value FROM proactive_settings"
                                        " WHERE key IN ('quiet_enabled', 'quiet_minute_ranges')").fetchall())
        if "quiet_enabled" not in rows:
            return self._quiet
        # Old whole-hour ranges are not migrated; their switch still holds.
        ranges = json.loads(rows["quiet_minute_ranges"]) if "quiet_minute_ranges" in rows else self._quiet[1]
        return rows["quiet_enabled"] == "true", ranges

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

    def set_interaction(self, enabled, interaction_preset):
        """Proactive speech and the interaction preset, as the constructor takes them."""
        interaction = preset(interaction_preset)
        with self._settings_lock:
            self.interaction = interaction
            self.enabled = enabled and interaction.proactive_speech
            self.same_cooldown = interaction.same_cooldown

    def set_muted(self, categories):
        """The categories whose P2 and lower lines are refused from now on, replacing the ones before."""
        muted = frozenset(categories)
        with self._db_lock:
            if self.db is not None:
                with self.db:
                    self.db.execute("DELETE FROM gate_mute")
                    self.db.executemany("INSERT INTO gate_mute (kind) VALUES (?)", [(kind,) for kind in sorted(muted)])
            self.muted = muted

    def admit(self, category, level, now=None, key=None, commit=True):
        """Return (True, None) and count it, or (False, reason) and count only the refusal (non-P0).
        key: groups this decision with the events of what it is for; None gives it its own.
        commit False: an admitted line is counted later, by commit()."""
        now = now or datetime.datetime.now()
        with self._settings_lock:
            tick = self.monotonic()
            reason = None if level == "P0" else self._settled_reason(category, now, level, tick)
            if level != "P0" and reason is None:
                self._spoken = tick
            if commit and level != "P0" and reason is None:
                self._commit_locked(category, now, tick)
            if reason is not None:
                if self._day != now.date():
                    self._day, self._count, self._blocked = now.date(), 0, 0
                self._blocked += 1
                self._save()
        self.report(category, level, reason, key)
        return reason is None, reason

    def report(self, category, level, reason, key=None):
        """Records a decision on a line of category, refused for reason or (None) admitted; counts nothing."""
        if self.on_decision is not None:
            try:
                self.on_decision("gate.decided", {"kind": category, "level": level, "speak": reason is None,
                                                  "reason": reason}, key or secrets.token_hex(8))
            except Exception:  # a decision record never changes the decision
                pass

    def commit(self, category, now=None):
        """Start the cooldowns of a non-P0 line and add it to the daily count."""
        now = now or datetime.datetime.now()
        with self._settings_lock:
            self._commit_locked(category, now, self.monotonic())

    def thought_shown(self):
        """A thought bubble went up: spoken lines keep BUBBLE_GAP to it; counts nothing."""
        with self._settings_lock:
            self._thought = self.monotonic()

    def _commit_locked(self, category, now, tick):
        if self._day != now.date():
            self._day, self._count, self._blocked = now.date(), 0, 0
        self._committed[category] = self._last_commit = self._spoken = tick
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

    def check(self, category, now=None, level=None):
        """The reason a non-P0 admit at level would give now, or None; counts and reports nothing."""
        with self._settings_lock:
            return self._settled_reason(category, now or datetime.datetime.now(), level, self.monotonic())

    def _settled_reason(self, category, now, level, tick):
        if not self.enabled:
            return "disabled"
        if category in self.COMPANION and not self.companion:
            return "companion_off"
        if category in self.muted and level != "P1":
            return "muted"
        if self.meeting or self.meeting_manual:
            return "meeting"
        if self.stage in ("offstage", "quiet"):
            return self.stage
        if self.focus and level != "P1":
            return "focus"
        if self.user_speaking:
            return "user_speaking"
        if self.fullscreen and level != "P1":
            return "fullscreen"
        minute = now.hour * 60 + now.minute
        if any((start <= minute or minute < end) if start > end else start <= minute < end
               for start, end in self.quiet):
            return "quiet_hours"
        # Before the budget reasons, which a thought does not keep.
        other = self._spoken if category == "thought" else None if level == "P1" else self._thought
        if other is not None and tick - other < self.BUBBLE_GAP:
            return "bubble_gap"
        if self._day != now.date():
            self._day, self._count, self._blocked = now.date(), 0, 0
        if self._count >= self.daily_limit:
            return "daily_limit"
        last = self._committed.get(category)
        scale = self.scale.get(category, 1)
        if category == "comment":
            if self.state_scale is not None:
                scale *= max(1, self.state_scale())
            scale = min(self.MAX_COMMENT_SCALE, scale)
        if last is not None and tick - last < self.cooldown.get(category, self.same_cooldown) * scale:
            return "same_cooldown"
        if self._last_commit is not None and tick - self._last_commit < self.cross_cooldown:
            return "cross_cooldown"
        return None
