"""Timing of the live path. Never record prompts, pictures, coordinates, keys or audio."""
from collections import deque
import math
import threading
import time


# Only measurements named here may leave the in-memory ring. Counters never carry action arguments.
_FIRST = frozenset(("submit_to_transcript", "submit_to_acknowledgement", "submit_to_first_frame",
                    "request_to_view", "send_to_first_token", "context_prepare", "submit_to_first_action",
                    "submit_to_point", "submit_to_verified", "submit_to_playback", "video_queue_to_send",
                    "capture_to_upload", "ocr", "visual_measure", "ax_startup", "ax_tree", "ax_retry_wait", "action_preflight"))
_TOTAL = frozenset(("review_wait", "action_to_readback", "action_wait_for_transcript", "native_observe", "verification_wait"))


class Timings:
    """Bounded monotonic intervals in milliseconds. Never compare timestamps from separate processes."""

    def __init__(self, clock=time.monotonic, meter=None, provider=None, model=None):
        """meter: the UsageMeter each provider bill is recorded in as a "live_voice" call, on provider's model."""
        self.clock = clock
        self.meter, self.provider, self.model = meter, provider, model
        self._samples = deque(maxlen=512)
        self._lock = threading.Lock()
        self._turn = self._frame = self._begun = None
        self._durations, self._counts = {}, {}
        # Speech is counted before its turn begins. Only the newest revision not yet begun is kept.
        self._early = (None, {})
        self._usage = {"launches": 0, "frames_received": 0, "images_sent": 0, "image_pixels": 0, "audio_samples": 0,
                       "requests": 0, "responses": 0, "missing_usage": 0, "input_tokens": 0,
                       "image_tokens": 0, "audio_tokens": 0, "output_tokens": 0, "cached_tokens": 0,
                       "transcriptions": 0, "transcription_tokens": 0, "transcription_seconds": 0}

    def begin(self, turn, frame):
        """One active foreground request. Preserve pre-acknowledged media timing of its own picture only."""
        with self._lock:
            self._turn, self._frame = turn, frame
            self._submitted = self.clock()
            self._durations = {}
            self._counts = dict.fromkeys(self._usage, 0)
            self._counts.update(retries=0, stale=0)
            if self._early[0] == turn:
                for key, value in self._early[1].items():
                    self._counts[key] += value
            self._begun, self._early = turn, (None, {})
            if frame is not None:
                for sample in self._samples:
                    if sample["seq"] == frame and sample["name"] in ("video_queue_to_send", "capture_to_upload"):
                        self._durations[sample["name"]] = sample["ms"]

    def summary(self, turn):
        with self._lock:
            if turn is None or turn != self._turn:
                return {}
            self._turn = self._frame = None
            counts = self._counts.copy()
            # Cancellations can finish before the provider's final bill. Do not attribute it to the next request.
            counts["pending_usage"] = max(0, counts["requests"] - counts["responses"])
            return {"timings_ms": self._durations.copy(), "counts": counts}

    def note(self, turn, name):
        with self._lock:
            if turn is not None and turn == self._turn and name in self._counts:
                self._counts[name] += 1

    def count(self, *, turn=None, **items):
        with self._lock:
            for key, value in items.items():
                self._usage[key] += value
                if turn is not None and turn == self._turn and key in self._counts:
                    self._counts[key] += value
            if turn is None or turn == self._turn or self._begun is not None and turn <= self._begun:
                return
            if self._early[0] is None or turn > self._early[0]:
                self._early = (turn, {})
            if turn == self._early[0]:
                for key, value in items.items():
                    self._early[1][key] = self._early[1].get(key, 0) + value

    def charge(self, usage, transcription=False, turn=None, status="completed"):
        """status: the provider's status of the response, as models.usage records it."""
        with self._lock:
            # Provider totals include image and cached tokens. Keep the breakdown without adding
            # it twice, and never attribute an old response to a new foreground request.
            values = {"missing_usage": int(not usage)}
            if transcription:
                values.update(transcriptions=1, transcription_tokens=usage.get("total_tokens", 0))
                if usage.get("type") == "duration":
                    values["transcription_seconds"] = usage.get("seconds", 0)
            else:
                values.update(responses=1, input_tokens=usage.get("input_tokens", 0), output_tokens=usage.get("output_tokens", 0))
                details = usage.get("input_token_details") or {}
                for key in ("cached_tokens", "image_tokens", "audio_tokens"):
                    values[key] = details.get(key, 0)
            for key, value in values.items():
                self._usage[key] += value
                if turn is not None and turn == self._turn:
                    self._counts[key] += value
        if self.meter is not None:
            from types import SimpleNamespace
            if transcription:
                # realtime.py's transcription model; a duration bill has no tokens and records as usage missing
                model = "gpt-transcribe"
                bill = {} if usage.get("type") == "duration" or not usage else {
                    "input_tokens": usage.get("input_tokens", 0), "output_tokens": usage.get("output_tokens", 0),
                    "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
            else:
                # The provider's input_tokens include the cached ones.
                model, cached = self.model, values.get("cached_tokens", 0)
                bill = {} if not usage else {
                    "input_tokens": values["input_tokens"] - cached, "output_tokens": values["output_tokens"],
                    "cache_read_input_tokens": cached, "cache_creation_input_tokens": 0}
            self.meter.record(model, "live_voice", SimpleNamespace(**bill), status, provider=self.provider)

    def usage(self):
        with self._lock:
            return self._usage.copy()

    def final_usage_reader(self, model):
        """A successful socket write may return after the user ends sharing. Keep only the
        numeric counters and their lock, never the session, its frames or the sample ring."""
        totals, lock = self._usage, self._lock

        def snapshot():
            with lock:
                return {"model": model, **totals}

        return snapshot

    def uploaded(self, queued, seq, turn):
        # Sum local work for this exact frame only. Transport between processes is unmeasured.
        elapsed = self.clock() - queued
        self.record("video_queue_to_send", elapsed, seq=seq, turn=turn)
        with self._lock:
            capture = next((s["ms"] for s in reversed(self._samples) if s["seq"] == seq and s["name"] == "capture"), None)
        if capture is not None:
            self.record("capture_to_upload", elapsed + capture / 1000, seq=seq, turn=turn)

    def elapsed(self, name, since, *, seq=None, turn=None):
        self.record(name, self.clock() - since, seq=seq, turn=turn)

    def record(self, name, seconds, *, seq=None, turn=None):
        if not math.isfinite(seconds) or seconds < 0:
            return
        ms = round(seconds * 1000, 2)
        with self._lock:
            self._samples.append({"name": name, "ms": ms, "seq": seq, "turn": turn})
            if self._turn is None or not (turn == self._turn or turn is None and seq is not None and seq == self._frame):
                return
            if name == "send_to_first_token":
                # Includes cold capture, any local evidence preparation and queuing, unlike the socket interval.
                self._durations.setdefault("request_to_first_token", round((self.clock() - self._submitted) * 1000, 2))
            if name in _FIRST:
                self._durations.setdefault(name, ms)
            elif name in _TOTAL:
                self._durations[name] = round(self._durations.get(name, 0) + ms, 2)

    def samples(self):
        with self._lock:
            return list(self._samples)
