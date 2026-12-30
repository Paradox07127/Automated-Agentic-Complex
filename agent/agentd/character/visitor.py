"""The small ink dragons that look in on a character who draws in ink, now and then while the desktop is quiet."""
import random
import time

DRAGONS = 3
FIRST = (20 * 60.0, 60 * 60.0)  # seconds after the start before one may come
BETWEEN = (2 * 3600.0, 4 * 3600.0)  # seconds from one to the next


class Visitor:
    """Publishes {"who": 1 to DRAGONS, "at"} on the feed."""

    def __init__(self, publish, may, clock=time.time, rng=random):
        self._publish, self._may, self._clock, self._rng = publish, may, clock, rng
        self._due = clock() + rng.uniform(*FIRST)
        self._last = None

    def presence(self, value):
        """value: desktop_presence.snapshot's, at each look at the desktop, changed or not."""
        now = self._clock()
        if now < self._due or value["role"]["state"] != "idle" or value["pending"]["waiting"] or not self._may():
            return
        self._due = now + self._rng.uniform(*BETWEEN)
        self._last = self._rng.choice([who for who in range(1, DRAGONS + 1) if who != self._last])
        self._publish("visitor", {"who": self._last, "at": now})
