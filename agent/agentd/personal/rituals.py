"""Tap rituals:what a click on the character says, one at a time by priority. A daily kind counts once its
line completed, and is not offered again once the user cut it off while it played; ritual_log keeps both across
restarts. A line that failed or was cancelled before it was heard is offered on the next tap."""
import calendar
import datetime
import random
import re
import threading
import time

from character.proactive import WAITING
from personal import festivals

KINDS = ("birthday", "morning", "report")  # highest priority first
MORNING_FROM = 5  # local hour the morning greeting opens; the report time closes it
REPORT_TIME = (17, 30)  # local time of day the report is due
SETTLED = ("completed", "interrupted")  # line states after which a kind is not offered again that day
WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
_MONTHS = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3,
    "april": 4, "apr": 4, "may": 5, "june": 6, "jun": 6, "july": 7, "jul": 7,
    "august": 8, "aug": 8, "september": 9, "sept": 9, "sep": 9,
    "october": 10, "oct": 10, "november": 11, "nov": 11, "december": 12, "dec": 12,
}
_MONTH_NAMES = "|".join(sorted(_MONTHS, key=len, reverse=True))
_EN_MONTH_DAY = re.compile(rf"\b({_MONTH_NAMES})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?\b", re.I)
_EN_DAY_MONTH = re.compile(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?(?:\s+of)?\s+({_MONTH_NAMES})\.?\b", re.I)
BIRTHDAY = (
    re.compile(r"(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]"),
    re.compile(r"(?<!\d)(?:\d{4}[-/.])?(\d{1,2})[-/.](\d{1,2})(?!\d)"),
)
# Each is the (facts, aim) of an events.cue. Both texts before .format go through egress.authored; the fields filled
# in are observed, but {user_title} is the card's user_title.
TEMPLATES = {
    "birthday": ("{user_title} touched you, and today is their birthday.",
                 "Wish them a happy birthday in one line: sincere, not too grand."),
    "morning": ("This is the first time {user_title} has touched you today; it is {weekday} {time}.{festival}",
                "Give them the first greeting of the day in one line: good morning before noon, and once past noon a "
                "greeting that fits the hour; you may add a little care about their day; do not announce the time."),
    "report": ("{user_title} touched you, and it is time for today's end-of-day report. What happened today is in the "
               "live material. Today {sessions} sessions were opened, sub-agents finished {agents_done} and failed "
               "{agents_failed}, and you opened {own_sessions} sessions for them; still waiting: {waiting}.",
               "Tell them in two or three sentences: first the main things done today and how far each got, then one "
               "sentence with the session count; if something is still waiting, mention it. Do not read out times one "
               "by one, do not judge."),
}
# The morning's {festival} on a festival day, else ""; name: festivals.names in the reply language.
FESTIVAL = " Today is {name}; you may wish them a happy festival in the same line."
# A tap with no ritual pending; it goes through egress.authored too. {place}: its region's TAP_REGION_TEXT, else "you".
TAP = ("{user_title} reached out and lightly touched {place}.",
       "Answer with a line or two: if the earlier topic is not finished, carry on with that topic; with no topic, they "
       "most likely just want to see you and say hello, not hand you a task. React as someone nearby would to a light "
       "touch, which is nothing to make a fuss about. Where you were touched may shape your reaction but need not be "
       "said, and you may also just turn and talk to them; mention live details such as the time or sessions only "
       "when they truly matter.")
# TAP for count > 1 clicks since the last tap request.
TAPS = ("{user_title} touched {place} {count} times in a row.",
        "React in a line or two of short words, by the count: two or three touches feel like teasing you or wanting "
        "your attention, so you may ask curiously; the more touches, the more you may sound a little exasperated, or "
        "tease them back, still within your usual bounds. If the earlier topic is not finished, pick it up. Do not "
        "state the count.")
# Her opening line on the desktop once the first-run guide is done (RitualsGlueMixin.greet); through egress.authored.
GREETING = ("{user_title} has just finished setting you up on this computer and chose to talk with you; you now stand "
            "on their desktop for the first time.",
            "Give them your opening line: one or two short sentences as a first hello. Do not describe the setup, do "
            "not list what you can do, and do not ask them for a task.")
COUNTS = ("sessions","agents_done", "agents_failed", "gates_green", "gates_red", "guard_blocks", "own_sessions")


def pick_line(card, event, language, previous):
    choices = [entry[language] for entry in card.get("lines", {}).get(event, []) if language in entry]
    if not choices:
        return None
    return random.choice([text for text in choices if text != previous] or choices)


def _month_day(text):
    """The first calendar date the text names; February 29 is one."""
    text = text or ""
    found = [(int(m[1]), int(m[2])) for pattern in BIRTHDAY for m in pattern.finditer(text)]
    found += [(_MONTHS[m[1].lower()], int(m[2])) for m in _EN_MONTH_DAY.finditer(text)]
    found += [(_MONTHS[m[2].lower()], int(m[1])) for m in _EN_DAY_MONTH.finditer(text)]
    return next(((month, day) for month, day in found
                 if 1 <= month <= 12 and 1 <= day <= calendar.monthrange(2000, month)[1]), None)


class Rituals:
    def __init__(self, db, clock=time.time, memory=None, summary=None, on_change=None, arc=None,
                 greeted=None, lock=None):
        """db: the shared store; memory: Memory, for a confirmed birthday;
        summary(day) -> day_summary.summarize's result for local date day, or None; on_change() runs after
        something that may change pending(); arc(day) -> what was worked on local date day, or None;
        greeted(date) -> whether her return performance already welcomed the user on that local date, so the
        morning greeting is not due."""
        self.report_time = REPORT_TIME
        self.db, self.clock, self.memory, self.summary, self.on_change = db, clock, memory, summary, on_change
        self.arc, self.greeted = arc, greeted or (lambda day: False)
        self._lock = threading.RLock() if lock is None else lock

    def pending(self, now=None):
        """The kinds a tap may say now, highest priority first."""
        return [kind for kind, _ in self._due(self.clock() if now is None else now)]

    def pick(self, now=None, language=None):
        """(kind, its template's fields) of the highest pending kind, or None; language: the reply language code a
        festival is named in."""
        return next(iter(self._due(self.clock() if now is None else now, language)), None)

    def begin(self, kind, line_id):
        """line_id says kind from now; it counts once settled(line_id, "completed")."""
        now = self.clock()
        with self._lock:
            self.db.execute("INSERT INTO ritual_log (day, kind, line_id, state, at) VALUES (?, ?, ?, 'started', ?)",
                            (_day(now), kind, line_id, now))
            self.db.commit()

    def settled(self, line_id, state):
        """How line_id ended: "completed" counts, "interrupted" (the user cut it off) drops the kind for the day;
        any other state leaves it pending for the next tap."""
        with self._lock:
            row = self.db.execute("SELECT kind FROM ritual_log WHERE line_id = ?", (line_id,)).fetchone()
            if row is None:
                return
            self.db.execute("UPDATE ritual_log SET state = ?, at = ? WHERE line_id = ?", (state, self.clock(), line_id))
            self.db.commit()
        self._changed()

    def clear(self):
        """Forget the persisted completions during a full reset."""
        with self._lock:
            self.db.execute("DELETE FROM ritual_log")
            self.db.commit()

    def today(self, now=None):
        """[{kind, line_id, at}] of the rituals said to the end today, oldest first."""
        day = _day(self.clock() if now is None else now)
        with self._lock:
            rows = self.db.execute("SELECT kind, line_id, at FROM ritual_log WHERE day = ? AND state = 'completed'"
                                   " ORDER BY at, rowid", (day,)).fetchall()
        return [{"kind": kind, "line_id": line_id, "at": at} for kind, line_id, at in rows]

    def _changed(self):
        if self.on_change is not None:
            self.on_change()

    def _due(self, now, language=None):
        """(kind, fields) of each pending kind in priority order; lazy, so pick() reads the ledger only if it must."""
        local = datetime.datetime.fromtimestamp(now)
        day = local.date().isoformat()
        if self._birthday(local) and not self._done("birthday", day):
            yield "birthday", {}
        evening = (local.hour, local.minute) >= self.report_time
        if not evening and local.hour >= MORNING_FROM and not self._done("morning", day) \
                and not self.greeted(local.date()):
            name = festivals.names(local.date(), language)
            yield "morning", {"weekday": WEEKDAYS[local.weekday()], "time": f"{local:%H:%M}",
                              "festival": FESTIVAL.format(name=name) if name else ""}
        if evening and not self._done("report", day):
            summary = self.summary(day) if self.summary is not None else None
            arc_text = self.arc(day) if self.arc is not None else None
            counted = bool(summary) and any(summary.values())
            if counted or arc_text:  # only a day with some session event or episode has a report
                if not counted:
                    summary = {**dict.fromkeys(COUNTS, 0), "waiting": []}
                waiting = "; ".join(f"{w['name']} {w.get('word') or WAITING[w['state']]}" for w in summary["waiting"]) or "none"
                yield "report", {**{k: v for k, v in summary.items() if k != "waiting"}, "waiting": waiting,
                                 "arc": arc_text or "no record"}

    def _birthday(self, local):
        if self.memory is None:
            return False
        return any(fact["kind"] == "birthday" and not fact["quiet"] and _month_day(fact["text"]) == (local.month, local.day)
                   for fact in self.memory.active(["confirmed_by_user"]))

    def _done(self, kind, day):
        with self._lock:
            return self.db.execute("SELECT 1 FROM ritual_log WHERE day = ? AND kind = ? AND state IN (?, ?)",
                                   (day, kind, *SETTLED)).fetchone() is not None


def _day(t):
    return datetime.date.fromtimestamp(t).isoformat()
