import datetime
import itertools
import json
import time
from observation.blacklist import judges
from observation.timeline import made_from
from personal.history import match_query, terms

COLUMNS = ("id", "start", "end", "title", "description", "threads", "open_questions", "apps", "hosts", "created_at",
           "presence", "user_actions", "agent_actions", "version", "run_id", "edited", "owner", "titles", "typed")


LISTS = ("threads", "open_questions", "apps", "hosts", "user_actions", "agent_actions", "titles")


SELECT = f"SELECT {', '.join('e.' + c for c in COLUMNS)} FROM episodes e"
PENDING_ERASURE = "forget:episode:"


def _row(row):
    episode = dict(zip(COLUMNS, row))
    for column in LISTS:
        episode[column] = json.loads(episode[column])
    for flag in ("edited", "typed"):
        episode[flag] = bool(episode[flag])
    return episode


NO_WINDOW = {"app": None, "bundle_id": None, "url_host": None}


def hides_any(hides, sources, texts, hides_text=None):
    sources = list(sources)
    if not sources:
        judge = hides_text or (lambda text: hides({**NO_WINDOW, "title": text}))
        return any(judge(text) for text in [text for text in texts if text] or [""])
    return any(hides({**source, "title": None}) for source in sources) \
        or any(hides({**sources[0], "title": text}) for text in texts if text)


def _strings(raw):
    value = json.loads(raw)
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValueError("not a list of strings")
    return value


def _hidden(hides, row, hides_text=None):
    """None when the row's fields cannot be read."""
    episode = dict(zip(COLUMNS, row))
    try:
        apps, hosts, titles = _strings(episode["apps"]), _strings(episode["hosts"]), json.loads(episode["titles"])
        threads = json.loads(episode["threads"])
        # The WINDOW fields of each window; an earlier version kept only the titles.
        windows = made_from([window for window in titles if isinstance(window, list)],
                            {kind for thread in threads for kind in thread.get("requires", ())})
        topics = [thread.get("topic") for thread in threads]
    except (ValueError, TypeError, AttributeError):
        return None
    texts = [*(title for title in titles if not isinstance(title, list)), *(window["title"] for window in windows),
             episode["title"], episode["description"], *topics]
    if not all(text is None or isinstance(text, str) for text in texts):
        return None
    sources = windows + [{**NO_WINDOW, "app": app, "bundle_id": app} for app in apps] \
        + [{**NO_WINDOW, "url_host": host} for host in hosts]
    return hides_any(hides, sources, texts, hides_text)


def _texts(value):
    if isinstance(value, str):
        yield value
    elif value is not None:
        for item in value.values() if isinstance(value, dict) else value:
            yield from _texts(item)


def _body(title, description, threads, actions=()):
    fields = ("subject", "goal", "constraints", "decisions", "outcome", "unresolved", "next_steps")
    return " ".join(terms(" ".join([title, description, *_texts([[t.get(k) for k in fields] for t in threads]),
                                    *(a["text"] for a in actions)])))


class Episodes:
    """A method whose name starts with _ runs under self.lock. blacklist None: a store read without lists."""
    def __init__(self, db, clock=time.time, blacklist=None):
        self.db, self.lock, self.clock, self.blacklist = db, db.lock, clock, blacklist

    def reindex(self):
        """Once per store: its index held the threads' field names as words."""
        with self.lock, self.db:
            if self.db.execute("SELECT 1 FROM memory_settings WHERE key = 'episodes_words_only'").fetchone():
                return
            self.db.execute("DELETE FROM episodes_fts")
            for row_id, title, description, *lists in self.db.execute(
                    "SELECT id, title, description, threads, user_actions, agent_actions FROM episodes"
                    " WHERE json_valid(threads) AND json_valid(user_actions) AND json_valid(agent_actions)").fetchall():
                threads, asked, done = map(json.loads, lists)
                self.db.execute("INSERT INTO episodes_fts (rowid, body) VALUES (?, ?)",
                                (row_id, _body(title, description, threads, [*asked, *done])))
            self.db.execute("INSERT INTO memory_settings (key, value) VALUES ('episodes_words_only', '1')")

    def _shown(self, rows, limit=None):
        if self.blacklist is not None:
            hides, hides_text = judges(self.blacklist)
            rows = (row for row in rows if _hidden(hides, row, hides_text) is False)
        return list(itertools.islice(rows, limit))

    def between(self, start, end, *, character_id=None):
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT} WHERE e.start < ? AND e.end > ? AND (e.owner IS NULL"
                                               " OR e.owner IS ?) ORDER BY e.start, e.id", (end, start, character_id)))
        return [_row(row) for row in rows]

    def day(self, date):
        start = datetime.datetime.combine(date, datetime.time()).timestamp()
        end = datetime.datetime.combine(date + datetime.timedelta(days=1), datetime.time()).timestamp()
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT} WHERE e.start >= ? AND e.start < ? ORDER BY e.start, e.id",
                                               (start, end)))
        return [_row(row) for row in rows]

    def get(self, episode_id):
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT} WHERE e.id = ?", (episode_id,)))
        return _row(rows[0]) if rows else None

    def latest(self, k, *, character_id):
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT} WHERE e.owner IS NULL OR e.owner IS ? ORDER BY e.start DESC, e.id DESC",
                                               (character_id,)), k)
        return [_row(row) for row in rows]

    def search(self, query, k=3, *, character_id=None):
        match = match_query(query)
        if match is None:
            return []
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT} JOIN episodes_fts ON e.id = episodes_fts.rowid"
                                               " WHERE episodes_fts MATCH ? AND (e.owner IS NULL OR e.owner IS ?) ORDER BY bm25(episodes_fts)",
                                               (match, character_id)), k)
        return [_row(row) for row in rows]

    def delete_since(self, cutoff):
        with self.lock:
            return self._delete([row[0] for row in self.db.execute("SELECT id FROM episodes WHERE end > ?",
                                                                    (cutoff,))])

    def delete(self, ids):
        with self.lock:
            found = [row[0] for row in self.db.execute(
                f"SELECT id FROM episodes WHERE id IN ({', '.join('?' * len(ids))})", list(ids))]
            pending = [ident for ident in self.pending_erasures() if ident in ids]
            return self._delete(found) + pending

    def delete_matching(self, hides, summaries=()):
        """Those made from a window hides() names, or from one of summaries."""
        with self.lock:
            rows = self.db.execute(SELECT).fetchall()
            return self._delete([row[0] for row in rows if _hidden(hides, row) is True
                                 or any(f'"{ident}"' in row[COLUMNS.index("threads")] for ident in summaries)])

    def delete_permissions(self, revoked, dry=False):
        with self.lock:
            ids=[]
            for ident,threads in self.db.execute('SELECT id,threads FROM episodes WHERE json_valid(threads)'):
                if {r for t in json.loads(threads) for r in t['requires']}.intersection(revoked): ids.append(ident)
            return ids if dry else self._delete(ids)

    def clear(self):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO memory_settings SELECT ? || id, '' FROM episodes", (PENDING_ERASURE,))
            deleted = self.db.execute("DELETE FROM episodes").rowcount
            self.db.execute("DELETE FROM episodes_fts")
        return deleted

    def _delete(self, ids):
        with self.db:
            self.db.executemany("INSERT OR REPLACE INTO memory_settings VALUES (?, '')", [(PENDING_ERASURE + str(i),) for i in ids])
            self.db.executemany("DELETE FROM episodes_fts WHERE rowid = ?", [(row_id,) for row_id in ids])
            self.db.executemany("DELETE FROM episodes WHERE id = ?", [(row_id,) for row_id in ids])
        return ids

    def pending_erasures(self):
        with self.lock:
            return [int(key.removeprefix(PENDING_ERASURE)) for key, in self.db.execute(
                "SELECT key FROM memory_settings WHERE key GLOB ?", (PENDING_ERASURE + "*",))]

    def finish_erasures(self, ids):
        with self.lock, self.db:
            self.db.executemany("DELETE FROM memory_settings WHERE key = ?", [(PENDING_ERASURE + str(i),) for i in ids])
