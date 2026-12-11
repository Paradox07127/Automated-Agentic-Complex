"""Personal episode storage, retrieval and display; generation belongs to the role harness."""
import datetime
import json
import threading
import time
from personal.history import terms

COLUMNS = ("id", "start", "end", "title", "description", "threads", "open_questions", "apps", "hosts", "created_at",
           "presence", "user_actions", "agent_actions", "version", "run_id", "edited", "owner")


LISTS = ("threads", "open_questions", "apps", "hosts", "user_actions", "agent_actions")  # stored as JSON arrays


FIELDS = f"{', '.join('e.' + c for c in COLUMNS)}, (SELECT r.state FROM memory_agent_runs r WHERE r.run_id = e.run_id)"


SELECT = f"SELECT {FIELDS} FROM episodes e"


SELECT_DAY = f"SELECT {FIELDS}, e.titles, e.typed FROM episodes e"  # day()'s and get()'s rows


def _row(row):
    """An episode of a SELECT row, with outcome: the state of its run in memory_agent_runs, None without one."""
    episode = dict(zip(COLUMNS + ("outcome",), row))
    for column in LISTS:
        episode[column] = json.loads(episode[column])
    episode["edited"] = bool(episode["edited"])
    return episode


def _day_row(row):
    """An episode of a SELECT_DAY row."""
    return {**_row(row[:-2]), "titles": json.loads(row[-2]), "typed": bool(row[-1])}


def _body(title, description, threads, actions):
    """The episodes_fts body of an episode: the terms of its title, description, threads and actions."""
    return " ".join(terms(" ".join([title, description, *(json.dumps({k:t.get(k) for k in ("subject","goal","constraints","decisions","outcome","unresolved","next_steps")},ensure_ascii=False) for t in threads),
                                    *(a["text"] for a in actions)])))


class Episodes:
    def __init__(self, db, lock=None, clock=time.time):
        self.db, self.clock = db, clock
        self.lock = threading.Lock() if lock is None else lock
        with self.lock:  # a deleted row's words leave the index pages too, not only the row
            self.db.execute("INSERT INTO episodes_fts(episodes_fts, rank) VALUES('secure-delete', 1)")
            self.db.commit()

    def between(self, start, end, *, character_id=None):
        """Episodes that overlap [start, end), oldest first."""
        with self.lock:
            rows = self.db.execute(f"{SELECT} WHERE e.start < ? AND e.end > ? AND (e.owner IS NULL OR e.owner IS ?) ORDER BY e.start, e.id",
                                   (end, start, character_id)).fetchall()
        return [_row(row) for row in rows]

    def day(self, date):
        """Episodes that start on the local date (a datetime.date), oldest first, with their titles and typed."""
        start = datetime.datetime.combine(date, datetime.time()).timestamp()
        end = datetime.datetime.combine(date + datetime.timedelta(days=1), datetime.time()).timestamp()
        with self.lock:
            rows = self.db.execute(f"{SELECT_DAY} WHERE e.start >= ? AND e.start < ? ORDER BY e.start, e.id",
                                   (start, end)).fetchall()
        return [_day_row(row) for row in rows]

    def get(self, episode_id):
        """The episode of episode_id as day() gives it, or None."""
        with self.lock:
            row = self.db.execute(f"{SELECT_DAY} WHERE e.id = ?", (episode_id,)).fetchone()
        return None if row is None else _day_row(row)

    def search(self, query, k=3, *, character_id=None):
        """The k episodes that best match query (bm25)."""
        words = terms(query)
        if not words:
            return []
        match = " OR ".join(f'"{word}"' for word in words)
        with self.lock:
            rows = self.db.execute(f"{SELECT} JOIN episodes_fts ON e.id = episodes_fts.rowid"
                                   " WHERE episodes_fts MATCH ? AND (e.owner IS NULL OR e.owner IS ?) ORDER BY bm25(episodes_fts) LIMIT ?",
                                   (match, character_id, k)).fetchall()
        return [_row(row) for row in rows]

    def delete_since(self, cutoff):
        """Episodes that end after cutoff go. Returns their ids."""
        with self.lock:
            return self._delete([row[0] for row in self.db.execute("SELECT id FROM episodes WHERE end > ?",
                                                                    (cutoff,))])

    def delete(self, ids):
        """The episodes of ids that exist go. Returns their ids."""
        with self.lock:
            found = [row[0] for row in self.db.execute(
                f"SELECT id FROM episodes WHERE id IN ({', '.join('?' * len(ids))})", list(ids))]
            return self._delete(found)

    def delete_matching(self, hides):
        """Episodes with an app, bundle id, host or window title that hides() matches go, and those whose title,
        description or thread topics a title pattern matches: the model may have copied a window title into them.
        Returns their ids."""
        with self.lock:
            rows = self.db.execute("SELECT id, apps, hosts, titles, title, description, threads FROM episodes"
                                   ).fetchall()
            return self._delete([row_id for row_id, apps, hosts, titles, title, description, threads in rows
                                 if any(hides({"app": x, "bundle_id": x, "url_host": None, "title": None})
                                        for x in json.loads(apps))
                                 or any(hides({"app": None, "bundle_id": None, "url_host": h, "title": None})
                                        for h in json.loads(hosts))
                                 or any(hides({"app": None, "bundle_id": None, "url_host": None, "title": t})
                                        for t in json.loads(titles))
                                 or any(hides({"app": None, "bundle_id": None, "url_host": None, "title": t})
                                        for t in [title, description, *(t["topic"] for t in json.loads(threads))])])

    def delete_permissions(self, revoked, dry=False):
        """Remove summaries whose actual source permissions were revoked; dry: their ids, deleting nothing."""
        with self.lock:
            ids=[]
            for ident,threads in self.db.execute('SELECT id,threads FROM episodes'):
                if {r for t in json.loads(threads) for r in t['requires']}.intersection(revoked): ids.append(ident)
            return ids if dry else self._delete(ids)

    def clear(self):
        with self.lock:
            deleted = self.db.execute("DELETE FROM episodes").rowcount
            self.db.execute("DELETE FROM episodes_fts")
            self.db.commit()
        return deleted

    def _delete(self, ids):
        """Under the lock: the rows of ids and their index rows go; returns ids."""
        self.db.executemany("DELETE FROM episodes_fts WHERE rowid = ?", [(row_id,) for row_id in ids])
        self.db.executemany("DELETE FROM episodes WHERE id = ?", [(row_id,) for row_id in ids])
        self.db.commit()
        return ids
