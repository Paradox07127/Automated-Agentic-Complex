"""Times are epoch seconds."""
import time

ANSWERED_IN = 90  # seconds after a line in which what the user says answers it
TOLD = ("text != '' AND shown_at > coalesce((SELECT CAST(value AS REAL) FROM memory_settings WHERE key = 'lines_withheld_until'), 0)")


class ProactiveLog:
    def __init__(self, db):
        self.db, self._lock = db, db.lock
        with self._lock, self.db:  # the names an earlier version gave these
            self.db.execute("UPDATE proactive_log SET trigger = substr(trigger, 8) WHERE trigger LIKE 'signal.%'")
            self.db.execute("UPDATE proactive_log SET trigger = 'stuck' WHERE channel = 'thought' AND trigger = 'blocked'")

    def shown(self, id, channel, trigger, subject, text, offer, reply, at):
        with self.db.expiring(), self.db:
            self.db.execute("DELETE FROM proactive_log WHERE shown_at < ?", (at - 30 * 86400,))
            self.db.execute("UPDATE proactive_log SET outcome = 'ignored', outcome_at = ? WHERE outcome IS NULL AND id != ?", (at, id))
            self.db.execute("INSERT INTO proactive_log (id, channel, trigger, subject, text, offer, reply, shown_at)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text",
                            (id, channel, trigger, subject, text, offer, reply, at))

    def said(self, text, reply_to=None, now=None):
        """The user said text, in reply to one of her lines, or to none: then it answers what she said just before."""
        now = time.time() if now is None else now
        # a line is "ignored" as soon as a newer one shows, and may be answered by name after that
        which, args = ("(outcome IS NULL OR outcome = 'ignored') AND channel = ? AND id = ?", (reply_to["kind"], reply_to["id"])) \
            if reply_to else ("outcome IS NULL AND shown_at >= ?", (now - ANSWERED_IN,))
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET outcome = CASE WHEN channel = 'thought' AND reply = ?"
                            f" THEN 'accepted' ELSE 'replied' END, outcome_at = ? WHERE {which}",
                            (text, now, *args))

    def text(self, kind, id):
        with self._lock:
            row = self.db.execute(f"SELECT text FROM proactive_log WHERE channel = ? AND id = ? AND {TOLD}", (kind, id)).fetchone()
        return row and row[0]

    def session(self, id):
        """The session a thought told of, or None."""
        with self._lock:
            row = self.db.execute(f"SELECT subject FROM proactive_log WHERE channel = 'thought' AND id = ? AND {TOLD}", (id,)).fetchone()
        return row and row[0]

    def entry(self, id):
        """(trigger, outcome), or None."""
        with self._lock:
            return self.db.execute("SELECT trigger, outcome FROM proactive_log WHERE id = ?", (id,)).fetchone()

    def last(self, trigger):
        """When a line of trigger was last shown; 0: never."""
        with self._lock:
            return self.db.execute("SELECT max(shown_at) FROM proactive_log WHERE trigger = ?", (trigger,)).fetchone()[0] or 0

    def count(self, triggers, since):
        with self._lock:
            return self.db.execute(f"SELECT COUNT(*) FROM proactive_log WHERE shown_at >= ? AND trigger IN ({', '.join('?' * len(triggers))})",
                                   (since, *triggers)).fetchone()[0]

    def forget_texts(self, channel, since=0):
        """The ids of its lines since then, as forget_trigger gives them."""
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET text = '', offer = NULL, reply = NULL"
                            " WHERE channel = ? AND text != '' AND shown_at >= ?", (channel, since))
            return [id for id, in self.db.execute("SELECT id FROM proactive_log WHERE channel = ? AND shown_at >= ?",
                                                  (channel, since)).fetchall()]

    def forget_trigger(self, trigger):
        """The ids of its lines, also of those without words: a kill may have come before the inbox let them go."""
        with self._lock, self.db:
            self.db.execute("UPDATE proactive_log SET text = '' WHERE trigger = ? AND text != ''", (trigger,))
            return [id for id, in self.db.execute("SELECT id FROM proactive_log WHERE trigger = ?", (trigger,)).fetchall()]

    def withhold(self):
        """No model hears again of what she has said so far, which may tell of what is gone; the words stay for the user."""
        with self._lock, self.db:
            last = self.db.execute("SELECT max(shown_at) FROM proactive_log").fetchone()[0] or 0
            # repr() keeps every digit, SQLite's own text of a number does not
            self.db.execute("INSERT INTO memory_settings (key, value) VALUES ('lines_withheld_until', ?)"
                            " ON CONFLICT(key) DO UPDATE SET value = excluded.value", (repr(last),))

    def recent(self, count, since=0):
        """[(text, outcome)] of what she said last on her own after since and a model may hear of, newest first."""
        with self._lock:
            return self.db.execute(f"SELECT text, outcome FROM proactive_log WHERE {TOLD} AND shown_at > ?"
                                   " ORDER BY shown_at DESC, rowid DESC LIMIT ?", (since, count)).fetchall()

    def thoughts(self, since, count):
        """[(id, shown_at, text, offer)] of her last thoughts shown after since that a model may hear of, oldest first. What she says in a
        conversation is in its history and not here."""
        with self._lock:
            return self.db.execute(f"SELECT id, shown_at, text, offer FROM proactive_log WHERE {TOLD} AND channel = 'thought'"
                                   " AND shown_at > ? ORDER BY shown_at DESC, rowid DESC LIMIT ?", (since, count)).fetchall()[::-1]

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
        with self.db.expiring(), self.db:
            self.db.execute("DELETE FROM proactive_log WHERE shown_at < ?", (now - 30 * 86400,))
