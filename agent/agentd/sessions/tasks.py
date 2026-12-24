import json
import threading
import time

TRANSITIONS = {
    "proposed": ("approved", "denied", "expired", "cancelled"),
    "approved": ("running", "failed", "cancelled", "expired"),
    "running": ("succeeded", "failed", "cancelled", "interrupted", "waiting_user"),
    "waiting_user": ("cancelled", "interrupted"),
    "returned": ("interrupted",),
    "verifying": ("interrupted",),
    **dict.fromkeys(("succeeded", "failed", "cancelled", "interrupted"), ("running",)),  # a note goes on with it
}
RESTART = {"proposed": "expired", "approved": "expired", "running": "interrupted",
           "returned": "interrupted", "verifying": "interrupted"}  # the last two: a check an earlier version was cut off in
DONE_BEFORE = ("needs_review", "accepted", "rejected")  # how earlier versions stored finished work
COLUMNS = ("task_id", "target", "cwd", "title", "mode", "state", "session_id", "created_at",
           "updated_at", "result_json", "requested_by")
SELECT = f"SELECT {', '.join(COLUMNS)} FROM tasks"


def _row(row):
    if row is None:
        return None
    task = dict(zip(COLUMNS, row))
    if task["state"] in DONE_BEFORE:
        task["state"] = "succeeded"
    result = task.pop("result_json")
    task["result"] = None if result is None else json.loads(result)
    if task["requested_by"] is not None:
        task["requested_by"] = json.loads(task["requested_by"])
        task["requested_by"].pop("added", None)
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
        # Whether work the user hands over may begin. Closed before what runs is stopped and the cards are withdrawn: what
        # begins a piece reads it with the piece already where that stop finds it.
        self.open = True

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
            if state not in TRANSITIONS.get(task["state"], ()):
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

    def add(self, task_id, text, run_id=None):
        """A word its session has not been sent; run_id: the turn that said it, else the one that asked for the work."""
        with self.lock:
            asked = json.loads(self.db.execute("SELECT COALESCE(requested_by, '{}') FROM tasks WHERE task_id = ?", (task_id,)).fetchone()[0])
            asked["added"] = [*asked.get("added", ()), {"run_id": run_id or asked.get("run_id"), "text": text}]
            self.db.execute("UPDATE tasks SET requested_by = ? WHERE task_id = ?", (json.dumps(asked, ensure_ascii=False), task_id))
            self.db.commit()

    def words(self, task_id):
        with self.lock:
            row = self.db.execute("SELECT json_extract(requested_by, '$.added') FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        return [word["text"] for word in json.loads(row and row[0] or "[]")]

    def sent(self, task_id):
        with self.lock:
            self.db.execute("UPDATE tasks SET requested_by = json_remove(requested_by, '$.added') WHERE task_id = ?", (task_id,))
            self.db.commit()

    def once(self, task_id):
        """Whether the user's yes was to this work alone, not to its folder; so was each yes that does not say it."""
        with self.lock:
            return self.db.execute("SELECT 1 FROM task_events WHERE task_id = ? AND kind = 'approved' AND"
                                   " json_extract(attrs_json, '$.once') IS NOT 0", (task_id,)).fetchone() is not None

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
            if task["state"] == "running":
                raise ValueError("task_still_running")
            if task["state"] not in ("interrupted", "failed", "cancelled", "succeeded", "waiting_user"):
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

    def ended_since(self, cutoff):
        with self.lock:
            states = ("succeeded", "failed", "interrupted", *DONE_BEFORE)
            rows = self.db.execute(f"{SELECT} WHERE updated_at >= ? AND target != 'character' AND state IN"
                                   f" ({', '.join('?' * len(states))}) ORDER BY updated_at", (cutoff, *states)).fetchall()
        return [_row(row) for row in rows]

    def list(self, limit=50):
        with self.lock:
            # The latest event breaks ties of tasks changed within one Windows clock tick: every change writes one.
            rows = self.db.execute(f"{SELECT} ORDER BY updated_at DESC, (SELECT MAX(e.rowid) FROM task_events e"
                                   " WHERE e.task_id = tasks.task_id) DESC LIMIT ?", (limit,)).fetchall()
        return [_row(row) for row in rows]
