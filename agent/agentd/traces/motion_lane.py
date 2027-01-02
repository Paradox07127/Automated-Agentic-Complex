import threading


class MotionLane:
    def __init__(self, emit=lambda kind, trace_id, **fields: None, cleared=lambda: 0):
        self.emit, self.cleared = emit, cleared
        self._seen = 0
        self.newest = None
        self._runs = {}
        # UserNow, the Spatial loops and the HTTP handlers write from their own threads
        self._lock = threading.Lock()

    def write(self, kind, trace_id, causation_id, attrs, input=False):
        with self._lock:
            if self.cleared() != self._seen:
                self.newest, self._runs, self._seen = None, {}, self.cleared()
            refused = (attrs["behavior_type"], attrs["trigger_event"], attrs["reason"]) if kind == "behavior.refused" else None
            if refused in self._runs:
                self._runs[refused][2] += 1
                return None
            if input:
                for key, (run_trace, run_event, count) in self._runs.items():
                    if count:
                        self.emit("behavior.refused_repeats", run_trace, causation_id=run_event,
                                  attrs=dict(zip(("behavior_type", "trigger_event", "reason"), key), count=count))
                self._runs = {}
            event_id = self.emit(kind, trace_id, causation_id=causation_id, attrs=attrs)
            if refused is not None and event_id is not None:
                self._runs[refused] = [trace_id, event_id, 0]
            if input and event_id is not None:
                self.newest = (trace_id, event_id)
            return event_id
