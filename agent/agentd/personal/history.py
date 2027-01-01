from contextlib import nullcontext
import json
import re
import time
import uuid

from brain.markers import MARKER
from character_agent.services.jobs import JobStore
from personal.quotes import forget_quotes

COLUMNS = ("id", "event_id", "turn_id", "source", "character_id", "persona_revision", "user_text", "reply",
           "state", "started_at", "ended_at", "raw_reply")
SHOWN = ", ".join("CASE WHEN h.resume_run_id IS NULL THEN h.user_text ELSE '' END" if c == "user_text" else "h." + c
                  for c in COLUMNS)
SOURCES = ("text", "voice", "proactive", "announce", "ritual", "gift", "tap")
MODEL_REPLY = "CASE WHEN state = 'interrupted' THEN COALESCE(raw_reply, reply) ELSE reply END"
MODEL_COLUMNS = ", ".join(MODEL_REPLY if c == "reply" else "h." + c for c in COLUMNS)
SELECT = f"SELECT {MODEL_COLUMNS} FROM history_turns h"
PAGE_MAX = 200
WINDOW_EVENT_CHARS = 8000
HEARD = "state IN ('completed', 'interrupted')"
FINISHED = "event_id NOT IN (SELECT value FROM json_each(?))"
PILOT = "pilot"  # the source of what the user said to a program that drove her: no part of her memory
# A ready-made line has no persona revision. No line has the source ritual any more; of the stored ones only a day's report told more than a greeting.
EXCHANGE = ("persona_revision IS NOT NULL AND source != 'tap'"
            """ AND (source != 'ritual' OR user_text LIKE '<event kind="report"%')""")
RUNNING = "running:"
QUOTE = "quote:"  # + event id -> {"text", "app"}: what the user had selected
OPENED_FOR = "opened-for:"  # + character id -> "<topic archived while active> <topic opened in its place>"
SHOWED = "shown:"  # + event id -> what the button that sent user_text, which she wrote, showed of it
EMOTE = "emote:"  # + event id -> the id of the emote whose meaning user_text is
PILOTED = "pilot:"  # + topic -> ["name of the program the user talks to there", the topic they came from, its Pilot.talk]
TOOK_UP = "took-up:"  # + event id -> turn id of the message before, which her reply answers too
QUOTED = f"(SELECT value FROM conversation_settings WHERE key = '{QUOTE}' || h.event_id)"
TOKEN = re.compile("[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+|[0-9a-z]+")


def terms(text):
    out = []
    for run in TOKEN.findall(text.lower()):
        if run[0].isascii() or len(run) == 1:
            out.append(run)
        else:
            out.extend(run[i:i + 2] for i in range(len(run) - 1))
    return out


def match_query(text, among=" OR "):
    """An FTS5 MATCH for any of text's terms, or with among " AND " for all; None when it has none."""
    words = dict.fromkeys(terms(text))
    return among.join(f'"{word}"' for word in words) if words else None


def is_conversation_id(ident):
    return isinstance(ident, str) and re.fullmatch(r'[0-9a-f]{32}', ident) is not None


def forget_index(db, run_ids, *, conversation_id):
    """What an earlier version kept of the results of these runs, and which job had them. Runs in the caller's transaction."""
    where = 'conversation_id=? OR run_id IN (SELECT value FROM json_each(?))'
    targets = conversation_id, json.dumps(list(run_ids))
    db.execute(f'DELETE FROM personal_delivery_events WHERE delivery_id IN (SELECT delivery_id FROM personal_deliveries WHERE {where})', targets)
    db.execute(f'DELETE FROM personal_deliveries WHERE {where}', targets)
    db.execute(f'DELETE FROM personal_job_runs WHERE {where}', targets)


def joined(before, text):
    """Two messages that one reply answers; one sent again is there once."""
    return before if ("\n" + before).endswith("\n" + text) else before + "\n" + text


def _title_of(user_text):
    return user_text.strip().splitlines()[0][:80]


class History:
    def __init__(self, db, clock=time.time, *, character_id):
        self.db, self.lock, self.clock = db, db.lock, clock
        self.unfinished = set()
        self.conversations = Conversations(self, character_id)

    def _running(self):
        return json.dumps(list(self.unfinished))

    def record(self, *, turn_id, source, character_id, persona_revision, user_text, reply, state, started_at,
               raw_reply=None, conversation_id=None, resume_run_id=None, unfinished=False, quote=None, shown=None, took_up=None,
               emote=None):
        event_id = str(uuid.uuid4())
        with self.lock, self.db:
            row_id = self.db.execute(
                f"INSERT INTO history_turns ({', '.join(COLUMNS[1:])}, resume_run_id) VALUES ({', '.join('?' * 12)})",
                (event_id, turn_id, source, character_id, persona_revision, user_text, reply, state,
                 started_at, self.clock(), raw_reply, resume_run_id)).lastrowid
            conversation_id = conversation_id or self.conversations._active(character_id)
            self.db.execute("INSERT INTO conversation_turns VALUES(?,?)", (event_id, conversation_id))
            if quote:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (QUOTE + event_id, json.dumps(quote, ensure_ascii=False)))
            if shown is not None:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (SHOWED + event_id, shown))
            if took_up is not None:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (TOOK_UP + event_id, took_up))
            if emote is not None:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (EMOTE + event_id, emote))
            self._index(row_id, event_id, user_text, state, reply, raw_reply)
            if unfinished:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (RUNNING + event_id, ""))
                self.unfinished.add(event_id)
            else:
                self._title(conversation_id, source, user_text)
        return event_id

    def _index(self, row_id, event_id, user_text, state, reply, raw_reply):
        if state in ("completed", "interrupted"):
            heard = raw_reply if state == "interrupted" and raw_reply is not None else reply
            self.db.execute("INSERT OR REPLACE INTO history_fts (rowid, body) VALUES (?, ?)",
                            (row_id, " ".join(terms(f"{self._asked(event_id, user_text)} {heard}"))))

    def _title(self, conversation_id, source, user_text):
        if source in ("text", "voice") and user_text.strip():
            self.db.execute("UPDATE conversations SET title=?,revision=revision+1 WHERE id=? AND title='新对话'",
                            (_title_of(user_text), conversation_id))

    def progress(self, event_id, reply, raw_reply):
        with self.lock, self.db:
            self.db.execute("UPDATE history_turns SET reply = ?, raw_reply = ?, ended_at = ? WHERE event_id = ?"
                            " AND state = 'failed'", (reply, raw_reply, self.clock(), event_id))

    def finish(self, event_id, *, persona_revision, reply, state, raw_reply=None):
        with self.lock, self.db:
            self.unfinished.discard(event_id)
            self.db.execute("DELETE FROM conversation_settings WHERE key = ?", (RUNNING + event_id,))
            row = self.db.execute("UPDATE history_turns SET persona_revision = ?, reply = ?,"
                                  " state = CASE state WHEN 'failed' THEN ? ELSE state END, ended_at = ?,"
                                  " raw_reply = ? WHERE event_id = ?"
                                  " AND (state = 'failed' OR state = 'cancelled' AND user_text != '')"
                                  " RETURNING id, user_text, source, state",
                                  (persona_revision, reply, state, self.clock(), raw_reply,
                                   event_id)).fetchone()
            if row is None:
                return
            row_id, user_text, source, state = row
            self._index(row_id, event_id, user_text, state, reply, raw_reply)
            linked = self.db.execute("SELECT conversation_id FROM conversation_turns WHERE event_id = ?",
                                     (event_id,)).fetchone()
            if linked is not None:
                self._title(linked[0], source, user_text)

    def recover(self):
        """Call only before this process begins a row."""
        with self.lock, self.db:
            rows = self.db.execute("SELECT h.turn_id, h.source FROM history_turns h JOIN conversation_settings s"
                                   " ON s.key = ? || h.event_id WHERE h.state = 'failed' ORDER BY h.id",
                                   (RUNNING,)).fetchall()
            self.db.execute("DELETE FROM conversation_settings WHERE key GLOB ?", (RUNNING + "*",))
            piloted = self.db.execute("SELECT value FROM conversation_settings WHERE key GLOB 'active:*'").fetchall()
        for ident, in piloted:  # no program drives her yet
            self.conversations.go_home(ident)
        return rows

    def _taken_up(self, event_id):
        """(event_id, turn_id, user_text, started_at) of each message the row's reply answers too, the last first. Holding the lock."""
        found, seen = [], {event_id}
        while True:
            # A turn id can occur in more than one topic. Follow only an unambiguous link in this one.
            rows = self.db.execute(
                "SELECT h.event_id, h.turn_id, h.user_text, h.started_at FROM conversation_settings s JOIN history_turns h ON h.turn_id=s.value"
                " JOIN conversation_turns t USING(event_id) WHERE s.key=?"
                " AND t.conversation_id=(SELECT conversation_id FROM conversation_turns WHERE event_id=?) LIMIT 2",
                (TOOK_UP + event_id, event_id)).fetchall()
            if len(rows) != 1 or rows[0][0] in seen:
                return found
            found += rows
            event_id = rows[0][0]
            seen.add(event_id)

    def _asked(self, event_id, user_text):
        """The row's message after the ones it took up, as her engine was given them. Holding the lock."""
        messages = [user_text, *(text for _, _, text, _ in self._taken_up(event_id))]
        before = messages.pop()
        for text in reversed(messages):
            before = joined(before, text) if before else text
        return before

    def window(self, character_id, max_turns, names, *, conversation_id=None):
        """The user's last max_turns turns with the newest WINDOW_EVENT_CHARS of events among them, oldest first; quote is what the user had
        selected for a message."""
        turns, chars, asked = [], 0, 0
        with self.lock:
            topic = conversation_id or self.conversations._selected(character_id)
            # The API refuses an empty assistant turn before the last message.
            for event_id, turn_id, source, cid, user_text, reply, quote in self.db.execute(
                    f"SELECT event_id, turn_id, source, character_id, user_text, COALESCE(raw_reply, reply), {QUOTED}"
                    f" {self.conversations._from_topic(topic)} AND ({HEARD} OR state = 'failed' AND {FINISHED}) AND {EXCHANGE}"
                    " AND TRIM(COALESCE(raw_reply, reply), char(32, 9, 10, 13, 12288)) != ''"
                    " ORDER BY h.id DESC", (topic, self._running())):
                said = source in ("text", "voice")
                if not said:
                    chars += len(user_text) + len(reply)
                    if chars > WINDOW_EVENT_CHARS:
                        continue
                if cid != character_id:
                    reply = f"(said by {names.get(cid, cid)}) {reply}"
                user = {"role": "user", "content": self._asked(event_id, user_text), **({"quote": json.loads(quote)["text"]} if quote else {})}
                turns.append((turn_id, [user, {"role": "assistant", "content": reply}]))
                asked += said
                if asked == max_turns:
                    break
        return turns[::-1]

    def exchanges(self, character_id, count):
        """[(started_at, what the user said or "" where the app wrote it, her reply)] of the last count turns of the user's in the
        conversation, oldest first."""
        with self.lock:
            topic = self.conversations._selected(character_id)
            rows = self.db.execute(
                f"SELECT started_at, event_id, CASE WHEN resume_run_id IS NULL THEN user_text ELSE '' END, {MODEL_REPLY}"
                f" {self.conversations._from_topic(topic)} AND {HEARD} AND source IN ('text', 'voice')"
                " ORDER BY h.id DESC LIMIT ?", (topic, count)).fetchall()
            return [(at, text and self._asked(event_id, text), reply) for at, event_id, text, reply in reversed(rows)]

    def page(self, before=None, limit=50):
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
        where, args = ("", ()) if before is None else (" AND h.id < ?", (before,))
        with self.lock:
            rows = self.db.execute(f"SELECT {MODEL_COLUMNS}, t.conversation_id FROM history_turns h"
                                   f" LEFT JOIN conversation_turns t ON t.event_id = h.event_id WHERE h.{FINISHED}{where}"
                                   " ORDER BY h.id DESC LIMIT ?", (self._running(), *args, limit + 1)).fetchall()
        rows = [dict(zip((*COLUMNS, "conversation_id"), row)) for row in rows]
        return rows[:limit], (rows[limit - 1]["id"] if len(rows) > limit else None)

    def retract(self, turn_id):
        with self.lock, self.db:
            self.db.forget_copies()
            forget_quotes(self.db, {turn_id})
            self.db.executemany("DELETE FROM conversation_settings WHERE key IN"
                                " (SELECT ? || event_id FROM history_turns WHERE turn_id = ?)", [(key, turn_id) for key in (QUOTE, SHOWED, TOOK_UP, EMOTE)])
            said = self.db.execute("SELECT t.conversation_id, h.user_text FROM history_turns h JOIN conversation_turns t"
                                   " USING (event_id) WHERE h.turn_id = ? AND h.source IN ('text', 'voice')",
                                   (turn_id,)).fetchall()
            self.db.executemany("UPDATE conversations SET title='新对话',revision=revision+1 WHERE id=? AND title=?",
                                [(ident, _title_of(text)) for ident, text in said if text.strip()])
            self.db.execute("UPDATE history_turns SET state = 'cancelled', user_text = '', reply = '', raw_reply = NULL WHERE turn_id = ?",
                            (turn_id,))
            self.db.execute("DELETE FROM history_fts WHERE rowid IN (SELECT id FROM history_turns WHERE turn_id = ?)",
                            (turn_id,))
            # A later message that took this one up is found by its words too.
            for row in self.db.execute("SELECT h.id, h.event_id, h.user_text, h.state, h.reply, h.raw_reply FROM history_turns h"
                                       " JOIN conversation_turns t USING (event_id) JOIN conversation_settings s ON s.key = ? || h.event_id"
                                       " WHERE t.conversation_id IN (SELECT conversation_id FROM conversation_turns JOIN history_turns"
                                       " USING (event_id) WHERE turn_id = ?)", (TOOK_UP, turn_id)).fetchall():
                self._index(*row)

    def interrupt(self, turn_id, told, cut=False):
        """Her reply was cut: its row keeps told, all the user took in of it, and is cancelled while that is nothing. cut: also a
        cancelled row, unless its words were taken back. Whether there is such a row."""
        with self.lock, self.db:
            rows = self.db.execute(
                "UPDATE history_turns SET raw_reply = ?,"
                " state = CASE WHEN state = 'failed' THEN state WHEN ? = '' THEN 'cancelled' ELSE 'interrupted' END"
                " WHERE turn_id = ? AND (state != 'cancelled' OR ? AND user_text != '') RETURNING id, event_id, user_text, state",
                (told, told, turn_id, cut)).fetchall()
            for row_id, event_id, user_text, state in rows:
                self.db.execute("DELETE FROM history_fts WHERE rowid = ?", (row_id,))
                self._index(row_id, event_id, user_text, state, "", told)
        return bool(rows)

    def awaited_scopes(self):
        """What the user gave to scheduled work, or to a job that has not ended."""
        with self.lock:
            return {row[0] for row in self.db.execute("SELECT scope_id FROM timed UNION SELECT json_extract(payload,'$.scope_id') FROM personal_jobs "
                                                      "WHERE state IN ('queued','running')")} - {None}

    def newest(self, turn_ids):
        """turn id -> the newest row of the turn, as a model reads it."""
        with self.lock:
            rows = [dict(zip(COLUMNS, row)) for row in self.db.execute(
                f"{SELECT} WHERE turn_id IN (SELECT value FROM json_each(?)) ORDER BY id", (json.dumps(list(turn_ids)),))]
            return {row["turn_id"]: {**row, "user_text": self._asked(row["event_id"], row["user_text"])} for row in rows}

    def search(self, query, character_id, k):
        match = match_query(query)
        if match is None:
            return []
        with self.lock:
            rows = self.db.execute(
                f"SELECT h.id, h.turn_id, h.character_id, h.source, h.user_text, {MODEL_REPLY}, h.started_at"
                " FROM history_fts JOIN history_turns h ON h.id = history_fts.rowid"
                f" WHERE history_fts MATCH ? AND {HEARD} AND h.source != '{PILOT}' AND h.character_id = ? ORDER BY bm25(history_fts) LIMIT ?",
                (match, character_id, k)).fetchall()
        return [dict(zip(("id", "turn_id", "character_id", "source", "user_text", "reply", "started_at"), row))
                for row in rows]

    def find(self, query, character_id, limit=20):
        words = set(TOKEN.findall(query.lower()))
        # The index has a run in pairs of characters: one alone is only looked for in the turns that have the other words.
        match = match_query(" ".join(w for w in words if w.isascii() or len(w) > 1) or query, " AND ")
        if match is None:
            return []
        columns, found = ("turn_id", "conversation_id", "user_text", "reply", "started_at"), []
        ascii_words = {word for word in words if word.isascii()}
        phrases = words - ascii_words
        with self.lock:
            for row in self.db.execute(
                f"SELECT h.turn_id, t.conversation_id, CASE WHEN h.source IN ('text', 'voice', '{PILOT}') AND h.resume_run_id IS NULL"
                " THEN h.user_text ELSE '' END, h.reply, h.started_at, h.event_id FROM history_fts"
                " JOIN history_turns h ON h.id = history_fts.rowid JOIN conversation_turns t ON t.event_id = h.event_id"
                f" WHERE history_fts MATCH ? AND h.{FINISHED} AND h.character_id = ? ORDER BY history_fts.rowid DESC",
                (match, self._running(), character_id)):
                turn = dict(zip(columns, row))
                turn["user_text"] = turn["user_text"] and self._asked(row[-1], turn["user_text"])
                # FTS pairs can occur far apart, even on opposite sides of the exchange.
                shown = f"{turn['user_text']} {turn['reply']}".lower()
                if all(phrase in shown for phrase in phrases) and (not ascii_words or ascii_words.issubset(TOKEN.findall(shown))):
                    found.append(turn)
                    if len(found) == limit:
                        break
        return found


class Conversations:
    def __init__(self, history, character_id):
        self.history = history
        self.db, self.lock = history.db, history.lock
        self.character_id = character_id
        if character_id is not None:
            with self.lock, self.db:
                self._active(character_id)

    def _selected(self, character_id):
        row = self.db.execute("SELECT value FROM conversation_settings WHERE key=?", ('active:' + character_id,)).fetchone()
        return row[0] if row else None

    def _active(self, character_id):
        selected = self._selected(character_id)
        return self._create('新对话', character_id) if selected is None else selected

    @property
    def active(self):
        with self.lock, self.db:
            return self._active(self.character_id) if self.character_id is not None else None

    def _create(self, title, character_id):
        ident = uuid.uuid4().hex
        self.db.execute("INSERT INTO conversations(id,title,created_at,character_id) VALUES(?,?,?,?)",
                        (ident, title, self.history.clock(), character_id))
        self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)", ('active:' + character_id, ident))
        return ident

    def _pilot(self, ident):
        """[the program's name, the topic the user came from, whose talk it is] of a program's topic, or None."""
        row = self.db.execute("SELECT value FROM conversation_settings WHERE key=?", (PILOTED + ident,)).fetchone()
        return json.loads(row[0]) if row else None

    def pilot_of(self, ident):
        """The program the user talks to in that topic, or None: she herself."""
        with self.lock:
            return (self._pilot(ident) or [None])[0]

    def open_pilots(self, name, talk):
        """Makes the topic of that Pilot.talk the active one, named after the program when it is new, and notes the one to go back to."""
        with self.lock, self.db:
            character = self.character_id
            before = self._active(character)
            home = (self._pilot(before) or [None, before])[1]
            row = self.db.execute("SELECT c.id FROM conversations c JOIN conversation_settings s ON s.key=?||c.id WHERE c.character_id=?"
                                  " AND NOT c.archived AND json_extract(s.value,'$[2]')=? ORDER BY c.created_at DESC LIMIT 1",
                                  (PILOTED, character, talk)).fetchone()
            ident = row[0] if row else self._create(self.title(name), character)
            self.db.executemany("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)",
                                [('active:' + character, ident), (PILOTED + ident, json.dumps([name, home, talk], ensure_ascii=False))])
        return ident

    def go_home(self, ident):
        """Leaves a program's topic for the one the user came from, when it is still the active one -> the topic they are in then, else None."""
        with self.lock, self.db:
            pilot = self._pilot(ident)
            row = self.db.execute("SELECT character_id FROM conversations WHERE id=?", (ident,)).fetchone()
            if pilot is None or row is None or self._selected(row[0]) != ident:
                return None
            if self.db.execute("SELECT 1 FROM conversations WHERE id=? AND NOT archived", (pilot[1],)).fetchone():
                self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)", ('active:' + row[0], pilot[1]))
                return pilot[1]
            return self._create('新对话', row[0])

    @staticmethod
    def title(value):
        if not 0 < len(value.strip()) <= 80: raise ValueError('invalid_title')
        return value.strip()

    def create(self, title='新对话', character_id=None):
        title = self.title(title)
        with self.lock, self.db:
            return self.get(self._create(title, character_id or self.character_id))

    def _rows(self, where, value):
        with self.lock:
            cursor = self.db.execute(
                "SELECT c.*, COALESCE(MAX(h.ended_at),c.created_at) AS updated_at, COUNT(h.id) AS turn_count,"
                " s.value IS c.id AS active, (SELECT COALESCE(NULLIF(last.reply,''),last.user_text)"
                " FROM conversation_turns t JOIN history_turns last USING(event_id) WHERE t.conversation_id=c.id"
                f" AND last.{FINISHED} ORDER BY last.id DESC LIMIT 1) AS preview,"
                f" (SELECT json_extract(value,'$[0]') FROM conversation_settings WHERE key='{PILOTED}' || c.id) AS pilot FROM conversations c"
                " LEFT JOIN conversation_settings s ON s.key='active:' || c.character_id"
                " LEFT JOIN conversation_turns t ON t.conversation_id=c.id LEFT JOIN history_turns h ON h.event_id=t.event_id"
                f" AND h.{FINISHED} WHERE {where} GROUP BY c.id ORDER BY c.pinned DESC,updated_at DESC,c.id",
                (self.history._running(), self.history._running(), value))
            keys = [c[0] for c in cursor.description]
            rows = [dict(zip(keys, row)) for row in cursor]
        for row in rows:
            shown = MARKER.sub('', row['preview'] or '')
            row['preview'] = ' '.join(shown.split())[:60]
            for flag in ('active', 'pinned', 'archived'):
                row[flag] = bool(row[flag])
        return rows

    def list(self, character_id=None):
        character_id = character_id or self.character_id
        if character_id is not None and character_id == self.character_id:
            with self.lock, self.db:
                self._active(character_id)
        return self._rows('c.character_id=?', character_id)

    def get(self, ident):
        return next(iter(self._rows('c.id=?', ident)), None)

    def exists(self, ident):
        with self.lock:
            return self.db.execute('SELECT 1 FROM conversations WHERE id=?', (ident,)).fetchone() is not None

    def accepts_run(self, ident):
        """False once the conversation is deleted, unless a job of it still runs."""
        with self.lock:
            return not is_conversation_id(ident) or self.has_live_job(ident) or self.exists(ident)

    def owners_of_turns(self, turn_ids):
        """A diagnostic can link to a topic only when the turn id identifies just one."""
        turn_ids = list(turn_ids)
        with self.lock:
            rows = self.db.execute("SELECT h.turn_id, c.id FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id "
                "JOIN conversations c ON c.id=t.conversation_id WHERE h.turn_id IN (" + ",".join("?" * len(turn_ids)) + ") "
                "GROUP BY h.turn_id HAVING MIN(c.id)=MAX(c.id)", turn_ids).fetchall()
        return dict(rows)

    def unread_owners(self, copies):
        """(Line id, displayed words) -> topic for unambiguous copies of lines only that answer nothing the user said."""
        if not copies:
            return {}
        with self.lock:
            rows = self.db.execute("SELECT h.turn_id, t.conversation_id, h.reply FROM history_turns h"
                                   " JOIN conversation_turns t USING(event_id)"
                                   " WHERE h.turn_id IN (SELECT value FROM json_each(?))"
                                   f" GROUP BY h.turn_id HAVING count(*)=1 AND (h.source='proactive' OR h.source='{PILOT}' AND h.user_text='')",
                                   (json.dumps(list({ident for ident, _ in copies})),)).fetchall()
        # History trims the final text. The bubble keeps the spaces around the same words.
        owners = {(ident, reply): topic for ident, topic, reply in rows if reply}
        return {(ident, text): owner for ident, text in copies if (owner := owners.get((ident, text.strip())))}

    def _from_topic(self, ident):
        """Caller holds the lock. Walk history backwards only when a page of this topic is likely
        closer than the cost of reading the topic through its index. The link insertion order is a
        hint for the plan alone. The result and its cursor always use history_turns.id."""
        span = self.db.execute(
            "SELECT (SELECT MAX(id) FROM history_turns) - id FROM history_turns WHERE event_id="
            "(SELECT event_id FROM conversation_turns WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1 OFFSET ?)",
            (ident, PAGE_MAX)).fetchone()
        dense = span and self.db.execute("SELECT 1 FROM conversation_turns WHERE conversation_id=? LIMIT 1 OFFSET ?",
                                         (ident, span[0])).fetchone()
        join = "CROSS JOIN" if dense else "JOIN"
        return f"FROM history_turns h {join} conversation_turns t USING(event_id) WHERE t.conversation_id=?"

    def turns(self, ident, before=None, limit=100, model=False):
        if not 1 <= limit <= PAGE_MAX or before is not None and before < 1: raise ValueError('invalid_cursor')
        columns = SHOWN.replace("h.reply", MODEL_REPLY) if model else SHOWN
        with self.lock:
            if not self.exists(ident):
                raise ValueError('unknown_conversation')
            bound, args = ("", ()) if before is None else (" AND h.id<?", (before,))
            cursor = self.db.execute(
                f"SELECT {columns}, (SELECT value FROM conversation_settings WHERE key = '{EMOTE}' || h.event_id), {QUOTED} {self._from_topic(ident)} AND h.{FINISHED}{bound} ORDER BY h.id DESC LIMIT ?",
                (ident, self.history._running(), *args, limit + 1))
            rows = [{**dict(zip(COLUMNS, row)), 'quote': row[-1] and json.loads(row[-1]), **({'emote': row[-2]} if row[-2] else {})}
                    for row in cursor.fetchall()]
        return {'turns': list(reversed(rows[:limit])), 'before': rows[limit - 1]['id'] if len(rows) > limit else None}

    def users_words(self, ident):
        """[(text, Unix seconds)] of what the user last typed, said or read on the button that sent it in a conversation, the running turns too, oldest first."""
        with self.lock:
            rows = self.db.execute(
                "SELECT COALESCE((SELECT value FROM conversation_settings WHERE key = ? || h.event_id), h.user_text) AS words, h.started_at"
                f" {self._from_topic(ident)} AND h.source IN ('text', 'voice', '{PILOT}')"
                " AND h.resume_run_id IS NULL AND words != '' ORDER BY h.id DESC LIMIT 6", (SHOWED, ident)).fetchall()
        return rows[::-1]

    def turn(self, ident, turn_id, states=None, model=False):
        among = "" if states is None else " AND h.state IN (" + ",".join("?" * len(states)) + ")"
        columns = SHOWN.replace("h.reply", MODEL_REPLY) if model else SHOWN
        with self.lock:
            row = self.db.execute("SELECT " + columns + " FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id"
                                  " WHERE t.conversation_id=? AND h.turn_id=? AND h." + FINISHED + among +
                                  " ORDER BY h.id DESC LIMIT 1",
                                  (ident, turn_id, self.history._running(), *(states or ()))).fetchone()
        return dict(zip(COLUMNS, row)) if row else None

    def has_live_job(self, ident):
        """Caller holds the lock."""
        return self.db.execute("SELECT 1 FROM personal_jobs WHERE conversation_id=? AND state IN ('queued','running') LIMIT 1",
                               (ident,)).fetchone() is not None

    def update(self, ident, body, *, activate=False, speaking=False):
        """speaking: a line of hers may still be stored in the active topic, which stays then."""
        if not activate and len(body) < 2:
            raise ValueError('invalid_conversation_update')
        changes = {key: body[key] for key in ('title', 'pinned', 'archived') if key in body}
        if 'title' in changes: changes['title'] = self.title(changes['title'])
        with self.lock, self.db:
            row = self.db.execute('SELECT revision,archived,character_id FROM conversations WHERE id=?', (ident,)).fetchone()
            if row is None: raise ValueError('unknown_conversation')
            revision, archived, character_id = row
            if revision != body['expected_version']: raise ValueError('version_conflict')
            active_key = 'active:' + character_id
            if activate:
                if archived: raise ValueError('archived')
                self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)", (active_key, ident))
            else:
                for key, value in changes.items():
                    self.db.execute(f'UPDATE conversations SET {key}=? WHERE id=?', (value, ident))
            self.db.execute('UPDATE conversations SET revision=revision+1 WHERE id=?', (ident,))
            active, opened_key = self._selected(character_id), OPENED_FOR + character_id
            if body.get('archived') and active == ident:
                self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)",
                                (opened_key, f"{ident} {self._create('新对话', character_id)}"))
            elif body.get('archived') is False and not speaking:
                row = self.db.execute("SELECT value FROM conversation_settings WHERE key=?", (opened_key,)).fetchone()
                of, _, opened = (row[0] if row else '').partition(' ')
                if of == ident and not self.has_live_job(opened) and self.db.execute(
                        "DELETE FROM conversations WHERE id=? AND revision=1 AND id NOT IN (SELECT conversation_id FROM conversation_turns)",
                        (opened,)).rowcount:
                    if active == opened:
                        self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)", (active_key, ident))
            return self.get(ident)

    def delete(self, ident, body, *, runs=None, traces=None, busy_character=None, before_delete=None):
        """Its run ids and what take_back() found, for stop_readers(). The other files forget them first: a failure after that leaves the conversation listed, to be deleted again."""
        # RunStore readers take its lock before the shared-store lock.
        with (runs.lock if runs is not None else nullcontext()), self.lock:
            character, run_ids, task_ids = self._deletion_targets(ident, body, runs, busy_character)
            if before_delete is not None:
                before_delete()
            with self.db:  # before the run store, which alone ties them to the conversation
                if task_ids:
                    tasks = "target='character' AND task_id IN (SELECT value FROM json_each(?))"
                    targets = (json.dumps(list(task_ids)),)
                    self.db.execute(f"DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM tasks WHERE {tasks})", targets)
                    self.db.execute(f"DELETE FROM tasks WHERE {tasks}", targets)
            with self.db:
                found = JobStore(self).take_back(run_ids, runs)
                if traces is not None:
                    traces.forget(run_ids)
                if runs is not None:
                    runs.forget_runs(run_ids, conversation_id=ident)
                # The daily pass may be reading them now: it must not write their words down after this.
                self.db.execute("INSERT OR REPLACE INTO agent_memory_processed SELECT 'history:' || COALESCE(NULLIF(h.turn_id,''),h.id),'forgotten'"
                                ' FROM history_turns h JOIN conversation_turns t USING(event_id) WHERE t.conversation_id=:id'
                                " UNION SELECT 'job:' || job_id,'forgotten' FROM personal_jobs WHERE conversation_id=:id", {'id': ident})
                # An old turn without a turn id is known by the id of its row.
                unnamed = {str(row[0]) for row in self.db.execute("SELECT h.id FROM history_turns h JOIN conversation_turns t USING(event_id)"
                                                                  " WHERE t.conversation_id=? AND COALESCE(h.turn_id,'')=''", (ident,))}
                forget_quotes(self.db, run_ids | unnamed, [row[0] for row in self.db.execute('SELECT job_id FROM personal_jobs WHERE conversation_id=?', (ident,))])
                self._delete_jobs(ident)
                self.db.execute('DELETE FROM history_fts WHERE rowid IN (SELECT h.id FROM history_turns h JOIN conversation_turns t ON h.event_id=t.event_id WHERE t.conversation_id=?)', (ident,))
                self.db.executemany('DELETE FROM conversation_settings WHERE key IN (SELECT ? || event_id FROM conversation_turns WHERE conversation_id=?)',
                                    [(key, ident) for key in (QUOTE, SHOWED, TOOK_UP, EMOTE)])
                self.db.execute('DELETE FROM history_turns WHERE event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id=?)', (ident,))
                self.db.execute("UPDATE memory_settings SET value=MIN(CAST(value AS INTEGER), (SELECT COALESCE(MAX(id),0) FROM history_turns))"
                                " WHERE key='agent_memory_history_cursor'")
                self.db.execute('DELETE FROM conversation_turns WHERE conversation_id=?', (ident,))
                self.db.execute('DELETE FROM conversations WHERE id=?', (ident,))
                self.db.execute('DELETE FROM conversation_settings WHERE key=?', (PILOTED + ident,))
                forget_index(self.db, run_ids, conversation_id=ident)
                if self.db.execute('SELECT 1 FROM conversation_settings WHERE key=? AND value=?',
                                   ('active:' + character, ident)).fetchone():
                    self._create('新对话', character)
        return run_ids, found

    def _deletion_targets(self, ident, body, runs, busy_character):
        """Caller holds both store locks."""
        db = self.db
        row = db.execute('SELECT revision,character_id FROM conversations WHERE id=?', (ident,)).fetchone()
        if row is None:
            raise ValueError('unknown_conversation')
        revision, character = row
        if revision != body['expected_version']:
            raise ValueError('version_conflict')
        # A live worker could have passed its ownership check before writing a task.
        if character == busy_character or self.has_live_job(ident):
            raise ValueError('busy')
        retained = {r[0] for r in db.execute('SELECT id FROM conversations WHERE id<>?', (ident,))}
        run_ids = {r[0] for r in db.execute(
            'SELECT h.turn_id FROM history_turns h JOIN conversation_turns t USING(event_id) WHERE t.conversation_id=?'
            ' EXCEPT SELECT h.turn_id FROM history_turns h JOIN conversation_turns t USING(event_id) WHERE t.conversation_id<>?',
            (ident, ident))}
        for sql in (
            'SELECT run_id FROM personal_job_runs WHERE conversation_id=:id OR job_id IN '
            '(SELECT job_id FROM personal_jobs WHERE conversation_id=:id)',
            'SELECT run_id FROM personal_jobs WHERE conversation_id=:id',
            'SELECT previous_run_id FROM personal_jobs WHERE conversation_id=:id',
            'SELECT run_id FROM personal_deliveries WHERE conversation_id=:id',
        ):
            run_ids.update(row[0] for row in db.execute(sql, {'id': ident}))
        run_ids.discard(None)
        task_ids, other_tasks = set(), set()
        if runs is not None:
            for run_id, owner, task_id in runs.db.execute('SELECT run_id,conversation_id,task_id FROM character_runs'):
                if owner == ident:
                    run_ids.add(run_id)
                if owner in retained:
                    run_ids.discard(run_id)
                if task_id is not None:
                    (task_ids if owner == ident else other_tasks).add(task_id)
        for owner, task_id in db.execute("SELECT conversation_id,json_extract(result,'$.task_id') FROM personal_jobs"
                                         " WHERE json_extract(result,'$.task_id') IS NOT NULL"):
            (task_ids if owner == ident else other_tasks).add(task_id)
        return character, run_ids, task_ids - other_tasks

    def _delete_jobs(self, ident):
        for table in ('personal_job_events', 'personal_job_leases', 'personal_job_runs'):
            self.db.execute('DELETE FROM ' + table + ' WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE conversation_id=?)', (ident,))
        self.db.execute('DELETE FROM personal_jobs WHERE conversation_id=?', (ident,))
