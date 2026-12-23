"""T1 trace events in the shared store: agentd's own, those posted by Companion and Avatar."""
import contextvars
from datetime import datetime, timedelta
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
# What Companion and Avatar may post (POST /trace/events); every other kind is agentd's own.
REMOTE_KINDS = frozenset({"playback.started", "playback.ended", "playback.interrupted", "playback.buffering",
                          "playback.resumed", "playback.degraded", "motion.started", "motion.ended", "ui.submitted",
                          "ui.ack", "ui.first_text", "trace.dropped"})
# the motion lane's inputs, kept past the daily cap so trace_events shows what Spatial decided from
REPLAY_INPUTS = frozenset({"spatial.began", "situation.observed", "motion.chooser", "motion.intent", "motion.input",
                           "motion.prefs", "motion.return", "motion.panel", "user.typing",
                           "behavior.switches", "behavior.capabilities", "behavior.cancel_all", "interaction.preset",
                           "body.state"})
LOCAL_PRODUCERS = ("agentd", "tts")  # tts: the speech relay's lines, written by agentd
PURGE_EVERY = 3600
HOT = 30 * 86400  # seconds an event stays in trace_events before it moves to the cold archive, while history is kept
# The motion lane's kinds only a diagnosis reads (the daily brief reads none of them), and their shorter HOT.
DIAG_KINDS = ("body.state", "motion.chosen", "motion.input", "motion.intent", "motion.state")
DIAG_HOT = 7 * 86400
FORGET_CHUNK = 500  # turn_ids per query, under SQLite's bound-parameter limit
ARCHIVE_CHUNK = 500  # ids per query of an archive pass, each its own short hold of the store's lock
# Stored even past the daily cap, besides ENDS and any status other than ok.
KEPT_KINDS = {"input.received", "gate.decided", "judge.decided", "behavior.ticked", "behavior.receipt", "egress.checked", "trace.dropped",
              "proactive.feedback", "signal.changed", "stage.changed", "director.level", "behavior.dispatched",
              "pause.changed", "meeting.changed", "glance", *REPLAY_INPUTS}
KEPT_PREFIXES = ("dispatch.", "approval.", "cancel.")
# The kinds stored past the cap take none of it; by kind only, so the count reads the (day, kind) index alone.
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
    """value with each {len, head} text summary in it replaced by leaf(len)."""
    if isinstance(value, dict):
        if set(value) == {"len", "head"}:
            return leaf(value["len"])
        return {k: _heads(v, leaf) for k, v in value.items()}
    if isinstance(value, list):
        return [_heads(v, leaf) for v in value]
    return value


def _without_heads(attrs):
    return _heads(attrs, lambda length: {"len": length})


def _forgotten(raw):
    """A stored event's JSON with every head blanked; its text column goes to NULL beside it."""
    event = json.loads(raw)
    event["attrs"] = _heads(event["attrs"], lambda length: {"len": length, "head": ""})
    return json.dumps(event, ensure_ascii=False)


def forget_text(db, turn_ids):
    """Strip trace text in the caller's transaction, retaining the event structure. The caller runs
    forget_archived after it releases the store's lock."""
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
    """forget_text on the archived rows of turn_ids, after any archive pass that read their rows before forget_text."""
    turn_ids = set(turn_ids)
    with _archive_lock:
        folder = archive_dir(db)
        for file in sorted(folder.glob("*.jsonl.gz")) if folder else ():
            temp = file.with_name(file.name + ".tmp")
            try:
                rows, unread = _read_archive(file)
                hit = [row for row in rows if row["turn_id"] in turn_ids]
                for row in hit:
                    row["event"], row["text"] = _forgotten(row["event"]), None
                if hit or unread:
                    # Unreadable bytes are left out: they cannot be shown to hold none of these turns' words.
                    with gzip.open(temp, "wt", encoding="utf-8") as stream:
                        stream.writelines(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)
                    os.replace(temp, file)
            except OSError as e:
                # A file that cannot be read or rewritten goes whole, as its unreadable bytes would.
                # A removal that fails too reaches the caller, so a conversation deletion stays pending and is retried.
                LOG.warning("trace archive %s unreadable or not rewritable, removed: %s", file.name, e)
                file.unlink(missing_ok=True)
                temp.unlink(missing_ok=True)


def read_archive(file):
    """The rows of one <day>.jsonl.gz, each event once, oldest stored first."""
    return _read_archive(file)[0]


def _read_archive(file):
    """(read_archive's rows, the bytes of each gzip member that could not be read). Each archive pass appends a member;
    one cut short by a kill is logged and skipped, and the members after it are read."""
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
    # stable: rows stored at the same time keep the order they were archived in
    return sorted(rows.values(), key=lambda row: row["stored_at"]), unread


def archive_dir(db):
    """The cold archive beside the store: one <day>.jsonl.gz of trace_events rows per day; None for a store in memory."""
    path = path_of(db)
    return Path(path).parent / "trace-archive" if path else None


def _drop_archive(db):
    folder = archive_dir(db)
    if folder and folder.exists():
        shutil.rmtree(folder)


def _trim_archive(db, oldest):
    """Removes the archived rows stored before oldest: the files of earlier days whole, and from that day's file those
    rows and any bytes that do not read. The caller holds _archive_lock."""
    folder = archive_dir(db)
    if not (folder and folder.exists()):
        return
    first = local(oldest).date().isoformat()
    for file in sorted(folder.iterdir()):
        if file.name[:10] < first:
            file.unlink()
        elif file.name == f"{first}.jsonl.gz":
            rows, unread = _read_archive(file)
            kept = [row for row in rows if row["stored_at"] >= oldest]
            if not kept:
                file.unlink()
            elif len(kept) < len(rows) or unread:
                temp = file.with_name(file.name + ".tmp")
                with gzip.open(temp, "wt", encoding="utf-8") as stream:
                    stream.writelines(json.dumps(row, ensure_ascii=False) + "\n" for row in kept)
                os.replace(temp, file)


def _event(row, with_text):
    event = json.loads(row[0])
    if with_text and row[1] is not None:
        event["text"] = json.loads(row[1])
    return event


class TraceStore:
    def __init__(self, db, producer_epoch, lock=None, clock=time.time, mono=time.monotonic, daily_cap=50000,
                 dropped_every=1000, retention=lambda: None):
        """retention() -> seconds an event is kept, None to keep every event."""
        self.db, self.producer_epoch, self.clock, self.mono = db, producer_epoch, clock, mono
        self.retention = retention
        self.daily_cap, self.dropped_every = daily_cap, dropped_every
        self.lock = threading.Lock() if lock is None else lock
        self.seq = dict.fromkeys(LOCAL_PRODUCERS, 0)
        self.dropped, self.dropped_since, self.dropped_day = 0, None, None
        self.purged_at = self.archive_due = None
        self.cleared = 0  # how many times every event was deleted
        self.capped = {}  # (day, motion) -> events of the day that count against daily_cap; seeded from the store

    def emit(self, kind, trace_id, *, turn_id=None, turn_generation=None, span_id=None, parent_span_id=None,
             causation_id=None, status="ok", attrs=None, texts=None, duration_ms=None, producer="agentd"):
        with self.lock:
            event_id = self._emit(kind, trace_id, turn_id=turn_id, turn_generation=turn_generation, span_id=span_id,
                                  parent_span_id=parent_span_id, causation_id=causation_id, status=status,
                                  attrs=attrs, texts=texts, duration_ms=duration_ms, producer=producer)
            self.db.commit()
            due, self.archive_due = self.archive_due, None
        self._tidy_archive(due)
        return event_id

    def _emit(self, kind, trace_id, *, turn_id, turn_generation, span_id, parent_span_id, causation_id, status,
              attrs, texts, duration_ms, producer="agentd"):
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
        with self.lock:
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
                elif self.db.execute("SELECT 1 FROM trace_events WHERE event_id = ?",
                                     (event["event_id"],)).fetchone():
                    error = "duplicate_event_id"
                else:
                    now = self.clock()
                    self._roll_day(now)
                    self._write({**event, "t_recv_wall": wall(now)}, now)
                    accepted += 1
                    continue
                rejected.append({"index": index, "error": error})
            self.db.commit()
            due, self.archive_due = self.archive_due, None
        self._tidy_archive(due)
        return {"accepted": accepted, "rejected": rejected}

    def _roll_day(self, now):
        # Before the new event takes its seq, so the report of the previous day comes first.
        if self.dropped and local(now).date().isoformat() != self.dropped_day:
            self._report_dropped()

    def _write(self, event, now):
        day = local(now).date().isoformat()
        if self.purged_at is None or now - self.purged_at >= PURGE_EVERY:
            keep = self.retention()
            if keep is not None:
                self.db.execute("DELETE FROM trace_events WHERE stored_at < ?", (now - keep,))
                self.capped.clear()
                self.archive_due = ("trim", now - keep)
            else:
                self.archive_due = now
            self.purged_at = now
        capped = not _kept(event)
        if capped:
            # motion.* comes about once a second all day; its own daily_cap keeps it from crowding out every other kind.
            key = (day, event["kind"].startswith("motion."))
            if key not in self.capped:
                if any(other != day for other, _ in self.capped):
                    self.capped.clear()
                self.capped[key] = self.db.execute(
                    "SELECT COUNT(*) FROM trace_events WHERE day = ? AND (kind >= 'motion.' AND kind < 'motion/') = ?"
                    f" AND NOT ({_UNCAPPED})", (day, key[1], *_UNCAPPED_ARGS)).fetchone()[0]
            if self.capped[key] >= self.daily_cap:
                if not self.dropped:
                    self.dropped_since, self.dropped_day = wall(now), day
                self.dropped += 1
                if self.dropped >= self.dropped_every:
                    self._report_dropped()
                return False
        event = dict(event)
        text = event.pop("text", None)
        self.db.execute(f"INSERT INTO trace_events ({', '.join(COLUMNS)}) VALUES ({', '.join('?' * len(COLUMNS))})",
                        (event["event_id"], event["trace_id"], event["turn_id"], event["producer"],
                         event["producer_epoch"], event["seq"], event["kind"], event["status"], event["t_wall"],
                         event.get("t_recv_wall"), day, now, json.dumps(event, ensure_ascii=False),
                         None if text is None else json.dumps(text, ensure_ascii=False)))
        if capped:
            self.capped[key] += 1
        return True

    def _tidy_archive(self, due):
        """The archive work _write found due: ("trim", oldest time kept), the time of an archive pass, or None."""
        if due is None:
            return
        try:
            with _archive_lock:
                if isinstance(due, tuple):
                    _trim_archive(self.db, due[1])
                else:
                    self._archive(due)
        except (OSError, EOFError, ValueError, zlib.error, sqlite3.Error) as e:
            # the rows stay in trace_events; purged_at is left as set, so the pass runs again PURGE_EVERY later
            LOG.warning("trace archive pass failed, retried within %ss: %s", PURGE_EVERY, e)

    def _archive(self, now):
        """Adds the rows stored HOT before now, and those of DIAG_KINDS stored DIAG_HOT before, to the cold archive,
        then deletes them from trace_events. The caller holds _archive_lock; each query holds self.lock for one id
        range of ARCHIVE_CHUNK rows."""
        folder = archive_dir(self.db)
        if folder is None:
            return
        # (index, where, args) of two sets of rows that share none; each its own id ranges, so the newer rows between
        # stay unread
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
        # One chunk's rows in memory at a time: the first pass after an upgrade may find weeks of motion rows.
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
                    with gzip.open(raw, "wt", encoding="utf-8") as stream:
                        stream.writelines(json.dumps(row, ensure_ascii=False) + "\n" for row in kept)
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
        self._emit("trace.dropped", new_trace_id(), turn_id=None, turn_generation=None, span_id=None,
                   parent_span_id=None, causation_id=None, status="ok", attrs={"count": count, "since": since},
                   texts=None, duration_ms=None)

    def clear(self):
        with _archive_lock, self.lock:
            deleted = self.db.execute("DELETE FROM trace_events").rowcount
            self.db.commit()
            self.capped.clear()
            _drop_archive(self.db)
            self.cleared += 1
        return deleted

    def forget(self, turn_ids):
        """The words of these turns' events go (text and each head); the events stay. The number of events changed."""
        turn_ids = list(turn_ids)
        with self.lock, self.db:
            changed = forget_text(self.db, turn_ids)
        forget_archived(self.db, turn_ids)
        return changed

    def turn(self, trace_id, with_text=False):
        """Every event of one trace, ordered by wall time moved onto agentd's clock per producer epoch."""
        with self.lock:
            rows = self.db.execute("SELECT event, text FROM trace_events WHERE trace_id = ? ORDER BY id",
                                   (trace_id,)).fetchall()
        events = [_event(row, with_text) for row in rows]
        if not with_text:
            for event in events:
                event["attrs"] = _without_heads(event["attrs"])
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
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
        # Select the page before decoding JSON in Python. Decoding every retained
        # input while holding the writer lock made opening diagnostics contend
        # with ordinary interactions. Keep the first input's ownership per trace.
        where, args = [], []
        for name, value in (('turn_id', turn_id), ('trace_id', trace_id)):
            if value is not None:
                if not 1 <= len(value) <= 128 or not value.strip():
                    raise ValueError(f'invalid {name}')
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
        # Result filtering needs to examine older candidates until the page fills.
        if result is None:
            sql += ' LIMIT ?'; args.append(limit)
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
                    # Filtering alone needs parsing under the snapshot lock. Otherwise
                    # leave presentation work until after releasing the writer fence.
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
        kinds = {e["kind"] for e in events}
        statuses = {e["status"] for e in events}
        if any(e["status"] == "blocked" and e["kind"].startswith(("gate.", "egress.")) for e in events):
            return "blocked"
        if any(e["kind"].startswith("cancel.") or
               (e["kind"] == "playback.interrupted" and e["attrs"].get("reason") != "connection_lost") or
               (e["status"] == "cancelled" and not (e["kind"] == "playback.interrupted" and
                                                     e["attrs"].get("reason") == "connection_lost"))
               for e in events):
            return "interrupted"
        if "failed" in statuses:
            return "failed"
        if any(e["kind"] == "turn.settled" and e["attrs"].get("outcome") == "failed" for e in events):
            return "failed"
        # A line can start playing before the model has finished producing further clauses.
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
        if {"model.finished", "turn.settled"} & kinds or any(k.startswith(("speech.", "playback.")) for k in kinds):
            return "unknown"
        return "open"

    def decisions(self, kind=None, since=None, limit=100, trace_id=None, request_id=None):
        """Gate, judge, behavior, dispatch and approval events, newest first; kind may be a dispatch/approval prefix.
        trace_id and request_id (attrs.request_id) narrow them further."""
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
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
        with self.lock:
            rows = self.db.execute(f"SELECT event, NULL FROM trace_events WHERE {where} ORDER BY id DESC LIMIT ?",
                                   [*args, limit]).fetchall()
        return [_event(row, False) for row in rows]

    def events(self, since=None, until=None, kinds=None, limit=PAGE_MAX, cursor=None):
        """Every trace's events with since <= t_wall <= until, in stored order, text as {len, head} only;
        (page, cursor of the next page or None). kinds narrows them to those kinds."""
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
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
        with self.lock:
            rows = self.db.execute(f"SELECT id, event FROM trace_events WHERE {' AND '.join(where)} ORDER BY id LIMIT ?",
                                   [*args, limit + 1]).fetchall()
        page = [json.loads(raw) for _, raw in rows[:limit]]
        return page, str(rows[limit - 1][0]) if len(rows) > limit else None

    def export(self, with_text=False):
        """Every event still in trace_events (archived days are not included), oldest first; without text the attrs
        keep only the len of each text value."""
        with self.lock:
            rows = self.db.execute("SELECT event, text FROM trace_events ORDER BY id").fetchall()
        events = [_event(row, with_text) for row in rows]
        if not with_text:
            for event in events:
                event["attrs"] = _without_heads(event["attrs"])
        return events
