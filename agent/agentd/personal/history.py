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
# A ready-made line has no persona revision. No line has the source ritual any more; of the stored ones only a day's report told more than a greeting.
EXCHANGE = ("persona_revision IS NOT NULL AND source != 'tap'"
            """ AND (source != 'ritual' OR user_text LIKE '<event kind="report"%')""")
RUNNING = "running:"
QUOTE = "quote:"  # + event id -> {"text", "app"}: what the user had selected
OPENED_FOR = "opened-for:"  # + character id -> "<topic archived while active> <topic opened in its place>"
SHOWED = "shown:"  # + event id -> what the button that sent user_text, which she wrote, showed of it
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


def forget_index(db, run_ids=(), *, conversation_id=None):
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
               raw_reply=None, conversation_id=None, resume_run_id=None, unfinished=False, quote=None, shown=None, took_up=None):
        event_id = str(uuid.uuid4())
        with self.lock, self.db:
            row_id = self.db.execute(
                f"INSERT INTO history_turns ({', '.join(COLUMNS[1:])}, resume_run_id) VALUES ({', '.join('?' * 12)})",
                (event_id, turn_id, source, character_id, persona_revision, user_text, reply, state,
                 started_at, self.clock(), raw_reply, resume_run_id)).lastrowid
            self._index(row_id, user_text, state, reply, raw_reply)
            conversation_id = conversation_id or self.conversations._active(character_id)
            self.db.execute("INSERT INTO conversation_turns VALUES(?,?)", (event_id, conversation_id))
            if quote:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (QUOTE + event_id, json.dumps(quote, ensure_ascii=False)))
            if shown is not None:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (SHOWED + event_id, shown))
            if took_up is not None:
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (TOOK_UP + event_id, took_up))
            if unfinished:
                self.unfinished.add(event_id)
                self.db.execute("INSERT INTO conversation_settings VALUES(?,?)", (RUNNING + event_id, ""))
            else:
                self._title(conversation_id, source, user_text)
        return event_id

    def _index(self, row_id, user_text, state, reply, raw_reply):
        if state in ("completed", "interrupted"):
            heard = raw_reply if state == "interrupted" and raw_reply is not None else reply
            self.db.execute("INSERT OR REPLACE INTO history_fts (rowid, body) VALUES (?, ?)",
                            (row_id, " ".join(terms(f"{user_text} {heard}"))))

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
            self._index(row_id, user_text, state, reply, raw_reply)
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
        return rows

    def _asked(self, event_id, user_text):
        """The row's message after the ones it took up, as her engine was given them. Holding the lock."""
        row = self.db.execute("SELECT h.event_id, h.user_text FROM conversation_settings s JOIN history_turns h ON h.turn_id = s.value"
                              " WHERE s.key = ?", (TOOK_UP + event_id,)).fetchone()
        before = row and self._asked(*row)
        return joined(before, user_text) if before else user_text

    def window(self, character_id, max_turns, names):
        """The user's last max_turns turns with the newest WINDOW_EVENT_CHARS of events among them, oldest first; quote is what the user had
        selected for a message."""
        turns, chars, asked = [], 0, 0
        with self.lock:
            # The API refuses an empty assistant turn before the last message.
            for event_id, turn_id, source, cid, user_text, reply, quote in self.db.execute(
                    f"SELECT event_id, turn_id, source, character_id, user_text, COALESCE(raw_reply, reply), {QUOTED}"
                    f" FROM history_turns h WHERE ({HEARD} OR state = 'failed' AND {FINISHED}) AND {EXCHANGE}"
                    " AND TRIM(COALESCE(raw_reply, reply), char(32, 9, 10, 13, 12288)) != ''"
                    " AND event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id=?)"
                    " ORDER BY id DESC", (self._running(), self.conversations._selected(character_id))):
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
            rows = self.db.execute(
                f"SELECT started_at, event_id, CASE WHEN resume_run_id IS NULL THEN user_text ELSE '' END, {MODEL_REPLY} FROM history_turns"
                f" WHERE {HEARD} AND source IN ('text', 'voice')"
                " AND event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id = ?) ORDER BY id DESC LIMIT ?",
                (self.conversations._selected(character_id), count)).fetchall()
            return [(at, text and self._asked(event_id, text), reply) for at, event_id, text, reply in reversed(rows)]

    def page(self, before=None, limit=50, model=False):
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
        where, args = ("", ()) if before is None else (" AND h.id < ?", (before,))
        with self.lock:
            rows = self.db.execute(f"SELECT {MODEL_COLUMNS if model else SHOWN}, t.conversation_id FROM history_turns h"
                                   f" LEFT JOIN conversation_turns t ON t.event_id = h.event_id WHERE h.{FINISHED}{where}"
                                   " ORDER BY h.id DESC LIMIT ?", (self._running(), *args, limit + 1)).fetchall()
        rows = [dict(zip((*COLUMNS, "conversation_id"), row)) for row in rows]
        return rows[:limit], (rows[limit - 1]["id"] if len(rows) > limit else None)

    def retract(self, turn_id):
        with self.lock, self.db:
            self.db.forget_copies()
            forget_quotes(self.db, {turn_id})
            self.db.executemany("DELETE FROM conversation_settings WHERE key IN"
                                " (SELECT ? || event_id FROM history_turns WHERE turn_id = ?)", [(key, turn_id) for key in (QUOTE, SHOWED, TOOK_UP)])
            said = self.db.execute("SELECT t.conversation_id, h.user_text FROM history_turns h JOIN conversation_turns t"
                                   " USING (event_id) WHERE h.turn_id = ? AND h.source IN ('text', 'voice')",
                                   (turn_id,)).fetchall()
            self.db.executemany("UPDATE conversations SET title='新对话',revision=revision+1 WHERE id=? AND title=?",
                                [(ident, _title_of(text)) for ident, text in said if text.strip()])
            self.db.execute("UPDATE history_turns SET state = 'cancelled', user_text = '', reply = '', raw_reply = NULL WHERE turn_id = ?",
                            (turn_id,))
            self.db.execute("DELETE FROM history_fts WHERE rowid IN (SELECT id FROM history_turns WHERE turn_id = ?)",
                            (turn_id,))

    def interrupt(self, turn_id, told, cut=False):
        """Her reply was cut: its row keeps told, all the user took in of it, and is cancelled while that is nothing. cut: also a
        cancelled row, unless its words were taken back. Whether there is such a row."""
        with self.lock, self.db:
            rows = self.db.execute(
                "UPDATE history_turns SET raw_reply = ?,"
                " state = CASE WHEN state = 'failed' THEN state WHEN ? = '' THEN 'cancelled' ELSE 'interrupted' END"
                " WHERE turn_id = ? AND (state != 'cancelled' OR ? AND user_text != '') RETURNING id, user_text, state",
                (told, told, turn_id, cut)).fetchall()
            for row_id, user_text, state in rows:
                self.db.execute("DELETE FROM history_fts WHERE rowid = ?", (row_id,))
                self._index(row_id, user_text, state, "", told)
        return bool(rows)

    def awaited_scopes(self):
        """What the user gave to scheduled work, or to a job that has not ended."""
        with self.lock:
            return {row[0] for row in self.db.execute("SELECT scope_id FROM timed UNION SELECT json_extract(payload,'$.scope_id') FROM personal_jobs "
                                                      "WHERE state IN ('queued','running')")} - {None}

    def clear(self, runs=None):
        """Returns the run ids it forgot and what take_back() found, for stop_readers(). runs, the run store, forgets them first: a failure after that leaves the history to be cleared again."""
        with (runs.lock if runs is not None else nullcontext()), self.lock:
            with self.db:
                self.db.forget_copies()  # a damaged file set aside can hold a chat the store does not
                live = "SELECT run_id FROM personal_job_runs WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE state IN ('queued','running'))"
                run_ids = {row[0] for row in self.db.execute(
                    "SELECT turn_id FROM history_turns UNION SELECT run_id FROM personal_deliveries WHERE conversation_id IS NOT NULL"
                    f" UNION SELECT run_id FROM personal_job_runs WHERE conversation_id IS NOT NULL EXCEPT {live}")} - {None}
                found = JobStore(self).take_back(run_ids, runs)
                if runs is not None:
                    runs.forget_runs(run_ids)
                open_jobs = ("SELECT run_id FROM personal_job_runs WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE state IN"
                             " ('queued','running') OR conversation_id IS NULL AND state IN ('waiting_user','needs_review','succeeded'))")
                settled = f"target='character' AND task_id NOT IN (SELECT 'character-' || run_id FROM ({open_jobs}))"
                self.db.execute(f"DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM tasks WHERE {settled})")
                self.db.execute(f"DELETE FROM tasks WHERE {settled}")
                forget_index(self.db, run_ids)
                forget_quotes(self.db)
                self.db.execute("DELETE FROM history_turns")
                self.db.execute("DELETE FROM memory_settings WHERE key='agent_memory_history_cursor'")
                self.db.execute("DELETE FROM history_fts")
                conversations = self.conversations
                conversations._delete_jobs("conversation_id IS NOT NULL AND state NOT IN ('queued','running')")
                self.db.execute('DELETE FROM conversation_turns')
                self.db.execute('DELETE FROM conversations')
                self.db.execute('DELETE FROM conversation_settings')
                if conversations.character_id is not None:
                    conversations._create('新对话', conversations.character_id)
            self.unfinished.clear()  # once committed: a rolled-back clear leaves running rows running
        return run_ids, found

    def newest(self, turn_ids):
        """turn id -> the newest row of the turn, as a model reads it."""
        with self.lock:
            rows = self.db.execute(f"{SELECT} WHERE turn_id IN (SELECT value FROM json_each(?)) ORDER BY id",
                                   (json.dumps(list(turn_ids)),)).fetchall()
        return {row[COLUMNS.index("turn_id")]: dict(zip(COLUMNS, row)) for row in rows}

    def search(self, query, character_id, k):
        match = match_query(query)
        if match is None:
            return []
        with self.lock:
            rows = self.db.execute(
                f"SELECT h.id, h.turn_id, h.character_id, h.source, h.user_text, {MODEL_REPLY}, h.started_at"
                " FROM history_fts JOIN history_turns h ON h.id = history_fts.rowid"
                f" WHERE history_fts MATCH ? AND {HEARD} AND h.character_id = ? ORDER BY bm25(history_fts) LIMIT ?",
                (match, character_id, k)).fetchall()
        return [dict(zip(("id", "turn_id", "character_id", "source", "user_text", "reply", "started_at"), row))
                for row in rows]

    def find(self, query, character_id, limit=20):
        match = match_query(query, " AND ")
        if match is None:
            return []
        columns, words, found = ("turn_id", "conversation_id", "user_text", "reply", "started_at"), set(terms(query)), []
        with self.lock:
            for row in self.db.execute(
                "SELECT h.turn_id, t.conversation_id, CASE WHEN h.source IN ('text', 'voice') AND h.resume_run_id IS NULL"
                " THEN h.user_text ELSE '' END, h.reply, h.started_at FROM history_fts"
                " JOIN history_turns h ON h.id = history_fts.rowid JOIN conversation_turns t ON t.event_id = h.event_id"
                f" WHERE history_fts MATCH ? AND h.{FINISHED} AND h.character_id = ? ORDER BY h.id DESC",
                (match, self._running(), character_id)):
                if words <= set(terms(f"{row[2]} {row[3]}")):
                    found.append(dict(zip(columns, row)))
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

    @staticmethod
    def title(value):
        if not 0 < len(value.strip()) <= 80: raise ValueError('invalid_title')
        return value.strip()

    def create(self, title='新对话', character_id=None):
        title = self.title(title)
        with self.lock, self.db:
            ident = self._create(title, character_id or self.character_id)
        return self.get(ident)

    def _rows(self, where, value):
        with self.lock:
            cursor = self.db.execute(
                "SELECT c.*, COALESCE(MAX(h.ended_at),c.created_at) AS updated_at, COUNT(h.id) AS turn_count,"
                " s.value IS c.id AS active, (SELECT COALESCE(NULLIF(last.reply,''),last.user_text)"
                " FROM conversation_turns t JOIN history_turns last USING(event_id) WHERE t.conversation_id=c.id"
                f" AND last.{FINISHED} ORDER BY last.id DESC LIMIT 1) AS preview FROM conversations c"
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
        """False once the conversation is deleted; a job that a history clear kept still runs."""
        with self.lock:
            return not is_conversation_id(ident) or self.has_live_job(ident) or self.exists(ident)

    def owners_of_turns(self, turn_ids):
        turn_ids = list(turn_ids)
        with self.lock:
            rows = self.db.execute("SELECT h.turn_id, c.id FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id "
                "JOIN conversations c ON c.id=t.conversation_id WHERE h.turn_id IN (" + ",".join("?" * len(turn_ids)) + ") "
                "ORDER BY h.id", turn_ids).fetchall()
        return dict(rows)

    def unread_owners(self, copies):
        """(Line id, displayed words) -> topic for unambiguous copies of her own lines only."""
        if not copies:
            return {}
        with self.lock:
            rows = self.db.execute("SELECT h.turn_id, t.conversation_id, h.reply FROM history_turns h"
                                   " JOIN conversation_turns t USING(event_id)"
                                   " WHERE h.turn_id IN (SELECT value FROM json_each(?))"
                                   " GROUP BY h.turn_id HAVING count(*)=1 AND h.source='proactive'",
                                   (json.dumps(list({ident for ident, _ in copies})),)).fetchall()
        # History trims the final text. The bubble keeps the spaces around the same words.
        owners = {(ident, reply): topic for ident, topic, reply in rows if reply}
        return {(ident, text): owner for ident, text in copies if (owner := owners.get((ident, text.strip())))}

    def turns(self, ident, before=None, limit=100, model=False):
        if not 1 <= limit <= 200 or before is not None and before < 1: raise ValueError('invalid_cursor')
        columns = SHOWN.replace("h.reply", MODEL_REPLY) if model else SHOWN
        with self.lock:
            if not self.exists(ident):
                raise ValueError('unknown_conversation')
            cursor = self.db.execute("SELECT " + columns + ", " + QUOTED + " FROM history_turns h CROSS JOIN conversation_turns t ON t.event_id=h.event_id WHERE t.conversation_id=? AND h." + FINISHED + " AND (? IS NULL OR h.id<?) ORDER BY h.id DESC LIMIT ?", (ident, self.history._running(), before, before, limit + 1))
            rows = [{**dict(zip(COLUMNS, row)), 'quote': row[-1] and json.loads(row[-1])} for row in cursor.fetchall()]
        return {'turns': list(reversed(rows[:limit])), 'before': rows[limit - 1]['id'] if len(rows) > limit else None}

    def users_words(self, ident):
        """[(text, Unix seconds)] of what the user last typed, said or read on the button that sent it in a conversation, the running turns too, oldest first."""
        with self.lock:
            rows = self.db.execute(
                "SELECT COALESCE((SELECT value FROM conversation_settings WHERE key = ? || h.event_id), h.user_text) AS words, h.started_at"
                " FROM history_turns h JOIN conversation_turns t USING (event_id) WHERE t.conversation_id = ? AND h.source IN ('text', 'voice')"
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
                forget_quotes(self.db, run_ids, [row[0] for row in self.db.execute('SELECT job_id FROM personal_jobs WHERE conversation_id=?', (ident,))])
                self._delete_jobs('conversation_id=?', (ident,))
                self.db.execute('DELETE FROM history_fts WHERE rowid IN (SELECT h.id FROM history_turns h JOIN conversation_turns t ON h.event_id=t.event_id WHERE t.conversation_id=?)', (ident,))
                self.db.executemany('DELETE FROM conversation_settings WHERE key IN (SELECT ? || event_id FROM conversation_turns WHERE conversation_id=?)',
                                    [(key, ident) for key in (QUOTE, SHOWED, TOOK_UP)])
                self.db.execute('DELETE FROM history_turns WHERE event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id=?)', (ident,))
                self.db.execute("UPDATE memory_settings SET value=MIN(CAST(value AS INTEGER), (SELECT COALESCE(MAX(id),0) FROM history_turns))"
                                " WHERE key='agent_memory_history_cursor'")
                self.db.execute('DELETE FROM conversation_turns WHERE conversation_id=?', (ident,))
                self.db.execute('DELETE FROM conversations WHERE id=?', (ident,))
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

    def _delete_jobs(self, where, args=()):
        for table in ('personal_job_events', 'personal_job_leases', 'personal_job_runs'):
            self.db.execute('DELETE FROM ' + table + ' WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE ' + where + ')', args)
        self.db.execute('DELETE FROM personal_jobs WHERE ' + where, args)
