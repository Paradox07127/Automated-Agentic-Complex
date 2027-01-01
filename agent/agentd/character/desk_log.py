"""Times are epoch seconds."""
import time

TICK = 60  # seconds between writes of the running span's until: what a crash can take off its end
PURGE_EVERY = 3600


class DeskLog:
    def __init__(self, db, clock=time.time, retention=lambda: None):
        """retention() -> seconds a row is kept, None to keep every row."""
        self.db, self.lock, self.clock, self.retention = db, db.lock, clock, retention
        self._row = None  # of the span that runs while she is visible
        self._ticked = self._purged = None

    def count(self, kind):
        with self.lock:
            now = self.clock()
            self._purge(now)
            self.db.execute("INSERT INTO desk_log (kind, at) VALUES (?, ?)", (kind, now))
            self.db.commit()

    def visible(self, on):
        with self.lock:
            if on == (self._row is not None):
                return
            now = self.clock()
            if on:
                self._purge(now)
                self._start(now)
            else:
                self._until(now)
                self._row = None
            self.db.commit()

    def tick(self):
        with self.lock:
            now = self.clock()
            self._purge(now)
            if self._row is None or self._ticked is not None and now - self._ticked < TICK:
                return
            self._ticked = now
            if not self._until(now):
                self._start(now)
            self.db.commit()

    def running(self):
        """The row of the span that runs, or None."""
        with self.lock:
            return self._row

    def _start(self, now):
        self._row = self.db.execute("INSERT INTO desk_log (kind, at, until) VALUES ('visible', ?, ?)", (now, now)).lastrowid

    def _until(self, now):
        """0 when the span's row was deleted; its id may be a counted touch's by now."""
        return self.db.execute("UPDATE desk_log SET until = ? WHERE id = ? AND kind = 'visible'", (now, self._row)).rowcount

    def _purge(self, now):
        if self._purged is not None and now - self._purged < PURGE_EVERY:
            return
        self._purged = now
        keep = self.retention()
        if keep is not None:
            self.db.execute("DELETE FROM desk_log WHERE COALESCE(until, at) < ?", (now - keep,))
            self.db.commit()
