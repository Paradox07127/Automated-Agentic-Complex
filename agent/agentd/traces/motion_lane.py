"""The motion lane of the T1 trace: user_now's judged inputs and Spatial's motion decisions and feedback, each event
pointing at what caused it."""


class MotionLane:
    def __init__(self, emit=lambda kind, trace_id, **fields: None):
        """emit(kind, trace_id, **fields) -> event_id or None: AgentdServer._trace."""
        self.emit = emit
        # (trace_id, event_id) of the newest input event: signal.changed, stage.changed, a renderer's own motion.state
        self.newest = None
        self._refused = None  # (type, event, reason) of the refusal last written while nothing else was
        self._run = None  # [trace_id, event_id, count] of that refusal and of the ones merged into it since

    def write(self, kind, trace_id, causation_id, attrs, input=False):
        """One event; input True makes it the newest input. Returns its event_id, None when nothing was stored."""
        # a held body refuses the base loop's retry every HOLD_RETRY: a run of the same refusal is written once, and
        # behavior.refused_repeats counts the rest once the run ends
        refused = (attrs["behavior_type"], attrs["trigger_event"], attrs["reason"]) if kind == "behavior.refused" else None
        if refused is not None and refused == self._refused:
            self._run[2] += 1
            return None
        if self._run is not None and self._run[2]:
            run_trace, run_event, count = self._run
            self.emit("behavior.refused_repeats", run_trace, causation_id=run_event,
                      attrs=dict(zip(("behavior_type", "trigger_event", "reason"), self._refused), count=count))
        self._refused = refused
        event_id = self.emit(kind, trace_id, causation_id=causation_id, attrs=attrs)
        self._run = None if refused is None else [trace_id, event_id, 0]
        if input and event_id is not None:
            self.newest = (trace_id, event_id)
        return event_id
