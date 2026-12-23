"""Personal episode storage, retrieval and display; generation belongs to the role harness."""
import datetime
import itertools
import json
import threading
import time
from personal.history import match_query, terms

COLUMNS = ("id", "start", "end", "title", "description", "threads", "open_questions", "apps", "hosts", "created_at",
           "presence", "user_actions", "agent_actions", "version", "run_id", "edited", "owner")


LISTS = ("threads", "open_questions", "apps", "hosts", "user_actions", "agent_actions")  # stored as JSON arrays


FIELDS = f"{', '.join('e.' + c for c in COLUMNS)}, (SELECT r.state FROM memory_agent_runs r WHERE r.run_id = e.run_id)"


SELECT_DAY = f"SELECT {FIELDS}, e.titles, e.typed FROM episodes e"  # every read's rows: the lists judge the titles too


def _row(row):
    """An episode of a SELECT_DAY row less its titles and typed, with outcome: the state of its run in
    memory_agent_runs, None without one."""
    episode = dict(zip(COLUMNS + ("outcome",), row))
    for column in LISTS:
        episode[column] = json.loads(episode[column])
    episode["edited"] = bool(episode["edited"])
    return episode


def _day_row(row):
    """An episode of a SELECT_DAY row."""
    return {**_row(row[:-2]), "titles": json.loads(row[-2]), "typed": bool(row[-1])}


NO_WINDOW = {"app": None, "bundle_id": None, "url_host": None}


def hides_any(hides, sources, texts, hides_text=None):
    """Whether hides() matches a window of sources ({app, bundle_id, url_host} each) or a text as the title of the first
    (of no window without one): a summary made from those windows may have copied a window title into any text.
    hides_text: what judges the texts of a row from no window instead, which the allow lists do not hide; without it a
    text is judged as the title of no window, never the missing window as one with no title."""
    sources = list(sources)
    if not sources:
        judge = hides_text or (lambda text: hides({**NO_WINDOW, "title": text}))
        return any(judge(text) for text in [text for text in texts if text] or [""])
    return any(hides({**source, "title": None}) for source in sources) \
        or any(hides({**sources[0], "title": text}) for text in texts if text)


def judges(blacklist):
    """(hides, hides_text) of blacklist by one reading of its lists."""
    rules = blacklist.rules()
    return (lambda window: blacklist.hides(window, rules)), (lambda text: blacklist.hides_text(text, rules))


def _strings(raw):
    """The JSON list of strings raw; ValueError when it is not one."""
    value = json.loads(raw)
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValueError("not a list of strings")
    return value


def _hidden(hides, row, hides_text=None):
    """Whether hides() matches an app, host or window title of a SELECT_DAY row, or its title, description or thread
    topics (hides_text, of a row from no app or host, as hides_any); None when those fields cannot be read."""
    episode = dict(zip(COLUMNS, row))
    try:
        apps, hosts, titles = _strings(episode["apps"]), _strings(episode["hosts"]), _strings(row[-2])
        topics = [thread.get("topic") for thread in json.loads(episode["threads"])]
    except (ValueError, TypeError, AttributeError):
        return None
    texts = [*titles, episode["title"], episode["description"], *topics]
    if not all(text is None or isinstance(text, str) for text in texts):
        return None
    sources = [{**NO_WINDOW, "app": app, "bundle_id": app} for app in apps] \
        + [{**NO_WINDOW, "url_host": host} for host in hosts]
    return hides_any(hides, sources, texts, hides_text)


def _body(title, description, threads, actions):
    """The episodes_fts body of an episode: the terms of its title, description, threads and actions."""
    return " ".join(terms(" ".join([title, description, *(json.dumps({k:t.get(k) for k in ("subject","goal","constraints","decisions","outcome","unresolved","next_steps")},ensure_ascii=False) for t in threads),
                                    *(a["text"] for a in actions)])))


class Episodes:
    def __init__(self, db, lock=None, clock=time.time, blacklist=None):
        """blacklist: the Blacklist every read leaves out what it hides by, as it is now; None, a store read without
        lists."""
        self.db, self.clock, self.blacklist = db, clock, blacklist
        self.lock = threading.Lock() if lock is None else lock
        with self.lock:  # a deleted row's words leave the index pages too, not only the row
            self.db.execute("INSERT INTO episodes_fts(episodes_fts, rank) VALUES('secure-delete', 1)")
            self.db.commit()

    def _shown(self, rows, limit=None):
        """Under the lock: the first limit of SELECT_DAY rows the lists hide nothing of; one whose apps, hosts, titles
        or threads cannot be read is left out."""
        if self.blacklist is not None:
            hides, hides_text = judges(self.blacklist)
            rows = (row for row in rows if _hidden(hides, row, hides_text) is False)
        return list(itertools.islice(rows, limit))

    def between(self, start, end, *, character_id=None):
        """Episodes that overlap [start, end), oldest first."""
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT_DAY} WHERE e.start < ? AND e.end > ? AND (e.owner IS NULL OR e.owner IS ?) ORDER BY e.start, e.id",
                                               (end, start, character_id)))
        return [_row(row[:-2]) for row in rows]

    def day(self, date):
        """Episodes that start on the local date (a datetime.date), oldest first, with their titles and typed."""
        start = datetime.datetime.combine(date, datetime.time()).timestamp()
        end = datetime.datetime.combine(date + datetime.timedelta(days=1), datetime.time()).timestamp()
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT_DAY} WHERE e.start >= ? AND e.start < ? ORDER BY e.start, e.id",
                                               (start, end)))
        return [_day_row(row) for row in rows]

    def get(self, episode_id):
        """The episode of episode_id as day() gives it, or None."""
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT_DAY} WHERE e.id = ?", (episode_id,)))
        return _day_row(rows[0]) if rows else None

    def search(self, query, k=3, *, character_id=None):
        """The k episodes that best match query (bm25)."""
        match = match_query(query)
        if match is None:
            return []
        with self.lock:
            rows = self._shown(self.db.execute(f"{SELECT_DAY} JOIN episodes_fts ON e.id = episodes_fts.rowid"
                                               " WHERE episodes_fts MATCH ? AND (e.owner IS NULL OR e.owner IS ?) ORDER BY bm25(episodes_fts)",
                                               (match, character_id)), k)
        return [_row(row[:-2]) for row in rows]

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
        One whose fields cannot be read stays. Returns their ids."""
        with self.lock:
            rows = self.db.execute(SELECT_DAY).fetchall()
            return self._delete([row[0] for row in rows if _hidden(hides, row) is True])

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
