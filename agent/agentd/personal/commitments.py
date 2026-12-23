import json
import math
import re
import secrets
import threading
import time
from brain.language import localized
from infra.canonical_json import digest

TRANSITIONS = {"armed": ("armed", "triggered", "fulfilled", "missed", "cancelled"),
               "triggered": ("armed", "fulfilled", "missed", "cancelled"), "fulfilled": ("armed",),
               "missed": (), "cancelled": ()}
COLUMNS = ("id", "text", "due_at", "state", "created_at", "created_line", "delivered_line", "updated_at", "revision",
           "repeat", "trigger", "seen_at", "handled_at", "series_at")
SELECT = f"SELECT {', '.join(COLUMNS)} FROM commitments"

ASK = "提醒我"
DIGITS = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
NUM = r"[0-9]+|[零一二两三四五六七八九十]+"
RELATIVE = re.compile(rf"(?:({NUM})\s*(分钟|个?小时|个半小时)|半小时)后")
REPEAT = {"每天": "daily", "每个工作日": "weekdays", "工作日": "weekdays"}
QUOTED = re.compile(r"「[^「」]*」")
SNOOZE_DELIVERED = 86400  # seconds after delivery a fulfilled reminder may still be snoozed
TRIGGER_TTL = 86400  # seconds an unfired trigger stays armed
MISSED_AFTER = 600  # seconds past its time an armed reminder is missed instead of said
DATE = re.compile(r"今天|明天|大后天|后天|下周[一二三四五六日天]|[这本]?(?:周|星期|礼拜)[一二三四五六日天]")
DAY_PART = {"今晚": ("今天", "晚上"), "明早": ("明天", "早上"), "明晚": ("明天", "晚上")}
CLOCK = re.compile(rf"(?:({DATE.pattern})?\s*(早上|上午|中午|下午|晚上|凌晨)?|({'|'.join(DAY_PART)}))\s*"
                   rf"(?:([0-9]{{1,2}})(?:[:：]([0-9]{{2}}))?\s*(am|pm)|"
                   rf"([0-9]{{1,2}})[:：]([0-9]{{2}})|({NUM})点(?:半|({NUM})分)?)", re.I)
UNPARSED_TIME = re.compile(r"早上|上午|中午|下午|晚上|凌晨|傍晚|今晚|明早|明晚|月底前?|月初|下个?月|周末|下周|晚点|一会儿|"
                           r"[0-9零一二两三四五六七八九十]+[号日]")


def number(text):
    """Arabic digits, or a Chinese number from 零 to 五十九; None otherwise."""
    if text.isascii():
        return int(text)
    tens, ten, ones = text.partition("十")
    if not ten:
        return DIGITS.get(text) if len(text) == 1 else None
    tens = DIGITS.get(tens) if tens else 1
    ones = DIGITS.get(ones) if ones else 0
    if tens is None or ones is None or not 1 <= tens <= 5:
        return None
    return tens * 10 + ones


def _due(match, now):
    if match.re is RELATIVE:
        if match.group(1) is None:
            return now + 1800
        amount = number(match.group(1))
        unit = 60 if match.group(2) == "分钟" else 3600
        return None if amount is None else now + amount * unit + (1800 if match.group(2) == "个半小时" else 0)
    if match.re is DATE:
        if match.group() == "今天":
            return None
        day, part, hour, minute = match.group(), None, 9, 0
    else:
        day, part, day_part, ampm_hour, ampm_minute, ampm, hour, minute, cn_hour, cn_minute = match.groups()
        if day_part is not None:
            day, part = DAY_PART[day_part]
        if ampm is not None:
            hour, minute = int(ampm_hour), int(ampm_minute or 0)
            if not 1 <= hour <= 12 or part is not None:
                return None
            hour = hour % 12 + (12 if ampm.lower() == "pm" else 0)
        elif hour is None:
            hour = number(cn_hour)
            minute = 30 if match.group(0).endswith("半") else 0 if cn_minute is None else number(cn_minute)
        else:
            hour, minute = int(hour), int(minute)
    if hour is None or minute is None or hour > 23 or minute > 59:
        return None
    # 中午一点 is 13:00, 中午十一点 and 十二点 keep their hour.
    if part in ("下午", "晚上") and 1 <= hour <= 11 or part == "中午" and 1 <= hour <= 10:
        hour += 12
    elif part in ("晚上", "凌晨") and hour == 12:
        hour = 24 if part == "晚上" else 0  # 晚上十二点 is the midnight that ends that evening
    today = time.localtime(now)

    def at(days):
        return time.mktime((today.tm_year, today.tm_mon, today.tm_mday + days, hour, minute, 0, 0, 0, -1))

    days = {"明天": 1, "后天": 2, "大后天": 3}.get(day)
    if days is not None:
        return at(days)
    if day is not None and day != "今天":
        weekday = 6 if day[-1] in "日天" else DIGITS[day[-1]] - 1
        days = 7 - today.tm_wday + weekday if day.startswith("下周") else (weekday - today.tm_wday) % 7
        return at(days) if days or at(0) > now else at(7)
    if day == "今天":
        return at(0) if at(0) > now else None
    return at(0) if at(0) > now else at(1)


def occurrence(due_at, repeat, after):
    t = time.localtime(due_at)
    days = 0
    while True:
        at = time.mktime((t.tm_year, t.tm_mon, t.tm_mday + days, t.tm_hour, t.tm_min, t.tm_sec, 0, 0, -1))
        if at > after and (repeat != "weekdays" or time.localtime(at).tm_wday < 5):
            return at
        days += 1


def parse_reminder(text, now):
    """(due_at, what, repeat); None when the time or what is missing."""
    if ASK not in text:
        return None
    # A 「…」 span is a name, such as a dropped file's: no repeat or time is read from inside it.
    masked = QUOTED.sub(lambda m: "\0" * len(m.group()), text)
    word = next((w for w in REPEAT if w in masked), None)
    repeat = REPEAT.get(word)
    if word is not None:
        at = masked.index(word)
        text, masked = text[:at] + text[at + len(word):], masked[:at] + masked[at + len(word):]
    match = RELATIVE.search(masked) or CLOCK.search(masked) or DATE.search(masked)
    if match is None:
        return None
    due_at = _due(match, now)
    what = (text[:match.start()] + text[match.end():]).replace(ASK, "", 1).strip().strip("：，").strip()
    before, after = masked[:match.start()].replace(ASK, "").rstrip(), masked[match.end():].replace(ASK, "").lstrip()
    # A second time expression touching the used one makes the time ambiguous.
    if due_at is None or not what or any(w.match(after) or any(m.end() == len(before) for m in w.finditer(before))
                                         for w in (RELATIVE, CLOCK, DATE, UNPARSED_TIME)):
        return None
    return (due_at if repeat is None else occurrence(due_at, repeat, now)), what, repeat


# by reply language code; "harness" (None) takes the Chinese words
AWAITED = {'zh-Hans': {'approval': '审批等满 {minutes} 分钟', 'agent': '{agent} 做完', 'session': '会话做完'},
           'en': {'approval': 'an approval has waited {minutes} min', 'agent': '{agent} finishes',
                  'session': 'a session finishes'},
           'ja': {'approval': '承認待ち {minutes} 分', 'agent': '{agent} の完了', 'session': 'セッションの完了'}}


def awaited(trigger, language):
    words = localized(AWAITED, language)
    if trigger["kind"] == "approval_waiting":
        return words['approval'].format(minutes=trigger['minutes'])
    return words['agent'].format(agent=trigger['agent']) if trigger.get("agent") else words['session']


def _matches(trigger, kind, attrs):
    if trigger["kind"] != kind:
        return False
    if kind == "approval_waiting":
        return attrs["minutes"] >= trigger["minutes"]
    return trigger.get("agent") in (None, attrs["agent"]) and trigger.get("session_id") in (None, attrs["session_id"])


def _row(row):
    item = dict(zip(COLUMNS, row))
    item["trigger"] = item["trigger"] and json.loads(item["trigger"])
    return item


class Commitments:
    def __init__(self, db, lock=None, clock=time.time):
        self.db, self.clock = db, clock
        self.lock = threading.RLock() if lock is None else lock
        self._next = None  # next_due()'s answer until a write; None: not known

    def _get(self, commitment_id):
        row = self.db.execute(f"{SELECT} WHERE id = ?", (commitment_id,)).fetchone()
        return row and _row(row)

    def _checked(self, commitment_id, expected_revision=None):
        item = self._get(commitment_id)
        if item is None:
            raise ValueError("unknown_commitment")
        if expected_revision not in (None, item["revision"]):
            raise ValueError("commitment_changed")
        return item

    def next_due(self):
        with self.lock:
            if self._next is None:
                due, created = self.db.execute(
                    "SELECT MIN(due_at), MIN(CASE WHEN due_at IS NULL THEN created_at END) FROM commitments"
                    " WHERE state = 'armed'").fetchone()
                self._next = min(math.inf if due is None else due,
                                 math.inf if created is None else created + TRIGGER_TTL)
            return self._next

    def _move(self, commitment_id, state, now, delivered_line=None, due_at=None, expected_revision=None):
        item = self._checked(commitment_id, expected_revision)
        if state not in TRANSITIONS[item["state"]]:
            raise ValueError("illegal_transition")
        self._next = None
        # Each time it comes due its card is unseen and unhandled again.
        self.db.execute("UPDATE commitments SET state = ?, updated_at = ?,"
                        " delivered_line = COALESCE(?, delivered_line),"
                        " due_at = COALESCE(?, due_at), revision = revision + 1,"
                        " seen_at = CASE ? WHEN 'triggered' THEN NULL ELSE seen_at END,"
                        " handled_at = CASE ? WHEN 'triggered' THEN NULL ELSE handled_at END WHERE id = ?",
                        (state, now, delivered_line, due_at, state, state, commitment_id))
        return self._get(commitment_id)

    def _handled(self, commitment_id, now):
        self.db.execute("UPDATE commitments SET handled_at = ? WHERE id = ?", (now, commitment_id))
        return self._get(commitment_id)

    def _rearm(self, item, now, delivered_line=None):
        """At its series' next own time after now; a snoozed re-delivery it held is dropped."""
        series = item["series_at"]
        due_at = occurrence(item["due_at"], item["repeat"], max(now, item["due_at"])) if series is None \
            else occurrence(series, item["repeat"], now)
        item = self._move(item["id"], "armed", now, delivered_line=delivered_line, due_at=due_at)
        self.db.execute("UPDATE commitments SET series_at = NULL WHERE id = ?", (item["id"],))
        return {**item, "series_at": None}

    def _idempotent(self, request_key, request, write):
        """A retry under the same request_key replays its receipt."""
        with self.lock, self.db:
            if request_key is None:
                return write()
            key, encoded = "character-reminder:" + request_key, 'sha256:' + digest(request)
            row = self.db.execute("SELECT request, answer FROM idempotency_receipts WHERE key = ?", (key,)).fetchone()
            if row:
                if row[0] != encoded:
                    raise ValueError("reminder_request_changed")
                receipt = json.loads(row[1])
                if receipt.get('deleted'):
                    raise ValueError('reminder_deleted')
                return receipt
            item = write()
            self.db.execute("INSERT INTO idempotency_receipts (key, request, answer, at) VALUES (?, ?, ?, ?)",
                            (key, encoded, json.dumps(item, ensure_ascii=False), self.clock()))
            return item

    def add(self, text, due_at, created_line=None, *, repeat=None, trigger=None, request_key=None, due_in=None):
        """due_in: the seconds a relative request gave: a retry under request_key is matched by them, not by due_at."""
        request = {"operation": "create", "text": text, **({"due_at": due_at} if due_in is None else {"due_in": due_in}),
                   "created_line": created_line, "repeat": repeat, **({"trigger": trigger} if trigger else {})}

        def write():
            now, commitment_id = self.clock(), secrets.token_hex(6)
            self._next = None
            self.db.execute("INSERT INTO commitments (id, text, due_at, state, created_at, created_line, updated_at,"
                            " repeat, trigger) VALUES (?, ?, ?, 'armed', ?, ?, ?, ?, ?)",
                            (commitment_id, text, due_at, now, created_line, now, repeat,
                             trigger and json.dumps(trigger, ensure_ascii=False)))
            return self._get(commitment_id)
        return self._idempotent(request_key, request, write)

    def due(self):
        now = self.clock()
        with self.lock, self.db:
            # Its rows may be gone without a write here (daemon/lifecycle.py clears the tables).
            self._next = None
            return [self._move(commitment_id, "triggered", now) for commitment_id, in self.db.execute(
                "SELECT id FROM commitments WHERE state = 'armed' AND due_at <= ? ORDER BY due_at", (now,)).fetchall()]

    def fire(self, kind, attrs):
        now = self.clock()
        with self.lock, self.db:
            return [self._move(item["id"], "armed", now, due_at=now)
                    for item in map(_row, self.db.execute(f"{SELECT} WHERE state = 'armed' AND due_at IS NULL"
                                                         " AND trigger IS NOT NULL ORDER BY created_at").fetchall())
                    if _matches(item["trigger"], kind, attrs)]

    def expire(self):
        now = self.clock()
        with self.lock, self.db:
            return [self._move(commitment_id, "missed", now) for commitment_id, in self.db.execute(
                "SELECT id FROM commitments WHERE state = 'armed' AND due_at IS NULL"
                " AND created_at <= ? ORDER BY created_at", (now - TRIGGER_TTL,)).fetchall()]

    def fulfill(self, commitment_id, line_id):
        with self.lock, self.db:
            now, item = self.clock(), self._checked(commitment_id)
            if item["repeat"] is not None:
                return self._rearm(item, now, line_id)
            return self._move(commitment_id, "fulfilled", now, delivered_line=line_id)

    def complete(self, commitment_id, *, expected_revision=None, request_key=None):
        """A one-off already delivered, or a repeating one its delivery already re-armed, stays as it is."""
        request = {"operation": "complete", "id": commitment_id, "revision": expected_revision}

        def write():
            now, item = self.clock(), self._checked(commitment_id, expected_revision)
            # updated_at is created_at until a first occurrence re-armed it: before that there is none to keep.
            settled = item["state"] == "fulfilled" or item["repeat"] is not None and item["state"] == "armed" \
                and item["updated_at"] > item["created_at"] and item["series_at"] is None
            if not settled and item["repeat"] is not None:
                self._rearm(item, now)
            elif not settled:
                self._move(commitment_id, "fulfilled", now)
            return self._handled(commitment_id, now)
        return self._idempotent(request_key, request, write)

    def seen(self, commitment_id, revision):
        """Acknowledges this firing only; delivery may already have fulfilled or re-armed it."""
        with self.lock, self.db:
            item = self._get(commitment_id)
            if item is None:
                return None
            delivered = item["state"] == "fulfilled" or (item["state"] == "armed" and item["repeat"] is not None)
            firing = item["revision"] - 1 if delivered else item["revision"]
            if item["handled_at"] is not None or firing != revision or not (delivered or item["state"] == "triggered"):
                raise ValueError("commitment_changed")
            if item["seen_at"] is not None:
                return item
            now = self.clock()
            self.db.execute("UPDATE commitments SET seen_at = ? WHERE id = ?", (now, commitment_id))
            if item["state"] == "triggered" and item["repeat"] is None:
                return self._move(commitment_id, "fulfilled", now)
            return self._get(commitment_id)

    def cancel(self, commitment_id, *, expected_revision=None, request_key=None):
        request = {"operation": "cancel", "id": commitment_id, "revision": expected_revision}

        def write():
            now = self.clock()
            self._move(commitment_id, "cancelled", now, expected_revision=expected_revision)
            return self._handled(commitment_id, now)
        return self._idempotent(request_key, request, write)

    def snooze(self, commitment_id, due_at, *, expected_revision=None, request_key=None, due_in=None, once=False):
        """due_in: as add's; once: a repeating one goes on at its series' own time after it, else the series moves."""
        request = {"operation": "postpone" if once else "reschedule", "id": commitment_id,
                   **({"due_at": due_at} if due_in is None else {"due_in": due_in}), "revision": expected_revision}

        def write():
            now, item = self.clock(), self._checked(commitment_id, expected_revision)
            if item["state"] == "fulfilled" and now - item["updated_at"] > SNOOZE_DELIVERED:
                raise ValueError("illegal_transition")
            self._move(commitment_id, "armed", now, due_at=due_at)
            series = (item["series_at"] or item["due_at"]) if once and item["repeat"] is not None else None
            self.db.execute("UPDATE commitments SET series_at = ? WHERE id = ?", (series, commitment_id))
            return self._handled(commitment_id, now)
        return self._idempotent(request_key, request, write)

    def miss_late(self, restarted=False):
        """The items the system slept through, a repeating one re-armed; restarted: also those due but not delivered."""
        now, items = self.clock(), []
        with self.lock, self.db:
            for item in map(_row, self.db.execute(
                    f"{SELECT} WHERE state = 'armed' AND due_at < ? OR ? AND state = 'triggered' ORDER BY due_at",
                    (now - MISSED_AFTER, restarted)).fetchall()):
                if item["repeat"] is None:
                    item = self._move(item["id"], "missed", now)
                else:
                    self._rearm(item, now)
                items.append(item)
        return items

    def delete(self, commitment_id):
        with self.lock, self.db:
            self._next = None
            deleted = self.db.execute("DELETE FROM commitments WHERE id = ?", (commitment_id,)).rowcount > 0
            # A content-free receipt, so a retry in flight cannot recreate a deleted reminder.
            self.db.execute("UPDATE idempotency_receipts SET answer = ? WHERE key LIKE 'character-reminder:%'"
                            " AND json_valid(answer) AND json_extract(answer, '$.id') = ?",
                            (json.dumps({'id': commitment_id, 'deleted': True}), commitment_id))
        return deleted

    def list(self, states=None):
        where = "" if states is None else f" WHERE state IN ({', '.join('?' * len(states))})"
        with self.lock:
            rows = self.db.execute(f"{SELECT}{where} ORDER BY due_at", tuple(states or ())).fetchall()
        return [_row(row) for row in rows]
