from contextlib import contextmanager
import contextvars
from datetime import datetime, timedelta
import json
import secrets
import time
import uuid

from infra.localtime import local, wall
from traces.trace_format import ENDS, HEAD_MAX, KINDS, REMOTE, TEXT_MAX, VERSION, validate_event

TURN_TRACE = contextvars.ContextVar("turn_trace", default=None)
BATCH_MAX = 200
PAGE_MAX = 200
REMOTE_PRODUCERS = ("companion", "avatar")
LOCAL_PRODUCERS = ("agentd", "tts")
PURGE_EVERY = 3600
HOLD_ROWS = 50
PURGE_ROWS = 2000  # one write deletes, so a long queue never holds the lock
HOT = 30 * 86400  # seconds an event is kept while history is kept for good
DIAG_KINDS = ("body.state", "motion.chosen", "motion.state")
DIAG_HOT = 7 * 86400
FORGET_CHUNK = 500  # turn_ids per query, under SQLite's bound-parameter limit
DAILY_CAP = 50000
DROPPED_EVERY = 1000
KEPT_KINDS = {"input.received", "gate.decided", "judge.decided", "behavior.ticked", "behavior.receipt", "egress.checked", "trace.dropped",
              "proactive.feedback", "signal.changed", "stage.changed", "director.level", "behavior.dispatched",
              "quiet.changed", "glance"}
KEPT_PREFIXES = ("dispatch.", "approval.", "cancel.")
_UNCAPPED_KINDS = sorted({*KEPT_KINDS, *ENDS})
_UNCAPPED = " OR ".join([f"kind IN ({', '.join('?' * len(_UNCAPPED_KINDS))})",
                         *["(kind >= ? AND kind < ?)"] * len(KEPT_PREFIXES)])
_UNCAPPED_ARGS = (*_UNCAPPED_KINDS, *(bound for prefix in KEPT_PREFIXES for bound in (prefix, prefix[:-1] + "/")))
DECISION_KINDS = ("gate.decided", "judge.decided", "behavior.ticked", "proactive.feedback")
DECISION_PREFIXES = ("dispatch", "approval")
FIELDS = ("event_id", "trace_id", "turn_id", "producer", "producer_epoch", "seq", "kind", "status", "t_wall", "t_recv_wall")
COLUMNS = (*FIELDS, "day", "stored_at", "event", "text")
EVENT = ", ".join((*FIELDS, "event"))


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


def _event(row):
    """The whole event of a row of EVENT."""
    event = {**dict(zip(FIELDS, row)), **json.loads(row[len(FIELDS)])}
    if event["t_recv_wall"] is None:
        del event["t_recv_wall"]
    return event


def _forgotten(raw):
    rest = json.loads(raw)
    rest["attrs"] = _heads(rest["attrs"], lambda length: {"len": length, "head": ""})
    return json.dumps(rest, ensure_ascii=False)


class TraceStore:
    def __init__(self, db, producer_epoch, clock=time.time, mono=time.monotonic, retention=lambda: None):
        """retention() -> seconds an event is kept, None for HOT."""
        self.db, self.producer_epoch, self.clock, self.mono = db, producer_epoch, clock, mono
        self.retention = retention
        self.lock = db.lock
        self.seq = dict.fromkeys(LOCAL_PRODUCERS, 0)
        self.dropped, self.dropped_since, self.dropped_day = 0, None, None
        self.purged_at = None
        self.hold_rows, self.held = HOLD_ROWS, {}
        self.paused = False
        self.cleared = 0
        self.capped = {}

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
        self.hold_rows = 1
        self.flush()

    @contextmanager
    def _writing(self):
        with self.lock:
            yield
            full = len(self.held) >= self.hold_rows
        if full:
            self.flush()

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
                elif event["kind"] not in REMOTE:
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
            old = now - (self.retention() or HOT)
            rows = [self.db.execute("DELETE FROM trace_events WHERE id IN (SELECT id FROM trace_events INDEXED BY"
                                    f" {index} WHERE {where} LIMIT {PURGE_ROWS})", args).rowcount
                    for index, where, args in (("trace_events_stored", "stored_at < ?", (old,)),
                                               ("trace_events_kind", f"kind IN ({', '.join('?' * len(DIAG_KINDS))}) AND stored_at < ?",
                                                (*DIAG_KINDS, now - DIAG_HOT)))]
            self.db.commit()
            if max(rows) < PURGE_ROWS:
                self.purged_at = now
                self.db.execute("PRAGMA incremental_vacuum(2000)").fetchall()
        capped = not _kept(event)
        if capped:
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
               json.dumps({k: v for k, v in event.items() if k not in FIELDS}, ensure_ascii=False), None if text is None else json.dumps(text, ensure_ascii=False))
        self.held[event["event_id"]] = row
        if capped:
            self.capped[key] += 1
        return True

    def _report_dropped(self):
        count, since = self.dropped, self.dropped_since
        self.dropped = 0
        self._emit("trace.dropped", new_trace_id(), attrs={"count": count, "since": since})

    def clear(self):
        with self.lock:
            deleted, self.held = len(self.held) + self.db.execute("DELETE FROM trace_events").rowcount, {}
            self.db.commit()
            self.capped.clear()
            self.cleared += 1
        self.db.truncate_wal()
        return deleted

    def forget(self, turn_ids):
        """What these turns said goes from their events."""
        turn_ids, changed = list(turn_ids), 0
        with self.lock, self.db:
            self._insert_held()  # else these turns' words would be stored after this
            for start in range(0, len(turn_ids), FORGET_CHUNK):
                chunk = turn_ids[start:start + FORGET_CHUNK]
                rows = self.db.execute(f"SELECT id, event FROM trace_events WHERE turn_id IN ({', '.join('?' * len(chunk))})",
                                       chunk).fetchall()
                self.db.executemany("UPDATE trace_events SET event = ?, text = NULL WHERE id = ?",
                                    [(_forgotten(raw), row_id) for row_id, raw in rows])
                changed += len(rows)
        if changed:
            self.db.truncate_wal()
        return changed

    def error_codes(self, turn_ids):
        """{turn id: the error code it settled failed with}."""
        ids = list(turn_ids)
        self.flush()
        with self.lock:
            return {turn_id: code for turn_id, code in self.db.execute(
                "SELECT i.turn_id, json_extract(s.event,'$.attrs.error_code') FROM trace_events i"
                " JOIN trace_events s ON s.trace_id=i.trace_id AND s.kind='turn.settled' AND s.status='failed'"
                f" WHERE i.kind='input.received' AND i.turn_id IN ({', '.join('?' * len(ids))}) ORDER BY s.id", ids) if code}

    def turn(self, trace_id, with_text=False):
        self.flush()
        with self.lock:
            rows = self.db.execute(f"SELECT {EVENT}, text FROM trace_events WHERE trace_id = ? ORDER BY id",
                                   (trace_id,)).fetchall()
        events = []
        for row in rows:
            event = _event(row)
            if not with_text:
                event["attrs"] = _heads(event["attrs"], lambda length: {"len": length})
            elif row[-1] is not None:
                event["text"] = json.loads(row[-1])
            events.append(event)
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
        sql = (f"SELECT {EVENT} FROM trace_events AS i WHERE kind='input.received' AND NOT EXISTS "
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
            while len(selected) < limit and (batch := [_event(row) for row in cursor.fetchmany(limit)]):
                found = {}
                ids = [event["trace_id"] for event in batch]
                for row in self.db.execute(f"SELECT {EVENT} FROM trace_events WHERE trace_id IN ({', '.join('?' * len(ids))})"
                                           " ORDER BY id", ids):
                    found.setdefault(row[1], []).append(row)
                for event in batch:
                    events = [_event(row) for row in found.get(event["trace_id"], ())]
                    if result is not None and self._result(events) != result:
                        continue
                    selected.append((event, events))
                    if len(selected) == limit:
                        break
        rows = []
        for event, events in selected:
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
        if (any(e["kind"] == "model.finished" and e["status"] == "ok" for e in events) and
                any(e["kind"] == "line.parsed" and e["status"] == "ok" for e in events)):
            speech = [e for e in events if e["kind"] == "speech.requested"]
            playback = [e for e in events if e["kind"].startswith("playback.")]
            observed_speech = [e for e in events if e["kind"].startswith(("speech.", "playback."))]
            if not observed_speech:
                return "text_generated"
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
            return "completed"
        if any(e["kind"].startswith(("model.finished", "turn.settled", "speech.", "playback.")) for e in events):
            return "unknown"
        return "open"

    def decisions(self, kind=None, since=None, limit=100, trace_id=None, request_id=None):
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
            rows = self.db.execute(f"SELECT {EVENT} FROM trace_events WHERE {where} ORDER BY id DESC LIMIT ?",
                                   [*args, limit]).fetchall()
        return [_event(row) for row in rows]

    def events(self, since=None, until=None, kinds=None, limit=PAGE_MAX, cursor=None):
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
            rows = self.db.execute(f"SELECT {EVENT}, id FROM trace_events WHERE {' AND '.join(where)} ORDER BY id LIMIT ?",
                                   [*args, limit + 1]).fetchall()
        page = [_event(row) for row in rows[:limit]]
        return page, str(rows[limit - 1][-1]) if len(rows) > limit else None

