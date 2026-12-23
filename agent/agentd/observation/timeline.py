import itertools
import json
import threading
import time

from infra.store import open_derived
from observation import now as now_rules
from observation.blacklist import HIDDEN, judges
from personal.history import match_query, terms

SCHEMA_VERSION = 2
SEGMENT_S = 600
KEEP_S = 24 * 3600
SUMMARY_KEEP_S = 30 * 86400
READS = ("screen_text", "page")  # kinds whose tree is a window's or a web page's text as lines, mode = the kind
PAGE = "tree_mode IS 'page'"
SCREEN = ("tree_mode IS NOT NULL AND tree_mode != 'page'"
          " OR json_extract(target, '$.role') IS 'AXStaticText' AND json_extract(target, '$.title') IS NOT NULL")
FROM_WINDOW, FROM_PAGE, FROM_PICTURE = 1, 2, 4  # bits of a summary's `screen`: what of the screen it was made from
TYPED = "text IS NOT NULL OR json_extract(target, '$.value') IS NOT NULL"
COLUMNS = ("ts", "segment", "kind", "app", "bundle_id", "pid", "window_id", "window_title", "url_host", "target",
           "keys", "text", "tree_mode", "tree_text")
SUMMARY = ("text", "screen", "typed", "windows")
WINDOW = ("app", "bundle_id", "url_host", "window_title")


class Timeline:
    def __init__(self, path, blacklist, clock=time.time):
        self.blacklist, self.clock = blacklist, clock
        self.retention = lambda: None  # seconds of history_retention; None keeps summaries SUMMARY_KEEP_S
        self.lock = threading.Lock()
        self.db = open_derived(path, SCHEMA_VERSION)
        self.db.execute("PRAGMA secure_delete=ON")  # deleted rows are zeroed, so free pages keep no copy of them
        self.db.execute("CREATE TABLE IF NOT EXISTS timeline (id INTEGER PRIMARY KEY, ts REAL, segment INTEGER,"
                        " kind TEXT, app TEXT, bundle_id TEXT, pid INTEGER, window_id INTEGER, window_title TEXT,"
                        " url_host TEXT, target TEXT, keys TEXT, text TEXT, tree_mode TEXT, tree_text TEXT)")
        self.db.execute("CREATE INDEX IF NOT EXISTS timeline_segment_ts ON timeline (segment, ts)")
        self.db.execute("CREATE TABLE IF NOT EXISTS now (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)")
        # rowid: the segment's start. Summaries go with their records or windows.
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            columns = [c[1] for c in self.db.execute("PRAGMA table_info(summaries)")]
            rows = []
            if columns and "words" not in columns:  # raising SCHEMA_VERSION would lose summaries whose records are gone
                rows = self.db.execute(f"SELECT rowid, {', '.join(SUMMARY)} FROM summaries").fetchall()
                self.db.execute("DROP TABLE summaries")
            self.db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS summaries USING fts5(words, text UNINDEXED,"
                            " screen UNINDEXED, typed UNINDEXED, windows UNINDEXED, tokenize='unicode61')")
            for row in rows:
                self._insert_summary(*row)
        row = self.db.execute("SELECT state FROM now").fetchone()
        self.state = json.loads(row[0]) if row else now_rules.EMPTY
        self.tree_generation = 0
        self.typed_generation = 0  # clear_typed_text() bumps it; a batch checked before that keeps no text
        self.floor = float("-inf")  # clock time of the last clear; nothing from before it is stored
        self._revision = 0
        self._lists = blacklist.rules()
        self.expire(clock())

    @property
    def revision(self):
        lists = self.blacklist.rules()
        if lists is not self._lists:
            self._lists, self._revision = lists, self._revision + 1
        return self._revision

    def close(self):
        with self.lock:
            self.db.close()

    def ingest(self, records, typed_generation=None, tree_generation=None, live=True):
        """live False: records that do not follow the window in front, so the current window stays."""
        with self.lock:
            # Under the lock, so a clear() or a delete_hidden() meanwhile counts.
            hides, _ = judges(self.blacklist)
            kept = [r for r in records if r["ts"] > self.floor and not _hidden(hides, r)]
            stale = typed_generation is not None and typed_generation != self.typed_generation
            stale_tree = tree_generation is not None and tree_generation != self.tree_generation
            latest = self.db.execute("SELECT ts FROM timeline ORDER BY segment DESC, ts DESC LIMIT 1").fetchone()
            stored = []
            with self.db:  # all rows and the state or, when one fails, none
                for r in kept:
                    target = r["target"] if r["target"] is None or not stale else {**r["target"], "value": None}
                    if stale_tree and target and target["role"] == "AXStaticText":
                        target = {**target, "title": None}
                    tree = {} if stale_tree else r["tree"] or {}
                    segment = int(r["ts"] // SEGMENT_S) * SEGMENT_S
                    if r["kind"] in READS and (stale_tree or self.db.execute(
                            "SELECT 1 FROM timeline WHERE segment = ? AND kind = ? AND app IS ? AND window_title IS ?"
                            " AND url_host IS ? AND tree_text = ?", (segment, r["kind"], r["app"], r["window_title"],
                                                                     r["url_host"], tree["text"])).fetchone()):
                        continue
                    row = (r["ts"], segment, r["kind"], r["app"], r["bundle_id"],
                           r["pid"], r["window_id"], r["window_title"], r["url_host"],
                           None if target is None else json.dumps(target, ensure_ascii=False), r["keys"],
                           None if stale else r["text"], tree.get("mode"), tree.get("text"))
                    ident = self.db.execute(f"INSERT INTO timeline ({', '.join(COLUMNS)}) VALUES"
                                            f" ({', '.join('?' * len(COLUMNS))})", row).lastrowid
                    stored.append({**r, "id": ident, "target": target})
                if stored and live:
                    latest_ts = latest[0] if latest and self.state["start_id"] is not None else None
                    self._save(now_rules.advance(self.state, stored, self.clock(), latest_ts))
        return len(kept)

    def now(self):
        columns = ("id", "kind", *WINDOW, "target", "text")
        with self.lock:
            state = self.state
            ids = [i for i in (state["window_src"], *(a["id"] for a in state["actions"])) if i is not None]
            rows = self.db.execute(f"SELECT {', '.join(columns)} FROM timeline WHERE id IN"
                                   f" ({', '.join('?' * len(ids))})", ids).fetchall()
        live, (hides, _) = {}, judges(self.blacklist)
        for row in rows:
            r = dict(zip(columns, row))
            if not _hidden(hides, r):
                live[r["id"]] = {**r, "target": None if r["target"] is None else json.loads(r["target"])}
        return now_rules.shown(state, live)

    def _save(self, state):
        """Under the lock; the caller commits."""
        self.db.execute("INSERT OR REPLACE INTO now (id, state) VALUES (1, ?)", (json.dumps(state, ensure_ascii=False),))
        self.state = state

    def _prune(self, gone):
        """Under the lock: what the deleted records gone(id, ts) put in the state goes."""
        s = self.state
        state = {**s, "actions": [a for a in s["actions"] if not gone(a["id"], a["ts"])]}
        if s["window_src"] is not None and (s["since"] is None or gone(s["window_src"], s["since"])):
            state.update(dict.fromkeys(now_rules.WINDOW), start_id=None, window_src=None)
        if state != s:
            self._save(state)

    def segments(self, since=None):
        sql, args = f"SELECT segment, COUNT(*), MIN(ts), MAX(ts), MAX(kind IN {READS}) FROM timeline", ()
        if since is not None:
            sql, args = sql + " WHERE segment > ?", (since - SEGMENT_S,)
        with self.lock:
            rows = self.db.execute(sql + " GROUP BY segment ORDER BY segment", args).fetchall()
        return [{"segment": s, "records": n, "first_ts": first, "last_ts": last, "read": bool(read)}
                for s, n, first, last, read in rows]

    def records(self, segment):
        with self.lock:
            rows = self.db.execute(f"SELECT id, {', '.join(COLUMNS)} FROM timeline WHERE segment = ?"
                                   " ORDER BY ts, id", (segment,)).fetchall()
        records, (hides, _) = [], judges(self.blacklist)
        for row in rows:
            r = dict(zip(("id", *COLUMNS), row))
            if _hidden(hides, r):
                continue
            del r["segment"]
            r["target"] = None if r["target"] is None else json.loads(r["target"])
            mode, text = r.pop("tree_mode"), r.pop("tree_text")
            r["tree"] = None if mode is None else {"mode": mode, "text": text}
            records.append(r)
        return records

    def expire(self, now):
        oldest = now - min(SUMMARY_KEEP_S, self.retention() or SUMMARY_KEEP_S)
        with self.lock:
            if self.db.execute("SELECT 1 FROM timeline WHERE ts < ? AND segment NOT IN (SELECT rowid FROM summaries)"
                               " LIMIT 1", (now - KEEP_S,)).fetchone():
                self._revision += 1
            self.db.execute("DELETE FROM timeline WHERE ts < ?", (now - KEEP_S,))
            self._prune(lambda _, ts: ts < now - KEEP_S)
            if self.db.execute("SELECT 1 FROM summaries WHERE rowid < ? LIMIT 1", (oldest,)).fetchone():
                self._drop_summaries("rowid < ?", (oldest,))
            self.db.commit()

    def clear(self, since=None):
        with self.lock:
            self.floor = self.clock()
            if since is None:
                deleted = self.db.execute("DELETE FROM timeline").rowcount
                self._drop_summaries("1", ())
            else:
                deleted = self.db.execute("DELETE FROM timeline WHERE ts >= ?", (since,)).rowcount
                self._drop_summaries("rowid > ?", (since - SEGMENT_S,))
            self._save(now_rules.EMPTY)
            self.db.commit()
            self.db.truncate_wal()
        return deleted

    def delete_hidden(self, hides):
        with self.lock:
            rows = self.db.execute(f"SELECT id, segment, {', '.join(WINDOW)} FROM timeline").fetchall()
            gone = [(rowid, segment) for rowid, segment, *window in rows
                    if hides(_window(dict(zip(WINDOW, window))))]
            self.db.executemany("DELETE FROM timeline WHERE id = ?", [(rowid,) for rowid, _ in gone])
            ids = {rowid for rowid, _ in gone}
            self._prune(lambda rowid, _: rowid in ids)
            made = [segment for segment, windows in self.db.execute("SELECT rowid, windows FROM summaries")
                    if _made_hidden(hides, windows)]
            if gone or made:
                self._drop_summaries("rowid IN (SELECT value FROM json_each(?))",
                                     (json.dumps(sorted({segment for _, segment in gone} | set(made))),))
            self.db.commit()
            self.db.truncate_wal()
        return len(gone)

    def clear_typed_text(self, dry=False):
        with self.lock:
            if dry:
                return self.db.execute(f"SELECT COUNT(*) FROM timeline WHERE {TYPED}").fetchone()[0]
            self.typed_generation += 1
            self.db.execute("UPDATE timeline SET text = NULL,"
                            " target = CASE WHEN target IS NULL THEN NULL ELSE json_set(target, '$.value', NULL) END"
                            f" WHERE {TYPED}")
            self._drop_summaries("typed = 1", ())
            self.db.commit()
            self.db.truncate_wal()  # the revoked text must leave the -wal too

    def clear_trees(self):
        with self.lock:
            self.tree_generation += 1
            self.db.execute("DELETE FROM timeline WHERE kind = 'screen_text'")
            self.db.execute("UPDATE timeline SET tree_mode = NULL, tree_text = NULL, target = CASE"
                            " WHEN json_extract(target, '$.role') = 'AXStaticText' THEN json_set(target, '$.title', NULL)"
                            f" ELSE target END WHERE {SCREEN}")
            self._drop_summaries(f"screen & {FROM_WINDOW}", ())
            self.db.commit()
            self.db.truncate_wal()

    def clear_pages(self):
        with self.lock:
            self.tree_generation += 1
            self.db.execute("DELETE FROM timeline WHERE kind = 'page'")
            self._drop_summaries(f"screen & {FROM_PAGE}", ())
            self.db.commit()
            self.db.truncate_wal()

    def clear_pictures(self):
        with self.lock:
            self._drop_summaries(f"screen & {FROM_PICTURE}", ())
            self.db.commit()
            self.db.truncate_wal()

    def add_summary(self, segment, text, revision, sources=(), pictured=()):
        """sources: the segments, besides the last hour's, whose summaries were read for it; pictured: the WINDOW fields
        of each picture it was given."""
        with self.lock:
            window, page, typed = self.db.execute(f"SELECT MAX({SCREEN}), MAX({PAGE}), MAX({TYPED}) FROM timeline"
                                                  " WHERE segment = ?", (segment,)).fetchone()
            screen, typed = (window and FROM_WINDOW or 0) | (page and FROM_PAGE or 0) | (pictured and FROM_PICTURE or 0), typed or 0
            windows = {tuple(w) for w in self.db.execute(f"SELECT DISTINCT {', '.join(WINDOW)} FROM timeline"
                                                         " WHERE segment = ?", (segment,))} | set(pictured)
            hides, _ = judges(self.blacklist)
            for earlier, screen_before, typed_before in self.db.execute(
                    "SELECT windows, screen, typed FROM summaries WHERE rowid < ? AND rowid >= ?"
                    " OR rowid IN (SELECT value FROM json_each(?))", (segment, segment - 3600, json.dumps(list(sources)))):
                screen, typed = screen | screen_before, typed | typed_before
                if not _made_hidden(hides, earlier):
                    windows.update(tuple(w) for w in json.loads(earlier))
            if revision != self.revision:  # after _made_hidden, so lists changed while it judged count
                return False
            with self.db:
                if self.db.execute("DELETE FROM summaries WHERE rowid = ?", (segment,)).rowcount:
                    self._revision += 1
                self._insert_summary(segment, text, screen, typed,
                                     json.dumps(sorted(windows, key=str), ensure_ascii=False))
        return True

    def _insert_summary(self, segment, text, *rest):
        self.db.execute(f"INSERT INTO summaries (rowid, words, {', '.join(SUMMARY)}) VALUES (?, ?, ?, ?, ?, ?)",
                        (segment, " ".join(terms(text)), text, *rest))

    def summarized(self):
        with self.lock:
            return {segment for segment, in self.db.execute("SELECT rowid FROM summaries")}

    def summaries_before(self, segment, count):
        rows = self._read("rowid < ? AND rowid >= ? ORDER BY rowid DESC", (segment, segment - 3600), count)
        return [row["text"] for row in reversed(rows)]

    def summaries_in(self, start, end):
        """Those that begin in the span, oldest first, each also with the consents and the WINDOW fields it was made from."""
        with self.lock:
            rows = self.db.execute("SELECT rowid, text, screen, typed, windows FROM summaries WHERE rowid >= ? AND rowid < ?"
                                   " ORDER BY rowid", (start, end)).fetchall()
        hides, _ = judges(self.blacklist)
        return [{"segment": segment, "text": text, "windows": json.loads(windows),
                 "requires": [kind for kind, on in (("window_text", screen & FROM_WINDOW), ("page_text", screen & FROM_PAGE),
                                                    ("background_screenshots", screen & FROM_PICTURE),
                                                    ("typed_text", typed)) if on]}
                for segment, text, screen, typed, windows in rows if not _made_hidden(hides, windows)]

    def summaries(self, since=None, before=None, limit=50):
        return self._read("rowid >= ? AND rowid < ? ORDER BY rowid DESC",
                          (float("-inf") if since is None else since,
                           float("inf") if before is None else before), limit)

    def search_summaries(self, query, limit=10):
        match = match_query(query, " AND ")
        return self._read("summaries MATCH ? ORDER BY rank", (match,), limit) if match else []

    def _read(self, where, args, limit=None):
        with self.lock:
            rows = self.db.execute("SELECT rowid, text, windows FROM summaries WHERE " + where, args)
            hides, _ = judges(self.blacklist)
            shown = ({"segment": segment, "text": text} for segment, text, windows in rows
                     if not _made_hidden(hides, windows))
            return list(itertools.islice(shown, limit))

    def _drop_summaries(self, where, args):
        """Under the lock; the caller commits. optimize rewrites the index, which keeps the words of a plain delete."""
        self._revision += 1
        if self.db.execute(f"DELETE FROM summaries WHERE {where}", args).rowcount:
            self.db.execute("INSERT INTO summaries (summaries) VALUES ('optimize')")


def _hidden(hides, record):
    return record["app"] == HIDDEN["app"] or hides(_window(record))


def _made_hidden(hides, windows):
    return any(hides(_window(dict(zip(WINDOW, w)))) for w in json.loads(windows))


def _window(record):
    return {"app": record.get("app"), "bundle_id": record.get("bundle_id"), "url_host": record.get("url_host"),
            "title": record.get("window_title")}
