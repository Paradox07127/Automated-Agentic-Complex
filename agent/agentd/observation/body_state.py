"""The renderer's latest body_state (POST /behavior/body_state): who holds her body and where she can go now."""
import threading


def settled(places):
    """places without walk: its ends move with every idle sway of her pose and no decision reads them."""
    return {k: v for k, v in places.items() if k != "walk"}


def content(state):
    """What makes a body_state new: rev, at_ms, facing_yaw and the walk ends aside."""
    return state["holder"], state["blocks"], settled(state["places"])


class BodyState:
    def __init__(self):
        self._lock = threading.Lock()
        self._state = None  # the latest body_state without v and type; None before the first and once the renderer is lost
        self._changes = 0  # how many times who holds her body or what blocks it changed, a lost renderer too

    def update(self, state):
        """Keeps a checked body_state; whether its content differs from the last one's."""
        with self._lock:
            new = self._state is None or content(state) != content(self._state)
            if self._state is None or any(state[k] != self._state[k] for k in ("holder", "blocks")):
                self._changes += 1
            self._state = state
            return new

    def lost(self, at_ms=None):
        """The renderer is lost or connected again: unknown until its next body_state, and no holder of the last one
        holds her body any more. at_ms: when the loss was seen; a body_state the renderer made after it stays."""
        with self._lock:
            if at_ms is not None and self._state is not None and self._state["at_ms"] > at_ms:
                return
            self._state = None
            self._changes += 1

    def read(self):
        """(the latest body_state or None, how many changes of holder or blocks came so far), as one reading."""
        with self._lock:
            return self._state, self._changes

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

    @property
    def facing_yaw(self):
        """Her facing in degrees as C1 `face` has it, +90 facing screen right; None while the renderer reports none."""
        state = self._state
        return None if state is None else state.get("facing_yaw")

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
