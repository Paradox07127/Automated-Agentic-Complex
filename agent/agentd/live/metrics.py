"""Timing and usage of the live path. Never record prompts, pictures, coordinates or keys."""
import threading
import time
from types import SimpleNamespace


class Timings:
    """The session's totals, and the durations (ms) and counts of the request it carries out."""

    def __init__(self, meter=None, model=None):
        self.meter, self.model = meter, model
        self._lock = threading.Lock()
        self._turn = None
        self._durations, self._counts = {}, {}
        self._usage = {"drained": 0, "drain_ms": 0, "launches": 0, "frames_received": 0, "images_sent": 0, "image_pixels": 0,
                       "requests": 0, "responses": 0, "missing_usage": 0, "input_tokens": 0,
                       "image_tokens": 0, "output_tokens": 0, "cached_tokens": 0}

    def begin(self, turn):
        with self._lock:
            self._turn, self._submitted = turn, time.monotonic()
            self._durations = {}
            self._counts = {**dict.fromkeys(self._usage, 0), "retries": 0, "stale": 0}

    def summary(self, turn):
        with self._lock:
            if turn is None or turn != self._turn:
                return {}
            self._turn = None
            # Cancellations can finish before the provider's final bill. Do not attribute it to the next request.
            pending = max(0, self._counts["requests"] - self._counts["responses"])
            return {"timings_ms": self._durations, "counts": {**self._counts, "pending_usage": pending}}

    def note(self, turn, name):
        with self._lock:
            if turn is not None and turn == self._turn:
                self._counts[name] += 1

    def count(self, *, turn=None, **items):
        with self._lock:
            for key, value in items.items():
                self._usage[key] += value
                if turn is not None and turn == self._turn:
                    self._counts[key] += value

    def charge(self, usage, turn=None, status="completed", model=None):
        # Provider totals include image and cached tokens: never add the breakdown to them.
        details = usage.get("input_tokens_details") or {}
        spent, said, cached = usage.get("input_tokens", 0), usage.get("output_tokens", 0), details.get("cached_tokens", 0)
        self.count(turn=turn, responses=1, missing_usage=int(not usage), input_tokens=spent, output_tokens=said,
                   cached_tokens=cached, image_tokens=details.get("image_tokens", 0))
        if self.meter is not None:
            bill = {"input_tokens": spent - cached, "output_tokens": said, "cache_read_input_tokens": cached,
                    "cache_creation_input_tokens": 0} if usage else {}
            self.meter.record(model or self.model, "live_voice", SimpleNamespace(**bill), status, provider="openai")

    def usage(self):
        with self._lock:
            return self._usage.copy()

    def elapsed(self, name, since, now=None, *, turn):
        """Keeps the first of a name."""
        now = time.monotonic() if now is None else now
        with self._lock:
            if turn is None or turn != self._turn:
                return
            if name == "send_to_first_token":
                self._durations.setdefault("request_to_first_token", round((now - self._submitted) * 1000, 2))
            self._durations.setdefault(name, round((now - since) * 1000, 2))

    def add(self, name, since, *, turn):
        """Sums the times of a name."""
        ms = (time.monotonic() - since) * 1000
        with self._lock:
            if turn is not None and turn == self._turn:
                self._durations[name] = round(self._durations.get(name, 0) + ms, 2)
