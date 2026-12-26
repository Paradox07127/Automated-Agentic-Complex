import threading


def settled(places):
    return {k: v for k, v in places.items() if k not in ("walk", "stage")}


class BodyState:
    def __init__(self):
        self._lock = threading.Lock()
        self._state = None  # None before the first and once the renderer is lost
        self._changes = 0

    def update(self, state):
        with self._lock:
            old, self._state = self._state, state
            moved = old is None or any(state[k] != old[k] for k in ("holder", "user_dances", "blocks"))
            self._changes += moved
            return moved or settled(state["places"]) != settled(old["places"])

    def lost(self, at_ms=None):
        with self._lock:
            if at_ms is not None and self._state is not None and self._state["at_ms"] > at_ms:
                return
            self._state = None
            self._changes += 1

    def read(self):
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
    def user_dances(self):
        state = self._state
        return state is not None and state["user_dances"]

    @property
    def places(self):
        state = self._state
        return None if state is None else state["places"]

    @property
    def facing_yaw(self):
        """Degrees, +90 facing screen right; None while the renderer reports none."""
        state = self._state
        return None if state is None else state.get("facing_yaw")

    def diag(self):
        state = self._state
        if state is None:
            return None
        places = state["places"]
        count = lambda items, usable: {"usable": sum(1 for p in items if usable(p)), "total": len(items)}  # noqa: E731
        return {"rev": state["rev"], "holder": state["holder"], "blocks": list(state["blocks"]),
                "floor_seat": places["floor_seat"],
                "window_tops": count(places["window_tops"], lambda p: p["sit"]),
                "edges": count(places["edges"], lambda p: p["reach"])}
