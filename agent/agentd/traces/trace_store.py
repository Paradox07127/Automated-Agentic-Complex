from collections import Counter
import contextvars
from contextlib import contextmanager
from datetime import datetime, timedelta
import json
import secrets
import time
import uuid

from infra.localtime import local, wall
from traces.trace_format import ENDS, HEAD_MAX, TEXT_MAX, VERSION

TURN_TRACE = contextvars.ContextVar("turn_trace", default=None)
PAGE_MAX = 200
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
KEPT_KINDS = {"input.received", "gate.decided", "behavior.ticked", "behavior.receipt", "egress.checked", "trace.dropped",
              "proactive.feedback", "signal.changed", "stage.changed", "director.level", "behavior.dispatched",
              "quiet.changed", "glance", "live.step", "mood.changed"}
KEPT_PREFIXES = ("approval.", "cancel.")
COUNTED = "egress.checked"  # one event a minute for each turn, and one for what no turn sent: its attrs add up
_UNCAPPED_KINDS = sorted({*KEPT_KINDS, *ENDS})
_UNCAPPED = " OR ".join([f"kind IN ({', '.join('?' * len(_UNCAPPED_KINDS))})",
                         *["(kind >= ? AND kind < ?)"] * len(KEPT_PREFIXES)])
_UNCAPPED_ARGS = (*_UNCAPPED_KINDS, *(bound for prefix in KEPT_PREFIXES for bound in (prefix, prefix[:-1] + "/")))
DECISION_KINDS = ("gate.decided", "behavior.ticked", "proactive.feedback")
DECISION_PREFIXES = ("approval",)
FIELDS = ("event_id", "trace_id", "turn_id", "producer", "producer_epoch", "seq", "kind", "status", "t_wall")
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
    return {**dict(zip(FIELDS, row)), **json.loads(row[len(FIELDS)])}


def _forgotten(raw):
    rest = json.loads(raw)
    rest["attrs"] = _heads(rest["attrs"], lambda length: {"len": length, "head": ""})
    rest["attrs"].pop("error_message", None)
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
        self.cleared = 0
        self.capped = {}
        self.minute, self.counted = None, {}  # turn's trace or None -> the row of COUNTED in this minute

    @contextmanager
    def _writing(self):
        """Commit the batch and any erasure together. A failed write leaves the batch available for retry."""
        with self.lock:
            with self.db:
                if self.held:
                    self.db.executemany(f"INSERT INTO trace_events ({', '.join(COLUMNS)}) VALUES ({', '.join('?' * len(COLUMNS))})"
                                        " ON CONFLICT(event_id) DO UPDATE SET event = excluded.event", self.held.values())
                yield
            self.held.clear()

    def flush(self):
        with self.lock:
            if self.held:
                with self._writing():
                    pass

    def store_at_once(self):
        with self.lock:
            self.hold_rows = 1
            if self.dropped:
                self._report_dropped()
            self.flush()

    def emit(self, kind, trace_id, **fields):
        with self.lock:
            if len(self.held) >= self.hold_rows:
                self.flush()  # retry a failed full batch before accepting more
            event_id = self._count(trace_id, **fields) if kind == COUNTED else self._emit(kind, trace_id, **fields)
            if len(self.held) >= self.hold_rows:
                self.flush()
            elif kind in ("input.received", "turn.settled") and fields.get("turn_id") is not None:
                # A process exit before the next tick should not take the input or outcome with it.
                self.flush()
            return event_id

    def _count(self, trace_id, attrs):
        minute, turn = int(self.clock() // 60), TURN_TRACE.get()
        if minute != self.minute:
            self.minute, self.counted = minute, {}
        row = self.counted.get(turn) or self.held[self._emit(COUNTED, trace_id, attrs={"result": "pass", "kinds": {}})]
        event = json.loads(row[-2])
        kinds = Counter(event["attrs"]["kinds"])
        kinds.update(attrs["kinds"])
        event["attrs"].update(category=max(kinds, key=kinds.get), redactions=sum(kinds.values()), kinds=kinds)
        self.counted[turn] = self.held[row[0]] = (*row[:-2], json.dumps(event, ensure_ascii=False), None)
        return row[0]

    def _emit(self, kind, trace_id, *, turn_id=None, turn_generation=None, span_id=None, parent_span_id=None,
              causation_id=None, status="ok", attrs=None, texts=None, duration_ms=None, producer="agentd"):
        now = self.clock()
        # Before the new event takes its seq, so the report of the previous day comes first.
        if self.dropped and local(now).date().isoformat() != self.dropped_day:
            self._report_dropped()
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

    def _write(self, event, now):
        day = local(now).date().isoformat()
        if self.purged_at is None or now - self.purged_at >= PURGE_EVERY:
            old = now - (self.retention() or HOT)
            with self.db:
                rows = [self.db.execute("DELETE FROM trace_events WHERE id IN (SELECT id FROM trace_events INDEXED BY"
                                        f" {index} WHERE {where} LIMIT {PURGE_ROWS})", args).rowcount
                        for index, where, args in (("trace_events_stored", "stored_at < ?", (old,)),
                                                   ("trace_events_kind", f"kind IN ({', '.join('?' * len(DIAG_KINDS))}) AND stored_at < ?",
                                                    (*DIAG_KINDS, now - DIAG_HOT)))]
            if max(rows) < PURGE_ROWS:
                self.purged_at = now
        capped = not _kept(event)
        if capped:
            key = (day, event["kind"].startswith("motion."))
            if key not in self.capped:
                if any(other != day for other, _ in self.capped):
                    self.capped.clear()
                self.capped[key] = self.db.execute(
                    "SELECT COUNT(*) FROM trace_events WHERE day = ? AND (kind >= 'motion.' AND kind < 'motion/') = ?"
                    f" AND NOT ({_UNCAPPED}) AND status='ok'", (day, key[1], *_UNCAPPED_ARGS)).fetchone()[0]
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
               event["seq"], event["kind"], event["status"], event["t_wall"], day, now,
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
            with self.db:
                deleted = len(self.held) + self.db.execute("DELETE FROM trace_events").rowcount
            self.held.clear()
            self.dropped, self.dropped_since, self.dropped_day = 0, None, None
            self.capped.clear()
            self.counted.clear()
            self.cleared += 1
        self.db.truncate_wal()
        return deleted

    def forget(self, turn_ids):
        """What these turns said goes from their events."""
        turn_ids, changed = list(turn_ids), 0
        with self.lock:  # first: a write that fails here stores them with the next one
            gone = set(turn_ids)
            self.held = {ident: (*row[:-2], _forgotten(row[-2]), None) if row[COLUMNS.index("turn_id")] in gone else row
                         for ident, row in self.held.items()}
        with self._writing():  # else these turns' words would be stored after this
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

    def attrs(self, kinds, since):
        """[(kind, when, attrs)] of the events of kinds stored since that clock time, oldest first."""
        self.flush()
        with self.lock:
            rows = self.db.execute("SELECT kind, t_wall, json_extract(event, '$.attrs') FROM trace_events"
                                   f" WHERE kind IN ({', '.join('?' * len(kinds))}) AND stored_at >= ? ORDER BY id", (*kinds, since)).fetchall()
        return [(kind, at, json.loads(attrs)) for kind, at, attrs in rows]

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
        columns = EVENT + ", text" if with_text else EVENT
        with self.lock:
            rows = self.db.execute(f"SELECT {columns} FROM trace_events WHERE trace_id = ? ORDER BY id",
                                   (trace_id,)).fetchall()
        events = []
        for row in rows:
            event = _event(row)
            if not with_text:
                event["attrs"] = _heads(event["attrs"], lambda length: {"len": length})
                event["attrs"].pop("error_message", None)
            elif row[-1] is not None:
                event["text"] = json.loads(row[-1])
            events.append(event)
        # Equal millisecond timestamps keep insertion order, including a response to another producer.
        events.sort(key=lambda e: _parse(e["t_wall"]))
        return {"trace_id": trace_id, "events": events}

    def turns(self, since=None, limit=50, *, turn_id=(), trace_id=()):
        where, args = [], []
        for name, values in (('turn_id', turn_id), ('trace_id', trace_id)):
            if values:
                where.append(f"i.{name} IN ({', '.join('?' * len(values))})")
                args.extend(values)
        if since is not None:
            where.append('julianday(t_wall)>=julianday(?)')
            args.append(_parse(since).isoformat())
        sql = (f"SELECT {EVENT} FROM trace_events AS i WHERE kind='input.received' AND NOT EXISTS "
               "(SELECT 1 FROM trace_events AS older WHERE older.trace_id=i.trace_id "
               "AND older.kind='input.received' AND older.id<i.id)")
        if where: sql += ' AND ' + ' AND '.join(where)
        sql += ' ORDER BY julianday(t_wall) DESC,id ASC LIMIT ?'
        self.flush()
        with self.lock:
            received = [_event(row) for row in self.db.execute(sql, (*args, limit))]
            found = {event["trace_id"]: [] for event in received}
            for row in self.db.execute(f"SELECT {EVENT} FROM trace_events WHERE trace_id IN ({', '.join('?' * len(found))})"
                                       " ORDER BY id", (*found,)):
                found[row[1]].append(_event(row))
        rows = []
        for event in received:
            events = found[event["trace_id"]]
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
        terminal = ("model.finished", "turn.settled", "speech.", "playback.")
        if any(e["status"] == "blocked" and e["kind"].startswith(("gate.", "egress.")) for e in events):
            return "blocked"
        if any(e["kind"].startswith("cancel.") or
               (e["kind"] == "playback.interrupted" and e["attrs"].get("reason") != "connection_lost") or
               (e["status"] == "cancelled" and e["kind"].startswith(terminal) and
                not (e["kind"] == "playback.interrupted" and e["attrs"].get("reason") == "connection_lost"))
               for e in events):
            return "interrupted"
        if any((e["status"] == "failed" and e["kind"].startswith(terminal)) or
               (e["kind"] == "turn.settled" and e["attrs"].get("outcome") == "failed")
               for e in events):
            return "failed"
        completed_turn = any(e["kind"] == "turn.settled" and e["status"] == "ok" and
                             e["attrs"].get("state") == "completed" for e in events)
        if (any(e["kind"] == "line.parsed" and e["status"] == "ok" for e in events) and
                (any(e["kind"] == "model.finished" and e["status"] == "ok" for e in events) or completed_turn)):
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
        if completed_turn and any(e["kind"] == "input.received" and e["attrs"]["source"] == "background" for e in events):
            return "completed"
        if any(e["kind"].startswith(terminal) for e in events):
            return "unknown"
        return "open"
