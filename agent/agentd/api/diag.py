import json
import time

from traces.trace_store import BATCH_MAX, PAGE_MAX


class DiagMixin:
    def _trace_turn(self, trace_id):
        store = self.server.trace
        if store is None:
            return self.json(503, {"error": "no_trace"})
        found = store.turn(trace_id, self.arg("with_text") == "1")
        if not found["events"]:
            return self.json(404, {"error": "unknown_trace"})
        self.json(200, found)

    def _trace_turns(self):
        store = self.server.trace
        if store is None:
            return self.json(503, {"error": "no_trace"})
        try:
            limit = int(self.arg("limit", 50))
            if not 1 <= limit <= PAGE_MAX:
                raise ValueError(limit)
            ids = {key: self.query[key] for key in ("turn_id", "trace_id") if key in self.query}
            turns = store.turns(self.arg("since"), limit, self.arg("source"), self.arg("result"), **ids)
        except (ValueError, TypeError):  # TypeError: a since without a time zone
            return self.json(400, {"error": "invalid_query"})
        owners = self.server.history.conversations.owners_of_turns(t["turn_id"] for t in turns)
        for turn in turns:
            turn["conversation_id"] = owners.get(turn["turn_id"])
        self.json(200, {"turns": turns})

    def _trace_events(self, body):
        store = self.server.trace
        if store is None:
            return self.json(503, {"error": "no_trace"})
        events = body["events"]
        if len(events) > BATCH_MAX:
            return self.json(413, {"error": "too_many"})
        result = store.ingest(events)
        turn, rejected = self.server._turn_trace, {r["index"] for r in result["rejected"]}
        for i, e in enumerate(events):
            if i not in rejected:
                self.server.stage_times.event(e["kind"], e["status"], e["turn_id"], e.get("duration_ms"), e["attrs"])
        if turn is not None:
            turn["marks"] += [(e["kind"], time.monotonic()) for i, e in enumerate(events)
                              if i not in rejected and e["trace_id"] == turn["trace_id"]]
        self.json(200, result)

    def _diag_stream(self):
        server, diag = self.server, self.server.diag
        raw, reset = self.headers.get("Last-Event-ID"), None
        try:
            seq, _, problem = self._stream_cursor(diag, raw)
            if problem:
                reset = "other_process" if problem[0] == "reset" else "cursor_expired"
        except ValueError:
            seq, reset = diag.seq, "other_process"
        self._stream_head("text/event-stream; charset=utf-8")
        with self._counted("_diag_clients"):
            if reset:
                self.wfile.write(f"event: reset\ndata: {json.dumps({'reason': reset})}\n\n".encode())
            if raw is None or reset:
                seq = diag.seq
                self.wfile.write((f"id: {diag.stream_epoch}-{seq}\nevent: state\ndata: "
                                  + json.dumps(server.diag_state(), ensure_ascii=False) + "\n\n").encode())
            self._pump_events(diag.since, diag.wait, seq, diag)

    def _stream_cursor(self, buffer, raw):
        """(seq to resume after, stream_state(), None or ("reset" | "gap", data)); ValueError when malformed."""
        state = buffer.stream_state()
        if raw is None:
            return state["latest_seq"], state, None
        epoch, _, after = raw.rpartition("-")
        after = int(after)
        if epoch != state["stream_epoch"]:
            return state["latest_seq"], state, ("reset", {"reason": "other_process", **state})
        if after < state["oldest_seq"] - 1:
            return after, state, ("gap", {"reason": "cursor_expired", "from": after + 1,
                                          "to": state["oldest_seq"] - 1, **state})
        return after, state, None
