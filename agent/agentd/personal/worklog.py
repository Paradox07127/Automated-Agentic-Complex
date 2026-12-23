import datetime
import hashlib
import itertools
import json
import threading
import time

from observation.blacklist import judges
from observation.privacy import GONE_ROWID
from observation.timeline import WINDOW
from personal.episodes import NO_WINDOW, hides_any

SESSION_COLUMNS = ("id", "character_id", "kind", "agent", "session_key", "project", "cwd", "day", "start", "end",
                   "status", "title", "body", "yours", "agent_events", "away", "requires", "sources",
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
    return [{**NO_WINDOW, "app": agent, "bundle_id": agent}] if agent else [], [key, *texts, *_strings(json.loads(body))]


def work_row_allowed(server, row):
    permissions = server.consent.snapshot()[0]
    return not server.observation_paused() and all(permissions.get(item, False) for item in row['requires'])


class WorkLog:
    """A method whose name starts with _ runs under self.lock. blacklist None: a store read without lists."""
    def __init__(self, db, character, lock=None, clock=time.time, blacklist=None):
        self.db, self.character, self.clock, self.blacklist = db, character, clock, blacklist
        self.lock = threading.Lock() if lock is None else lock
        self.generation = 0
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
            row = self.db.execute("SELECT period, headline, inject, body, sources FROM day_summaries WHERE id = ?",
                                  (ident,)).fetchone()
            if row is None:
                return [], []
            period, headline, inject, body, sources = row
            body = json.loads(body)
            windows = [dict(zip(WINDOW, window)) for window in body.pop("windows", [])]
            texts = [headline, inject, *_strings(body), *(window.pop("window_title") for window in windows)]
            made_of = [(windows, [])] + [
                self._judged("day_summaries" if period == "week" else "session_summaries", source)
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

    def put_day(self, period, date, summary, model=None, generation=None, state="completed", character_id=None, at=None):
        """date: a week's Monday. None when a delete has passed generation. sources: ids of sessions ("ses-…"), of her
        own tasks ("task-role-…"), of ten-minute summaries ("tl-<segment>") and of episodes ("episode:<id>"), or a
        week's day rows; the summaries' windows are in body["windows"]."""
        character_id = character_id or self.character()
        ident = f"{character_id}-{period}-{date}"
        row = {"id": ident, "character_id": character_id, "period": period, "date": date,
               "timezone": "", "headline": summary["headline"], "body": _dump(summary["body"]),
               "inject": summary["inject"], "partial": int(summary["partial"]), "sources": _dump(summary["sources"]),
               "requires": _dump(sorted(set(summary["requires"]))), "state": state, "model": model,
               "generated_at": self.clock() if at is None else at}
        with self.lock:
            if self._stale(generation):
                return None
            self.db.execute(f"INSERT OR REPLACE INTO day_summaries ({', '.join(row)})"
                            f" VALUES ({', '.join('?' * len(row))})", tuple(row.values()))
            self.db.commit()
        return ident

    def carry_reports(self, timeline, episodes):
        """The reports an earlier version kept in observation_briefs move to the days and weeks without a row; one made
        from something that is gone or hidden by now goes."""
        def read(source):
            """(id, the kinds it needs, the WINDOW fields it was made from) of a source; None when it is gone or hidden."""
            kind, ident = source["kind"], source["id"]
            if kind == "timeline_summary":
                row = timeline and next(iter(timeline.summaries_in(int(ident), int(ident) + 1)), None)
                return row and ("tl-" + ident, row["requires"], row["windows"])
            if kind == "episode":
                row = episodes.get(ident)
                return row and ("episode:" + ident, [kind for thread in row["threads"] for kind in thread["requires"]],
                                [(app, app, None, None) for app in row["apps"]] + [(None, None, host, None) for host in row["hosts"]]
                                + [(None, None, None, title) for title in row["titles"]])
            with self.lock:
                frames = self.db.execute(
                    "SELECT json_extract(d.value, '$.requires'), f.metadata FROM observation_work_events w JOIN json_each(w.dependencies) d"
                    f" LEFT JOIN observation_frames f ON f.id = json_extract(d.value, '$.id') AND f.rowid > {GONE_ROWID} WHERE w.id = ?",
                    (ident,)).fetchall()
            if not frames or any(metadata is None for _, metadata in frames):
                return None
            seen = [json.loads(metadata) for _, metadata in frames]
            return ident, [kind for requires, _ in frames for kind in json.loads(requires)], \
                [(m.get("app"), m.get("bundle_id"), m.get("url_host"), m.get("title") or m.get("window")) for m in seen]
        with self.lock:
            rows = self.db.execute("SELECT character_id, CASE period WHEN 'daily' THEN 'day' ELSE 'week' END, date, state, body, dependencies,"
                                   " updated_at FROM observation_briefs WHERE state IN ('completed', 'dismissed')").fetchall()
            taken = set(self.db.execute("SELECT character_id, period, date FROM day_summaries"))
        for character_id, period, date, state, body, dependencies, at in rows:
            report, sources = json.loads(body or "{}"), [read(source) for source in json.loads(dependencies or "[]")]
            details = [row["detail"] for row in report.get("observed_details", [])]
            suggestions = [f"{row['action']}: {row['reason']}" for row in report.get("next_steps", [])] \
                + [f"{row['problem']}: {row['optimization']}" for row in report.get("recurring_problems", [])]
            headline = next(iter(details + suggestions), "")
            if (character_id, period, date) in taken or state == "completed" and (None in sources or not headline):
                continue
            self.put_day(period, date, {
                "headline": headline, "inject": "; ".join(details), "partial": False, "sources": [ident for ident, _, _ in sources],
                "requires": [kind for _, kinds, _ in sources for kind in kinds],
                "body": {"projects": [{"project": "", "summary": text} for text in details[1:]], "suggestions": suggestions,
                         "windows": [window for _, _, windows in sources for window in windows]}},
                state=state, character_id=character_id, at=at)
        with self.lock, self.db:
            self.db.execute("DELETE FROM observation_briefs")
            self.db.execute("DELETE FROM observation_brief_failures")

    def _days(self, where, args):
        return [_day_row(row) for row in self._shown("day_summaries", self.db.execute(
            f"SELECT {', '.join(DAY_COLUMNS)} FROM day_summaries WHERE character_id = ? AND state = 'completed' AND {where}",
            (self.character(), *args)).fetchall())]

    def day(self, date, period="day"):
        with self.lock:
            return next(iter(self._days("period = ? AND date = ?", (period, date))), None)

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
        self.put_day(period, date, {"headline": "", "body": {}, "inject": "", "partial": False,
                                    "sources": [], "requires": []}, state="dismissed")

    def expire_days(self, before):
        with self.lock:
            gone = self.db.execute("DELETE FROM day_summaries WHERE generated_at < ?", (before,)).rowcount
            self.db.commit()
        if gone:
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

    def inject(self, now):
        date = datetime.date.fromtimestamp(now)
        with self.lock:
            rows = self._days("period = 'day' AND date BETWEEN ? AND ? ORDER BY date DESC LIMIT 2",
                              ((date - datetime.timedelta(days=INJECT_DAYS)).isoformat(), date.isoformat()))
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
            gone = self._delete(*([ident for ident, requires in self.db.execute(f"SELECT id, requires FROM {table}")
                                   if set(json.loads(requires)) & set(revoked)]
                                  for table in TABLES))
        return self._told(gone)

    def delete_matching(self, hides):
        with self.lock:
            gone = self._delete(*([ident for ident, in self.db.execute(f"SELECT id FROM {table}").fetchall()
                                   if self._hidden(hides, table, ident) is True] for table in TABLES))
        return self._told(gone)

    def clear(self):
        with self.lock:
            with self.db:
                deleted = {table: self.db.execute(f"DELETE FROM {table}").rowcount for table in TABLES}
            self.generation += 1
        return deleted

    def _delete(self, sessions, tasks, days):
        days += [ident for ident, sources in self.db.execute(
            "SELECT id, sources FROM day_summaries WHERE period = 'week'").fetchall()
            if ident not in days and not set(days).isdisjoint(json.loads(sources))]
        with self.db:
            self.db.executemany("DELETE FROM session_summaries WHERE id = ?", [(i,) for i in sessions])
            self.db.executemany("DELETE FROM task_cards WHERE id = ?", [(i,) for i in tasks])
            self.db.executemany("DELETE FROM day_summaries WHERE id = ?", [(i,) for i in days])
            self.db.execute("DELETE FROM observation_briefs")  # with the daily brief off, reports of an earlier version not carried over yet
        self.generation += 1
        return sessions + tasks + days
