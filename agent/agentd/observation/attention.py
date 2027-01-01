from bisect import bisect_right
import collections
from datetime import datetime
import json
import math
import threading
import time

from character.behavior import category as category_of, overlay
from infra.store import open_derived
from observation.blacklist import HIDDEN, app_ids, judges

SCHEMA_VERSION = 5
CLOCK_TICK = time.get_clock_info("time").resolution  # seconds; on Windows an app's own clock can be this far ahead of time.time()
PULSE = 5.0  # C6: beats further apart leave an unknown gap
GAZE_MIN = 5.0  # seconds
GAZE_INPUT = 5.0  # seconds since a scroll or click that makes the window under the mouse the gaze
WINDOW_KEYS = ("bundle_id", "pid", "window_id", "app", "own")
RETENTION = 7 * 86400
ROLLUP_RETENTION = 30 * 86400
HER_GAP = 120.0  # seconds between two samples of her stance past which the time between them is unknown
PRUNE_EVERY = 3600
FLUSH_EVERY = 15.0  # seconds between batch flushes of open-span duration extensions to SQLite
TOP = 20
# Spans of a bucket never overlap: of those that start before :since only the last can reach it.
REACHES = "AND start >= COALESCE((SELECT MAX(start) FROM events WHERE bucket = :bucket AND start < :since), :since)"


class AttentionStore:
    def __init__(self, path, blacklist, clock=time.time):
        self.blacklist, self.clock = blacklist, clock
        self.retention = lambda: None  # seconds the rollup is kept (history_retention); None keeps ROLLUP_RETENTION
        self.lock = threading.Lock()
        self.db = open_derived(path, SCHEMA_VERSION)
        self.db.execute("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, bucket TEXT NOT NULL,"
                        " start REAL NOT NULL, duration REAL NOT NULL, data TEXT NOT NULL)")
        self.db.execute("CREATE INDEX IF NOT EXISTS events_bucket_start ON events (bucket, start)")
        if self.db.execute("SELECT 1 FROM sqlite_master WHERE name = 'events_raw'").fetchone():
            self.db.execute("DROP TABLE events_raw")  # an earlier version kept typed text here
            self.db.truncate_wal()
        # the statistics' rollup by local day and hour: seconds of "active", "app:<category>" and "her:<stance>"
        self.db.execute("CREATE TABLE IF NOT EXISTS rollup (day TEXT NOT NULL, hour INTEGER NOT NULL, key TEXT NOT NULL,"
                        " seconds REAL NOT NULL, PRIMARY KEY (day, hour, key)) WITHOUT ROWID")
        self.db.execute("CREATE TABLE IF NOT EXISTS clips (day TEXT NOT NULL, clip TEXT NOT NULL, plays INTEGER NOT NULL,"
                        " seconds REAL NOT NULL, PRIMARY KEY (day, clip)) WITHOUT ROWID")
        self._tally = collections.Counter()  # (day, hour, key) -> seconds not yet in rollup
        self._played = {}  # (day, clip) -> [plays, seconds] not yet in clips
        self._tallied_at = float("-inf")
        self._her = None
        self._pruned = None
        self._secure = False
        self._secure_spans = []  # each time of secure input, oldest first, with all that may belong to it
        self._input_at = None
        self._declared = None  # (bundle id, category) the latest beat gave its front app
        self.revision = 0  # +1 at each change of what the reads below give
        self.raw_floor = float("-inf")  # clock time of the last delete; nothing from before it is stored
        self._beat_ts = float("-inf")
        self._beat_kind, self._beat_absent = None, True
        self._closed = False
        self._open = {}
        self._gaze_since = None
        self._gaze_seen = None
        self._open_flush_ts = float("-inf")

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

    def secure_input(self):
        return self._secure

    def secure_since(self):
        return self._secure_spans[-1][0]

    def secure_at(self, ts):
        return next((ts <= until for since, until in reversed(self._secure_spans) if since <= ts), False)

    def app_category(self, window):
        """None unless window is the latest beat's front app."""
        declared, bundle = self._declared, window.get("bundle_id")
        return declared[1] if bundle and declared is not None and declared[0] == bundle else None

    def ingest(self, beat, absent):
        """absent: whether the user is away, as user_now judges it."""
        ts, idle = float(beat["ts"]), beat["idle_s"]
        if idle is None:
            idle = None if self._input_at is None else ts - self._input_at
        front = self.blacklist.scrub(beat["front"])
        if front == HIDDEN and beat["front"].get("own") is True:
            front["own"] = True
        category = front.pop("category", None)  # kept only in memory
        kind = None if front.get("app") == HIDDEN["app"] else category_of({**front, "category": category})
        secure = bool(beat.get("secure_input"))
        if secure:
            front.pop("title", None)
            front.pop("url_host", None)
        mouse = self.blacklist.scrub(beat.get("mouse"))
        if mouse is not None:
            mouse.pop("category", None)
        counts = beat.get("input") or {}
        pointed = min(counts.get("scroll_idle_s", math.inf), counts.get("click_idle_s", math.inf))
        gaze_moved = mouse is not None and pointed < GAZE_INPUT and pointed < counts.get("key_idle_s", math.inf) \
            and front.get("app") != HIDDEN["app"] and mouse.get("window_id") != front.get("window_id")
        idles = [v for k, v in counts.items()
                 if k in ("key_idle_s", "click_idle_s", "scroll_idle_s")]
        last_input = ts - min(idles) if idles else None if idle is None else ts - idle
        with self.lock:
            if ts <= self.raw_floor or ts < self._beat_ts:
                return False
            if not self._beat_absent and 0 < ts - self._beat_ts <= PULSE:
                # The seconds since the last beat are its app's and active only up to PULSE after the latest input.
                until = ts if last_input is None else min(ts, last_input + PULSE)
                self._spread(self._beat_ts, until,
                             ("active",) if self._beat_kind is None else ("active", f"app:{self._beat_kind}"))
            if secure and not self._secure:  # it began at some time after the last beat
                self._secure_spans.append((max(self._beat_ts, ts - PULSE), math.inf))
            elif self._secure and not secure:
                self._secure_spans[-1] = self._secure_spans[-1][0], ts + CLOCK_TICK
            self.revision += 1
            self._beat_ts, self._beat_kind, self._beat_absent = ts, kind, absent
            if idle is not None:
                self._input_at = ts - idle
            self._secure = secure
            self._declared = front.get("bundle_id"), category
            self._prune()
            self._heartbeat("window", ts, front if kind is None else {**front, "app_category": kind})
            self._afk(ts, 0.0 if idle is None else idle, absent)
            if not absent:
                last = self._last("focus")
                contiguous = last is not None and ts <= last[1] + last[2] + PULSE
                gaze = mouse if gaze_moved else front
                if overlay(front) and contiguous:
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
        with self.lock:
            self._prune()
            last, self._her = self._her, (ts, stance)
            if last is not None and 0 < ts - last[0] <= HER_GAP:
                self._spread(last[0], ts, (f"her:{last[1]}",))
            self._flush_tally()

    def clip(self, ts, clip, seconds):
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

    def _now_hidden(self, data):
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

    def _heartbeat(self, bucket, ts, data):
        last = self._last(bucket)
        if last is not None:
            rowid, start, duration, previous = last
            if ts < start + duration:
                return
            if ts <= start + duration + PULSE:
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
        start = ts - idle if last is not None and ts - (last[1] + last[2]) <= PULSE else ts
        if last is not None and last[3] != data:
            start = max(start, last[1])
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

    def expire(self, now):
        with self.lock:
            self._flush_open(commit=True)  # a failure below must not take it back
            with self.db:
                self._prune()

    def _prune(self):
        now = self.clock()
        if self._pruned is None or now - self._pruned >= PRUNE_EVERY:
            self._flush_open()
            cutoff = now - RETENTION
            self.db.execute("DELETE FROM events WHERE start + duration < ?", (cutoff,))
            first = datetime.fromtimestamp(now - min(ROLLUP_RETENTION, self.retention() or ROLLUP_RETENTION)).date().isoformat()
            self.db.execute("DELETE FROM rollup WHERE day < ?", (first,))
            self.db.execute("DELETE FROM clips WHERE day < ?", (first,))
            for bucket in [b for b, entry in self._open.items() if entry[1] + entry[2] < cutoff]:
                del self._open[bucket]
            self._pruned = now

    def _range(self, bucket, since, until):
        self._flush_open(commit=True)
        rows = self.db.execute("SELECT start, duration, data FROM events WHERE bucket = :bucket AND start < :until"
                               f" AND start + duration > :since {REACHES} ORDER BY start",
                               {"bucket": bucket, "since": since, "until": until}).fetchall()
        return [(max(s, since), min(s + d, until), json.loads(data)) for s, d, data in rows]

    def events(self, bucket, since=None):
        sql, args = "SELECT start, duration, data FROM events WHERE bucket = :bucket", {"bucket": bucket, "since": since}
        if since is not None:
            sql += f" AND start + duration >= :since {REACHES}"
        with self.lock:
            self._flush_open(commit=True)
            rows = self.db.execute(sql + " ORDER BY start", args).fetchall()
        return [{"start": s, "duration": d, "data": json.loads(data)} for s, d, data in rows]

    def summary_with_break(self, since, until):
        with self.lock:
            afk = self._range("afk", since, until)
            spans = self._range("window", since, until)
        hides, _ = judges(self.blacklist)
        active = _union([(a, b) for a, b, data in afk if data["status"] == "not-afk"])
        active_ends = [end for _, end in active]
        totals = {}
        for a, b, data in spans:
            if data.get("app") != HIDDEN["app"] and hides(data):
                continue
            key = data.get("app")
            if key is None:
                continue
            for index in range(bisect_right(active_ends, a), len(active)):
                x, y = active[index]
                if x >= b:
                    break
                overlap = min(b, y) - max(a, x)
                if overlap > 0:
                    totals[key] = totals.get(key, 0.0) + overlap
        items = sorted(totals.items(), key=lambda kv: -kv[1])[:TOP]
        active_s = sum(b - a for a, b in active)
        afk_s = sum(b - a for a, b, data in afk if data["status"] == "afk")
        summary = {"since": since, "until": until, "active_s": round(active_s, 1), "afk_s": round(afk_s, 1),
                   "unknown_s": round(max(0.0, until - since - active_s - afk_s), 1),
                   "items": [{"key": k, "seconds": round(v, 1)} for k, v in items]}
        last_break = next(((a, b) for a, b, data in reversed(afk) if data["status"] == "afk"), None)
        return summary, active[0][0] if active else None, last_break

    def afk_runs(self, since, until):
        with self.lock:
            rows = self._range("afk", since, until)
        return [(a, b, data["status"]) for a, b, data in rows]

    def focus(self):
        run = self.dwell()
        return run[2] if run is not None and run[1] >= GAZE_MIN else None

    def _live_front(self):
        """{} when beats stopped or the front window is hidden."""
        with self.lock:
            last = self._last("window")
        if last is None or self.clock() - (last[1] + last[2]) > PULSE or self._now_hidden(last[3]):
            return {}
        return last[3]

    def front_window_id(self):
        return self._live_front().get("window_id")

    def front_window(self, app):
        """None unless app, a display name or bundle id in any case, is the front app of a live beat and not hidden."""
        data = self._live_front()
        names = {v.casefold() for v in (data.get("app"), *app_ids(data)) if isinstance(v, str)}
        return data.get("window_id") if app.casefold() in names else None

    def _gaze(self):
        with self.lock:
            last = self._last("focus")
            since, seen = self._gaze_since, self._gaze_seen
        if last is None:
            return None
        _, start, duration, data = last
        end = start + duration
        start = start if since is None else min(start, since)
        observed_at = end if seen is None else min(end, seen)
        return start, end, data, observed_at

    def focus_snapshot(self):
        gaze = self._gaze()
        if gaze is None:
            return None
        start, end, data, observed_at = gaze
        if end - start < GAZE_MIN or not 0 <= self.clock() - observed_at <= PULSE \
                or self._now_hidden(data):
            return None
        return {"focus": data, "observed_at": observed_at}

    def dwell(self):
        """(start, seconds, latest data) of the run on one window, titles changing or not; None when beats stopped."""
        gaze = self._gaze()
        if gaze is None or self.clock() - gaze[1] > PULSE or self._now_hidden(gaze[2]):
            return None
        start, end, data, _ = gaze
        return start, end - start, data

    def before_own(self, since):
        """The window that was in front before the app's own page, with `since` its start; None when it may not be told of or was
        last in front before since."""
        with self.lock:
            rows = self.db.execute("SELECT start, data FROM events WHERE bucket = 'window' AND start + duration >= ?"
                                   " ORDER BY start DESC, id DESC", (since,)).fetchall()
        start, data = next(((start, data) for start, raw in rows if (data := json.loads(raw)).get("own") is not True), (None, HIDDEN))
        if data.get("app") == HIDDEN["app"] or self.blacklist.hides(data):
            return None
        return {**data, "since": start}

    def clear(self, since=None):
        """The number of events that went. The statistics lose whole hours, and the clips whole days."""
        with self.lock:
            self._flush_tally(force=True)
            self._flush_open(commit=True)
            with self.db:
                if since is None:
                    events = self.db.execute("DELETE FROM events").rowcount
                    self.db.execute("DELETE FROM rollup")
                    self.db.execute("DELETE FROM clips")
                else:
                    cut = datetime.fromtimestamp(since)
                    self.db.execute("DELETE FROM rollup WHERE day > ? OR day = ? AND hour >= ?",
                                    (cut.date().isoformat(), cut.date().isoformat(), cut.hour))
                    self.db.execute("DELETE FROM clips WHERE day >= ?", (cut.date().isoformat(),))
                    events = self.db.execute("DELETE FROM events WHERE start >= ?", (since,)).rowcount
                    self.db.execute("UPDATE events SET duration = ? - start WHERE start + duration > ?", (since, since))
            self.raw_floor = self.clock()
            self._her = None
            if since is None:
                self._declared = None
            self._deleted()
        return events

    def delete_hidden(self, hides):
        with self.lock:
            self._flush_open(commit=True)
            rows = self.db.execute("SELECT id, data FROM events WHERE bucket IN ('window', 'focus')")
            events = [(rowid,) for rowid, data in rows.fetchall() if hides(json.loads(data))]
            with self.db:
                self.db.executemany("DELETE FROM events WHERE id = ?", events)
            self._deleted()
        return len(events)

    def _deleted(self):
        """Under the lock, once the deletion is stored."""
        self.revision += 1
        self._open.clear()
        self._open_flush_ts = float("-inf")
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
