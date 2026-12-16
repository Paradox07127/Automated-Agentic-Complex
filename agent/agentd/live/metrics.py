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
        self._usage = {"launches": 0, "frames_received": 0, "images_sent": 0, "image_pixels": 0, "audio_samples": 0,
                       "requests": 0, "responses": 0, "missing_usage": 0, "input_tokens": 0,
                       "image_tokens": 0, "audio_tokens": 0, "output_tokens": 0, "cached_tokens": 0,
                       "transcriptions": 0, "transcription_tokens": 0, "transcription_seconds": 0}

    def count(self, **items):
        with self._lock:
            for key, value in items.items():
                self._usage[key] += value

    def charge(self, usage, transcription=False):
        with self._lock:
            # A cancelled request may still cost tokens. Do not treat a missing bill as a free response.
            if not usage:
                self._usage["missing_usage"] += 1
            if transcription:
                self._usage["transcriptions"] += 1
                self._usage["transcription_tokens"] += usage.get("total_tokens", 0)
                if usage.get("type") == "duration":
                    self._usage["transcription_seconds"] += usage.get("seconds", 0)
                return
            self._usage["responses"] += 1
            for key in ("input_tokens", "output_tokens"):
                self._usage[key] += usage.get(key, 0)
            details = usage.get("input_token_details") or {}
            for key in ("cached_tokens", "image_tokens", "audio_tokens"):
                self._usage[key] += details.get(key, 0)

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
