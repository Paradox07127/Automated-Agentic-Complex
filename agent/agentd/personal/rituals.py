import calendar
import datetime
import random
import re
import time

from infra.localtime import WEEKDAYS
from personal import festivals

FROM_HOUR = 5  # local hour from which the day's first greeting may come
MORNING_UNTIL = (17, 30)  # local hour and minute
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
TEMPLATES = {
    "birthday": ("{user_title} is at the computer, it is {weekday} {time}, and today is their birthday.{festival}",
                 "Wish them a happy birthday in one line: sincere, not too grand. If you have not greeted them today, let "
                 "the same line do it; do not announce the time."),
    "morning": ("{user_title} is at the computer for the first time today; it is {weekday} {time}.{festival}",
                "Give them the first greeting of the day in one line: good morning before noon, and once past noon a "
                "greeting that fits the hour; you may add a little care about their day; do not announce the time."),
}
FESTIVAL = " Today is {name}; you may wish them a happy festival in the same line."
OWN_BIRTHDAY = " Today is also your own birthday; you may let them know in the same line."
TAP = ("{user_title} reached out and lightly touched {place}.",
       "Answer with a line or two: if the earlier topic is not finished, carry on with that topic; with no topic, they "
       "most likely just want to see you and say hello, not hand you a task. React as someone nearby would to a light "
       "touch, which is nothing to make a fuss about. Where you were touched may shape your reaction but need not be "
       "said, and you may also just turn and talk to them; mention live details such as the time or sessions only "
       "when they truly matter.")
TAPS = ("{user_title} touched {place} {count} times in a row.",
        "React in a line or two of short words, by the count: two or three touches feel like teasing you or wanting "
        "your attention, so you may ask curiously; the more touches, the more you may sound a little exasperated, or "
        "tease them back, still within your usual bounds. If the earlier topic is not finished, pick it up. Do not "
        "state the count.")

# Seconds of being sprayed in one outing of the drone after which she says a line about it, and after which she has had enough.
SPRAYED_SAYS, SPRAYED_ENOUGH = 10, 45
SOAKED = ("{user_title} has been playing at spraying you with a little water drone for a while now, and there is water all over your hair and clothes.",
          "Say one short line about it as it happens: startled, laughing, grumbling or teasing them back, whichever is you. It is a game "
          "between the two of you: take it as one, unless it truly is not like you. If the earlier topic is not finished, leave it for later.")

# what came off, what went back on, and what she says of it
CHANGED = ("{user_title} has just taken this off you with the mouse: {what}.", "{user_title} has just put this back on you: {what}.",
           "Say one short everyday remark about it as yourself, matter of fact and friendly: you may ask to have it put back, say that the floor is cold or that "
           "you were looking for it, or thank them for what is back on. Name only what is told here. Say nothing of your body, of what is under it or of how you look, "
           "and do not flirt. If the earlier topic is not finished, leave it for later.")


def pick_line(card, event, language, previous):
    choices = [entry[language] for entry in card.get("lines", {}).get(event, []) if language in entry]
    if not choices:
        return None
    return random.choice([text for text in choices if text != previous] or choices)


def month_day(text):
    """(month, day) of the first date in `text`, None without one."""
    found = [(m.start(), int(m[1]), int(m[2])) for pattern in BIRTHDAY for m in pattern.finditer(text)]
    found += [(at, day, month) for at, month, day in found if month > 12]  # 22/10
    found += [(m.start(), _MONTHS[m[1].lower()], int(m[2])) for m in _EN_MONTH_DAY.finditer(text)]
    found += [(m.start(), _MONTHS[m[2].lower()], int(m[1])) for m in _EN_DAY_MONTH.finditer(text)]
    return next(((month, day) for _, month, day in sorted(found)
                 if 1 <= month <= 12 and 1 <= day <= calendar.monthrange(2000, month)[1]), None)


class Rituals:
    """Her first greeting of the day: which kinds are due, and what has been said."""

    def __init__(self, db, clock=time.time, *, memory, character):
        self.db, self._lock, self.clock, self.memory, self.character = db, db.lock, clock, memory, character

    def birthday(self):
        """Whether it is the user's birthday, from the hour she may greet them."""
        local = datetime.datetime.fromtimestamp(self.clock())
        return local.hour >= FROM_HOUR and self._birthday(local)

    def due(self):
        """The kinds one line says now, the one it is about first."""
        local = datetime.datetime.fromtimestamp(self.clock())
        if local.hour < FROM_HOUR:
            return []
        kinds = ["birthday"] if self._birthday(local) else []
        if (local.hour, local.minute) < MORNING_UNTIL:
            kinds.append("morning")
        with self._lock:
            said = {kind for kind, in self.db.execute("SELECT kind FROM ritual_log WHERE day = ?"
                                                      " AND state IN ('completed', 'interrupted')", (_day(self.clock()),))}
        return [kind for kind in kinds if kind not in said]

    def facts(self, language=None, own_birthday=False):
        local = datetime.datetime.fromtimestamp(self.clock())
        name = festivals.names(local.date(), language)
        return {"weekday": WEEKDAYS[local.weekday()], "time": f"{local:%H:%M}",
                "festival": (FESTIVAL.format(name=name) if name else "") + (OWN_BIRTHDAY if own_birthday else "")}

    def said(self, kinds, line_id):
        now = self.clock()
        with self._lock, self.db:
            self.db.executemany("INSERT INTO ritual_log (day, kind, line_id, state, at) VALUES (?, ?, ?, 'completed', ?)",
                                [(_day(now), kind, line_id, now) for kind in kinds])

    def today(self):
        day = _day(self.clock())
        with self._lock:
            rows = self.db.execute("SELECT kind, line_id, at FROM ritual_log WHERE day = ? AND state = 'completed'"
                                   " ORDER BY at, rowid", (day,)).fetchall()
        return [{"kind": kind, "line_id": line_id, "at": at} for kind, line_id, at in rows]

    def _birthday(self, local):
        return any(fact["kind"] == "birthday" and not fact["quiet"] and month_day(fact["text"]) == (local.month, local.day)
                   for fact in self.memory.visible(self.character()) if fact["source"] == "confirmed_by_user")


def _day(t):
    return datetime.date.fromtimestamp(t).isoformat()
