"""Per-request diagnostics. No utterances, literals, command arguments, hostnames or screenshot data."""
import time
from traces.trace_store import new_trace_id


class Journal:
    def __init__(self, trace):
        self.trace = trace
        self.id = new_trace_id()
        self.started = time.monotonic()
        self.ended = False

    def step(self, stage, status="ok", **attrs):
        if self.ended:
            return
        self.ended = stage == "end"
        if self.trace is None:
            return
        self.trace("live.step", self.id, status=status,
                   attrs={"stage": stage, "elapsed_ms": int((time.monotonic() - self.started) * 1000), **attrs})
