import contextlib
import json
import threading
import time

from infra.store import open_derived
from observation import now as now_rules
from observation.blacklist import HIDDEN, judges

SCHEMA_VERSION = 9
SEGMENT_S = 600
KEEP_S = 24 * 3600
READ = "screen_text"  # the kind whose tree is a window's text as lines
SECURE = "secure"  # what ingest()'s revoked() adds while a password field takes the keys: no text is kept
MODES = ("window_text", "ocr")  # tree modes of such a text: read from the window, from its picture
# Kinds only search, reading one record and user_state see: where the input is, and a text the summary has in another form.
ASIDE = ("focus", "preview")
SHOWN = f"kind NOT IN {ASIDE}"
TYPES = ("text_input", "selection")  # kinds typed_text alone lets in
TEXTS = f"(tree_mode IN {MODES} OR kind IN {TYPES} AND text IS NOT NULL)"
TEXT_MAX, TREE_MAX = 2000, 32000  # characters of a record's text and tree its other readers get
FROM_SCREEN, FROM_PICTURE = 1, 4  # bits of a summary's `screen`: what it was made from; an earlier version set 2 for a web page
TYPED = "text IS NOT NULL OR json_extract(target, '$.value') IS NOT NULL"
# a typed text as typed_only() leaves it
UNPLACED = f"({TYPED}) AND COALESCE(window_title, url_host, doc, tree_text, " \
    + ", ".join(f"json_extract(target, '$.{key}')" for key in ("title", "description", "identifier")) + ") IS NULL"
ACTION = f"kind NOT IN {TYPES} OR NOT ({TYPED})"  # a click, a key or a window is what the user did on the screen
COLUMNS = ("ts", "kind", "app", "bundle_id", "pid", "window_id", "window_title", "url_host", "doc", "target", "keys",
           "text", "value_len", "tree_mode", "tree_text")
CUT = ", ".join({"text": f"substr(text, 1, {TEXT_MAX})", "tree_text": f"substr(tree_text, 1, {TREE_MAX})"}.get(c, c)
                for c in COLUMNS)
SEGMENT = f"CAST(ts / {SEGMENT_S} AS INTEGER) * {SEGMENT_S}"
WINDOW = ("app", "bundle_id", "url_host", "window_title")
INPUTS = 500


class Timeline:
    def __init__(self, path, blacklist, summaries=None, clock=time.time):
        """summaries: the Summaries of its segments; None for a caller that only clears."""
        self.blacklist, self.summaries, self.clock = blacklist, summaries, clock
        self.lock = threading.Lock()
        self._revision = 0
        self.serial = 0  # +1 at each batch stored
        self.inserted = {}  # segment -> serial of the last batch that added summary evidence
        open_derived(path, SCHEMA_VERSION, self._start)

    def _start(self, db):
        self.db = db
        # AUTOINCREMENT: a model is given ids, and the id of a deleted record must not come to name another one
        db.execute("CREATE TABLE IF NOT EXISTS timeline (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, kind TEXT,"
                   " app TEXT, bundle_id TEXT, pid INTEGER, window_id INTEGER, window_title TEXT, url_host TEXT,"
                   " doc TEXT, target TEXT, keys TEXT, text TEXT, value_len INTEGER,"
                   " tree_mode TEXT, tree_text TEXT, pending INTEGER NOT NULL DEFAULT 1)")
        db.execute("CREATE INDEX IF NOT EXISTS timeline_ts ON timeline (ts)")
        db.execute("CREATE TABLE IF NOT EXISTS now (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL,"
                   " floor REAL NOT NULL)")
        row = db.execute("SELECT state, floor FROM now WHERE json_valid(state)").fetchone()
        # floor: clock time of the last clear; nothing from before it is stored, and the shell may send it again after a restart
        # min: the clock may have been ahead at that clear and set right since
        self.state, self.floor = (json.loads(row[0]), min(row[1], self.clock())) if row else (now_rules.EMPTY, float("-inf"))

    @property
    def revision(self):
        """Another value once what a summary is made from was deleted, hidden or summarized again."""
        return self._revision, self.blacklist.rules(), self.summaries.revision

    def close(self):
        with self.lock:
            self.db.close()

    def ingest(self, records, revoked=frozenset, live=True):
        """revoked(): the kinds of consent taken back since the records were judged. live False: records that do not
        follow the window in front, so the current window stays."""
        with self.lock:
            # Under the lock, so a clear() or a delete_hidden() meanwhile counts.
            hides, _ = judges(self.blacklist)
            kept = [r for r in records if r["ts"] > self.floor and not _hidden(hides, r)]
            gone = revoked()
            latest = self.db.execute(f"SELECT ts FROM timeline WHERE {SHOWN} ORDER BY ts DESC LIMIT 1").fetchone()
            stored = []
            with self._writing():
                for r in kept:
                    if gone & {"typed_text", SECURE}:
                        r = {**r, "text": None, "target": r["target"] and {**r["target"], "value": None}}
                    if "window_text" in gone:
                        r = typed_only(r)
                        if r is None:
                            continue
                    target, text, tree = r["target"], r["text"], r["tree"]
                    read = (tree or {}).get("mode") in MODES
                    if SECURE in gone:
                        tree = None
                        if target and target["role"] == "AXStaticText":
                            target = {**target, "title": None}
                    if read and (tree is None or self._read_before(r)):
                        continue
                    row = {**r, "target": target and json.dumps(target, ensure_ascii=False), "text": text,
                           "tree_mode": tree and tree["mode"], "tree_text": tree and tree["text"]}
                    ident = self.db.execute(f"INSERT INTO timeline ({', '.join(COLUMNS)}) VALUES ({', '.join('?' * len(COLUMNS))})",
                                            [row.get(column) for column in COLUMNS]).lastrowid
                    if r["kind"] not in ASIDE:
                        stored.append({**r, "id": ident, "target": target})
                if stored and live:
                    latest_ts = latest[0] if latest and self.state["start_id"] is not None else None
                    self._save(now_rules.advance(self.state, stored, self.clock(), latest_ts))
            self.serial += bool(kept)
            for r in stored:
                self.inserted[r["ts"] // SEGMENT_S * SEGMENT_S] = self.serial
        return len(kept)

    def recorded(self, r):
        """The id of the row that has the text of r, read there in the same ten minutes, or None."""
        with self.lock:
            return self._read_before(r)

    def _read_before(self, r):
        """Under the lock: recorded()."""
        start = r["ts"] // SEGMENT_S * SEGMENT_S
        row = self.db.execute(
            "SELECT id FROM timeline WHERE ts >= ? AND ts < ? AND kind = ? AND app IS ? AND window_title IS ? AND url_host IS ?"
            " AND tree_text = ?", (start, start + SEGMENT_S, r["kind"], r["app"], r["window_title"], r["url_host"],
                                   r["tree"]["text"])).fetchone()
        return row and row[0]

    def now(self, since=float("-inf")):
        columns = ("id", "kind", *WINDOW, "target", "text")
        with self.lock:
            state = self.state
            ids = [i for i in (state["window_src"], *(a["id"] for a in state["actions"])) if i is not None]
            rows = self.db.execute(f"SELECT id, kind, {', '.join(WINDOW)}, target, substr(text, 1, {TEXT_MAX}) FROM timeline"
                                   f" WHERE ts >= ? AND id IN ({', '.join('?' * len(ids))})", (since, *ids)).fetchall()
        live, (hides, _) = {}, judges(self.blacklist)
        for row in rows:
            r = dict(zip(columns, row))
            if not _hidden(hides, r):
                live[r["id"]] = {**r, "target": None if r["target"] is None else json.loads(r["target"])}
        return now_rules.shown(state, live)

    @contextlib.contextmanager
    def _writing(self):
        """Under the lock: all that is written within is stored, the state too, or none of it."""
        state, floor = self.state, self.floor
        try:
            with self.db:
                yield
        except BaseException:
            self.state, self.floor = state, floor
            raise

    def _save(self, state):
        """Within _writing()."""
        self.db.execute("INSERT OR REPLACE INTO now (id, state, floor) VALUES (1, ?, ?)", (json.dumps(state, ensure_ascii=False), self.floor))
        self.state = state

    def _prune(self, gone):
        """Within _writing(): what the deleted records, by id, put in the state goes."""
        s = self.state
        state = {**s, "actions": [a for a in s["actions"] if a["id"] not in gone]}
        if s["window_src"] in gone:
            state.update(dict.fromkeys(now_rules.WINDOW), start_id=None, window_src=None)
        if state != s:
            self._save(state)

    def segments(self):
        with self.lock:
            rows = self.db.execute(f"SELECT {SEGMENT}, COUNT(*), MAX(kind = '{READ}'), MAX(pending) FROM timeline"
                                   f" WHERE {SHOWN} GROUP BY 1 ORDER BY 1").fetchall()
        return [{"segment": s, "records": n, "read": bool(read), "pending": bool(pending)} for s, n, read, pending in rows]

    def records(self, segment):
        return self._read(f"SELECT id, {CUT}, {UNPLACED} FROM timeline WHERE ts >= ? AND ts < ? AND {SHOWN} ORDER BY ts, id",
                          (segment, segment + SEGMENT_S))

    def recent(self, since, screen, typed):
        shown = SHOWN if screen else "kind = 'text_input' AND text IS NOT NULL"
        records = self._read(f"SELECT id, {CUT} FROM timeline WHERE ts >= ? AND {shown} ORDER BY ts, id", (since,))
        return [r for record in records if (r := given(record, screen, typed)) is not None]

    def given(self, segment):
        """The records of the segment as a model may be given them now, and the add_summary() marks of a text made from them."""
        screen, typed = self.summaries.allowed(["window_text"]), self.summaries.allowed(["typed_text"])
        both = [(record, r) for record in self.records(segment) if (r := given(record, screen, typed)) is not None]
        return [r for _, r in both], {
            "screen": FROM_SCREEN * any(typed_only(r) != r for _, r in both),
            "typed": int(any(r["text"] is not None or (r["target"] or {}).get("value") is not None for _, r in both)),
            "windows": {(*(record[key] for key in WINDOW), typed and bool(record["unplaced"])) for record, _ in both}}

    def inputs(self, since):
        """The latest INPUTS records of where the input was and what was typed since then, whole, oldest first."""
        return self._read(f"SELECT id, {', '.join(COLUMNS)} FROM timeline WHERE ts >= ? AND kind IN ('focus', 'text_input')"
                          " ORDER BY ts DESC, id DESC LIMIT ?", (since, INPUTS))[::-1]

    def record(self, ident):
        """One stored text, whole; None when it is gone, hidden or no text."""
        return next(iter(self._read(f"SELECT id, {', '.join(COLUMNS)} FROM timeline WHERE id = ? AND {TEXTS}", (ident,))), None)

    def before(self, record):
        """The id of the text read or typed at the same place just before the record, or None."""
        where = {"COALESCE(tree_mode, kind)": record["tree"]["mode"] if record["tree"] else record["kind"],
                 **{key: record[key] for key in ("bundle_id", "window_id", "doc", "url_host")}}
        if record["window_id"] is None and record["doc"] is None:
            where["window_title"] = record["window_title"]
        if record["kind"] in TYPES:
            target = record["target"] or {}
            where.update({f"json_extract(target, '$.{key}')": target.get(key)
                          for key in ("role", "subrole", "identifier", "title", "description")})
        with self.lock:
            row = self.db.execute(f"SELECT id FROM timeline WHERE (ts, id) < (?, ?) AND {TEXTS} AND"
                                  f" {' AND '.join(f'{key} IS ?' for key in where)} ORDER BY ts DESC, id DESC LIMIT 1",
                                  (record["ts"], record["id"], *where.values())).fetchone()
        return row and row[0]

    def search(self, query, since, before, limit):
        """[(id, ts)] of the texts that hold query, or whose title does, older than before (ts, "rec-<id>"), newest first."""
        with self.lock:
            return self.db.execute(f"SELECT id, ts FROM timeline WHERE {TEXTS} AND ts >= ? AND (ts, 'rec-' || id) < (?, ?)"
                                   " AND (?4 = '' OR instr(lower(COALESCE(tree_text, text)), lower(?4))"
                                   " OR instr(lower(window_title), lower(?4))) ORDER BY ts DESC, 'rec-' || id DESC LIMIT ?5",
                                   (since, *before, query, limit)).fetchall()

    def _read(self, sql, args):
        with self.lock:
            rows = self.db.execute(sql, args).fetchall()
        records, (hides, _) = [], judges(self.blacklist)
        for row in rows:
            r = dict(zip(("id", *COLUMNS, "unplaced"), row))  # only records() selects the last column
            if _hidden(hides, r):
                continue
            r["target"] = None if r["target"] is None else json.loads(r["target"])
            mode, text = r.pop("tree_mode"), r.pop("tree_text")
            r["tree"] = None if mode is None else {"mode": mode, "text": text}
            records.append(r)
        return records

    def expire(self, now):
        with self.lock:
            old = [segment for segment, in self.db.execute(f"SELECT DISTINCT {SEGMENT} FROM timeline WHERE ts < ? AND {SHOWN}",
                                                           (now - KEEP_S,))]
            if old and not self.summaries.summarized().issuperset(old):
                self._revision += 1
            self.inserted = {s: batch for s, batch in self.inserted.items() if s + SEGMENT_S > now - KEEP_S}
            with self._writing():
                gone = self._delete("ts < ?", now - KEEP_S)
                self._prune(gone)
            if gone:
                self.db.truncate_wal()

    def _delete(self, where, *args):
        """Within _writing(): the ids of the records that went."""
        return {ident for ident, in self.db.execute(f"DELETE FROM timeline WHERE {where} RETURNING id", args).fetchall()}

    def clear(self, since=float("-inf")):
        with self.lock:
            with self._writing():
                self.floor = self.clock()
                gone = self._delete("ts >= ?", since)
                self._prune(gone)
                self._save(self.state)
            self._revision += 1
            self.db.truncate_wal()
        return len(gone)

    def delete_hidden(self, hides):
        """The segments that lost a record a summary is made from."""
        with self.lock:
            rows = self.db.execute(f"SELECT id, {SEGMENT}, {SHOWN}, {UNPLACED}, {', '.join(WINDOW)} FROM timeline").fetchall()
            gone = {rowid: shown and segment for rowid, segment, shown, unplaced, *window in rows
                    if hides({**_window(dict(zip(WINDOW, window))), "unplaced": unplaced})}
            with self._writing():
                self.db.executemany("DELETE FROM timeline WHERE id = ?", [(rowid,) for rowid in gone])
                self._prune(gone)
            segments = {segment for segment in gone.values() if segment}
            if segments:
                self._revision += 1
            self.db.truncate_wal()
        return segments

    def clear_typed_text(self, dry=False):
        with self.lock:
            if dry:
                return self.db.execute(f"SELECT COUNT(*) FROM timeline WHERE {TYPED}").fetchone()[0]
            with self._writing():
                self.db.execute("UPDATE timeline SET text = NULL,"
                                " target = CASE WHEN target IS NULL THEN NULL ELSE json_set(target, '$.value', NULL) END"
                                f" WHERE {TYPED}")
            self._revision += 1
            self.db.truncate_wal()  # the revoked text must leave the -wal too

    def clear_screen(self, dry=False):
        """Every record but what the user typed, and what the screen showed in those."""
        with self.lock:
            if dry:
                return self.db.execute(f"SELECT COUNT(*) FROM timeline WHERE {ACTION}").fetchone()[0]
            with self._writing():
                self._prune(self._delete(ACTION))
                self.db.execute("UPDATE timeline SET window_title = NULL, url_host = NULL, doc = NULL, tree_mode = NULL, tree_text = NULL,"
                                " target = json_set(target, '$.title', NULL, '$.description', NULL, '$.identifier', NULL)")
                self._save({**self.state, "window": None, "url_host": None, "artifact": None})
            self._revision += 1
            self.db.truncate_wal()

    def add_summary(self, segment, text, revision, made=None, sources=(), pictured=(), current=lambda: True):
        """made: the marks given() gave with the records it was made from, by default those of now; sources: the segments whose
        summaries were read for it; pictured: the WINDOW fields of each picture it was given."""
        made = made or self.given(segment)[1]
        with self.lock, self.db:
            saved = self.summaries.add(segment, text, made["screen"] | FROM_PICTURE * bool(pictured), made["typed"],
                                       made["windows"] | {(*w, False) for w in pictured},
                                       lambda: current() and revision == self.revision, sources)
            if saved:
                self.db.execute("UPDATE timeline SET pending = 0 WHERE ts >= ? AND ts < ? AND pending",
                                (segment, segment + SEGMENT_S))
            return saved


def typed_only(record):
    """What is kept of a record while the text on screen may not be: what the user typed, without what was around it, or
    only that the user did."""
    kind, target = record["kind"], record["target"]
    if kind not in (*TYPES, "focus") or kind == "selection" and record["text"] is None:
        return None
    return {**record, "kind": "focus" if kind == "text_input" and record["text"] is None else kind, "window_title": None,
            "url_host": None, "doc": None, "tree": None, "target": target and {**target, "title": None, "description": None, "identifier": None}}


def given(record, screen, typed):
    """The record as a model may be given it, or None. screen, typed: whether what window_text and typed_text let in may be."""
    if not typed:
        record = {**record, "text": None, "target": record["target"] and {**record["target"], "value": None}}
    if screen:
        return record
    return typed_only(record) if record["kind"] in TYPES and record["text"] is not None else None


def _hidden(hides, record):
    return record["app"] == HIDDEN["app"] or hides(_window(record))


def made_from(windows, requires=()):
    """Summaries mark unplaced text per window. Other sources keep only the WINDOW fields and their consents."""
    typed = "typed_text" in requires and "window_text" not in requires
    return [{"app": app, "bundle_id": bundle, "url_host": host, "title": title,
             "unplaced": mark[0] if mark else typed and not (title or host)}
            for app, bundle, host, title, *mark in windows]


def made_hidden(hides, windows, requires=()):
    return any(map(hides, made_from(json.loads(windows), requires)))


def _window(record):
    return {"app": record.get("app"), "bundle_id": record.get("bundle_id"), "url_host": record.get("url_host"),
            "title": record.get("window_title")}


def summary_requires(screen, typed):
    """The consents a summary needs, from its `screen` bits and its `typed` flag."""
    return [kind for kind, on in (("window_text", screen & ~FROM_PICTURE),
                                 ("background_screenshots", screen & FROM_PICTURE), ("typed_text", typed)) if on]
