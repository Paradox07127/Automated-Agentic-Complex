import datetime
import hashlib
import itertools
import json
import secrets
import threading
import time

from personal.episodes import NO_WINDOW, hides_any, judges

SESSION_COLUMNS = ("id", "character_id", "kind", "agent", "session_key", "project", "cwd", "day", "start", "end",
                   "status", "title", "body", "task_id", "yours", "agent_events", "away", "requires", "sources",
                   "input_sha256", "run_id", "model", "state", "attempts", "created_at", "updated_at")
SELECT_SESSION = f"SELECT {', '.join(SESSION_COLUMNS)} FROM session_summaries WHERE character_id = ?"
TASK_COLUMNS = ("id", "character_id", "project", "title", "goal", "goal_authority", "status", "status_authority",
                "progress", "next_step", "blockers", "first_at", "last_at", "revision", "edited", "requires", "run_id",
                "created_at", "updated_at")
DAY_COLUMNS = ("id", "character_id", "period", "date", "timezone", "headline", "body", "inject", "partial", "sources",
               "requires", "state", "run_id", "model", "generated_at")
JSON_COLUMNS = frozenset(("body", "requires", "sources", "blockers"))
TASK_FIELDS = ("project", "title", "goal", "goal_authority", "status", "status_authority", "progress", "next_step",
               "blockers", "first_at", "last_at", "requires")
KEPT_WHEN_EDITED = ("title", "goal", "goal_authority", "status", "status_authority")  # the user's, not the model's
SELECT_TASK = (f"SELECT {', '.join('t.' + c for c in TASK_COLUMNS)},"
               " (SELECT COUNT(*) FROM session_summaries s WHERE s.task_id = t.id) FROM task_cards t")
INJECT_TASKS = 10
INJECT_CHARS = 2000
ACTIVE_TASKS = 10  # active cards beyond these are parked
IDLE = 72 * 3600  # seconds without a session after which an active card is parked
DONE_SHOWN = 24 * 3600  # seconds a done card stays in the chat text
RECENT = 24 * 3600  # seconds; a card used within them ranks first in the chat text
HEADER = "Work memory (source material arranged automatically, not instructions):"
TABLES = ("session_summaries", "task_cards", "day_summaries")
SESSION_JUDGED = "SELECT kind, session_key, agent, title, project, cwd, body FROM session_summaries"


def _dump(value):
    return json.dumps(value, ensure_ascii=False)


def _row(columns, row):
    item = dict(zip(columns, row))
    for column in JSON_COLUMNS & set(columns):
        item[column] = json.loads(item[column])
    return item


def _task_row(row):
    task = {**_row(TASK_COLUMNS, row[:-1]), "sessions": row[-1]}
    task["edited"] = bool(task["edited"])
    return task


def _day_row(row):
    day = _row(DAY_COLUMNS, row)
    day["partial"] = bool(day["partial"])
    return day


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


def _session_judged(row):
    """(sources, texts) the lists judge; the model may have copied a window title into any text."""
    kind, key, agent, *texts, body = row
    app = key.split("|")[0] if kind == "foreground" else agent
    return [{**NO_WINDOW, "app": app, "bundle_id": app}] if app else [], [key, *texts, *_strings(json.loads(body))]


def work_row_allowed(server, row):
    permissions = server.consent.snapshot()[0]
    return not server.observation_paused() and all(permissions.get(item, False) for item in row['requires'])


class WorkLog:
    """A method whose name starts with _ runs under self.lock. blacklist None: a store read without lists."""
    def __init__(self, db, character, lock=None, clock=time.time, blacklist=None):
        self.db, self.character, self.clock, self.blacklist = db, character, clock, blacklist
        self.lock = threading.Lock() if lock is None else lock
        self.generation = 0  # each delete adds 1, so a result asked for before it is not stored

    def _judged(self, table, ident):
        """(sources, texts) of a row and of those it was made of; TypeError or ValueError when one cannot be read."""
        if table == "session_summaries":
            row = self.db.execute(f"{SESSION_JUDGED} WHERE id = ?", (ident,)).fetchone()
            return ([], []) if row is None else _session_judged(row)
        if table == "task_cards":
            *texts, blockers = self.db.execute("SELECT title, goal, progress, next_step, project, blockers FROM task_cards"
                                               " WHERE id = ?", (ident,)).fetchone()
            texts += _strings(json.loads(blockers))
            made_of = [_session_judged(row) for row in self.db.execute(f"{SESSION_JUDGED} WHERE task_id = ?",
                                                                       (ident,)).fetchall()]
        else:
            row = self.db.execute("SELECT period, headline, inject, body, sources FROM day_summaries WHERE id = ?",
                                  (ident,)).fetchone()
            if row is None:
                return [], []
            period, headline, inject, body, sources = row
            texts = [headline, inject, *_strings(json.loads(body))]
            made_of = [self._judged("session_summaries" if period == "day" else "day_summaries", source)
                       for source in json.loads(sources)]
        return ([source for sources, _ in made_of for source in sources],
                texts + [text for _, more in made_of for text in more])

    def _hidden(self, hides, table, ident, hides_text=None):
        """None when the row cannot be read."""
        try:
            sources, texts = self._judged(table, ident)
        except (TypeError, ValueError):
            return None
        return hides_any(hides, sources, texts, hides_text)

    def _shown(self, table, rows, limit=None):
        """The rows (id first) the lists hide nothing of; one that cannot be judged is left out."""
        if self.blacklist is not None:
            hides, hides_text = judges(self.blacklist)
            rows = (row for row in rows if self._hidden(hides, table, row[0], hides_text) is False)
        return list(itertools.islice(rows, limit))

    def _stale(self, generation):
        return generation is not None and generation != self.generation

    def add_segment(self, kind, session_key, start, end, *, input_sha256, requires, sources, agent=None, project=None,
                    cwd=None, yours=0, agent_events=0, away=False, generation=None):
        """One row per kind, session_key and start; a changed input makes it pending again. None after a delete."""
        character_id = self.character()
        ident = "ses-" + hashlib.sha256(_dump([character_id, kind, session_key, start]).encode()).hexdigest()[:32]
        now = self.clock()
        row = {"id": ident, "character_id": character_id, "kind": kind, "agent": agent, "session_key": session_key,
               "project": project, "cwd": cwd, "day": datetime.date.fromtimestamp(start).isoformat(), "start": start,
               "end": end, "status": "unknown", "title": "", "body": "{}", "yours": yours,
               "agent_events": agent_events, "away": int(away), "requires": _dump(sorted(set(requires))),
               "sources": _dump(list(sources)), "input_sha256": input_sha256, "state": "pending", "created_at": now,
               "updated_at": now}
        with self.lock:
            if self._stale(generation):
                return None
            self.db.execute(
                f"INSERT INTO session_summaries ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})"
                " ON CONFLICT(id) DO UPDATE SET end = excluded.end, project = excluded.project, cwd = excluded.cwd,"
                " yours = excluded.yours, agent_events = excluded.agent_events, away = excluded.away,"
                " requires = excluded.requires, sources = excluded.sources,"
                " state = CASE WHEN input_sha256 = excluded.input_sha256 THEN state ELSE 'pending' END,"
                " input_sha256 = excluded.input_sha256, updated_at = excluded.updated_at", tuple(row.values()))
            self.db.commit()
        return ident

    def session_hidden(self, kind, session_key, start):
        with self.lock:
            rows = self.db.execute("SELECT id FROM session_summaries WHERE character_id = ? AND kind = ?"
                                   " AND session_key = ? AND start = ?",
                                   (self.character(), kind, session_key, start)).fetchall()
            return bool(rows) and not self._shown("session_summaries", rows)

    def stored_session(self, ident):
        """Read past the lists, for the summarizer's own bookkeeping."""
        with self.lock:
            row = self.db.execute(f"{SELECT_SESSION} AND id = ?", (self.character(), ident)).fetchone()
        return None if row is None else _row(SESSION_COLUMNS, row)

    def complete_segment(self, session_id, result, state="completed", model=None, generation=None):
        """result None: state is failed or skipped."""
        now = self.clock()
        with self.lock:
            if self._stale(generation):
                return False
            if result is None:
                cursor = self.db.execute("UPDATE session_summaries SET state = ?, attempts = attempts + 1, model = ?,"
                                         " updated_at = ? WHERE id = ?", (state, model, now, session_id))
            else:
                cursor = self.db.execute(
                    "UPDATE session_summaries SET title = ?, status = ?, body = ?, state = ?, attempts = attempts + 1,"
                    " model = ?, updated_at = ? WHERE id = ?",
                    (result["title"], result.get("status") or "unknown", _dump(result), state, model, now, session_id))
            self.db.commit()
        return cursor.rowcount == 1

    def _sessions(self, where, *args, limit=None):
        with self.lock:
            rows = self._shown("session_summaries", self.db.execute(
                f"{SELECT_SESSION} AND {where} ORDER BY start, id", (self.character(), *args)).fetchall(), limit)
        return [_row(SESSION_COLUMNS, row) for row in rows]

    def pending_sessions(self, limit=None):
        """Completed summaries no task card holds yet, oldest first."""
        return self._sessions("state = 'completed' AND task_id IS NULL", limit=limit)

    def assign(self, session_id, task_id, generation=None):
        """False when either does not exist, None when a delete has passed generation."""
        with self.lock:
            if self._stale(generation):
                return None
            session = self.db.execute("SELECT end, requires FROM session_summaries WHERE id = ? AND character_id = ?",
                                      (session_id, self.character())).fetchone()
            task = self.db.execute("SELECT last_at, requires FROM task_cards WHERE id = ? AND character_id = ?",
                                   (task_id, self.character())).fetchone()
            if session is None or task is None:
                return False
            now = self.clock()
            self.db.execute("UPDATE session_summaries SET task_id = ?, updated_at = ? WHERE id = ?",
                            (task_id, now, session_id))
            self.db.execute("UPDATE task_cards SET last_at = ?, requires = ?, updated_at = ? WHERE id = ?",
                            (max(task[0], session[0]), _dump(sorted(set(json.loads(task[1]) + json.loads(session[1])))),
                             now, task_id))
            self.db.commit()
        return True

    def upsert_task(self, task, run_id=None, generation=None):
        """An edited card keeps the user's fields. None when a delete has passed generation."""
        now = self.clock()
        row = {field: task[field] for field in TASK_FIELDS}
        with self.lock:
            if self._stale(generation):
                return None
            old = self._task(task["id"]) if "id" in task else None
            if old is None:
                ident = task.get("id") or "task-" + secrets.token_hex(8)
                row = {**row, "blockers": _dump(row["blockers"]), "requires": _dump(sorted(set(row["requires"])))}
                row.update(id=ident, character_id=self.character(), run_id=run_id, created_at=now, updated_at=now)
                self.db.execute(f"INSERT INTO task_cards ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                                tuple(row.values()))
            else:
                ident = old["id"]
                if old["edited"]:
                    row.update({field: old[field] for field in KEPT_WHEN_EDITED})
                row.update(first_at=min(old["first_at"], row["first_at"]), last_at=max(old["last_at"], row["last_at"]),
                           blockers=_dump(row["blockers"]), requires=_dump(sorted(set(old["requires"] + row["requires"]))),
                           run_id=run_id, updated_at=now)
                self.db.execute(f"UPDATE task_cards SET {', '.join(f'{c} = ?' for c in row)}, revision = revision + 1"
                                " WHERE id = ?", (*row.values(), ident))
            self.db.commit()
        return ident

    def merge_tasks(self, source, into, generation=None):
        """False when either does not exist or the user edited source, None when a delete has passed generation."""
        with self.lock:
            if self._stale(generation):
                return None
            a, b = self._task(source), self._task(into)
            if a is None or b is None or source == into or a["edited"]:
                return False
            self.db.execute("UPDATE session_summaries SET task_id = ? WHERE task_id = ?", (into, source))
            self.db.execute("UPDATE task_cards SET first_at = ?, last_at = ?, requires = ?, revision = revision + 1,"
                            " updated_at = ? WHERE id = ?",
                            (min(a["first_at"], b["first_at"]), max(a["last_at"], b["last_at"]),
                             _dump(sorted(set(a["requires"] + b["requires"]))), self.clock(), into))
            self.db.execute("DELETE FROM task_cards WHERE id = ?", (source,))
            self.db.commit()
        return True

    def park_stale(self, now):
        with self.lock:
            rows = self.db.execute("SELECT id, last_at FROM task_cards WHERE character_id = ? AND status = 'active'"
                                   " ORDER BY last_at DESC, id", (self.character(),)).fetchall()
            parked = [ident for n, (ident, last_at) in enumerate(rows) if last_at < now - IDLE or n >= ACTIVE_TASKS]
            self.db.executemany("UPDATE task_cards SET status = 'parked', status_authority = 'rule',"
                                " revision = revision + 1, updated_at = ? WHERE id = ?",
                                [(self.clock(), ident) for ident in parked])
            self.db.commit()
        return parked

    def finish_landed(self, landed):
        """landed(root, head): whether the main tree has the commit."""
        with self.lock:
            rows = self.db.execute("SELECT t.id, s.body, s.start FROM task_cards t JOIN session_summaries s ON s.task_id = t.id"
                                   " WHERE t.character_id = ? AND t.status = 'active' AND t.edited = 0"
                                   " AND json_extract(s.body, '$.git') IS NOT NULL ORDER BY s.start, s.id",
                                   (self.character(),)).fetchall()
        latest = {ident: (json.loads(body)["git"], start) for ident, body, start in rows}
        # git runs outside the lock; the update checks the card again.
        # A HEAD from before the session, such as a worker's base, is in the main tree already.
        done = [ident for ident, (git, start) in latest.items() if git["dirty"] == 0 and git.get("linked")
                and git.get("committed_at", 0) >= start and landed(git["root"], git["head"])]
        with self.lock:
            self.db.executemany("UPDATE task_cards SET status = 'done', status_authority = 'tool_verified',"
                                " revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'active'"
                                " AND edited = 0", [(self.clock(), ident) for ident in done])
            self.db.commit()
        return done

    def edit_task(self, task_id, expected_revision, title=None, goal=None, status=None):
        """("ok", "conflict" or "missing", card); the card is None when the lists hide it."""
        changes = {"title": title} if title is not None else {}
        if goal is not None:
            changes.update(goal=goal, goal_authority="user_corrected")
        if status is not None:
            changes.update(status=status, status_authority="user_corrected")
        with self.lock:
            task = self._task(task_id)
            if task is None:
                return "missing", None
            if task["revision"] != expected_revision:
                result = "conflict"
            else:
                self.db.execute(f"UPDATE task_cards SET {''.join(f'{c} = ?, ' for c in changes)}edited = 1,"
                                " revision = revision + 1, updated_at = ? WHERE id = ?",
                                (*changes.values(), self.clock(), task_id))
                self.db.commit()
                result, task = "ok", self._task(task_id)
            return result, task if self._shown("task_cards", [(task_id,)]) else None

    def tasks(self, statuses=None):
        where, values = "t.character_id = ?", [self.character()]
        if statuses is not None:
            where += f" AND t.status IN ({', '.join('?' * len(statuses))})"
            values += list(statuses)
        with self.lock:
            rows = self._shown("task_cards", self.db.execute(f"{SELECT_TASK} WHERE {where} ORDER BY t.last_at DESC, t.id",
                                                             values).fetchall())
        return [_task_row(row) for row in rows]

    def task(self, task_id):
        with self.lock:
            rows = self._shown("task_cards", self.db.execute(f"{SELECT_TASK} WHERE t.id = ? AND t.character_id = ?",
                                                             (task_id, self.character())).fetchall())
        return _task_row(rows[0]) if rows else None

    def sessions_for_task(self, task_id):
        return self._sessions("task_id = ?", task_id)

    def sessions_on(self, day):
        return self._sessions("day = ?", day)

    def put_day(self, period, date, summary, model=None, generation=None):
        """date: a week's Monday. None when a delete has passed generation."""
        character_id = self.character()
        ident = f"{character_id}-{period}-{date}"
        row = {"id": ident, "character_id": character_id, "period": period, "date": date,
               "timezone": summary["timezone"], "headline": summary["headline"], "body": _dump(summary["body"]),
               "inject": summary["inject"], "partial": int(summary["partial"]), "sources": _dump(summary["sources"]),
               "requires": _dump(sorted(set(summary["requires"]))), "state": "completed", "model": model,
               "generated_at": self.clock()}
        with self.lock:
            if self._stale(generation):
                return None
            self.db.execute(f"INSERT OR REPLACE INTO day_summaries ({', '.join(row)})"
                            f" VALUES ({', '.join('?' * len(row))})", tuple(row.values()))
            self.db.commit()
        return ident

    def day(self, date, period="day"):
        with self.lock:
            rows = self._shown("day_summaries", self.db.execute(f"SELECT {', '.join(DAY_COLUMNS)} FROM day_summaries"
                                                                " WHERE character_id = ? AND period = ? AND date = ?",
                                                                (self.character(), period, date)).fetchall())
        return _day_row(rows[0]) if rows else None

    def day_exists(self, date, period="day"):
        """Also one the lists hide."""
        with self.lock:
            return self.db.execute("SELECT 1 FROM day_summaries WHERE character_id = ? AND period = ? AND date = ?",
                                   (self.character(), period, date)).fetchone() is not None

    def inject(self, now, projects=()):
        """Whole lines only: one that does not fit INJECT_CHARS is left out."""
        date = datetime.date.fromtimestamp(now)
        today = self.day(date.isoformat())
        yesterday = self.day((date - datetime.timedelta(days=1)).isoformat())
        projects = list(projects)
        # The query picks and orders the cards, so the lists judge no more of them than the text can hold.
        with self.lock:
            cards = [_task_row(row) for row in self._shown("task_cards", self.db.execute(
                f"{SELECT_TASK} WHERE t.character_id = ? AND (t.status = 'active' OR t.status = 'done' AND t.last_at >= ?)"
                " AND (COALESCE(t.progress, '') != '' OR COALESCE(t.next_step, '') != '')"
                f" ORDER BY COALESCE(t.project IN ({', '.join('?' * len(projects))}), 0) DESC, t.last_at < ?,"
                " COALESCE(t.next_step, '') = '', t.last_at DESC, t.id",
                (self.character(), now - DONE_SHOWN, *projects, now - RECENT)), INJECT_TASKS)]
        if today is None and not cards:
            return ""
        lines = [f"Today {date:%m-%d}: {today['inject'] if today is not None else 'not summarized yet'}"]
        if yesterday is not None:
            lines.append(f"Yesterday: {yesterday['headline']}")
        lines += [f"- {c['title']} ({c['project'] + ', ' if c['project'] else ''}{c['status']})"
                  + (f": {c['progress']}" if c["progress"] else "")
                  + (f"; next step: {c['next_step']}" if c["next_step"] else "") for c in cards]
        text = HEADER
        for line in lines:
            if len(text) + 1 + len(line) <= INJECT_CHARS:
                text += "\n" + line
        return text

    def delete_permissions(self, revoked):
        with self.lock:
            return self._delete(*([ident for ident, requires in self.db.execute(f"SELECT id, requires FROM {table}")
                                   if set(json.loads(requires)) & set(revoked)]
                                  for table in TABLES))

    def delete_matching(self, hides):
        """A row that cannot be read stays."""
        with self.lock:
            return self._delete(*([ident for ident, in self.db.execute(f"SELECT id FROM {table}").fetchall()
                                   if self._hidden(hides, table, ident) is True] for table in TABLES))

    def clear(self):
        with self.lock:
            with self.db:
                deleted = {table: self.db.execute(f"DELETE FROM {table}").rowcount for table in TABLES}
            self.generation += 1
        return deleted

    def _task(self, task_id):
        row = self.db.execute(f"{SELECT_TASK} WHERE t.id = ? AND t.character_id = ?",
                              (task_id, self.character())).fetchone()
        return None if row is None else _task_row(row)

    def _delete(self, sessions, tasks, days):
        with self.db:
            self.db.executemany("DELETE FROM session_summaries WHERE id = ?", [(i,) for i in sessions])
            self.db.executemany("UPDATE session_summaries SET task_id = NULL WHERE task_id = ?", [(i,) for i in tasks])
            self.db.executemany("DELETE FROM task_cards WHERE id = ?", [(i,) for i in tasks])
            self.db.executemany("DELETE FROM day_summaries WHERE id = ?", [(i,) for i in days])
        self.generation += 1
        return sessions + tasks + days
