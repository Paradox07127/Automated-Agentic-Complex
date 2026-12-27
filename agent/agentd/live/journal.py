"""Per-request diagnostics. No utterances, literals, command arguments, hostnames or screenshot data."""
import time
from traces.trace_store import new_trace_id


class Journal:
    def __init__(self, trace, timings=None, turn=None, spoken=None, provisional=False):
        self.trace = trace
        self.id = new_trace_id()
        self.run_id = "live-" + self.id  # the one desktop run of the whole request
        self.started, self.began = time.monotonic(), time.time() * 1000
        self.ended = False
        self.timings, self.turn = timings, turn
        self.provisional = provisional
        self.spoken = spoken
        self.first_input = self.first_answer = self.last_input = None
        self.dropped = 0
        self.playback = False
        self.reviewing = None
        if timings is not None:
            timings.begin(turn)

    def dispatched(self, now):
        self.last_input = now
        if self.first_input is None:
            self.first_input = now
            if self.spoken:
                self.step("dispatch", draft_to_first_input_ms=round((now - self.spoken) * 1000, 2))

    def answering(self):
        if self.spoken and self.first_answer is None:
            self.first_answer = time.monotonic()
            self.step("answer", draft_to_first_answer_ms=round((self.first_answer - self.spoken) * 1000, 2))

    def elapsed(self, name, since=None):
        if self.timings is not None:
            self.timings.elapsed(name, self.started if since is None else since, turn=self.turn)

    def add(self, name, since):
        if self.timings is not None:
            self.timings.add(name, since, turn=self.turn)

    def reviewed(self):
        if self.reviewing is not None:
            self.add("review_wait", self.reviewing)
            self.reviewing = None

    def native(self, result):
        if self.timings is None:
            return
        for name in ("ax_startup", "ax_tree", "ax_retry_wait"):
            value = result.get(name + "_ms")
            if type(value) in (float, int) and 0 <= value <= 60000:
                self.elapsed(name, time.monotonic() - value / 1000)
                if name == "ax_retry_wait":
                    self.timings.note(self.turn, "retries")

    def heard(self, started):
        if self.playback:
            return
        self.playback = True
        if started:
            self.elapsed("submit_to_playback")
        if self.trace is not None and (self.ended or not started):
            self.trace("live.step", self.id, status="ok" if started else "failed",
                       attrs={"stage": "playback", "elapsed_ms": int((time.monotonic() - self.started) * 1000)})

    def step(self, stage, status="ok", **attrs):
        if self.ended:
            return
        self.ended = stage == "end"
        if self.ended:
            attrs["dropped_steps"] = self.dropped
        if self.timings is not None:
            if stage == "receipt" and attrs.get("reason") in ("stale_snapshot", "target_changed"):
                self.timings.note(self.turn, "stale")
            if self.ended:
                attrs.setdefault("dispatched", 0)
                attrs.setdefault("verified", 0)
                self.reviewed()
                attrs.update(self.timings.summary(self.turn))
        if self.trace is None:
            return
        self.trace("live.step", self.id, status=status,
                   attrs={"stage": stage, "elapsed_ms": int((time.monotonic() - self.started) * 1000), **attrs})
