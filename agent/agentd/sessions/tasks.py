import hashlib
import json
import threading
import time

TRANSITIONS = {
    "proposed": ("approved", "denied", "expired", "cancelled"),
    "approved": ("running", "failed", "cancelled", "expired"),
    "running": ("returned", "needs_review", "failed", "cancelled", "interrupted", "waiting_user"),
    "waiting_user": ("cancelled", "interrupted"),
    "returned": ("verifying", "interrupted"),
    "verifying": ("succeeded", "failed", "needs_review", "interrupted"),
    "needs_review": ("succeeded", "failed", "accepted", "rejected"),
    "succeeded": ("accepted", "rejected"), "accepted": (), "rejected": (), "failed": (), "denied": (), "expired": (), "cancelled": (),
    "interrupted": (),
}
RESTART = {"proposed": "expired", "approved": "expired", "running": "interrupted", "returned": "interrupted",
           "verifying": "interrupted"}
COLUMNS = ("task_id", "target", "cwd", "title", "mode", "state", "session_id", "created_at",
           "updated_at", "result_json", "requested_by")
SELECT = f"SELECT {', '.join(COLUMNS)} FROM tasks"


def delivery_id(task_id):
    return "delivery-" + hashlib.sha256(("task:" + task_id).encode()).hexdigest()[:32]


def _row(row):
    if row is None:
        return None
    task = dict(zip(COLUMNS, row))
    result = task.pop("result_json")
    task["result"] = None if result is None else json.loads(result)
    task["requested_by"] = None if task["requested_by"] is None else json.loads(task["requested_by"])
    return task


def _event(db, task_id, kind, at, attrs):
    seq = db.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM task_events WHERE task_id = ?", (task_id,)).fetchone()[0]
    db.execute("INSERT INTO task_events (task_id, seq, kind, at, attrs_json) VALUES (?, ?, ?, ?, ?)",
               (task_id, seq, kind, at, json.dumps(attrs, ensure_ascii=False) if attrs else None))


class TaskLedger:
    def __init__(self, db, lock=None, clock=time.time):
        self.db, self.clock = db, clock
        self.lock = threading.Lock() if lock is None else lock
        self.on_change = lambda task: None


    def _get(self, task_id):
        return _row(self.db.execute(f"{SELECT} WHERE task_id = ?", (task_id,)).fetchone())

    def create(self, task_id, target, cwd, title, mode, requested_by=None):
        now = self.clock()
        with self.lock:
            existing = self._get(task_id)
            if existing is not None:
                return existing
            self.db.execute("INSERT INTO tasks (task_id, target, cwd, title, mode, state, created_at,"
                            " updated_at, requested_by) VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?)",
                            (task_id, target, cwd, title, mode, now, now,
                             json.dumps(requested_by, ensure_ascii=False) if requested_by is not None else None))
            _event(self.db, task_id, "proposed", now, None)
            self.db.commit()
            created = self._get(task_id)
        self.on_change(created)
        return created

    def transition(self, task_id, state, **attrs):
        now = self.clock()
        with self.lock:
            task = self._get(task_id)
            if task is None:
                raise ValueError("unknown_task")
            if state not in TRANSITIONS[task["state"]]:
                raise ValueError("illegal_transition")
            sets, args = ["state = ?", "updated_at = ?"], [state, now]
            for column in ("session_id", "mode"):
                if column in attrs:
                    sets.append(f"{column} = ?")
                    args.append(attrs[column])
            if "result" in attrs:
                sets.append("result_json = ?")
                args.append(json.dumps(attrs["result"], ensure_ascii=False))
            self.db.execute(f"UPDATE tasks SET {', '.join(sets)} WHERE task_id = ?", (*args, task_id))
            _event(self.db, task_id, state, now, attrs)
            self.db.commit()
            updated = self._get(task_id)
        self.on_change(updated)
        return updated

    def recover(self):
        with self.lock:
            rows = self.db.execute(f"SELECT task_id, state FROM tasks WHERE state IN ({', '.join('?' * len(RESTART))})",
                                   tuple(RESTART)).fetchall()
        return [(task_id, self.transition(task_id, RESTART[state], reason="restart")["state"])
                for task_id, state in rows]

    def resume_character(self, task_id):
        now = self.clock()
        with self.lock:
            task = self._get(task_id)
            if task is None or task["target"] != "character":
                raise ValueError("unknown_character_task")
            if task["state"] in ("running", "returned", "verifying"):
                raise ValueError("task_still_running")
            if task["state"] not in ("interrupted", "failed", "cancelled", "needs_review", "succeeded", "waiting_user", "rejected"):
                raise ValueError("task_not_resumable")
            # Resumed and running in one commit: a stored approved would expire at the next start.
            self.db.execute("UPDATE tasks SET state='running',updated_at=?,result_json=NULL WHERE task_id=?", (now, task_id))
            _event(self.db, task_id, "resumed", now, {"previous_state": task["state"]})
            _event(self.db, task_id, "running", now, None)
            self.db.commit()
            resumed = self._get(task_id)
        self.on_change(resumed)
        return resumed

    def get(self, task_id):
        with self.lock:
            return self._get(task_id)

    @staticmethod
    def review_in_transaction(db, task_id, state, decision, now):
        """Join the delivery transaction on the shared file, even with a separate ledger connection."""
        if not db.in_transaction or state not in ('accepted', 'rejected'):
            raise ValueError('task_review_transaction_required')
        task = _row(db.execute(SELECT + ' WHERE task_id=?', (task_id,)).fetchone())
        if task is None or task['state'] not in ('needs_review', 'succeeded'):
            raise ValueError('task_not_reviewable')
        result = dict(task['result'] or {})
        result['user_acceptance'] = {**decision, 'state': state}
        db.execute('UPDATE tasks SET state=?,updated_at=?,result_json=? WHERE task_id=?',
                   (state, now, json.dumps(result, ensure_ascii=False), task_id))
        _event(db, task_id, state, now, {'source': 'user', 'delivery_id': decision['delivery_id']})

    def list(self, limit=None):
        """None: the 50 changed last, and every older coding task that waits for a review."""
        waiting = "" if limit else " OR state = 'needs_review' AND target != 'character'"
        with self.lock:
            # The latest event breaks ties of tasks changed within one Windows clock tick: every change writes one.
            newest = " ORDER BY updated_at DESC, (SELECT MAX(e.rowid) FROM task_events e WHERE e.task_id = tasks.task_id) DESC"
            rows = self.db.execute(f"{SELECT} WHERE task_id IN (SELECT task_id FROM tasks{newest} LIMIT ?){waiting}{newest}",
                                   (limit or 50,)).fetchall()
        return [_row(row) for row in rows]

    def agent_dispatches(self, character_id, *, task_id=None, limit=5):
        where = "json_extract(requested_by, '$.kind') = 'agent' AND json_extract(requested_by, '$.character_id') = ?"
        args = [character_id]
        if task_id is not None:
            where += " AND task_id = ?"
            args.append(task_id)
        with self.lock:
            # rowid breaks ties: Windows' 15.6 ms clock gives tasks created together one created_at.
            rows = self.db.execute(f"{SELECT} WHERE {where} ORDER BY created_at DESC, rowid DESC LIMIT ?",
                                   (*args, limit)).fetchall()
        return [_row(row) for row in rows]
