"""Timing of the live path. Never record prompts, pictures, coordinates, keys or audio."""
from collections import deque
import threading
import time


class Timings:
    """Bounded in-memory samples, in milliseconds. Frame times are wall times, intervals are monotonic."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self._samples = deque(maxlen=512)
        self._lock = threading.Lock()
        self._usage = {"responses": 0, "input_tokens": 0, "output_tokens": 0, "cached_tokens": 0, "transcription_tokens": 0,
                       "transcription_seconds": 0}

    def charge(self, usage, transcription=False):
        with self._lock:
            if transcription:
                self._usage["transcription_tokens"] += usage.get("total_tokens", 0)
                if usage.get("type") == "duration":
                    self._usage["transcription_seconds"] += usage.get("seconds", 0)
                return
            self._usage["responses"] += 1
            for key in ("input_tokens", "output_tokens"):
                self._usage[key] += usage.get(key, 0)
            self._usage["cached_tokens"] += (usage.get("input_token_details") or {}).get("cached_tokens", 0)

    def usage(self):
        with self._lock:
            return self._usage.copy()

    def elapsed(self, name, since, *, seq=None, turn=None):
        self.record(name, self.clock() - since, seq=seq, turn=turn)

    def record(self, name, seconds, *, seq=None, turn=None):
        with self._lock:
            self._samples.append({"name": name, "ms": round(seconds * 1000, 2), "seq": seq, "turn": turn})

    def samples(self):
        with self._lock:
            return list(self._samples)
