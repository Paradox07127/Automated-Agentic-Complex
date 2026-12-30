"""一起看: the window the user picked for her to look at with them, in memory alone."""
import secrets
import threading


class WatchTogether:
    """refused() -> why she may not begin now, or None. changed() is called under the lock at every change. viewer: the Viewer that takes in what the window shows."""

    def __init__(self, refused, changed, viewer):
        self._refused, self._changed, self.viewer = refused, changed, viewer
        self._lock = threading.Lock()
        self._now = None  # {id, window, paused, front}, replaced whole: target() reads it without the lock
        self._ended = None

    def start(self, window):
        """Why not, or None once she looks at `window`, in place of the one before."""
        with self._lock:
            why = self._refused()
            if why is None:
                self._now = {"id": secrets.token_hex(8), "window": window, "paused": False, "front": False}
                self._ended = None
                self.viewer.begin(window)
                self._changed()
            return why

    def seen(self, watch_id, state):
        """What the shell finds of the window: "front", "shown", "away" while it is off the screen, or "gone" for good."""
        with self._lock:
            now = self._now
            if now is None or now["id"] != watch_id:
                return
            if state == "gone":
                return self._end("window_gone")
            found = {**now, "paused": state == "away", "front": state == "front"}
            if found != now:
                self._now = found
                self._changed()

    def stop(self, reason):
        with self._lock:
            if self._now is not None:
                self._end(reason)

    def leave(self, hides):
        """The user excluded what hides(window) names; its title is not shown any longer."""
        with self._lock:
            if self._now is not None and hides(self._now["window"]):
                self._end("window_gone")

    def _end(self, reason):
        self._now, self._ended = None, reason
        self.viewer.end()
        self._changed()

    def target(self):
        """What she looks at now, or None."""
        now = self._now
        return None if now is None or now["paused"] else {"window_id": now["window"]["window_id"], "front": now["front"]}

    def state(self):
        with self._lock:
            now = self._now
            return {"watch": now and {**{key: now[key] for key in ("id", "window", "paused")}, "sees": self.viewer.sees}, "ended": self._ended}

    def is_on(self, watch_id):
        now = self._now
        return now is not None and now["id"] == watch_id
