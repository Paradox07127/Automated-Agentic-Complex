"""Attention timeline:ActivityWatch-style heartbeats in SQLite; active time = window ∩ not-AFK."""
from bisect import bisect_right
import collections
from datetime import datetime
import json
import math
import threading
import time

from character.behavior import category as category_of, overlay
from infra import plugins
from infra.store import open_derived
from observation.blacklist import HIDDEN, TITLE_MAX, bare_host, normal_host

SCHEMA_VERSION = 4  # of the tables and the JSON they hold
PULSE = 5.0  # C6: beats further apart leave an unknown gap
AFK_AFTER = 180.0  # idle seconds, without an away judgment from the caller
GAZE_MIN = 5.0  # seconds
GAZE_INPUT = 5.0  # seconds since a scroll or click that makes the window under the mouse the gaze
WINDOW_KEYS = ("bundle_id", "pid", "window_id", "app", "own")  # what makes two focus spans one window
RETENTION = 7 * 86400
RAW_RETENTION = 48 * 3600  # events_raw: the Companion's AX events and hook prompts
ROLLUP_RETENTION = 90 * 86400  # the daily brief's rollup at its longest, as far back as GET /brief/day reads
HER_GAP = 120.0  # seconds between two samples of her stance past which the time between them is unknown
PRUNE_EVERY = 3600
FLUSH_EVERY = 15.0  # seconds between batch flushes of open-span duration extensions to SQLite
TOP = 20
WEB_PULSE = 80.0  # ActivityWatch's web watcher pulsetime; the extension beats every 60 s
TEXT_MAX = 2000
SELECTION_FRESH = 600.0  # seconds a selection may reach the mouth
PAGE_FRESH = 600.0  # seconds the current page's text may reach the mouth
RING_S = 300.0  # seconds the heartbeat's sensed fields stay in memory
# C6 fields kept only in memory, never in SQLite
SENSED = ("input", "front_audio_out", "front_video", "front_gpu", "screen_captured", "screen_mode")
BUCKETS = {"app": "window", "title": "window", "domain": "window"}
KEYS = {"app": "app", "title": "title", "domain": "url_host"}
# a context row matches the browser heartbeat on each of these that both have
IDENTITY = ("browser_session", "tab_id", "document_id", "revision")
# Browsers that can run the extension; only their windows borrow its url_host.
CHROMIUM = {"com.google.Chrome", "com.google.Chrome.canary", "com.microsoft.edgemac", "com.brave.Browser",
            "company.thebrowser.Browser", "chrome.exe", "msedge.exe", "brave.exe"}
RAW_COLUMNS = ("ts", "kind", "app", "bundle_id", "window", "url_host", "doc", "role", "subrole", "label", "value",
               "value_len", "shrink", "edits", "input_near")
AGENT_KINDS = ("agent", "prompt")  # events_raw rows of coding sessions, under agent_sessions
NEAR = 2.0  # seconds


class AttentionStore:
    def __init__(self, path, blacklist, clock=time.time):
        self.blacklist, self.clock = blacklist, clock
        self.retention = lambda: None  # seconds the rollup is kept (history_retention); None keeps ROLLUP_RETENTION
        self.lock = threading.Lock()
        self.db = open_derived(path, SCHEMA_VERSION)
        self.db.execute("PRAGMA secure_delete=ON")  # deleted rows are zeroed, so free pages keep no copy of them
        self.db.execute("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, bucket TEXT NOT NULL,"
                        " start REAL NOT NULL, duration REAL NOT NULL, data TEXT NOT NULL)")
        self.db.execute("CREATE INDEX IF NOT EXISTS events_bucket_start ON events (bucket, start)")
        self.db.execute("CREATE TABLE IF NOT EXISTS context (id INTEGER PRIMARY KEY, ts REAL NOT NULL,"
                        " kind TEXT NOT NULL, url_host TEXT, title TEXT, text TEXT NOT NULL, browser_session TEXT,"
                        " tab_id INTEGER, document_id TEXT, revision INTEGER)")
        self.db.execute("CREATE TABLE IF NOT EXISTS events_raw (id INTEGER PRIMARY KEY, ts REAL, kind TEXT, app TEXT,"
                        " bundle_id TEXT, window TEXT, url_host TEXT, doc TEXT, role TEXT, subrole TEXT, label TEXT,"
                        " value TEXT, value_len INTEGER, shrink INTEGER, edits INTEGER, input_near INTEGER)")
        self.db.execute("CREATE INDEX IF NOT EXISTS events_raw_ts ON events_raw (ts)")
        # the daily brief's rollup by local day and hour: seconds of "active", "app:<category>" and "her:<stance>"
        self.db.execute("CREATE TABLE IF NOT EXISTS rollup (day TEXT NOT NULL, hour INTEGER NOT NULL, key TEXT NOT NULL,"
                        " seconds REAL NOT NULL, PRIMARY KEY (day, hour, key)) WITHOUT ROWID")
        self.db.execute("CREATE TABLE IF NOT EXISTS clips (day TEXT NOT NULL, clip TEXT NOT NULL, plays INTEGER NOT NULL,"
                        " seconds REAL NOT NULL, PRIMARY KEY (day, clip)) WITHOUT ROWID")
        self._tally = collections.Counter()  # (day, hour, key) -> seconds not yet in rollup
        self._played = {}  # (day, clip) -> [plays, seconds] not yet in clips
        self._tallied_at = float("-inf")
        self._her = None  # (ts, stance) of her last stance sample
        self._pruned = None
        self._secure = False  # extension text is not kept while set
        self._locked_asleep = False
        self._browser_after = float("-inf")  # reject queued pre-lock/pre-wake extension messages
        self._idle = None
        self._input_at = None  # time of the latest input a heartbeat read
        self._ring = collections.deque()  # {"ts", SENSED fields, "category"}, oldest first
        self._last_inputs = collections.deque()  # (beat ts, time of that beat's latest input), oldest first
        self._browser_metrics = None  # for the UI only, never persisted or sent to the model
        self._browser_samples = 0
        self._front = (None, None)  # (timestamp, bundle_id) of the latest scrubbed front app
        self._hidden_front_wid = None
        self.typed_generation = 0  # +1 at each clear: a batch checked before it keeps no typed text
        self.agent_generation = 0  # the same for agent and prompt rows
        # the same for page and selection text
        self.context_generation = 0
        self.raw_floor = float("-inf")  # clock time of the last delete; nothing from before it is stored
        self._beat_ts = float("-inf")
        self._beat_kind, self._beat_afk = None, True
        self._closed = False
        self._open = {}  # bucket -> [rowid, start, duration, data, dirty] buffered in memory between flushes
        self._gaze_since = None  # when the focus spans of the current window began, titles changing or not
        self._gaze_seen = None  # the last beat that showed the focus window itself, not a system popup over it
        self._open_flush_ts = float("-inf")
        self._has_pending_raw_near = bool(self.db.execute("SELECT 1 FROM events_raw WHERE input_near IS NULL LIMIT 1").fetchone())

    def close(self):
        # SQLite may release the GIL in a read: closing must serialize with it
        with self.lock:
            if self._closed:
                return
            self._closed = True
            self._flush_tally(force=True)
            self._flush_open(commit=True)
            self.db.close()

    def _flush_bucket(self, bucket):
        entry = self._open.get(bucket)
        if entry is None or not entry[4]:
            return False
        self.db.execute("UPDATE events SET duration = ? WHERE id = ?", (entry[2], entry[0]))
        entry[4] = False
        return True

    def _flush_open(self, commit=False, now=None):
        flushed = False
        for bucket in list(self._open):
            if self._flush_bucket(bucket):
                flushed = True
        if flushed:
            self._open_flush_ts = self.clock() if now is None else now
        if commit and self.db.in_transaction:
            self.db.commit()
        return flushed

    def secure_input(self):
        return self._secure

    def window_hidden(self, window_id):
        with self.lock:
            return window_id is not None and self._hidden_front_wid == window_id

    def browser_capture_allowed(self):
        return not self._secure and not self._locked_asleep

    def idle_s(self):
        """None before any heartbeat read one."""
        return self._idle

    def inputs(self, window_s=RING_S):
        """At most RING_S back, oldest first."""
        with self.lock:
            self._trim()
            since = self.clock() - min(window_s, RING_S)
            return [dict(e) for e in self._ring if e["ts"] >= since]

    def app_category(self, window):
        """None unless window is the latest beat's front app."""
        with self.lock:
            self._trim()
            bundle = window.get("bundle_id")
            if bundle and self._ring and self._front == (self._ring[-1]["ts"], bundle):
                return self._ring[-1].get("category")
        return None

    def _trim(self):
        since = self.clock() - RING_S
        while self._ring and self._ring[0]["ts"] < since:
            self._ring.popleft()
        while self._last_inputs and self._last_inputs[0][0] < since:
            self._last_inputs.popleft()

    def _input_near(self, ts):
        """1, 0, or None while no beat NEAR s after ts has come."""
        if any(abs(last - ts) <= NEAR for _, last in self._last_inputs):
            return 1
        after = next((last for beat_ts, last in self._last_inputs if beat_ts >= ts + NEAR), None)
        if after is None:
            return None
        # A later input hides the window from that beat, so 0 needs no input since before the window or a beat before ts.
        if after < ts - NEAR or self._last_inputs[0][0] <= ts:
            return 0
        return None

    def ingest(self, beat, absent=None):
        """False, changing nothing, for a beat at or before raw_floor or older than the last. absent: user_now's."""
        ts, idle = float(beat["ts"]), beat["idle_s"]
        if idle is None:  # no reading: no input since the latest one read
            idle = None if self._input_at is None else ts - self._input_at
        front = self.blacklist.scrub(beat["front"])
        if front == HIDDEN and beat["front"].get("own") is True:  # the shell hides her own window and says so
            front["own"] = True
        category = front.pop("category", None)  # kept only in memory, like SENSED
        kind = None if front.get("app") == HIDDEN["app"] else category_of({**front, "category": category})
        secure = bool(beat.get("secure_input"))
        locked_asleep = bool(beat.get("locked") or beat.get("asleep"))
        if secure:
            front.pop("title", None)
        mouse = self.blacklist.scrub(beat.get("mouse"))
        if mouse is not None:
            mouse.pop("category", None)
        afk = absent if absent is not None else \
            idle is not None and idle >= AFK_AFTER or locked_asleep
        counts = beat.get("input") or {}
        pointed = min(counts.get("scroll_idle_s", math.inf), counts.get("click_idle_s", math.inf))
        # The window under the mouse is the gaze only while a scroll or click on it is recent and newer than a key.
        gaze_moved = mouse is not None and pointed < GAZE_INPUT and pointed < counts.get("key_idle_s", math.inf) \
            and front.get("app") != HIDDEN["app"] and mouse.get("window_id") != front.get("window_id")
        sensed = {k: beat[k] for k in SENSED if k in beat}
        if category is not None:
            sensed["category"] = category
        idles = [v for k, v in counts.items()
                 if k in ("key_idle_s", "click_idle_s", "scroll_idle_s")]
        last_input = ts - min(idles) if idles else None if idle is None else ts - idle
        with self.lock:
            if ts <= self.raw_floor or ts < self._beat_ts:
                return False
            if not self._beat_afk and 0 < ts - self._beat_ts <= PULSE and plugins.on("daily_brief"):
                # The seconds since the last beat are its app's and active only up to PULSE after the latest input.
                until = ts if last_input is None else min(ts, last_input + PULSE)
                self._spread(self._beat_ts, until,
                             ("active",) if self._beat_kind is None else ("active", f"app:{self._beat_kind}"))
            self._beat_ts, self._idle = ts, idle
            self._beat_kind, self._beat_afk = kind, afk
            if idle is not None:
                self._input_at = ts - idle
            was_allowed = self.browser_capture_allowed()
            self._secure, self._locked_asleep = secure, locked_asleep
            allowed = self.browser_capture_allowed()
            if was_allowed != allowed:
                self._browser_after = ts
            if not allowed:
                self._browser_metrics = None
                if was_allowed and (last := self._last("browser")) is not None:
                    # End even an audible interval at the OS boundary, without waiting for Chrome.
                    self._heartbeat("browser", ts, {**last[3], "window_focused": False,
                                                     "visible": False, "audible": False}, WEB_PULSE)
            self._front = (ts, front.get("bundle_id"))
            self._hidden_front_wid = beat["front"].get("window_id") if front.get("app") == HIDDEN["app"] else None
            if "input" not in beat:
                for entry in self._ring:
                    entry.pop("input", None)
            if sensed:
                self._ring.append({"ts": ts, **sensed})
            if last_input is not None:
                self._last_inputs.append((ts, last_input))
            self._trim()
            self._prune()
            if self._last_inputs and self._has_pending_raw_near:
                since = min(beat_ts for beat_ts, _ in self._last_inputs) - NEAR
                pending = self.db.execute("SELECT id, ts FROM events_raw WHERE input_near IS NULL AND ts >= ?",
                                          (since,)).fetchall()
                updates = []
                unresolved = False
                for rowid, event_ts in pending:
                    near = self._input_near(event_ts)
                    if near is None:
                        unresolved = True
                    else:
                        updates.append((near, rowid))
                if updates:
                    self.db.executemany("UPDATE events_raw SET input_near = ? WHERE id = ?", updates)
                self._has_pending_raw_near = unresolved
            self._heartbeat("window", ts, front if kind is None else {**front, "app_category": kind})
            self._afk(ts, 0.0 if idle is None else idle, afk)
            if not afk:
                last = self._last("focus")
                contiguous = last is not None and ts <= last[1] + last[2] + PULSE
                gaze = mouse if gaze_moved else front
                if overlay(front) and contiguous:  # a system popup took the front: the run before it goes on
                    gaze = last[3]
                else:
                    self._gaze_seen = ts
                if not contiguous or _window(last[3]) != _window(gaze):
                    self._gaze_since = ts
                self._heartbeat("focus", ts, gaze)
            if self._open_flush_ts == float("-inf"):
                self._open_flush_ts = ts
            if ts - self._open_flush_ts >= FLUSH_EVERY:
                self._flush_open(commit=False, now=ts)
            self._flush_tally()
            if self.db.in_transaction:
                self.db.commit()
        return True

    def her(self, ts, stance):
        """One sample of her stance: the time since the sample before counts as that one's."""
        if not plugins.on("daily_brief"):
            return
        with self.lock:
            last, self._her = self._her, (ts, stance)
            if last is not None and 0 < ts - last[0] <= HER_GAP:
                self._spread(last[0], ts, (f"her:{last[1]}",))
            self._flush_tally()

    def clip(self, ts, clip, seconds):
        """ts: when it ended."""
        if not plugins.on("daily_brief"):
            return
        with self.lock:
            played = self._played.setdefault((datetime.fromtimestamp(ts).date().isoformat(), clip), [0, 0.0])
            played[0] += 1
            played[1] += seconds
            self._flush_tally()

    def rollup(self, first, last):
        """({(day, hour, key): seconds}, {(day, clip): (plays, seconds)}) of the local days first..last (ISO dates)."""
        with self.lock:
            self._prune()
            self._flush_tally(force=True)
            hours = {(d, h, k): s for d, h, k, s in self.db.execute(
                "SELECT day, hour, key, seconds FROM rollup WHERE day BETWEEN ? AND ?", (first, last))}
            clips = {(d, c): (p, s) for d, c, p, s in self.db.execute(
                "SELECT day, clip, plays, seconds FROM clips WHERE day BETWEEN ? AND ?", (first, last))}
        return hours, clips

    def _spread(self, a, b, keys):
        """Under the lock; split at local hours."""
        while a < b:
            local = datetime.fromtimestamp(a)
            stop = min(b, a + 3600 - local.minute * 60 - local.second - local.microsecond / 1e6)
            for key in keys:
                self._tally[(local.date().isoformat(), local.hour, key)] += stop - a
            a = stop

    def _flush_tally(self, force=False):
        """Under the lock; at most every FLUSH_EVERY seconds unless forced."""
        now = self.clock()
        if not force and now - self._tallied_at < FLUSH_EVERY:
            return
        self._tallied_at = now
        if self._tally:
            self.db.executemany("INSERT INTO rollup VALUES (?, ?, ?, ?) ON CONFLICT (day, hour, key)"
                                " DO UPDATE SET seconds = seconds + excluded.seconds",
                                [(*key, seconds) for key, seconds in self._tally.items()])
            self._tally.clear()
        if self._played:
            self.db.executemany("INSERT INTO clips VALUES (?, ?, ?, ?) ON CONFLICT (day, clip)"
                                " DO UPDATE SET plays = plays + excluded.plays, seconds = seconds + excluded.seconds",
                                [(*key, plays, seconds) for key, (plays, seconds) in self._played.items()])
            self._played.clear()
        if self.db.in_transaction:
            self.db.commit()

    def ingest_events(self, events, typed_generation=None, agent_generation=None):
        """Checked Companion events in; an older generation drops what was revoked since. Returns (stored, dropped)."""
        with self.lock:
            self._prune()
            stale = typed_generation is not None and typed_generation != self.typed_generation
            revoked = agent_generation is not None and agent_generation != self.agent_generation
            kept = [event for event in events if event["ts"] > self.raw_floor and not self._raw_hidden(event)
                    and not (revoked and event["kind"] in AGENT_KINDS)]
            self._trim()
            rows = [tuple(self._input_near(event["ts"]) if column == "input_near"
                          else None if column == "value" and (self._secure or stale) else event.get(column)
                          for column in RAW_COLUMNS)
                    for event in kept]
            if rows:
                self.db.executemany(f"INSERT INTO events_raw ({', '.join(RAW_COLUMNS)})"
                                    f" VALUES ({', '.join('?' * len(RAW_COLUMNS))})", rows)
                if any(row[-1] is None for row in rows):
                    self._has_pending_raw_near = True
                self.db.commit()
        return len(kept), len(events) - len(kept)

    def recent_events(self, since, kinds=None, limit=500):
        """Oldest first; the blacklist is checked again here."""
        sql = f"SELECT id, {', '.join(RAW_COLUMNS)} FROM events_raw WHERE ts >= ?"
        args = [since]
        if kinds is not None:
            sql += f" AND kind IN ({', '.join('?' * len(kinds))})"
            args += list(kinds)
        with self.lock:
            rows = self.db.execute(sql + " ORDER BY ts DESC, id DESC", args).fetchall()
        events = (dict(zip(("id", *RAW_COLUMNS), row)) for row in rows)
        kept = [event for event in events if not self._raw_hidden(event)][:limit]
        return kept[::-1]

    def _raw_hidden(self, event):
        return event.get("app") == HIDDEN["app"] or self.blacklist.hides(_raw_window(event))

    def ingest_browser(self, message, generation=None):
        """Returns the page or selection it kept, with its whole text, else None."""
        ts, kind = float(message["ts"]), message["type"]
        ids = {f: message.get(f) for f in IDENTITY}
        host = message.get("url_host")
        sent_hidden = host == HIDDEN["app"]  # the extension's own blacklist hid the tab
        host = normal_host(host) if bare_host(host) else None
        title = message.get("title")
        admitted = None
        with self.lock:
            if not self.browser_capture_allowed() or ts < self._browser_after or ts <= self.raw_floor:
                return None
            hidden = sent_hidden or self.blacklist.hides({"url_host": host, "title": title})
            title = title[:TITLE_MAX] if title is not None and not hidden else None
            self._prune()
            if kind == "heartbeat":
                audible = bool(message.get("audible"))
                data = {"url_host": HIDDEN["app"], "audible": audible, "window_focused": False, "visible": False} if hidden else \
                    {"url_host": host, "title": title, "audible": audible, **ids,
                     "window_focused": message.get("window_focused", True), "visible": message.get("visible", True)}
                self._heartbeat("browser", ts, data, WEB_PULSE)
                if not data["window_focused"] or hidden:
                    self._browser_metrics = None
            elif kind == "metrics":
                current = self._last("browser")
                if (not hidden and current is not None
                        and 0 <= ts - (current[1] + current[2]) <= WEB_PULSE
                        and current[3]["window_focused"] and current[3]["visible"]
                        and all(ids[k] is not None and ids[k] == current[3].get(k) for k in IDENTITY)
                        and host == current[3].get("url_host")
                        and (self._browser_metrics is None or ts >= self._browser_metrics["ts"])):
                    self._browser_metrics = {"ts": ts, "url_host": host, "title": title, **ids, "metrics": message["metrics"]}
                    self._browser_samples += 1
            elif not hidden and generation in (None, self.context_generation) \
                    and (kind == "selection_cleared" or not self._secure):
                text = "" if kind == "selection_cleared" else message["text"][:TEXT_MAX]
                last = None if kind != "page" else self.db.execute(
                    "SELECT id, ts, url_host, title, text, " + ", ".join(IDENTITY) + " FROM context WHERE kind = 'page'"
                    " ORDER BY id DESC LIMIT 1").fetchone()
                if last is not None and last[1] <= ts and last[2:] == (host, title, text, *(ids[f] for f in IDENTITY)):
                    # The same page again: its row takes the new time, which a new row would have carried.
                    self.db.execute("UPDATE context SET ts = ? WHERE id = ?", (ts, last[0]))
                else:
                    self.db.execute("INSERT INTO context (ts, kind, url_host, title, text, browser_session, tab_id,"
                                    " document_id, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                    (ts, kind, host, title, text, *(ids[f] for f in IDENTITY)))
                if kind != "selection_cleared":
                    admitted = {"ts": ts, "type": kind, "url_host": host, "title": title, **ids, "text": message["text"]}
            self.db.commit()
        return admitted

    def latest_selection(self):
        return self._on_page("selection", SELECTION_FRESH)

    def current_page(self):
        return self._on_page("page", PAGE_FRESH)

    def recent_page(self, within=7200):
        """The latest page text that is not the page the browser shows, else None."""
        now = self.clock()
        with self.lock:
            rows = self.db.execute("SELECT ts, url_host, title, text FROM context WHERE kind = 'page' AND ts >= ?"
                                   " ORDER BY ts DESC", (now - within,)).fetchall()
            page = self._last("browser")
        current = None
        if page is not None and now - (page[1] + page[2]) <= WEB_PULSE:
            current = (page[3].get("url_host"), page[3].get("title"))
        row = next((r for r in rows if (r[1], r[2]) != current), None)
        if row is None or self._withheld(row):
            return None
        return dict(zip(("ts", "url_host", "title", "text"), row))

    def _on_page(self, kind, fresh):
        now = self.clock()
        columns = "ts, url_host, title, text, " + ", ".join(IDENTITY)
        fields = IDENTITY if kind == "page" else IDENTITY[:3]
        with self.lock:
            page = self._last("browser")
            if page is None or now - (page[1] + page[2]) > WEB_PULSE:
                return None
            data = page[3]
            if not data["window_focused"] or not data["visible"]:
                return None
            rows = self.db.execute(f"SELECT {columns} FROM context WHERE kind = ? AND url_host IS ? AND title IS ?"
                                   " AND ? - ts <= ? ORDER BY ts DESC",
                                   (kind, data.get("url_host"), data.get("title"), now, fresh)).fetchall()
            row = next((r for r in rows if _same(dict(zip(IDENTITY, r[4:])), data, fields)), None)
            if row is None or row[0] < self._browser_after or not row[3]:
                return None
            cleared = [] if kind != "selection" else self.db.execute(
                f"SELECT {', '.join(IDENTITY)} FROM context WHERE kind = 'selection_cleared' AND ts > ?",
                (row[0],)).fetchall()
        ids = dict(zip(IDENTITY, row[4:]))
        if any(_same(dict(zip(IDENTITY, c)), ids, IDENTITY[:3]) for c in cleared) or self._withheld(row):
            return None
        return dict(zip(("ts", "url_host", "title", "text"), row))

    def clear_on_page(self, kind):
        """Every row of the page the browser shows goes, so no older one takes its place; the number deleted."""
        fields = IDENTITY if kind == "page" else IDENTITY[:3]
        with self.lock:
            page = self._last("browser")
            if page is None or self.clock() - (page[1] + page[2]) > WEB_PULSE:
                return 0
            data = page[3]
            rows = self.db.execute("SELECT id, " + ", ".join(IDENTITY) + " FROM context WHERE kind = ?"
                                   " AND url_host IS ? AND title IS ?",
                                   (kind, data.get("url_host"), data.get("title"))).fetchall()
            gone = [(row[0],) for row in rows if _same(dict(zip(IDENTITY, row[1:])), data, fields)]
            self.db.executemany("DELETE FROM context WHERE id = ?", gone)
            self.db.commit()
        return len(gone)

    def _withheld(self, row):
        """Kept text is checked again when used."""
        return not self.browser_capture_allowed() or self.blacklist.hides({"url_host": row[1], "title": row[2]})

    def _now_hidden(self, data):
        """The lists may have changed since the span was stored; one stored as <hidden> stays."""
        return data.get("app") != HIDDEN["app"] and self.blacklist.hides(data)

    def _last(self, bucket):
        if bucket in self._open:
            rowid, start, duration, data, _ = self._open[bucket]
            return rowid, start, duration, data
        row = self.db.execute("SELECT id, start, duration, data FROM events WHERE bucket = ?"
                              " ORDER BY start DESC, id DESC LIMIT 1", (bucket,)).fetchone()
        if row is None:
            return None
        data = json.loads(row[3])
        self._open[bucket] = [row[0], row[1], row[2], data, False]
        return row[0], row[1], row[2], data

    def _heartbeat(self, bucket, ts, data, pulse=PULSE):
        last = self._last(bucket)
        if last is not None:
            rowid, start, duration, previous = last
            if ts < start + duration:
                return  # older than what is stored: out of order or replayed
            if ts <= start + duration + pulse:
                self._open[bucket] = [rowid, start, ts - start, previous, True]
                if previous == data:
                    return
                self._flush_bucket(bucket)
        self._insert(bucket, ts, 0.0, data)

    def _afk(self, ts, idle, afk):
        if not afk:
            return self._heartbeat("afk", ts, {"status": "not-afk"})
        data, last = {"status": "afk"}, self._last("afk")
        if last is not None and last[3] == data and ts <= last[1] + last[2] + PULSE:
            self._open["afk"] = [last[0], last[1], max(last[2], ts - last[1]), data, True]
            return
        # AFK starts at the last input; across an unknown gap it starts now
        start = ts - idle if last is not None and ts - (last[1] + last[2]) <= PULSE else ts
        if last is not None and last[3] != data:
            start = max(start, last[1])  # a not-afk run begins after a gap or an AFK run: never reach before it
        if last is not None and last[1] + last[2] > start:
            if last[3] == data:
                start = last[1] + last[2]
            else:
                self._open["afk"] = [last[0], last[1], max(0.0, start - last[1]), last[3], True]
                self._flush_bucket("afk")
        self._insert("afk", start, ts - start, data)

    def _insert(self, bucket, start, duration, data):
        self._flush_bucket(bucket)
        cur = self.db.execute("INSERT INTO events (bucket, start, duration, data) VALUES (?, ?, ?, ?)",
                              (bucket, start, duration, json.dumps(data, ensure_ascii=False, sort_keys=True)))
        self._open[bucket] = [cur.lastrowid, start, duration, data, False]

    def _prune(self):
        now = self.clock()
        if self._pruned is None or now - self._pruned >= PRUNE_EVERY:
            self._flush_open()
            cutoff = now - RETENTION
            self.db.execute("DELETE FROM events WHERE start + duration < ?", (cutoff,))
            self.db.execute("DELETE FROM context WHERE ts < ?", (cutoff,))
            self.db.execute("DELETE FROM events_raw WHERE ts < ?", (now - RAW_RETENTION,))
            first = datetime.fromtimestamp(now - min(ROLLUP_RETENTION, self.retention() or ROLLUP_RETENTION)).date().isoformat()
            self.db.execute("DELETE FROM rollup WHERE day < ?", (first,))
            self.db.execute("DELETE FROM clips WHERE day < ?", (first,))
            for bucket in [b for b, entry in self._open.items() if entry[1] + entry[2] < cutoff]:
                del self._open[bucket]
            self._pruned = now

    def _range(self, bucket, since, until):
        self._flush_bucket(bucket)
        rows = self.db.execute("SELECT start, duration, data FROM events WHERE bucket = ? AND start < ?"
                               " AND start + duration > ? ORDER BY start", (bucket, until, since)).fetchall()
        return [(max(s, since), min(s + d, until), json.loads(data)) for s, d, data in rows]

    def events(self, bucket, since=None):
        """Oldest first; with since, only those that end at or after it."""
        sql, args = "SELECT start, duration, data FROM events WHERE bucket = ?", (bucket,)
        if since is not None:
            sql, args = sql + " AND start + duration >= ?", (bucket, since)
        with self.lock:
            self._flush_bucket(bucket)
            rows = self.db.execute(sql + " ORDER BY start", args).fetchall()
        return [{"start": s, "duration": d, "data": json.loads(data)} for s, d, data in rows]

    def summary(self, since, until, by):
        with self.lock:
            afk = self._range("afk", since, until)
            spans = self._range(BUCKETS[by], since, until)
            browser = self._range("browser", since, until)
        not_afk = [(a, b) for a, b, data in afk if data["status"] == "not-afk"]
        # As in ActivityWatch: an audible tab keeps the time active even while AFK.
        active = _union(not_afk + [(a, b) for a, b, data in browser if data.get("audible") and data["window_focused"]
                               and data["visible"] and not self.blacklist.hides(data)])
        active_ends = [end for _, end in active]
        totals = {}
        for a, b, data in spans:
            if self._now_hidden(data):
                continue
            if by == "domain" and data.get("url_host") is None and data.get("bundle_id") in CHROMIUM:
                parts = [(max(a, x), min(b, y), d.get("url_host")) for x, y, d in browser if min(b, y) > max(a, x)
                         and d["window_focused"] and d["visible"] and not self.blacklist.hides(d)]
            else:
                key = data.get(KEYS[by]) or (None if by == "domain" else data.get("app"))
                parts = [(a, b, key)]
            for a2, b2, key in parts:
                if key is None or key == HIDDEN["app"] and by == "domain":
                    continue
                for index in range(bisect_right(active_ends, a2), len(active)):
                    x, y = active[index]
                    if x >= b2:
                        break
                    overlap = min(b2, y) - max(a2, x)
                    if overlap > 0:
                        totals[key] = totals.get(key, 0.0) + overlap
        items = sorted(totals.items(), key=lambda kv: -kv[1])[:TOP]
        active_s = sum(b - a for a, b in not_afk)
        afk_s = sum(b - a for a, b, data in afk if data["status"] == "afk")
        return {"since": since, "until": until, "active_s": round(active_s, 1), "afk_s": round(afk_s, 1),
                "unknown_s": round(max(0.0, until - since - active_s - afk_s), 1),
                "items": [{"key": k, "seconds": round(v, 1)} for k, v in items]}

    def afk_runs(self, since, until):
        """[(start, end, "afk" | "not-afk")] of the afk heartbeats, cut to [since, until), oldest first."""
        with self.lock:
            rows = self._range("afk", since, until)
        return [(a, b, data["status"]) for a, b, data in rows]

    def browser_summary(self, since, until):
        summary = self.summary(since, until, "domain")
        with self.lock:
            latest = self._last("browser")
            metrics = self._browser_metrics
            connected = latest is not None and 0 <= until - (latest[1] + latest[2]) <= WEB_PULSE
            focused = bool(connected and latest[3]["window_focused"] and latest[3]["visible"])
            current = None
            if (focused and self.browser_capture_allowed() and metrics is not None and 0 <= until - metrics["ts"] <= 15
                    and all(metrics.get(k) == latest[3].get(k) for k in IDENTITY)
                    and not self.blacklist.hides(metrics)):
                current = {"at": metrics["ts"], "url_host": metrics["url_host"], **metrics["metrics"]}
            rows = self._range("browser", since, until)
            runs = []
            for _, _, data in rows:
                if (not data["window_focused"] or not data["visible"]
                        or not data.get("url_host") or data.get("url_host") == HIDDEN["app"] or self.blacklist.hides(data)):
                    continue
                key = tuple(data.get(k) for k in ("browser_session", "tab_id", "document_id", "url_host"))
                if not runs or runs[-1] != key:
                    runs.append(key)
            return {**summary, "connected": connected, "focused": focused, "current": current,
                    "page_switches": max(0, len(runs) - 1), "samples_received": self._browser_samples}

    def presence(self):
        """("active" | "afk", seconds in it up to the latest beat); None when beats stopped."""
        with self.lock:
            last = self._last("afk")
        if last is None or self.clock() - (last[1] + last[2]) > PULSE:
            return None
        return ("afk" if last[3]["status"] == "afk" else "active"), last[2]

    def focus(self):
        with self.lock:
            last = self._last("focus")
        if last is None:
            return None
        _, start, duration, data = last
        return data if duration >= GAZE_MIN and self.clock() - (start + duration) <= PULSE \
            and not self._now_hidden(data) else None

    def front_window(self, app):
        """None unless app, a display name or bundle id in any case, is the front app of a live beat and not hidden."""
        with self.lock:
            last = self._last("window")
        if last is None or self.clock() - (last[1] + last[2]) > PULSE:
            return None
        data = last[3]
        if self._now_hidden(data):
            return None
        names = {v.casefold() for v in (data.get("app"), data.get("bundle_id")) if isinstance(v, str)}
        window_id = data.get("window_id")
        return window_id if app.casefold() in names and type(window_id) is int else None

    def focus_snapshot(self):
        """observed_at: when a beat last showed the focus itself."""
        with self.lock:
            last = self._last("focus")
            seen = self._gaze_seen
        if last is None:
            return None
        _, start, duration, data = last
        observed_at = start + duration if seen is None else min(start + duration, seen)
        if duration < GAZE_MIN or not 0 <= self.clock() - observed_at <= PULSE \
                or self._now_hidden(data):
            return None
        return {"focus": data, "observed_at": observed_at}

    def dwell(self):
        """(start, seconds, latest data) of the run on one window, titles changing or not; None when beats stopped."""
        with self.lock:
            last = self._last("focus")
            since = self._gaze_since
        if last is None or self.clock() - (last[1] + last[2]) > PULSE or self._now_hidden(last[3]):
            return None
        start = last[1] if since is None or since > last[1] else since
        return start, last[1] + last[2] - start, last[3]

    def delete_since(self, cutoff):
        """An event running across cutoff ends there; the rollup loses whole hours. Returns (events, context) gone."""
        with self.lock:
            self._flush_tally(force=True)
            cut = datetime.fromtimestamp(cutoff)
            self.db.execute("DELETE FROM rollup WHERE day > ? OR day = ? AND hour >= ?",
                            (cut.date().isoformat(), cut.date().isoformat(), cut.hour))
            self.db.execute("DELETE FROM clips WHERE day >= ?", (cut.date().isoformat(),))
            self._her = None
            self._flush_open()
            self.raw_floor = self.clock()
            self.context_generation += 1
            events = self.db.execute("DELETE FROM events WHERE start >= ?", (cutoff,)).rowcount
            self.db.execute("UPDATE events SET duration = ? - start WHERE start + duration > ?", (cutoff, cutoff))
            context = self.db.execute("DELETE FROM context WHERE ts >= ?", (cutoff,)).rowcount
            self.db.execute("DELETE FROM events_raw WHERE ts >= ?", (cutoff,))
            self.db.commit()
            self.db.truncate_wal()
            self._open.clear()
            self._open_flush_ts = float("-inf")
            self._ring = collections.deque(e for e in self._ring if e["ts"] < cutoff)
            self._last_inputs = collections.deque(e for e in self._last_inputs if e[0] < cutoff)
            self._browser_metrics = None
            self._browser_samples = 0
        return events, context

    def delete_hidden(self, hides):
        """Returns (events, context rows) deleted."""
        with self.lock:
            self._flush_open()
            self.context_generation += 1
            if self._browser_metrics is not None and hides(self._browser_metrics):
                self._browser_metrics = None
            rows = self.db.execute("SELECT id, data FROM events WHERE bucket IN ('window', 'focus', 'browser')")
            events = [(rowid,) for rowid, data in rows.fetchall() if hides(json.loads(data))]
            rows = self.db.execute("SELECT id, url_host, title FROM context")
            context = [(rowid,) for rowid, host, title in rows.fetchall() if hides({"url_host": host, "title": title})]
            rows = self.db.execute("SELECT id, app, bundle_id, url_host, window FROM events_raw")
            raw = [(row[0],) for row in rows.fetchall()
                   if hides(_raw_window(dict(zip(("app", "bundle_id", "url_host", "window"), row[1:]))))]
            self.db.executemany("DELETE FROM events WHERE id = ?", events)
            self.db.executemany("DELETE FROM context WHERE id = ?", context)
            self.db.executemany("DELETE FROM events_raw WHERE id = ?", raw)
            self.db.commit()
            self.db.truncate_wal()
            self._open.clear()
            self._open_flush_ts = float("-inf")
        return len(events), len(context)

    def clear_tables(self):
        """{table: rows deleted}; the rollup goes too, uncounted."""
        with self.lock:
            self._flush_open()
            self.raw_floor = self.clock()
            self.context_generation += 1
            deleted = {"events": self.db.execute("DELETE FROM events").rowcount,
                       "context": self.db.execute("DELETE FROM context").rowcount,
                       "events_raw": self.db.execute("DELETE FROM events_raw").rowcount}
            self.db.execute("DELETE FROM rollup")
            self.db.execute("DELETE FROM clips")
            self._tally.clear()
            self._played.clear()
            self._her = None
            self.db.commit()
            self.db.truncate_wal()
            self._open.clear()
            self._open_flush_ts = float("-inf")
            self._has_pending_raw_near = False
            self._ring.clear()
            self._last_inputs.clear()
            self._browser_metrics = None
            self._browser_samples = 0
        return deleted

    def clear_browser_text(self, dry=False):
        """dry: the number of rows it would delete."""
        with self.lock:
            if dry:
                return self.db.execute("SELECT COUNT(*) FROM context").fetchone()[0]
            self.context_generation += 1
            self.db.execute("DELETE FROM context")
            self.db.commit()
            self.db.truncate_wal()

    def clear_typed_text(self, dry=False):
        """The rows stay. dry: the number of values it would drop."""
        with self.lock:
            if dry:
                return self.db.execute("SELECT COUNT(*) FROM events_raw WHERE value IS NOT NULL").fetchone()[0]
            self.typed_generation += 1
            self.db.execute("UPDATE events_raw SET value = NULL")
            self.db.commit()
            self.db.truncate_wal()

    def clear_agent_sessions(self):
        with self.lock:
            self.agent_generation += 1
            self.db.execute(f"DELETE FROM events_raw WHERE kind IN ({', '.join('?' * len(AGENT_KINDS))})", AGENT_KINDS)
            self.db.commit()
            self.db.truncate_wal()


def _union(spans):
    merged = []
    for a, b in sorted(spans):
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [(a, b) for a, b in merged]


def _window(data):
    return tuple(data.get(k) for k in WINDOW_KEYS)


def _same(a, b, fields):
    """Whether a and b agree on each of `fields` that both have non-null."""
    return all(a.get(f) is None or b.get(f) is None or a.get(f) == b.get(f) for f in fields)


def _raw_window(event):
    """Its window title is judged as the title."""
    return {"app": event.get("app"), "bundle_id": event.get("bundle_id"), "url_host": event.get("url_host"),
            "title": event.get("window")}


# UI-only numbers: no page strings or media URLs are accepted
def number(value, maximum, nullable=True):
    return (nullable and value is None) or ((type(value) is int or type(value) is float and math.isfinite(value))
                                            and 0 <= value <= maximum)


def valid_metrics(value):
    if not isinstance(value, dict) or set(value) != {"scroll_percent", "max_scroll_percent", "media", "tab_count", "audible_tab_count"}:
        return False
    if not all(number(value[k], 100) for k in ("scroll_percent", "max_scroll_percent")):
        return False
    if not all(type(value[k]) is int and 0 <= value[k] <= 100000 for k in ("tab_count", "audible_tab_count")):
        return False
    m = value["media"]
    return m is None or (isinstance(m, dict) and set(m) == {"kind", "state", "position_s", "duration_s", "playback_rate", "muted"}
        and m["kind"] in ("video", "audio") and m["state"] in ("playing", "paused", "ended", "buffering")
        and number(m["position_s"], 31536000) and number(m["duration_s"], 31536000)
        and number(m["playback_rate"], 16, nullable=False) and type(m["muted"]) is bool)
