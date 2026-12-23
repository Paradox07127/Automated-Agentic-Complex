"""T1 trace events in the shared store: agentd's own, those posted by Companion and Avatar."""
from contextlib import contextmanager
import contextvars
from datetime import datetime, timedelta
from functools import partial
import gzip
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import threading
import time
import uuid
import weakref
import zlib

from infra.localtime import local, wall
from infra.store import path_of
from traces.trace_format import ENDS, HEAD_MAX, KINDS, TEXT_MAX, VERSION, validate_event

LOG = logging.getLogger(__name__)
# The trace_id of the turn the current thread works for; agentd's stderr lines end with it (see daemon.main).
TURN_TRACE = contextvars.ContextVar("turn_trace", default=None)
BATCH_MAX = 200
PAGE_MAX = 200
REMOTE_PRODUCERS = ("companion", "avatar")
# What they may post (POST /trace/events); every other kind is agentd's own.
REMOTE_KINDS = frozenset({"playback.started", "playback.ended", "playback.interrupted", "playback.buffering",
                          "playback.resumed", "playback.degraded", "motion.started", "motion.ended", "ui.submitted",
                          "ui.ack", "ui.first_text", "trace.dropped"})
# the motion lane's inputs
REPLAY_INPUTS = frozenset({"spatial.began", "situation.observed", "motion.chooser", "motion.intent", "motion.input",
                           "motion.prefs", "motion.return", "motion.panel", "user.typing",
                           "behavior.switches", "behavior.capabilities", "behavior.cancel_all", "interaction.preset",
                           "body.state"})
LOCAL_PRODUCERS = ("agentd", "tts")  # tts: the speech relay's lines, written by agentd
PURGE_EVERY = 3600
HOLD_ROWS = 50  # new events that wait in memory to share one commit; the tick loop stores fewer
HOT = 30 * 86400  # seconds an event stays in trace_events before it moves to the cold archive, while history is kept
DIAG_KINDS = ("body.state", "motion.chosen", "motion.input", "motion.intent", "motion.state")
DIAG_HOT = 7 * 86400
FORGET_CHUNK = 500  # turn_ids per query, under SQLite's bound-parameter limit
ARCHIVE_CHUNK = 500  # ids per query of an archive pass, each its own short hold of the store's lock
# Events of a day stored per lane (motion.* and the rest) before only the kept ones are.
DAILY_CAP = 50000
DROPPED_EVERY = 1000  # dropped events per trace.dropped
# Stored even past the daily cap, besides ENDS and any status other than ok.
KEPT_KINDS = {"input.received", "gate.decided", "judge.decided", "behavior.ticked", "behavior.receipt", "egress.checked", "trace.dropped",
              "proactive.feedback", "signal.changed", "stage.changed", "director.level", "behavior.dispatched",
              "pause.changed", "meeting.changed", "glance", *REPLAY_INPUTS}
KEPT_PREFIXES = ("dispatch.", "approval.", "cancel.")
# The kinds stored past the cap; by kind only, so the count reads the (day, kind) index alone.
_UNCAPPED_KINDS = sorted({*KEPT_KINDS, *ENDS})
_UNCAPPED = " OR ".join([f"kind IN ({', '.join('?' * len(_UNCAPPED_KINDS))})",
                         *["(kind >= ? AND kind < ?)"] * len(KEPT_PREFIXES)])
_UNCAPPED_ARGS = (*_UNCAPPED_KINDS, *(bound for prefix in KEPT_PREFIXES for bound in (prefix, prefix[:-1] + "/")))
DECISION_KINDS = ("gate.decided", "judge.decided", "behavior.ticked", "proactive.feedback")
DECISION_PREFIXES = ("dispatch", "approval")
COLUMNS = ("event_id", "trace_id", "turn_id", "producer", "producer_epoch", "seq", "kind", "status", "t_wall",
           "t_recv_wall", "day", "stored_at", "event", "text")
# Held while archive files are read or rewritten; taken before the store's lock, never while holding it.
_archive_lock = threading.Lock()
_stores = weakref.WeakValueDictionary()  # id of a connection -> its TraceStore


def new_trace_id():
    return str(uuid.uuid4())


def new_span_id():
    return secrets.token_hex(8)


def _parse(wall):
    parsed = datetime.fromisoformat(wall)
    if parsed.utcoffset() is None:
        raise ValueError('trace_time_zone_required')
    return parsed


def _kept(event):
    kind = event["kind"]
    return kind in KEPT_KINDS or kind.startswith(KEPT_PREFIXES) or kind in ENDS or event["status"] != "ok"


def _heads(value, leaf):
    if isinstance(value, dict):
        if set(value) == {"len", "head"}:
            return leaf(value["len"])
        return {k: _heads(v, leaf) for k, v in value.items()}
    if isinstance(value, list):
        return [_heads(v, leaf) for v in value]
    return value


def _event(raw, text, with_text):
    event = json.loads(raw)
    if not with_text:
        event["attrs"] = _heads(event["attrs"], lambda length: {"len": length})
    elif text is not None:
        event["text"] = json.loads(text)
    return event


def _forgotten(raw):
    event = json.loads(raw)
    event["attrs"] = _heads(event["attrs"], lambda length: {"len": length, "head": ""})
    return json.dumps(event, ensure_ascii=False)


def forget_text(db, turn_ids):
    """Strips trace text in the caller's transaction, keeping the events. The caller runs forget_archived after it
    releases the store's lock."""
    if (store := _stores.get(id(db))) is not None:
        store._insert_held()  # else these turns' words would be stored after this
    turn_ids, changed = list(turn_ids), 0
    for start in range(0, len(turn_ids), FORGET_CHUNK):
        chunk = turn_ids[start:start + FORGET_CHUNK]
        where = f"turn_id IN ({', '.join('?' * len(chunk))})"
        rows = db.execute(f"SELECT id, event FROM trace_events WHERE {where}", chunk).fetchall()
        for row_id, raw in rows:
            db.execute("UPDATE trace_events SET event = ?, text = NULL WHERE id = ?", (_forgotten(raw), row_id))
        changed += len(rows)
    return changed


def forget_archived(db, turn_ids):
    turn_ids = set(turn_ids)
    with _archive_lock:
        folder = archive_dir(db)
        for file in sorted(folder.glob("*.jsonl.gz")) if folder else ():
            try:
                rows, unread = read_archive(file)
                hit = [row for row in rows if row["turn_id"] in turn_ids]
                for row in hit:
                    row["event"], row["text"] = _forgotten(row["event"]), None
                if hit or unread:
                    # Unreadable bytes are left out: they cannot be shown to hold none of these turns' words.
                    _rewrite(file, rows)
            except OSError as e:
                # A file that cannot be read or rewritten goes whole. A removal that fails too reaches the caller, so a
                # conversation deletion stays pending and is retried.
                LOG.warning("trace archive %s unreadable or not rewritable, removed: %s", file.name, e)
                file.unlink(missing_ok=True)
                file.with_name(file.name + ".tmp").unlink(missing_ok=True)


def _write_rows(stream, rows):
    with gzip.open(stream, "wt", encoding="utf-8") as text:
        text.writelines(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)


def _rewrite(file, rows):
    temp = file.with_name(file.name + ".tmp")
    _write_rows(temp, rows)
    os.replace(temp, file)


def read_archive(file):
    """(the rows of one <day>.jsonl.gz, each event once, oldest stored first; the bytes that could not be read). Each
    archive pass appends a gzip member; one cut short by a kill is skipped, and the members after it are read."""
    data, pos, rows, unread = file.read_bytes(), 0, {}, []
    while pos < len(data):
        stream = zlib.decompressobj(wbits=31)
        try:
            text = stream.decompress(memoryview(data)[pos:]).decode("utf-8")
            if not stream.eof:
                raise EOFError("archive member cut short")
            member = [json.loads(line) for line in text.split("\n") if line]
        except (EOFError, ValueError, zlib.error) as e:
            end = data.find(b"\x1f\x8b\x08", pos + 1)  # where the next member may begin
            end = len(data) if end < 0 else end
            LOG.warning("trace archive %s: bytes %s-%s unreadable, skipped: %s", file.name, pos, end, e)
            unread.append(data[pos:end])
            pos = end
            continue
        pos = len(data) - len(stream.unused_data)
        for row in member:
            rows.setdefault(row["event_id"], row)  # a pass retried before its deletes appends its rows again
    return sorted(rows.values(), key=lambda row: row["stored_at"]), unread


def archive_dir(db):
    """The cold archive beside the store, one <day>.jsonl.gz per day; None for a store in memory."""
    path = path_of(db)
    return Path(path).parent / "trace-archive" if path else None


def _trim_archive(db, oldest):
    """The caller holds _archive_lock."""
    folder = archive_dir(db)
    if not (folder and folder.exists()):
        return
    first = local(oldest).date().isoformat()
    for file in sorted(folder.iterdir()):
        if file.name[:10] < first:
            file.unlink()
        elif file.name == f"{first}.jsonl.gz":
            rows, unread = read_archive(file)
            kept = [row for row in rows if row["stored_at"] >= oldest]
            if not kept:
                file.unlink()
            elif len(kept) < len(rows) or unread:
                _rewrite(file, kept)


class TraceStore:
    def __init__(self, db, producer_epoch, lock=None, clock=time.time, mono=time.monotonic, retention=lambda: None):
        """retention() -> seconds an event is kept, None to keep every event."""
        self.db, self.producer_epoch, self.clock, self.mono = db, producer_epoch, clock, mono
        self.retention = retention
        self.lock = threading.Lock() if lock is None else lock
        self.seq = dict.fromkeys(LOCAL_PRODUCERS, 0)
        self.dropped, self.dropped_since, self.dropped_day = 0, None, None
        self.purged_at = None
        self.archive_due = None  # the archive work the last purge check found due
        self.hold_rows, self.held = HOLD_ROWS, {}  # held: event_id -> its row not stored yet, oldest first
        self.paused = False  # while a reset runs no event is stored
        self.cleared = 0  # how many times every event was deleted
        self.capped = {}  # (day, motion) -> events of the day that count against DAILY_CAP; seeded from the store
        _stores[id(db)] = self

    def _insert_held(self):
        """The caller holds the store's lock and commits."""
        rows, self.held = self.held, {}
        self.db.executemany(f"INSERT INTO trace_events ({', '.join(COLUMNS)}) VALUES ({', '.join('?' * len(COLUMNS))})",
                            rows.values())

    def flush(self):
        with self.lock:
            if self.held:
                self._insert_held()
                self.db.commit()

    def store_at_once(self):
        """From here on no event waits in memory."""
        self.hold_rows = 1
        self.flush()

    @contextmanager
    def _writing(self):
        """A write under the store's lock; the archive work it found due runs after the lock is released."""
        with self.lock:
            yield
            full = len(self.held) >= self.hold_rows
            due, self.archive_due = self.archive_due, None
        if full:
            self.flush()
        if due is None:
            return
        try:
            with _archive_lock:
                due()
        except (OSError, EOFError, ValueError, zlib.error, sqlite3.Error) as e:
            # the rows stay in trace_events; purged_at is left as set, so the pass runs again PURGE_EVERY later
            LOG.warning("trace archive pass failed, retried within %ss: %s", PURGE_EVERY, e)

    def emit(self, kind, trace_id, **fields):
        with self._writing():
            return self._emit(kind, trace_id, **fields)

    def _emit(self, kind, trace_id, *, turn_id=None, turn_generation=None, span_id=None, parent_span_id=None,
              causation_id=None, status="ok", attrs=None, texts=None, duration_ms=None, producer="agentd"):
        now = self.clock()
        self._roll_day(now)
        attrs, text = dict(attrs or {}), {}
        for key, full in (texts or {}).items():
            attrs[key] = {"len": len(full), "head": full[:HEAD_MAX]}
            text[key] = full[:TEXT_MAX]
        event = {"v": VERSION, "event_id": str(uuid.uuid4()), "trace_id": trace_id, "turn_id": turn_id,
                 "turn_generation": turn_generation, "span_id": span_id or new_span_id(),
                 "parent_span_id": parent_span_id, "causation_id": causation_id, "producer": producer,
                 "producer_epoch": self.producer_epoch, "seq": self.seq[producer] + 1, "kind": kind, "t_wall": wall(now),
                 "t_mono_ms": int(self.mono() * 1000), "status": status, "attrs": attrs}
        if duration_ms is not None:
            event["duration_ms"] = duration_ms
        if text:
            event["text"] = text
        self.seq[producer] += 1
        return event["event_id"] if self._write(event, now) else None

    def ingest(self, events):
        """POST /trace/events: store what Companion and Avatar sent; events dropped by the daily cap count as accepted."""
        accepted, rejected = 0, []
        with self._writing():
            for index, event in enumerate(events):
                if isinstance(event, dict) and isinstance(event.get("text"), dict):
                    event = {**event, "text": {k: v[:TEXT_MAX] if isinstance(v, str) else v
                                               for k, v in event["text"].items()}}
                errors = validate_event(event)
                if errors:
                    error = errors[0]
                elif event["producer"] not in REMOTE_PRODUCERS:
                    error = "producer_not_allowed"
                elif event["kind"] not in REMOTE_KINDS:
                    error = "kind_not_allowed"
                elif event["event_id"] in self.held or self.db.execute(
                        "SELECT 1 FROM trace_events WHERE event_id = ?", (event["event_id"],)).fetchone():
                    error = "duplicate_event_id"
                else:
                    now = self.clock()
                    self._roll_day(now)
                    self._write({**event, "t_recv_wall": wall(now)}, now)
                    accepted += 1
                    continue
                rejected.append({"index": index, "error": error})
        return {"accepted": accepted, "rejected": rejected}

    def _roll_day(self, now):
        # Before the new event takes its seq, so the report of the previous day comes first.
        if self.dropped and local(now).date().isoformat() != self.dropped_day:
            self._report_dropped()

    def _write(self, event, now):
        if self.paused:
            return False
        day = local(now).date().isoformat()
        if self.purged_at is None or now - self.purged_at >= PURGE_EVERY:
            keep = self.retention()
            if keep is not None:
                self.db.execute("DELETE FROM trace_events WHERE stored_at < ?", (now - keep,))
                self.db.commit()
                self.capped.clear()
                self.archive_due = partial(_trim_archive, self.db, now - keep)
            else:
                self.archive_due = partial(self._archive, now)
            self.purged_at = now
        capped = not _kept(event)
        if capped:
            # motion.* comes about once a second all day; its own cap keeps it from crowding out every other kind.
            key = (day, event["kind"].startswith("motion."))
            if key not in self.capped:
                if any(other != day for other, _ in self.capped):
                    self.capped.clear()
                self.capped[key] = self.db.execute(
                    "SELECT COUNT(*) FROM trace_events WHERE day = ? AND (kind >= 'motion.' AND kind < 'motion/') = ?"
                    f" AND NOT ({_UNCAPPED})", (day, key[1], *_UNCAPPED_ARGS)).fetchone()[0]
            if self.capped[key] >= DAILY_CAP:
                if not self.dropped:
                    self.dropped_since, self.dropped_day = wall(now), day
                self.dropped += 1
                if self.dropped >= DROPPED_EVERY:
                    self._report_dropped()
                return False
        event = dict(event)
        text = event.pop("text", None)
        row = (event["event_id"], event["trace_id"], event["turn_id"], event["producer"], event["producer_epoch"],
               event["seq"], event["kind"], event["status"], event["t_wall"], event.get("t_recv_wall"), day, now,
               json.dumps(event, ensure_ascii=False), None if text is None else json.dumps(text, ensure_ascii=False))
        self.held[event["event_id"]] = row
        if capped:
            self.capped[key] += 1
        return True

    def _archive(self, now):
        """Moves the rows stored HOT before now, and those of DIAG_KINDS stored DIAG_HOT before, to the cold archive.
        The caller holds _archive_lock; each query holds self.lock for one id range of ARCHIVE_CHUNK rows."""
        folder = archive_dir(self.db)
        if folder is None:
            return
        picks = (("trace_events_stored", "stored_at < ?", (now - HOT,)),
                 ("trace_events_kind",
                  f"kind IN ({', '.join('?' * len(DIAG_KINDS))}) AND stored_at >= ? AND stored_at < ?",
                  (*DIAG_KINDS, now - HOT, now - DIAG_HOT)))
        chunks = []
        for index, where, args in picks:
            with self.lock:
                first, last = self.db.execute(f"SELECT MIN(id), MAX(id) FROM trace_events INDEXED BY {index}"
                                              f" WHERE {where}", args).fetchone()
            if first is not None:
                chunks += [(start, min(start + ARCHIVE_CHUNK - 1, last), where, args)
                           for start in range(first, last + 1, ARCHIVE_CHUNK)]
        for low, high, where, args in chunks:
            with self.lock:
                rows = self.db.execute(f"SELECT {', '.join(COLUMNS)} FROM trace_events"
                                       f" WHERE id BETWEEN ? AND ? AND {where} ORDER BY id",
                                       (low, high, *args)).fetchall()
            days = {}
            for row in rows:
                row = dict(zip(COLUMNS, row))
                days.setdefault(row["day"], []).append(row)
            if days:
                folder.mkdir(exist_ok=True)
            for day, kept in days.items():
                # One gzip member appended, the file unread: read_archive dedupes, orders and skips a member cut short.
                with open(folder / f"{day}.jsonl.gz", "ab") as raw:
                    _write_rows(raw, kept)
                    raw.flush()
                    os.fsync(raw.fileno())
                # The rows leave once their file holds them, so a later day that fails appends none of them twice.
                with self.lock:
                    self.db.execute(f"DELETE FROM trace_events WHERE id BETWEEN ? AND ? AND {where} AND day = ?",
                                    (low, high, *args, day))
                    self.db.commit()
                    self.capped.clear()

    def _report_dropped(self):
        count, since = self.dropped, self.dropped_since
        self.dropped = 0
        self._emit("trace.dropped", new_trace_id(), attrs={"count": count, "since": since})

    def clear(self):
        with _archive_lock, self.lock:
            deleted, self.held = len(self.held) + self.db.execute("DELETE FROM trace_events").rowcount, {}
            self.db.commit()
            self.capped.clear()
            folder = archive_dir(self.db)
            if folder and folder.exists():
                shutil.rmtree(folder)
            self.cleared += 1
        return deleted

    def forget(self, turn_ids):
        turn_ids = list(turn_ids)
        with self.lock, self.db:
            changed = forget_text(self.db, turn_ids)
        forget_archived(self.db, turn_ids)
        return changed

    def turn(self, trace_id, with_text=False):
        """Every event of one trace, ordered by wall time moved onto agentd's clock per producer epoch."""
        self.flush()
        with self.lock:
            rows = self.db.execute("SELECT event, text FROM trace_events WHERE trace_id = ? ORDER BY id",
                                   (trace_id,)).fetchall()
        events = [_event(*row, with_text) for row in rows]
        lags = {}
        for e in events:
            lag = lags.setdefault((e["producer"], e["producer_epoch"]), [])
            if "t_recv_wall" in e:
                lag.append(_parse(e["t_recv_wall"]) - _parse(e["t_wall"]))
        skew = {group: min(lag) if lag else timedelta(0) for group, lag in lags.items()}
        events.sort(key=lambda e: (_parse(e["t_wall"]) + skew[(e["producer"], e["producer_epoch"])],
                                   e["producer"], e["producer_epoch"], e["seq"]))
        return {"trace_id": trace_id, "events": events,
                "skew_ms": {f"{p}/{epoch}": round(s / timedelta(milliseconds=1)) for (p, epoch), s in skew.items()}}

    def turns(self, since=None, limit=50, source=None, result=None, *, turn_id=None, trace_id=None):
        """One row per trace with an input.received, newest first."""
        # Selects the page in SQL: decoding every input under the writer's lock made diagnostics stall interactions.
        where, args = [], []
        for name, value in (('turn_id', turn_id), ('trace_id', trace_id)):
            if value is not None:
                where.append(f'i.{name}=?')
                args.append(value)
        if since is not None:
            where.append('julianday(t_wall)>=julianday(?)')
            args.append(_parse(since).isoformat())
        if source is not None:
            where.append("json_extract(event,'$.attrs.source')=?")
            args.append(source)
        sql = ("SELECT event FROM trace_events AS i WHERE kind='input.received' AND NOT EXISTS "
               "(SELECT 1 FROM trace_events AS older WHERE older.trace_id=i.trace_id "
               "AND older.kind='input.received' AND older.id<i.id)")
        if where: sql += ' AND ' + ' AND '.join(where)
        sql += ' ORDER BY julianday(t_wall) DESC,id ASC'
        if result is None:
            sql += ' LIMIT ?'; args.append(limit)
        self.flush()
        with self.lock:
            selected = []
            cursor = self.db.execute(sql, args)
            while len(selected) < limit and (batch := [json.loads(raw) for (raw,) in cursor.fetchmany(limit)]):
                found = {}
                ids = [event["trace_id"] for event in batch]
                for trace, raw in self.db.execute("SELECT trace_id, event FROM trace_events"
                                                  f" WHERE trace_id IN ({', '.join('?' * len(ids))}) ORDER BY id", ids):
                    found.setdefault(trace, []).append(raw)
                for event in batch:
                    raws = found.get(event["trace_id"], [])
                    decoded = [json.loads(raw) for raw in raws] if result is not None else None
                    if result is not None and self._result(decoded) != result:
                        continue
                    selected.append((event, raws, decoded))
                    if len(selected) == limit:
                        break
        rows = []
        for event, raws, decoded in selected:
            events = decoded if decoded is not None else [json.loads(raw) for raw in raws]
            walls = [_parse(e['t_wall']) for e in events]
            text = event["attrs"]["text"]
            finished = next((e for e in reversed(events) if e["kind"] == "model.finished"), None)
            model = finished["attrs"] if finished else {}
            terminal = next((e["attrs"] for e in reversed(events) if e["kind"] == "turn.settled"), {})
            rows.append({"trace_id": event["trace_id"], "turn_id": event["turn_id"],
                         "source": event["attrs"]["source"], "head": None if text is None else text["head"],
                         "len": None if text is None else text["len"],
                         "producers": sorted({e['producer'] for e in events}),
                         "started_at": event["t_wall"], "result": self._result(events),
                         "provider": model.get("provider"), "account_label": model.get("account_label"),
                         "model": model.get("model"),
                         "error_code": terminal.get("error_code") or (
                             model.get("stop_reason") if finished and finished["status"] == "failed" else None),
                         "turn_state": terminal.get("state"), "turn_outcome": terminal.get("outcome"),
                         "duration_ms": round((max(walls) - min(walls)) / timedelta(milliseconds=1))})
        return rows

    @staticmethod
    def _result(events):
        if any(e["status"] == "blocked" and e["kind"].startswith(("gate.", "egress.")) for e in events):
            return "blocked"
        if any(e["kind"].startswith("cancel.") or
               (e["kind"] == "playback.interrupted" and e["attrs"].get("reason") != "connection_lost") or
               (e["status"] == "cancelled" and not (e["kind"] == "playback.interrupted" and
                                                     e["attrs"].get("reason") == "connection_lost"))
               for e in events):
            return "interrupted"
        if any(e["status"] == "failed" or e["kind"] == "turn.settled" and e["attrs"].get("outcome") == "failed"
               for e in events):
            return "failed"
        # line.parsed comes after the final voice() call, so it closes the set of speech requests.
        if (any(e["kind"] == "model.finished" and e["status"] == "ok" for e in events) and
                any(e["kind"] == "line.parsed" and e["status"] == "ok" for e in events)):
            speech = [e for e in events if e["kind"] == "speech.requested"]
            playback = [e for e in events if e["kind"].startswith("playback.")]
            observed_speech = [e for e in events if e["kind"].startswith(("speech.", "playback."))]
            if not observed_speech:
                return "text_generated"  # not evidence that a UI displayed the text or played audio
            requested = {e["attrs"].get("speech_id") for e in speech}
            ended = {e["attrs"].get("speech_id") for e in playback
                     if e["kind"] == "playback.ended" and e["status"] == "ok"}
            observed = {e["attrs"].get("speech_id") for e in observed_speech}
            if (speech and None not in observed and observed == requested and requested <= ended and
                    all(e["status"] == "ok" for e in observed_speech)):
                return "completed"
            return "unknown"
        if any(e["kind"] == "turn.settled" and e["attrs"]["state"] == "completed" for e in events) and \
                any(e["kind"] == "input.received" and e["attrs"]["source"] == "background" for e in events):
            return "completed"  # this run has no speech lane to verify
        if any(e["kind"].startswith(("model.finished", "turn.settled", "speech.", "playback.")) for e in events):
            return "unknown"
        return "open"

    def decisions(self, kind=None, since=None, limit=100, trace_id=None, request_id=None):
        """Gate, judge, behavior, dispatch and approval events, newest first; kind may be a dispatch/approval prefix."""
        where = (f"(kind IN ({', '.join('?' * len(DECISION_KINDS))})"
                 f"{''.join(' OR kind LIKE ?' for _ in DECISION_PREFIXES)})")
        args = [*DECISION_KINDS, *(f"{p}.%" for p in DECISION_PREFIXES)]
        if kind in DECISION_PREFIXES:
            where, args = f"{where} AND kind LIKE ?", [*args, f"{kind}.%"]
        elif kind is not None:
            where, args = f"{where} AND kind = ?", [*args, kind]
        if trace_id is not None:
            where, args = f"{where} AND trace_id = ?", [*args, trace_id]
        if request_id is not None:
            where, args = f"{where} AND json_extract(event, '$.attrs.request_id') = ?", [*args, request_id]
        if since is not None:
            where += ' AND julianday(t_wall)>=julianday(?)'
            args.append(_parse(since).isoformat())
        self.flush()
        with self.lock:
            rows = self.db.execute(f"SELECT event FROM trace_events WHERE {where} ORDER BY id DESC LIMIT ?",
                                   [*args, limit]).fetchall()
        return [json.loads(raw) for (raw,) in rows]

    def events(self, since=None, until=None, kinds=None, limit=PAGE_MAX, cursor=None):
        """Every trace's events with since <= t_wall <= until, in stored order, text as {len, head} only;
        (page, cursor of the next page or None)."""
        if cursor is not None and not cursor.isdigit():
            raise ValueError("invalid cursor")
        where, args = ["id > ?"], [0 if cursor is None else int(cursor)]
        if since is not None:
            where.append("julianday(t_wall)>=julianday(?)")
            args.append(_parse(since).isoformat())
        if until is not None:
            where.append("julianday(t_wall)<=julianday(?)")
            args.append(_parse(until).isoformat())
        if kinds is not None:
            if not kinds or any(k not in KINDS for k in kinds):
                raise ValueError("unknown kind")
            where.append(f"kind IN ({', '.join('?' * len(kinds))})")
            args += kinds
        self.flush()
        with self.lock:
            rows = self.db.execute(f"SELECT id, event FROM trace_events WHERE {' AND '.join(where)} ORDER BY id LIMIT ?",
                                   [*args, limit + 1]).fetchall()
        page = [json.loads(raw) for _, raw in rows[:limit]]
        return page, str(rows[limit - 1][0]) if len(rows) > limit else None

