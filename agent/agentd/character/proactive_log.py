"""Times are epoch seconds."""
import threading
import time


class ProactiveLog:
    def __init__(self, db, lock=None):
        self.db = db
        self._lock = threading.RLock() if lock is None else lock

    def shown(self, id, channel, trigger, subject, text, offer, reply, at):
        with self._lock, self.db:
            self.db.execute("DELETE FROM proactive_log WHERE shown_at < ?", (at - 30 * 86400,))
            if channel == "thought":
                self.db.execute("UPDATE proactive_log SET outcome = 'ignored', outcome_at = ?"
                                " WHERE channel = 'thought' AND outcome IS NULL AND id != ?", (at, id))
            self.db.execute("INSERT INTO proactive_log (id, channel, trigger, subject, text, offer, reply, shown_at)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text",
                            (id, channel, trigger, subject, text, offer, reply, at))

    def said(self, text, reply_to=None, now=None):
        if reply_to is None:
            return
        now = time.time() if now is None else now
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET outcome = CASE WHEN channel = 'thought' AND reply = ?"
                            " THEN 'accepted' ELSE 'replied' END, outcome_at = ?"
                            " WHERE outcome IS NULL AND channel = ? AND id = ?",
                            (text, now, reply_to["kind"], reply_to["id"]))

    def text(self, kind, id):
        with self._lock:
            row = self.db.execute("SELECT text FROM proactive_log WHERE channel = ? AND id = ?", (kind, id)).fetchone()
        return row and row[0]

    def entry(self, id):
        """(channel, outcome), or None."""
        with self._lock:
            return self.db.execute("SELECT channel, outcome FROM proactive_log WHERE id = ?", (id,)).fetchone()

    def ignore(self, id, now):
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET outcome = 'ignored', outcome_at = ? WHERE id = ? AND outcome IS NULL",
                            (now, id))

    def thoughts_from(self, prefix):
        with self._lock:
            return self.db.execute("SELECT trigger, subject, text, shown_at FROM proactive_log WHERE channel = 'thought'"
                                   " AND trigger LIKE ? ORDER BY shown_at", (prefix + '%',)).fetchall()

    def forget_texts(self, channel):
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET text = '', offer = NULL, reply = NULL"
                            " WHERE channel = ? AND text != ''", (channel,))

    def recent(self, channel, count):
        with self._lock:
            return self.db.execute("SELECT shown_at, text FROM proactive_log WHERE channel = ? AND text IS NOT NULL AND text != ''"
                                   " ORDER BY shown_at DESC LIMIT ?", (channel, count)).fetchall()

    def feedback(self, id, value, now=None):
        now = time.time() if now is None else now
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET outcome = ?, outcome_at = ? WHERE id = ?", (value, now, id))

    def stats(self, days, now=None):
        now = time.time() if now is None else now
        with self._lock:
            rows = self.db.execute("SELECT trigger, COUNT(*), COUNT(*) FILTER (WHERE outcome = 'replied'),"
                                   " COUNT(*) FILTER (WHERE outcome = 'accepted'),"
                                   " COUNT(*) FILTER (WHERE outcome NOT IN ('replied', 'accepted', 'ignored'))"
                                   " FROM proactive_log WHERE shown_at >= ? AND shown_at <= ?"
                                   " GROUP BY trigger", (now - days * 86400, now)).fetchall()
        return {trigger: dict(zip(("shown", "replied", "accepted", "feedback"), counts))
                for trigger, *counts in rows}

    def count_since(self, at):
        with self._lock:
            return self.db.execute("SELECT COUNT(*) FROM proactive_log WHERE shown_at >= ?", (at,)).fetchone()[0]

    def prune(self, now=None):
        now = time.time() if now is None else now
        with self._lock, self.db:
            self.db.execute("DELETE FROM proactive_log WHERE shown_at < ?", (now - 30 * 86400,))
