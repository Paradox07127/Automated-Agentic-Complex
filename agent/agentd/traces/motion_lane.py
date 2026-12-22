"""The motion lane of the T1 trace: user_now's judged inputs and Spatial's motion decisions and feedback, each event
pointing at what caused it."""
from collections import OrderedDict
import threading

STATE_RUNS = 8  # behaviors whose last motion.state is remembered: the base and overlay layers, her reaction, the user's


class MotionLane:
    def __init__(self, emit=lambda kind, trace_id, **fields: None, cleared=lambda: 0):
        """emit(kind, trace_id, **fields) -> event_id or None: AgentdServer._trace. cleared() -> how many times the
        trace store was emptied: after a clear nothing written before points anywhere."""
        self.emit, self.cleared = emit, cleared
        self._seen = 0  # cleared() when last written; the store counts from 0
        # (trace_id, event_id) of the newest input event: signal.changed, stage.changed, a renderer's own motion.state
        self.newest = None
        # (type, event, reason) of each refusal written since the last input -> [trace_id, event_id, repeats since]
        self._runs = {}
        # behavior_id -> [the attrs of its last motion.state written, identical cycle ends left out since]
        self._states = OrderedDict()
        # UserNow, the Spatial loops and the HTTP handlers write from their own threads, each under a lock of its own
        self._lock = threading.Lock()

    def write(self, kind, trace_id, causation_id, attrs, input=False):
        """One event; input True makes it the newest input. Returns its event_id, None when nothing was stored."""
        with self._lock:
            if self.cleared() != self._seen:
                self.newest, self._runs, self._states, self._seen = None, {}, OrderedDict(), self.cleared()
            # a loop sends a cycle end each turn: one the same as its behavior's last state is not written, and
            # motion.state's repeats on the next one counts them
            if kind == "motion.state":
                run = self._states.pop(attrs["behavior_id"], [None, 0])
                if attrs["phase"] == "cycle_end" and run[0] == attrs:
                    run[1] += 1
                    self._states[attrs["behavior_id"]] = run
                    return None
                self._states[attrs["behavior_id"]] = [attrs, 0]
                if len(self._states) > STATE_RUNS:
                    self._states.popitem(last=False)
                if run[1]:
                    attrs = {**attrs, "repeats": run[1]}
            # a held body refuses the same proposal again until an input changes: a refusal is written once per input,
            # also with other events between its repeats, and behavior.refused_repeats counts the rest before the next
            # input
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
            if refused is not None:
                self._runs[refused] = [trace_id, event_id, 0]
            if input and event_id is not None:
                self.newest = (trace_id, event_id)
            return event_id
