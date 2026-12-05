"""The renderer's latest body_state (POST /behavior/body_state): who holds her body and where she can go now."""
import threading

CONTENT = ("holder", "blocks", "places")  # rev and at_ms aside


class BodyState:
    def __init__(self):
        self._lock = threading.Lock()
        self._state = None  # the latest body_state without v and type; None before the first and once the renderer is lost
        self.freed = 0  # how many body_states reported her body free (holder null) after a holder, and lost renderers

    def update(self, state):
        """Keeps a checked body_state; whether its content differs from the last one's."""
        with self._lock:
            new = self._state is None or any(state[k] != self._state[k] for k in CONTENT)
            if state["holder"] is None and self._state is not None and self._state["holder"] is not None:
                self.freed += 1
            self._state = state
            return new

    def lost(self):
        """The renderer is lost or connected again: unknown until its next body_state, and no holder of the last one
        holds her body any more."""
        with self._lock:
            self._state = None
            self.freed += 1

    @property
    def known(self):
        return self._state is not None

    @property
    def holder(self):
        state = self._state
        return None if state is None else state["holder"]

    @property
    def blocks(self):
        state = self._state
        return [] if state is None else list(state["blocks"])

    @property
    def places(self):
        state = self._state
        return None if state is None else state["places"]

    def diag(self):
        """/diag/state `behavior.body_state`: null while unknown; the places as counts of usable and reported ones."""
        state = self._state
        if state is None:
            return None
        places = state["places"]
        count = lambda items, usable: {"usable": sum(1 for p in items if usable(p)), "total": len(items)}  # noqa: E731
        return {"rev": state["rev"], "holder": state["holder"], "blocks": list(state["blocks"]),
                "floor_seat": places["floor_seat"],
                "window_tops": count(places["window_tops"], lambda p: p["sit"] or p["climb"]),
                "edges": count(places["edges"], lambda p: p["reach"])}
