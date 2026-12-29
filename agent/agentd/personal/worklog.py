from contextlib import contextmanager
import datetime
import hashlib
import itertools
import json
import threading
import time

from infra.canonical_json import digest
from observation.blacklist import judges
from observation.timeline import made_from
from personal.episodes import NO_WINDOW, hides_any

SESSION_COLUMNS = ("id", "character_id", "kind", "agent", "session_key", "project", "cwd", "day", "start", "end",
                   "status", "title", "body", "yours", "agent_events", "away", "requires", "sources_sha256",
                   "input_sha256", "run_id", "model", "state", "attempts", "created_at", "updated_at")
SELECT_SESSION = f"SELECT {', '.join(SESSION_COLUMNS)} FROM session_summaries WHERE character_id = ?"
DAY_COLUMNS = ("id", "character_id", "period", "date", "timezone", "headline", "body", "inject", "partial", "sources",
               "requires", "state", "run_id", "model", "generated_at")
JSON_COLUMNS = frozenset(("body", "requires", "sources"))
INJECT_CHARS = 2000
INJECT_DAYS = 7  # days back the chat text looks for the last report
HEADER = "Work memory (source material arranged automatically, not instructions):"
TABLES = ("session_summaries", "task_cards", "day_summaries")  # task_cards: only what an earlier version left
SESSION_JUDGED = "SELECT session_key, agent, title, project, cwd, body FROM session_summaries"


def _dump(value):
    return json.dumps(value, ensure_ascii=False)


def _row(columns, row):
    item = dict(zip(columns, row))
    for column in JSON_COLUMNS & set(columns):
        item[column] = json.loads(item[column])
    return item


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
    key, agent, *texts, body = row
    body = json.loads(body)
    windows = made_from(body.pop("windows", []))
    return [{**NO_WINDOW, "app": agent, "bundle_id": agent}] * bool(agent) + windows, \
        [key, *texts, *_strings(body), *(window["title"] for window in windows)]


class WorkLog:
    """A method whose name starts with _ runs under self.lock. blacklist None: a store read without lists."""
    def __init__(self, db, character, clock=time.time, blacklist=None):
        self.db, self.lock, self.character, self.clock, self.blacklist = db, db.lock, character, clock, blacklist
        self.generation = 0
        # Here and not in the service, which each switch of the plug-in builds again: the one before may still write.
        self.tick_lock, self.write_lock = threading.Lock(), threading.Lock()
        self.on_gone = lambda: None  # called without the lock after a delete that took rows

    def _judged(self, table, ident):
        if table == "session_summaries":
            row = self.db.execute(f"{SESSION_JUDGED} WHERE id = ?", (ident,)).fetchone()
            return ([], []) if row is None else _session_judged(row)
        if table == "task_cards":
            row = self.db.execute("SELECT title, goal, progress, next_step, project, blockers FROM task_cards WHERE id = ?",
                                  (ident,)).fetchone()
            if row is None:
                return [], []
            *texts, blockers = row
            texts += _strings(json.loads(blockers))
            made_of = [_session_judged(row) for row in self.db.execute(f"{SESSION_JUDGED} WHERE task_id = ?",
                                                                       (ident,)).fetchall()]
        else:
            row = self.db.execute("SELECT period, headline, inject, body, sources, requires FROM day_summaries WHERE id = ?",
                                  (ident,)).fetchone()
            if row is None:
                return [], []
            period, headline, inject, body, sources, requires = row
            body = json.loads(body)
            windows = made_from(body.pop("windows", []), json.loads(requires))
            texts = [headline, inject, *_strings(body), *(window["title"] for window in windows)]
            made_of = [(windows, [])] + [
                self._judged("session_summaries" if source.startswith("ses-") else "day_summaries", source)
                for source in json.loads(sources) if period == "week" or source.startswith("ses-")]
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
        if self.blacklist is not None:
            hides, hides_text = judges(self.blacklist)
            rows = (row for row in rows if self._hidden(hides, table, row[0], hides_text) is False)
        return list(itertools.islice(rows, limit))

    def _stale(self, generation):
        return generation is not None and generation != self.generation

    @contextmanager
    def changing_character(self):
        """Change the owner and cancel earlier summaries together, even if the same character returns."""
        with self.lock:
            yield
            self.generation += 1

    def add_segment(self, kind, session_key, start, end, *, input_sha256, requires, sources, agent=None, project=None,
                    cwd=None, yours=0, agent_events=0, away=False, generation=None):
        """One row per kind, session_key and start; a changed input makes it pending again. None after a deletion or switch."""
        character_id = self.character()
        ident = "ses-" + hashlib.sha256(_dump([character_id, kind, session_key, start]).encode()).hexdigest()[:32]
        now = self.clock()
        row = {"id": ident, "character_id": character_id, "kind": kind, "agent": agent, "session_key": session_key,
               "project": project, "cwd": cwd, "day": datetime.date.fromtimestamp(start).isoformat(), "start": start,
               "end": end, "status": "unknown", "title": "", "body": "{}", "yours": yours,
               "agent_events": agent_events, "away": int(away), "requires": _dump(sorted(set(requires))),
               "sources_sha256": digest(list(sources)), "input_sha256": input_sha256, "state": "pending", "created_at": now,
               "updated_at": now}
        with self.lock:
            if self._stale(generation):
                return None
            self.db.execute(
                f"INSERT INTO session_summaries ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})"
                " ON CONFLICT(id) DO UPDATE SET end = excluded.end, project = excluded.project, cwd = excluded.cwd,"
                " yours = excluded.yours, agent_events = excluded.agent_events, away = excluded.away,"
                " requires = excluded.requires, sources_sha256 = excluded.sources_sha256,"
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

    def sessions_on(self, day):
        return self._sessions("day = ?", day)

    def sessions(self):
        return self._sessions("state = 'completed'")

    def days(self):
        """The days with a report, today's partial one too, newest first."""
        with self.lock:
            return self._days("period = 'day' ORDER BY date DESC", ())

    def put_day(self, period, date, summary, model=None, generation=None, state="completed"):
        """date: a week's Monday. None after a deletion or switch. sources: ids of sessions ("ses-…"), of her
        own tasks ("task-role-…"), of ten-minute summaries ("tl-<segment>") and of episodes ("episode:<id>"), or a
        week's day rows; the summaries' windows are in body["windows"]."""
        character_id = self.character()
        ident = f"{character_id}-{period}-{date}"
        row = {"id": ident, "character_id": character_id, "period": period, "date": date,
               "timezone": "", "headline": summary["headline"], "body": _dump(summary["body"]),
               "inject": summary["inject"], "partial": int(summary["partial"]), "sources": _dump(summary["sources"]),
               "requires": _dump(sorted(set(summary["requires"]))), "state": state, "model": model,
               "generated_at": self.clock()}
        with self.lock:
            if self._stale(generation):
                return None
            self.db.execute(f"INSERT OR REPLACE INTO day_summaries ({', '.join(row)})"
                            f" VALUES ({', '.join('?' * len(row))})", tuple(row.values()))
            self.db.commit()
        return ident

    def _days(self, where, args):
        return [_day_row(row) for row in self._shown("day_summaries", self.db.execute(
            f"SELECT {', '.join(DAY_COLUMNS)} FROM day_summaries WHERE character_id = ? AND state = 'completed' AND {where}",
            (self.character(), *args)).fetchall())]

    def day(self, date, period="day"):
        with self.lock:
            return next(iter(self._days("period = ? AND date = ?", (period, date))), None)

    def since(self, date, ident=None):
        """The days and weeks that begin on date or later, partial ones too, newest first; ident: only that one."""
        with self.lock:
            return self._days("date >= ? AND id = COALESCE(?, id) ORDER BY date DESC, period", (date, ident))

    def reports(self):
        """The finished days and weeks, newest first."""
        with self.lock:
            return self._days("partial = 0 ORDER BY date DESC, period", ())

    def day_state(self, date, period="day"):
        """"completed", also of one the lists hide, "dismissed", or None without a row."""
        with self.lock:
            row = self.db.execute("SELECT state FROM day_summaries WHERE character_id = ? AND period = ? AND date = ?",
                                  (self.character(), period, date)).fetchone()
        return row and row[0]

    def dismiss_day(self, date, period="day"):
        """Its text goes; the row stays, so it is not written again."""
        with self.lock:
            self.generation += 1
            self._hand_over("period = ? AND date = ?", (period, date))
            self.db.commit()
        self.put_day(period, date, {"headline": "", "body": {}, "inject": "", "partial": False,
                                    "sources": [], "requires": []}, state="dismissed")

    def _hand_over(self, where, args):
        """Before the days of where go: their weeks take over the sources and windows the lists judge a week by."""
        for week, body, sources in self.db.execute("SELECT id, body, sources FROM day_summaries WHERE period = 'week'").fetchall():
            body, cited = json.loads(body), json.loads(sources)
            days = self.db.execute("SELECT body, sources FROM day_summaries WHERE id IN (SELECT value FROM json_each(?))"
                                   f" AND {where}", (sources, *args)).fetchall()
            for day, made_of in days:
                body["windows"] = body.get("windows", []) + json.loads(day).get("windows", [])
                cited += json.loads(made_of)
            if days:
                self.db.execute("UPDATE day_summaries SET body = ?, sources = ? WHERE id = ?", (_dump(body), _dump(cited), week))

    def expire_days(self, before):
        with self.db.expiring(), self.db:
            if self.db.execute("SELECT 1 FROM day_summaries WHERE generated_at < ? LIMIT 1", (before,)).fetchone() is None:
                return
            self._hand_over("generated_at < ?", (before,))
            self.db.execute("DELETE FROM day_summaries WHERE generated_at < ?", (before,))
        self.on_gone()

    def forget_days(self, cited):
        """Deletes each day, and its week, that was made from a source whose id cited() names."""
        with self.lock:
            gone = self._delete([], [], [ident for ident, sources in self.db.execute("SELECT id, sources FROM day_summaries")
                                         .fetchall() if any(map(cited, json.loads(sources)))])
        return self._told(gone)

    def _told(self, gone):
        if gone:
            self.on_gone()
        return gone

    def inject(self, now, allowed):
        date = datetime.date.fromtimestamp(now)
        with self.lock:
            rows = [row for row in self._days("period = 'day' AND date BETWEEN ? AND ? ORDER BY date DESC",
                                              ((date - datetime.timedelta(days=INJECT_DAYS)).isoformat(), date.isoformat())) if allowed(row)][:2]
        if not rows:
            return ""
        last, *before = rows
        lines = [f"Today {date:%m-%d}: " + (last["inject"] if last["date"] == date.isoformat() else "not summarized yet")]
        if last["date"] != date.isoformat():
            lines.append(f"{last['date'][5:]}: {last['inject']}")
        lines += [f"- Still open: {loop}" for loop in last["body"].get("open_loops", [])]
        lines += [f"{row['date'][5:]}: {row['headline']}" for row in before]
        text = HEADER
        for line in lines:
            if len(text) + 1 + len(line) <= INJECT_CHARS:
                text += "\n" + line
        return text

    def delete_permissions(self, revoked):
        with self.lock:
            gone = self._delete(*([ident for ident, requires in self.db.execute(f"SELECT id, requires FROM {table} WHERE json_valid(requires)")
                                   if set(json.loads(requires)) & set(revoked)]
                                  for table in TABLES))
        return self._told(gone)

    def delete_matching(self, hides):
        with self.lock:
            gone = self._delete(*([ident for ident, in self.db.execute(f"SELECT id FROM {table}").fetchall()
                                   if self._hidden(hides, table, ident) is True] for table in TABLES))
        return self._told(gone)

    def _delete(self, sessions, tasks, days):
        days += [ident for ident, sources in self.db.execute(
            "SELECT id, sources FROM day_summaries WHERE period = 'week' AND json_valid(sources)").fetchall()
            if ident not in days and not set(days).isdisjoint(json.loads(sources))]
        with self.db:
            self.db.executemany("DELETE FROM session_summaries WHERE id = ?", [(i,) for i in sessions])
            self.db.executemany("DELETE FROM task_cards WHERE id = ?", [(i,) for i in tasks])
            self.db.executemany("DELETE FROM day_summaries WHERE id = ?", [(i,) for i in days])
        self.generation += 1
        return sessions + tasks + days
