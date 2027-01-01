import logging
import re
import sqlite3
import time

from brain.egress import redact
from daemon.error_record import failure
from infra.errors_generated import ERRORS
from sessions.registry import remember
from traces.trace_format import ENDS, HEAD_MAX
from traces.trace_store import DECISION_KINDS, DECISION_PREFIXES, new_span_id, new_trace_id
from infra.fault import fault
from infra.localtime import ms_since, wall

LOG = logging.getLogger(__name__)
DECISION_TRACES = 256
TRACE_CODE = re.compile(r"[a-zA-Z0-9_-]{1,100}")


def trace_error(code):
    return code if isinstance(code, str) and TRACE_CODE.fullmatch(code) else None


class TracingMixin:
    def _trace(self, kind, trace_id, **fields):
        turn, now = self._turn_trace, time.monotonic()
        if turn is not None and turn["trace_id"] == trace_id:
            if kind == "context.assembled":
                self.stage_times.assembled(turn["marks"], now)
            turn["marks"].append((kind, now))
        self.stage_times.event(kind, fields.get("status", "ok"), fields.get("turn_id"), fields.get("duration_ms"),
                               fields.get("attrs") or {})
        if self.trace is None:
            return None
        try:
            event_id = self.trace.emit(kind, trace_id, **fields)
        except (sqlite3.Error, ValueError) as e:
            self.trace_errors += 1
            # the store's reasons quote the refused values, which may be the user's text: names only
            reason = re.sub(r"(bad [\w.]+): [^;]*", r"\1", str(e)).replace("\n", " ")[:300]
            LOG.warning("trace %s refused: %s", kind, reason)
            return None
        if event_id is None:
            return None
        attrs = {**(fields.get("attrs") or {}), **{key: {"len": len(full), "head": full[:HEAD_MAX]}
                                                    for key, full in (fields.get("texts") or {}).items()}}
        decision = kind in DECISION_KINDS or kind.split(".")[0] in DECISION_PREFIXES
        self.diag.publish("decision" if decision else "trace",
                          {"event_id": event_id, "trace_id": trace_id, "turn_id": fields.get("turn_id"), "kind": kind,
                           "producer": fields.get("producer", "agentd"), "status": fields.get("status", "ok"),
                           "span_id": fields.get("span_id"), "parent_span_id": fields.get("parent_span_id"),
                           "duration_ms": fields.get("duration_ms"), "at": wall(time.time()), "attrs": attrs})
        return event_id

    def _decision(self, kind, attrs, key, status="ok", trace_id=None):
        try:
            with self._decision_lock:
                found = self._decision_traces.get(key) \
                    or {"trace_id": trace_id or new_trace_id(), "last": None, "at": time.monotonic()}
                remember(self._decision_traces, key, found, DECISION_TRACES)
                event_id = self._trace(kind, found["trace_id"], causation_id=found["last"], attrs=attrs, status=status,
                                       duration_ms=ms_since(found["at"]) if kind in ENDS else None)
                found["last"] = event_id or found["last"]
        except Exception as error:
            LOG.warning("%s not recorded", kind, exc_info=True, extra=fault(error))

    def _broker_decided(self, kind, attrs, key, trace_id=None):
        if kind in ("approval.opened", "approval.decided", "approval.retired"):
            self.feed.publish("approval", {"action": kind.split(".")[1], "request_id": key})
        self._decision(kind, attrs, key, trace_id=trace_id)
        if kind == "approval.decided":
            try:
                self.focus.count("approvals")
            except OSError:  # the broker has yet to wake the hook that waits for this decision
                LOG.warning("focus count not saved", exc_info=True)

    def _open_trace(self, line_id, generation, source, text, trace_id=None, causation=None, remember=True,
                    voice_timing=None, gift=None, detached=False):
        trace = {"trace_id": trace_id or new_trace_id(), "turn_id": line_id, "generation": generation,
                 "span": new_span_id(), "observation": new_span_id(), "last": causation, "cancel": None,
                 "began": time.time() * 1000, "done": False, "source": source, "marks": [],
                 "character_id": self.character, "trace_generation": self.trace_generation, "remember": remember}
        if not detached:
            self._turn_trace = trace
        attrs = {"source": source} if voice_timing is None else {"source": source, "voice_timing": voice_timing}
        if gift is not None:
            attrs.update(gift_id=gift["gift_id"], count=gift["count"], action_ids=gift["action_ids"])
        self._step(trace, "input.received", trace["span"], attrs=attrs, texts={"text": text})
        return trace

    def _current(self, trace):
        topic = trace.get("conversation_id")
        return not topic or self.history.conversations.exists(topic)

    def _traced(self, trace):
        try:
            return self._current(trace) and trace["trace_generation"] == self.trace_generation
        except sqlite3.Error:
            LOG.exception("trace_topic_read_failed")  # must not end the line, as in _trace
            return False

    def _step(self, trace, kind, span, **fields):
        with self._write_lock:
            if not self._traced(trace):
                return None
            if texts := fields.get("texts"):
                if not trace["remember"] or self._erased.get(trace["turn_id"]):
                    # Only the lengths: TraceStore would keep the text and its head.
                    fields["attrs"] = {**(fields.get("attrs") or {}),
                                       **{key: {"len": len(full), "head": ""} for key, full in fields.pop("texts").items()}}
                elif self.egress is not None:
                    fields["texts"] = {key: self.egress.without_keys(full) for key, full in texts.items()}
            event_id = self._trace(kind, trace["trace_id"], turn_id=trace["turn_id"],
                                   turn_generation=trace["generation"], span_id=span,
                                   parent_span_id=None if span == trace["span"] else trace["span"],
                                   causation_id=trace["last"], **fields)
            trace["last"] = event_id or trace["last"]
            return event_id

    def _trace_tool(self, trace, phase, name, ident, detail, error=None):
        """detail is the call's arguments or summary at start, its outcome at settlement."""
        if not isinstance(name, str) or not isinstance(ident, str) or not name or not ident:
            return
        attrs = {"tool": name[:128], "call_id": ident[:128]}
        spans = trace.setdefault("tools", {})
        if phase == "started":
            if ident not in spans:
                spans[ident] = (new_span_id(), time.monotonic(), attrs["tool"])
                texts = {"args": redact(detail, contacts=False)[0][:200]} if detail else None
                self._step(trace, "tool.started", spans[ident][0], attrs=attrs, texts=texts)
        else:
            span, started, _ = spans.pop(ident, (new_span_id(), time.monotonic(), attrs["tool"]))
            self._step(trace, "tool.settled", span, duration_ms=ms_since(started),
                       attrs={**attrs, "outcome": detail, "error_code": trace_error(error)})

    def _turn_settled(self, trace, state, started, error=None, outcome=None, message=None, detail=None,
                      fault=None):
        """fault: the exception, where error is only its name or code."""
        status = "failed" if state == "failed" else "cancelled" if state in ("cancelled", "interrupted") else "ok"
        code, text = failure(error) if error is not None else (None, None)
        message = message or text
        # before the trace writes: a refused one must not lose the failed turn's record
        if status == "failed":
            self.errors.record(code or "unknown", f"{trace['source']} turn failed: {message or 'unknown'}", detail=detail,
                               turn_id=trace["turn_id"], trace_id=trace["trace_id"], req=f"turn {trace['source']}",
                               error=error if isinstance(error, BaseException) else fault,
                               component=ERRORS.get(code, "agentd"))
        for ident, (span, called, name) in trace.pop("tools", {}).items():
            self._step(trace, "tool.settled", span, duration_ms=ms_since(called),
                       attrs={"tool": name, "call_id": ident[:128], "outcome": "waiting_user" if state == "waiting_user" else "failed",
                              "error_code": trace_error(code) or (None if state == "waiting_user" else "tool_unfinished")})
        self._step(trace, "turn.settled", new_span_id(), status=status, duration_ms=ms_since(started),
                   attrs={"state": state, "error_code": trace_error(code), "outcome": trace_error(outcome),
                          **({"error_message": message} if status == "failed" and message else {}),
                          **({"route": trace["route"]} if "route" in trace else {})})
