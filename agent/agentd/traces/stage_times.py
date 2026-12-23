from collections import deque
import statistics
import threading
import time

WINDOW = 3600  # seconds of samples a median is over
KEEP = 256
SPANS = {"model.finished": "model", "speech.finished": "tts", "playback.ended": "play", "motion.ended": "motion"}
CONTEXT_FROM = ("input.received", "observation.settled")


class StageTimes:
    def __init__(self, clock=time.monotonic):
        self.clock, self.lock, self.samples = clock, threading.Lock(), {}

    def _add(self, node, ms):
        with self.lock:
            self.samples.setdefault(node, deque(maxlen=KEEP)).append((self.clock(), ms))

    def event(self, kind, status, turn_id, duration_ms, attrs):
        if status != "ok":
            return
        if kind in SPANS and turn_id is not None and duration_ms is not None:
            self._add(SPANS[kind], duration_ms)
        elif kind == "judge.decided" and attrs.get("latency_ms") is not None:
            self._add("judge", attrs["latency_ms"])

    def assembled(self, marks, at):
        start = max((mark for kind, mark in marks if kind in CONTEXT_FROM), default=None)
        if start is not None:
            self._add("ctx", round((at - start) * 1000))

    def diag(self):
        since = self.clock() - WINDOW
        with self.lock:
            recent = {node: [ms for at, ms in kept if at >= since] for node, kept in self.samples.items()}
        return {"window_s": WINDOW, "nodes": {node: {"p50_ms": round(statistics.median(ms)), "n": len(ms)}
                                              for node, ms in recent.items() if ms}}
