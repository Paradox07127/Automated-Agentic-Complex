import json
import math
import secrets
import threading
import time
from brain.language import localized
from infra.localtime import epoch, zone_offset
from sessions.registry import APPS

TRANSITIONS = {"armed": ("armed", "triggered", "fulfilled", "missed", "cancelled"),
               "triggered": ("armed", "fulfilled", "missed", "cancelled"), "fulfilled": ("armed",),
               "missed": (), "cancelled": ()}
COLUMNS = ("id", "text", "due_at", "state", "created_at", "created_line", "delivered_line", "updated_at", "revision",
           "repeat", "trigger", "seen_at", "handled_at", "series_at")
SELECT = f"SELECT {', '.join(COLUMNS)} FROM commitments"

SNOOZE_DELIVERED = 86400  # seconds after delivery a fulfilled reminder may still be snoozed
TRIGGER_TTL = 86400  # seconds an unfired trigger stays armed
MISSED_AFTER = 600  # seconds past its time an armed reminder is missed instead of said


def occurrence(due_at, repeat, after):
    t = time.localtime(due_at)
    days = 0
    while True:
        at = time.mktime((t.tm_year, t.tm_mon, t.tm_mday + days, t.tm_hour, t.tm_min, t.tm_sec, 0, 0, -1))
        if at > after and (repeat != "weekdays" or time.localtime(at).tm_wday < 5):
            return at
        days += 1


AWAITED = {'zh-Hans': {'approval': '审批等满 {minutes} 分钟', 'agent': '{agent} 做完', 'session': '会话做完'},
           'en': {'approval': 'an approval to wait {minutes} min', 'agent': '{agent} to finish',
                  'session': 'a session to finish'},
           'ja': {'approval': '承認待ち {minutes} 分', 'agent': '{agent} の完了', 'session': 'セッションの完了'}}


def awaited(trigger, language):
    words = localized(AWAITED, language)
    if trigger["kind"] == "approval_waiting":
        return words['approval'].format(minutes=trigger['minutes'])
    return words['agent'].format(agent=APPS[trigger['agent']]) if trigger.get("agent") else words['session']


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
        self._offset = None  # the UTC offset at the last _rezone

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

    def _rezone(self, now):
        """Keeps a repeating reminder's wall time when the system's time zone changes; a snoozed occurrence is a moment."""
        offset = zone_offset(now)
        if offset == self._offset and self._next is not None:
            return
        self._offset = offset
        row = self.db.execute("SELECT value FROM memory_settings WHERE key = 'reminder_offsets'").fetchone()
        saved, offsets = json.loads(row[0]) if row else {}, {}
        for commitment_id, repeat, column, at in self.db.execute(
                "SELECT id, repeat, iif(series_at IS NULL, 'due_at', 'series_at'), COALESCE(series_at, due_at)"
                " FROM commitments WHERE repeat IS NOT NULL AND state IN ('armed', 'triggered')").fetchall():
            made = saved.get(str(at))
            if made not in (None, time.localtime(at).tm_gmtoff):
                moved = epoch(at + made)
                at = occurrence(moved, repeat, now) if moved <= now < at else moved
                self._next = None
                self.db.execute(f"UPDATE commitments SET {column} = ? WHERE id = ?", (at, commitment_id))
            offsets[str(at)] = time.localtime(at).tm_gmtoff
        if offsets != saved:
            self.db.execute("INSERT OR REPLACE INTO memory_settings (key, value) VALUES ('reminder_offsets', ?)",
                            (json.dumps(offsets),))

    def next_due(self):
        with self.lock, self.db:
            self._rezone(self.clock())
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
        series = item["series_at"]
        due_at = occurrence(item["due_at"], item["repeat"], max(now, item["due_at"])) if series is None \
            else occurrence(series, item["repeat"], now)
        item = self._move(item["id"], "armed", now, delivered_line=delivered_line, due_at=due_at)
        self.db.execute("UPDATE commitments SET series_at = NULL WHERE id = ?", (item["id"],))
        return {**item, "series_at": None}

    def _idempotent(self, request_key, write):
        with self.lock, self.db:
            if request_key is None:
                return write()
            key = "character-reminder:" + request_key
            row = self.db.execute("SELECT answer FROM idempotency_receipts WHERE key = ?", (key,)).fetchone()
            if row:
                receipt = json.loads(row[0])
                if receipt.get('deleted'):
                    raise ValueError('reminder_deleted')
                return receipt
            item = write()
            self.db.execute("INSERT INTO idempotency_receipts (key, request, answer, at) VALUES (?, '', ?, ?)",
                            (key, json.dumps(item, ensure_ascii=False), self.clock()))
            return item

    def add(self, text, due_at, created_line=None, *, repeat=None, trigger=None, request_key=None):
        def write():
            now, commitment_id = self.clock(), secrets.token_hex(6)
            self._next = None
            self.db.execute("INSERT INTO commitments (id, text, due_at, state, created_at, created_line, updated_at,"
                            " repeat, trigger) VALUES (?, ?, ?, 'armed', ?, ?, ?, ?, ?)",
                            (commitment_id, text, due_at, now, created_line, now, repeat,
                             trigger and json.dumps(trigger, ensure_ascii=False)))
            return self._get(commitment_id)
        return self._idempotent(request_key, write)

    def due(self):
        now = self.clock()
        with self.lock, self.db:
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
        def write():
            now, item = self.clock(), self._checked(commitment_id, expected_revision)
            settled = item["state"] == "fulfilled" or item["repeat"] is not None and item["state"] == "armed" \
                and item["updated_at"] > item["created_at"] and item["series_at"] is None
            if not settled and item["repeat"] is not None:
                self._rearm(item, now)
            elif not settled:
                self._move(commitment_id, "fulfilled", now)
            return self._handled(commitment_id, now)
        return self._idempotent(request_key, write)

    def seen(self, commitment_id, revision):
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
        def write():
            now = self.clock()
            self._move(commitment_id, "cancelled", now, expected_revision=expected_revision)
            return self._handled(commitment_id, now)
        return self._idempotent(request_key, write)

    def snooze(self, commitment_id, due_at, *, expected_revision=None, request_key=None, once=False):
        def write():
            now, item = self.clock(), self._checked(commitment_id, expected_revision)
            if item["state"] == "fulfilled" and now - item["updated_at"] > SNOOZE_DELIVERED:
                raise ValueError("illegal_transition")
            self._move(commitment_id, "armed", now, due_at=due_at)
            series = (item["series_at"] or item["due_at"]) if once and item["repeat"] is not None else None
            self.db.execute("UPDATE commitments SET series_at = ? WHERE id = ?", (series, commitment_id))
            return self._handled(commitment_id, now)
        return self._idempotent(request_key, write)

    def miss_late(self, restarted=False):
        now, items = self.clock(), []
        with self.lock, self.db:
            self._rezone(now)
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
