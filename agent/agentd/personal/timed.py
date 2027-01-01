"""The one list of what comes later: she tells the user (does "tell") or does a piece of work (does "work")."""
import calendar
from contextlib import closing, contextmanager
from datetime import date, timedelta
import json
import logging
import math
import os
from pathlib import Path
import secrets
import sqlite3
import time

from infra import paths
from infra.localtime import epoch, zone_offset

LOG = logging.getLogger(__name__)

COLUMNS = ("id", "does", "text", "instruction", "at", "clock", "days", "event", "state", "snoozed", "conversation_id", "scope_id",
           "last_run_at", "last_job_id", "last_error", "seen_at", "handled_at", "revision", "created_at", "updated_at")
TIME = ("at", "clock", "days", "event")
LATE = {"tell": 600, "work": 6 * 3600}  # seconds past its time it is missed
OVER = "missed"  # last_error of work whose time passed while the app was closed
OCCURRENCES_KEPT = 30 * 86400  # seconds the day view can look back


def next_at(clock, days, after, last=None):
    """The first clock time on one of days strictly after after, in local time (ISO weekdays: Monday=1)."""
    today = date(*time.localtime(after)[:3])
    if last:
        today = max(today, date.fromisoformat(last) + timedelta(days=1))
    hour, minute = map(int, clock.split(":"))
    for offset in range(9):
        day = today + timedelta(days=offset)
        at = epoch(calendar.timegm((*day.timetuple()[:3], hour, minute, 0)))
        if day.isoweekday() in days and at > after:
            return at


def _when(spec, now):
    """The columns of exactly one time: a moment, a clock time (without days: every day), or an event."""
    at, clock, event = spec.get("at"), spec.get("clock"), spec.get("event")
    if [at, clock, event].count(None) != 2 or clock is None and spec.get("days"):
        raise ValueError("invalid_time")
    days = sorted(spec.get("days") or range(1, 8)) if clock else None
    if clock:
        at = next_at(clock, days, now)
    elif at is not None and at <= now:
        raise ValueError("time_passed")
    return {"at": at, "clock": clock, "days": days and json.dumps(days), "snoozed": 0,
            "event": event and json.dumps(event, ensure_ascii=False)}


def _every(item):
    """Whether it waits again after an event."""
    return item["event"] is not None and item["event"]["kind"] == "session_done" and item["event"].get("every", False)


def repeats(item):
    return item["clock"] is not None or _every(item)


def reminder_revision(item):
    """A card keeps the due revision even after seen() or told() advances the reminder once."""
    if item["does"] == "tell" and item["last_run_at"] is not None and item["handled_at"] is None:
        return item["revision"] - (item["state"] in ("on", "done"))


def _awaited(item, kind, facts):
    event = item["event"]
    if event["kind"] != kind:
        return False
    if kind == "approval_waiting":
        return facts["minutes"] >= event["minutes"]
    project = facts.get("project")
    # Work waits only for the sessions she dispatched; a reminder for any.
    return facts["dispatched"] == (item["does"] == "work") and event.get("agent") in (None, facts["agent"]) \
        and event.get("session_id") in (None, facts.get("session_id")) \
        and event.get("project") in (None, project, project and Path(project).name)


def _row(row):
    item = dict(zip(COLUMNS, row))
    return {**item, "days": item["days"] and json.loads(item["days"]), "event": item["event"] and json.loads(item["event"]),
            "snoozed": bool(item["snoozed"])}


def _delete_from_copy(copy, ident):
    """copy: the file infra.store._back_up wrote before an update."""
    if not copy.exists():
        return
    try:
        times = copy.stat()
        with closing(sqlite3.connect(copy)) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            for table, column in (("commitments", "id"), ("schedules", "schedule_id"), ("schedule_runs", "schedule_id")):
                if table in tables:
                    db.execute(f"DELETE FROM {table} WHERE {column} = ?", (ident,))
        os.utime(copy, ns=(times.st_atime_ns, times.st_mtime_ns))  # its age decides when it goes
    except (sqlite3.Error, OSError) as error:
        LOG.warning("a deleted entry may stay in the copy made before the update: %s", type(error).__name__)


class Timed:
    def __init__(self, db, clock=time.time, changed=lambda: None):
        """changed(): called after each write."""
        self.db, self.lock, self.clock, self.changed = db, db.lock, clock, changed
        self._next = None  # next_due()'s answer until a write; None: not known
        self._offset = None  # the UTC offset at the last _rezone
        self.sleep = (math.inf, math.inf)  # most recent sleep in this process
        with self.lock, self.db:  # told before the last end and seen by nobody: told again, or missed by now
            self.db.execute("UPDATE timed SET state = 'on' WHERE state = 'due'")

    @contextmanager
    def _writing(self):
        with self.lock, self.db:
            self._next = None
            yield self.clock()
        self.changed()

    def _items(self, where, *args):
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join(COLUMNS)} FROM timed WHERE {where}"
                                   " ORDER BY at IS NULL, at, created_at, rowid", args).fetchall()
        return [_row(row) for row in rows]

    def list(self, states=None):
        return self._items(f"state IN ({', '.join('?' * len(states))})" if states else "1", *states or ())

    def get(self, ident):
        """Its row; ValueError for one that is not there."""
        for item in self._items("id = ?", ident):
            return item
        raise ValueError("unknown_timed")

    def _set(self, ident, turn=1, **columns):
        columns["updated_at"] = self.clock()
        self.db.execute(f"UPDATE timed SET {', '.join(f'{name} = ?' for name in columns)}, revision = revision + ? WHERE id = ?",
                        (*columns.values(), turn, ident))
        return self.get(ident)

    def _after(self, item, now, pending=False):
        """Keep the last local date and any outstanding card while scheduling the next occurrence."""
        day = time.strftime("%Y-%m-%d", time.localtime(item["at"])) if item["clock"] and not item["snoozed"] else ""
        if day or pending:
            self.db.execute("INSERT OR REPLACE INTO idempotency_receipts (key, request, answer, at) VALUES (?, ?, ?, ?)",
                            ("timed:" + item["id"], day, json.dumps(item["revision"] if pending else None), item["at"]))
        if item["clock"]:
            return {"state": "on", "snoozed": 0,
                    "at": next_at(item["clock"], item["days"], now if item["snoozed"] else max(now, item["at"]))}
        return {"state": "on", "snoozed": 0, "at": None} if _every(item) else {"state": "done"}

    def reminders(self):
        """The stack also needs the last unseen firing of a series already waiting for its next time."""
        with self.lock:
            items = self._items("does = 'tell'")
            for item in items:
                revision = reminder_revision(item)
                if item["state"] == "on" and item["seen_at"] is None and revision is not None:
                    row = self.db.execute("SELECT at FROM idempotency_receipts WHERE key = ? AND answer = ?",
                                          ("timed:" + item["id"], str(revision))).fetchone()
                    if row:
                        item.update(state="due", at=row[0], revision=revision)
            return items

    def _rezone(self, now):
        """A repeating one keeps its clock time when the time zone changes, also while agentd was off; a snoozed one its moment."""
        offset = zone_offset(now)
        if offset == self._offset:
            return
        self._offset = offset
        for item in self._items("state = 'on' AND clock IS NOT NULL AND NOT snoozed"):
            clock, days = item["clock"], item["days"]
            row = self.db.execute("SELECT request FROM idempotency_receipts WHERE key = ?", ("timed:" + item["id"],)).fetchone()
            last = row and row[0]
            if next_at(clock, days, item["at"] - 1, last) != item["at"]:
                self._next = None
                self.db.execute("UPDATE timed SET at = ? WHERE id = ?", (next_at(clock, days, now, last), item["id"]))

    def next_due(self):
        with self.lock, self.db:
            self._rezone(self.clock())
            if self._next is None:
                at = self.db.execute("SELECT MIN(at) FROM timed WHERE state = 'on'").fetchone()[0]
                self._next = math.inf if at is None else at
            return self._next

    def add(self, text, *, does="tell", instruction=None, state="on", conversation_id=None, scope_id=None, stored=None, **spec):
        if does == "work" and not instruction:
            raise ValueError("instruction_required")
        with self._writing() as now:
            item = {**_when(spec, now), "id": secrets.token_hex(6), "does": does, "text": text, "instruction": instruction,
                    "state": state, "conversation_id": conversation_id, "scope_id": scope_id, "created_at": now, "updated_at": now}
            self.db.execute(f"INSERT INTO timed ({', '.join(item)}) VALUES ({', '.join('?' * len(item))})", tuple(item.values()))
            if stored is not None:
                stored(item["id"])
            return self.get(item["id"])

    def update(self, ident, changes):
        with self._writing() as now:
            item = self.get(ident)
            columns = {name: value for name, value in changes.items() if name not in TIME}
            if item["does"] == "work" and columns.get("does") == "tell":
                columns.update(instruction=None, conversation_id=None, scope_id=None, last_job_id=None, last_run_at=None)
            if {**item, **columns}["does"] == "work" and not {**item, **columns}["instruction"]:
                raise ValueError("instruction_required")
            # A time it already waits for keeps a snooze.
            retimed = any(name in changes and (changes[name] != item[name] or item["state"] not in ("on", "off")) for name in TIME)
            if retimed and item["clock"] and changes.get("at") is None and changes.get("event") is None:
                changes = {"clock": item["clock"], "days": item["days"], **changes}
            if retimed or "state" in changes:
                columns["handled_at"] = now
            if retimed:
                columns.update(_when(changes, now))
                self.db.execute("DELETE FROM idempotency_receipts WHERE key = ?", ("timed:" + ident,))
                if item["state"] != "off":
                    columns.setdefault("state", "on")
            elif columns.get("state") == "on" != item["state"]:
                kept = ("clock", "days") if item["clock"] else ("event",) if item["event"] else ("at",)
                columns.update(_when({name: item[name] for name in kept}, now))
            # New words alone leave the card of a reminder that came due valid.
            words = reminder_revision(item) is not None and all(name == "text" or value == item[name] for name, value in columns.items())
            return self._set(ident, 0 if words else 1, last_error=None, **columns)

    def _for_action(self, ident, revision):
        """A card names one firing. A direct instruction in chat acts on the current entry."""
        item = self.get(ident)
        if revision is not None and revision != reminder_revision(item):
            raise ValueError("timed_changed")
        return item

    def snooze(self, ident, at, *, revision=None):
        """Puts off this occurrence alone."""
        with self._writing() as now:
            self._for_action(ident, revision)
            if at <= now:
                raise ValueError("time_passed")
            return self._set(ident, state="on", at=at, snoozed=1, handled_at=now)

    def complete(self, ident, *, revision=None):
        with self._writing() as now:
            item = self._for_action(ident, revision)
            # A repeating one that came due already waits for its next time: that one stays.
            over = item["state"] in ("done", "off") or repeats(item) and item["state"] == "on" and not item["snoozed"] \
                and item["last_run_at"] is not None
            return self._set(ident, handled_at=now, **{} if over else self._after(item, now))

    def seen(self, ident, revision):
        """The card of the time it came due with this revision is on screen."""
        with self._writing() as now:
            item = self._for_action(ident, revision)
            if item["seen_at"] is None:
                self.db.execute("UPDATE timed SET seen_at = ? WHERE id = ?", (now, ident))
                if item["state"] == "due":
                    self._set(ident, **self._after(item, now))
            return self.get(ident)

    def delete(self, ident):
        with self._writing():
            item = self.get(ident)
            _delete_from_copy(paths.before_update(Path(self.db.execute("PRAGMA database_list").fetchone()[2]).parent), ident)
            self.db.execute("DELETE FROM timed WHERE id = ?", (ident,))
            self.db.execute("DELETE FROM idempotency_receipts WHERE key = ? OR request = ?", ("timed:" + ident, ident))
            self.db.execute("DELETE FROM idempotency_receipts WHERE length(request) = 64"
                            " AND json_extract(answer, '$[1].entry.id') = ?", (ident,))
            return item

    def happened(self, kind, **facts):
        """What waits for this event comes due now."""
        with self.lock:
            found = [item for item in self._items("state = 'on' AND at IS NULL") if _awaited(item, kind, facts)]
            if found:
                with self._writing() as now:
                    for item in found:
                        self._set(item["id"], at=now)

    def due(self, ready=True):
        """(reminders to tell now, reminders missed, work to start now). Missed work is only marked; without ready no work is.
        What is missed moves on to its first time that is not, which may have come too: the next call finds it."""
        tell, missed, work = [], [], []
        with self.lock:
            now = self.clock()
            for item in self._items("state = 'on' AND at <= ? AND (does = 'tell' OR ?)", now, ready):
                oldest = now - LATE[item["does"]]
                late = item["at"] < oldest and not self.sleep[0] <= item["at"] <= self.sleep[1]
                if item["does"] == "work" and not late:
                    work.append(item)
                    continue
                with self._writing():
                    if item["does"] == "work":
                        self._lapse(item, oldest, OVER)
                        continue
                    (missed if late else tell).append(self._set(item["id"], state="missed" if late else "due", last_run_at=now,
                                                                seen_at=None, handled_at=None))
                    if repeats(item):
                        # The row moves on to the next time; the day view reads this one from here (request: the entry's id).
                        self.db.execute("DELETE FROM idempotency_receipts WHERE request = ? AND at < ?",
                                        (item["id"], now - OCCURRENCES_KEPT))
                        self.db.execute("INSERT OR REPLACE INTO idempotency_receipts (key, request, answer, at) VALUES (?, ?, ?, ?)",
                                        (f"timed:{item['id']}:{item['at']}", item["id"],
                                         json.dumps("missed" if late else "done"), item["at"]))
                        if late:
                            self._set(item["id"], **self._after(item, oldest))
        return tell, missed, work

    def skip_due(self):
        """No work that is due by now starts: it may have run after this store's rows were written."""
        with self.lock:
            now = self.clock()
            for item in self._items("state = 'on' AND does = 'work' AND at <= ?", now):
                with self._writing():
                    self._lapse(item, now, OVER)

    def told(self, item, pending=False):
        """Advance the reminder, keeping its card if the hidden character could not deliver it."""
        with self._writing() as now:
            if any(kept["revision"] == item["revision"] for kept in self._items("id = ?", item["id"])):
                self._set(item["id"], **self._after(item, now, pending))

    def _lapse(self, item, now, error):
        after = self._after(item, now)
        self._set(item["id"], last_error=error, **{**after, "state": "missed" if after["state"] == "done" else "on"})

    def ran(self, item, job_id, ahead):
        """In the transaction that stores the job, so that it runs once. ahead: the user started it before its time."""
        if self.get(item["id"])["revision"] != item["revision"]:
            raise ValueError("run_cancelled")
        now, self._next = self.clock(), None
        self._set(item["id"], last_run_at=now, last_job_id=job_id, last_error=None,
                  **{} if ahead and item["state"] != "missed" else self._after(item, now))
        self.changed()

    def failed(self, item, error, ahead, halt):
        """halt: it cannot run before the user changes it. Nothing when the user changed it meanwhile."""
        with self._writing() as now:
            if not any(kept["revision"] == item["revision"] for kept in self._items("id = ?", item["id"])):
                return
            if halt or ahead:
                self._set(item["id"], last_error=error, **{"state": "off"} if halt else {})
            else:
                self._lapse(item, now, error)


def merge(db):
    """The reminders and schedules of a store from before version 4, in the transaction that opens it."""
    tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    offsets = db.execute("SELECT value FROM memory_settings WHERE key = 'reminder_offsets'").fetchone()
    offsets = json.loads(offsets[0]) if offsets else {}
    states = {"armed": "on", "triggered": "due", "fulfilled": "done", "missed": "missed", "cancelled": "done"}

    def insert(**item):
        for name in ("days", "event"):
            item[name] = json.dumps(item[name], ensure_ascii=False) if item.get(name) else None
        db.execute(f"INSERT INTO timed ({', '.join(item)}) VALUES ({', '.join('?' * len(item))})", tuple(item.values()))

    for ident, text, due_at, state, created, updated, revision, repeat, trigger, seen, series_at, handled in db.execute(
            "SELECT id, text, due_at, state, created_at, updated_at, revision, repeat, trigger, seen_at, series_at, handled_at"
            " FROM commitments ORDER BY rowid").fetchall() if "commitments" in tables else ():
        own = due_at if series_at is None else series_at
        clock = None
        if repeat:  # read in the zone it was set in, which the computer may have left
            clock = time.strftime("%H:%M", time.gmtime(own + offsets.get(str(own), time.localtime(own).tm_gmtoff)))
        insert(id=ident, does="tell", text=text, at=due_at, state=states[state], clock=clock,
               days=repeat and list(range(1, 8 if repeat == "daily" else 6)), snoozed=int(series_at is not None),
               event=trigger and {name: value for name, value in json.loads(trigger).items() if value is not None},
               last_run_at=None if state == "cancelled" or state == "armed" and updated == created else updated, seen_at=seen, handled_at=handled,
               revision=revision, created_at=created, updated_at=updated)
    for ident, title, instruction, kind, trigger, enabled, conversation_id, at, last_run_at, last_job_id, created, updated, scope_id, error \
            in db.execute("SELECT schedule_id, title, instruction, trigger_kind, trigger_json, enabled, conversation_id, next_run_at,"
                          " last_run_at, last_job_id, created_at, updated_at, scope_id, (SELECT iif(r.state = 'missed', ?, r.error)"
                          " FROM schedule_runs r WHERE r.schedule_id = s.schedule_id ORDER BY r.rowid DESC LIMIT 1)"
                          " FROM schedules s ORDER BY rowid", (OVER,)).fetchall() if "schedules" in tables else ():
        old = json.loads(trigger)
        when = {"event": {"kind": kind, "agent": old["target"], "project": old["project"], "every": True}} if kind == "session_done" \
            else {"clock": old["at"], "days": old["weekdays"] if kind == "daily" else [old["weekday"]]}
        if "event" in when:
            when["event"] = {name: value for name, value in when["event"].items() if value is not None}
        insert(id=ident, does="work", text=title, instruction=instruction, at=at, state="on" if enabled else "off",
               conversation_id=conversation_id, scope_id=scope_id, last_run_at=last_run_at, last_job_id=last_job_id, last_error=error,
               created_at=created, updated_at=updated, **when)
    for table in ("commitments", "schedules", "schedule_runs"):
        db.execute(f"DROP TABLE IF EXISTS {table}")
    db.execute("DELETE FROM memory_settings WHERE key IN ('reminder_offsets', 'personal_agent_off_at')")
    # Answers kept against a resend, which hold the text of one deleted later.
    db.execute("DELETE FROM idempotency_receipts WHERE key LIKE 'character-reminder:%'"
               " OR json_valid(answer) AND json_extract(answer, '$[1].schedule') IS NOT NULL")
