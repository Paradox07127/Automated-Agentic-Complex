"""Chat history:every mouth turn in the shared store; the mouth's window is read back from it."""
from contextlib import nullcontext
import json
import re
import sqlite3
import threading
import time
import uuid

from brain import characters
from character_agent.services.deliveries import forget_index
from personal import conversation_deletion
from traces.trace_store import forget_text

# history_turns' columns in table order
COLUMNS = ("id", "event_id", "turn_id", "source", "character_id", "persona_revision", "user_text", "reply",
           "state", "started_at", "ended_at", "raw_reply")
# COLUMNS of history_turns h as the UI reads them: a resumed row's user_text was shown on the row it resumes
SHOWN = ", ".join("CASE WHEN h.resume_run_id IS NULL THEN h.user_text ELSE '' END" if c == "user_text" else "h." + c
                  for c in COLUMNS)
SOURCES = ("text", "voice", "proactive", "announce", "ritual", "gift", "tap")
STATES = ("completed", "cancelled", "interrupted", "failed")
SELECT = f"SELECT {', '.join(COLUMNS)} FROM history_turns"
PAGE_MAX = 200
HEARD = "state IN ('completed', 'interrupted')"
# Turns across all channels, of one character, or of every one when the character_id given (twice) is None.
SAID = f"source IN ({', '.join(repr(s) for s in SOURCES)}) AND (? IS NULL OR character_id = ?)"
# Arguments: the match, character_id twice, character_id twice, skip_recent, k.
SEARCH = ("SELECT h.id, h.turn_id, h.character_id, h.source, h.user_text, h.reply, h.started_at"
          " FROM history_fts JOIN history_turns h ON h.id = history_fts.rowid"
          f" WHERE history_fts MATCH ? AND h.id IN (SELECT id FROM history_turns WHERE {HEARD} AND {SAID})"
          f" AND h.id NOT IN (SELECT id FROM history_turns WHERE {HEARD} AND {SAID} ORDER BY id DESC LIMIT ?)"
          " ORDER BY bm25(history_fts) LIMIT ?")
TOKEN = re.compile("[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+|[0-9a-z]+")


def terms(text):
    """Lowercased words; a run of CJK characters becomes its adjacent pairs (a lone character stays itself)."""
    out = []
    for run in TOKEN.findall(text.lower()):
        if run[0].isascii() or len(run) == 1:
            out.append(run)
        else:
            out.extend(run[i:i + 2] for i in range(len(run) - 1))
    return out


def _body(user_text, reply):
    return " ".join(terms(f"{user_text} {reply}"))


_DEFAULT_CHARACTER = object()


class History:
    def __init__(self, db, lock=None, clock=time.time, *, character_id=_DEFAULT_CHARACTER, catalog=characters):
        self.db, self.clock = db, clock
        self.lock = threading.Lock() if lock is None else lock
        default_character = catalog.default()
        self.conversations = Conversations(self, default_character if character_id is _DEFAULT_CHARACTER else character_id, default_character)
        with self.lock:  # rows written before the index existed
            rows = self.db.execute(f"SELECT id, user_text, reply FROM history_turns WHERE {HEARD}"
                                   " AND id NOT IN (SELECT rowid FROM history_fts)").fetchall()
            self.db.executemany("INSERT INTO history_fts (rowid, body) VALUES (?, ?)",
                                [(row_id, _body(user_text, reply)) for row_id, user_text, reply in rows])
            self.db.commit()

    def record(self, *, turn_id, source, character_id, persona_revision, user_text, reply, state, started_at,
               raw_reply=None, conversation_id=None, resume_run_id=None):
        """reply: the text shown; raw_reply: the model's text with its markers, which the window re-sends.
        resume_run_id: the character-agent run this line resumes; page and turns then show no user_text."""
        if source not in SOURCES:
            raise ValueError(f"unknown source {source!r}")
        if state not in STATES:
            raise ValueError(f"unknown state {state!r}")
        event_id = str(uuid.uuid4())
        with self.lock:
            row_id = self.db.execute(
                f"INSERT INTO history_turns ({', '.join(COLUMNS[1:])}, resume_run_id) VALUES ({', '.join('?' * 12)})",
                (event_id, turn_id, source, character_id, persona_revision, user_text, reply, state,
                 started_at, self.clock(), raw_reply, resume_run_id)).lastrowid
            if state in ("completed", "interrupted"):
                self.db.execute("INSERT INTO history_fts (rowid, body) VALUES (?, ?)",
                                (row_id, _body(user_text, reply)))
            conversation_id = conversation_id or self.conversations._active(character_id)
            self.db.execute("INSERT INTO conversation_turns VALUES(?,?)", (event_id, conversation_id))
            if source in ("text", "voice") and user_text.strip():
                self.db.execute("UPDATE conversations SET title=?,revision=revision+1 WHERE id=? AND title='新对话'",
                                (user_text.strip().splitlines()[0][:80], conversation_id))
            self.db.commit()
        return event_id

    def window(self, character_id, max_turns, names, with_ids=False):
        """The last max_turns completed or interrupted turns (those as heard), oldest first, as Mouth.history;
        other speakers are labelled. with_ids: (turn_id, turn) pairs instead. Reading never creates a topic."""
        with self.lock:
            # The API refuses an empty assistant turn before the last message.
            rows = self.db.execute("SELECT turn_id, character_id, user_text, COALESCE(raw_reply, reply)"
                                   " FROM history_turns"
                                   " WHERE state IN ('completed', 'interrupted')"
                                   " AND TRIM(COALESCE(raw_reply, reply), char(32, 9, 10, 13, 12288)) != ''"
                                   " AND event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id=?)"
                                   " ORDER BY id DESC LIMIT ?", (self.conversations._selected(character_id), max_turns)).fetchall()
        turns = []
        for turn_id, cid, user_text, reply in reversed(rows):
            if cid != character_id:
                reply = f"(said by {names.get(cid, cid)}) {reply}"
            turn = [{"role": "user", "content": user_text}, {"role": "assistant", "content": reply}]
            turns.append((turn_id, turn) if with_ids else turn)
        return turns

    def page(self, before=None, limit=50, stored=False):
        """(rows newest first with id < before, next before); next before is None when nothing older is left.
        Each row has its conversation_id, None for a turn linked to no conversation.
        stored: a resumed row keeps its user_text; otherwise it is '', as the UI shows it."""
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
        where, args = ("", ()) if before is None else (" WHERE h.id < ?", (before,))
        with self.lock:
            columns = ", ".join("h." + c for c in COLUMNS) if stored else SHOWN
            rows = self.db.execute(f"SELECT {columns}, t.conversation_id FROM history_turns h"
                                   f" LEFT JOIN conversation_turns t ON t.event_id = h.event_id{where}"
                                   " ORDER BY h.id DESC LIMIT ?", (*args, limit + 1)).fetchall()
        rows = [dict(zip((*COLUMNS, "conversation_id"), row)) for row in rows]
        return rows[:limit], (rows[limit - 1]["id"] if len(rows) > limit else None)

    def retract(self, turn_id, blank=False):
        """Mark the turn's rows cancelled so the window leaves them out; blank: their words go too.
        Returns how many changed."""
        words = ", user_text = '', reply = '', raw_reply = NULL" if blank else ""
        with self.lock:
            if blank:  # a title record() took from these words goes with them
                said = self.db.execute("SELECT t.conversation_id, h.user_text FROM history_turns h JOIN conversation_turns t"
                                       " USING (event_id) WHERE h.turn_id = ? AND h.source IN ('text', 'voice')",
                                       (turn_id,)).fetchall()
                self.db.executemany("UPDATE conversations SET title='新对话',revision=revision+1 WHERE id=? AND title=?",
                                    [(ident, text.strip().splitlines()[0][:80]) for ident, text in said if text.strip()])
            changed = self.db.execute(f"UPDATE history_turns SET state = 'cancelled'{words} WHERE turn_id = ?",
                                      (turn_id,)).rowcount
            self.db.execute("DELETE FROM history_fts WHERE rowid IN (SELECT id FROM history_turns WHERE turn_id = ?)",
                            (turn_id,))
            self.db.commit()
        return changed

    def interrupt(self, turn_id, heard, cut=False):
        """The user cut the turn's speech; its completed or interrupted rows keep only what was heard.
        cut: the user cut its line while the line still streamed, so its cancelled rows do too."""
        states = ("completed", "interrupted", "cancelled") if cut else ("completed", "interrupted")
        among = f"state IN ({', '.join('?' * len(states))})"
        with self.lock:
            rows = self.db.execute(f"SELECT id, user_text, state FROM history_turns WHERE turn_id = ? AND {among}",
                                   (turn_id, *states)).fetchall()
            changed = self.db.execute("UPDATE history_turns SET state = 'interrupted', reply = ?, raw_reply = ?"
                                      f" WHERE turn_id = ? AND {among}", (heard, heard, turn_id, *states)).rowcount
            self.db.executemany("UPDATE history_fts SET body = ? WHERE rowid = ?",
                                [(_body(user_text, heard), row_id) for row_id, user_text, state in rows
                                 if state != "cancelled"])
            self.db.executemany("INSERT INTO history_fts (rowid, body) VALUES (?, ?)",  # a cancelled row has none
                                [(row_id, _body(user_text, heard)) for row_id, user_text, state in rows
                                 if state == "cancelled"])
            self.db.commit()
        return changed

    def clear(self):
        with self.lock:
            deleted = self.db.execute("DELETE FROM history_turns").rowcount
            self.db.execute("DELETE FROM history_fts")
            self.db.execute("DELETE FROM memory_agent_events WHERE run_id IN"
                            " (SELECT run_id FROM memory_agent_runs WHERE prompt_version='conversation-v2')")
            self.db.execute("DELETE FROM memory_agent_runs WHERE prompt_version='conversation-v2'")
            self.conversations.clear()
            self.db.commit()
        return deleted

    def search(self, query, k=2, skip_recent=8, character_id=None):
        """The k completed or interrupted text or voice turns that best match query (bm25), leaving out the newest
        skip_recent of them, which the window already holds. character_id None: every character's turns."""
        words = terms(query)
        if not words:
            return []
        match = " OR ".join(f'"{word}"' for word in words)
        with self.lock:
            rows = self.db.execute(SEARCH, (match, *(character_id,) * 4, skip_recent, k)).fetchall()
        return [dict(zip(("id", "turn_id", "character_id", "source", "user_text", "reply", "started_at"), row))
                for row in rows]

    def export(self):
        with self.lock:
            rows = self.db.execute(f"{SELECT} ORDER BY id").fetchall()
        return [dict(zip(COLUMNS, row)) for row in rows]


# Persisted role conversations.
class Conversations:
    def __init__(self, history, character_id, default_character):
        self.history = history
        self.db, self.lock = history.db, history.lock
        self.character_id = character_id
        with self.lock, self.db:
            if 'character_id' not in {r[1] for r in self.db.execute('PRAGMA table_info(conversations)')}:
                self.db.execute("ALTER TABLE conversations ADD COLUMN character_id TEXT")
                self.db.execute("UPDATE conversations SET character_id=COALESCE(("
                                "SELECT h.character_id FROM conversation_turns t JOIN history_turns h USING(event_id)"
                                " WHERE t.conversation_id=conversations.id GROUP BY h.character_id"
                                " ORDER BY COUNT(*) DESC,h.character_id LIMIT 1),?) WHERE character_id IS NULL",
                                (default_character,))
            self.db.execute("INSERT OR REPLACE INTO conversation_settings SELECT 'active:' || c.character_id,c.id"
                            " FROM conversations c JOIN conversation_settings s ON s.value=c.id WHERE s.key='active'")
            self.db.execute("DELETE FROM conversation_settings WHERE key='active'")
            if character_id is not None:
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

    def use(self, character_id):
        with self.lock, self.db:
            self._active(character_id)
            self.character_id = character_id

    def _create(self, title, character_id):
        ident = uuid.uuid4().hex
        self.db.execute("INSERT INTO conversations(id,title,created_at,character_id) VALUES(?,?,?,?)",
                        (ident, title, self.history.clock(), character_id))
        self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)", ('active:' + character_id, ident))
        return ident

    @staticmethod
    def title(value):
        if not isinstance(value, str) or not 0 < len(value.strip()) <= 80: raise ValueError('invalid_title')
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
                " ORDER BY last.id DESC LIMIT 1) AS preview FROM conversations c"
                " LEFT JOIN conversation_settings s ON s.key='active:' || c.character_id"
                " LEFT JOIN conversation_turns t ON t.conversation_id=c.id LEFT JOIN history_turns h ON h.event_id=t.event_id"
                f" WHERE {where} GROUP BY c.id ORDER BY c.pinned DESC,updated_at DESC,c.id", (value,))
            keys = [c[0] for c in cursor.description]
            rows = [dict(zip(keys, row)) for row in cursor]
        for row in rows:
            shown = re.sub(r'\[(?:intent|emotion|motion|point):[^\[\]\n]*\]', '', row['preview'] or '')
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

    def accepts_run(self, ident):
        """The deletion record fences late writers, including those finishing during a role switch."""
        if not conversation_deletion.is_conversation_id(ident):
            return True
        with self.lock:
            return self.db.execute('SELECT 1 FROM conversation_settings WHERE key IN (?,?)',
                (conversation_deletion.PENDING + ident, conversation_deletion.DONE + ident)).fetchone() is None

    def owners_of_turns(self, turn_ids):
        """turn_id -> id of the newest stored conversation owning it; unowned turns are absent."""
        turn_ids = list(turn_ids)
        if not turn_ids: return {}
        with self.lock:
            rows = self.db.execute("SELECT h.turn_id, c.id FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id "
                "JOIN conversations c ON c.id=t.conversation_id WHERE h.turn_id IN (" + ",".join("?" * len(turn_ids)) + ") "
                "ORDER BY h.id", turn_ids).fetchall()
        return dict(rows)

    def turns(self, ident, before=None, limit=100):
        if not self.get(ident): raise ValueError('unknown_conversation')
        if not 1 <= limit <= 200 or before is not None and before < 1: raise ValueError('invalid_cursor')
        with self.lock:
            cursor = self.db.execute("SELECT " + SHOWN + " FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id WHERE t.conversation_id=? AND (? IS NULL OR h.id<?) ORDER BY h.id DESC LIMIT ?", (ident, before, before, limit + 1))
            rows = [dict(zip(COLUMNS, row)) for row in cursor.fetchall()]
        return {'turns': list(reversed(rows[:limit])), 'before': rows[limit - 1]['id'] if len(rows) > limit else None}

    def turn(self, ident, turn_id, states=None):
        """The newest row of turn_id in conversation ident as turns() shows it, or None; states limits its state."""
        among = "" if states is None else " AND h.state IN (" + ",".join("?" * len(states)) + ")"
        with self.lock:
            row = self.db.execute("SELECT " + SHOWN + " FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id"
                                  " WHERE t.conversation_id=? AND h.turn_id=?" + among + " ORDER BY h.id DESC LIMIT 1",
                                  (ident, turn_id, *(states or ()))).fetchone()
        return dict(zip(COLUMNS, row)) if row else None

    def has_live_job(self, ident):
        """Caller holds the history lock, including the delete transaction when this protects a topic."""
        return self.db.execute("SELECT 1 FROM personal_jobs WHERE conversation_id=? AND state IN ('queued','running') LIMIT 1",
                               (ident,)).fetchone() is not None

    def update(self, ident, body, *, activate=False):
        """The conversation after the change."""
        allowed = {'expected_version'} if activate else {'expected_version', 'title', 'pinned', 'archived'}
        if not isinstance(body, dict) or set(body) - allowed or type(body.get('expected_version')) is not int:
            raise ValueError('invalid_conversation_update')
        if not activate and len(body) < 2: raise ValueError('invalid_conversation_update')
        if 'title' in body: self.title(body['title'])
        if any(type(body[k]) is not bool for k in ('pinned', 'archived') if k in body): raise ValueError('invalid_conversation_update')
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
                for key in ('title', 'pinned', 'archived'):
                    if key in body: self.db.execute(f'UPDATE conversations SET {key}=? WHERE id=?', (body[key].strip() if key == 'title' else body[key], ident))
            self.db.execute('UPDATE conversations SET revision=revision+1 WHERE id=?', (ident,))
            if body.get('archived') and self.db.execute(
                    "SELECT 1 FROM conversation_settings WHERE key=? AND value=?", (active_key, ident)).fetchone():
                self._create('新对话', character_id)
        return self.get(ident)

    def begin_delete(self, ident, body, *, runs=None, busy_character=None):
        """Validate the request and commit shared-store cleanup together with the replay record."""
        if set(body) != {'expected_version'} or type(body['expected_version']) is not int:
            raise ValueError('invalid_conversation_update')
        # RunStore readers and delivery production take its lock before the shared-store lock.
        with (runs.lock if runs is not None else nullcontext()):
            with self.lock, self.db:
                row = self.db.execute('SELECT revision,character_id FROM conversations WHERE id=?', (ident,)).fetchone()
                record = self.db.execute('SELECT key,value FROM conversation_settings WHERE key IN (?,?)',
                    (conversation_deletion.PENDING + ident, conversation_deletion.DONE + ident)).fetchone()
                if record is not None:
                    if row is not None:
                        raise sqlite3.DatabaseError('conversation deletion id is still in use')
                    intent = conversation_deletion.load(record[1], pending=record[0].startswith(conversation_deletion.PENDING))
                    if intent['revision'] != body['expected_version']:
                        raise ValueError('version_conflict')
                    return intent, False
                if row is None:
                    raise ValueError('unknown_conversation')
                revision, character = row
                if revision != body['expected_version']:
                    raise ValueError('version_conflict')
                # A live worker could have passed its ownership check before writing a task.
                if character == busy_character or self.has_live_job(ident):
                    raise ValueError('busy')
                run_ids, task_ids = self._deletion_targets(ident, runs)
                intent = {'v': 1, 'character': character, 'revision': revision, 'run_ids': sorted(run_ids)}
                self.db.execute('INSERT INTO conversation_settings VALUES(?,?)',
                    (conversation_deletion.PENDING + ident, json.dumps(intent)))
                self._delete_jobs('conversation_id=?', (ident,))
                for task_id in task_ids:
                    self.db.execute("DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM tasks WHERE task_id=? AND target='character')", (task_id,))
                    self.db.execute("DELETE FROM tasks WHERE task_id=? AND target='character'", (task_id,))
                self.db.execute('DELETE FROM history_fts WHERE rowid IN (SELECT h.id FROM history_turns h JOIN conversation_turns t ON h.event_id=t.event_id WHERE t.conversation_id=?)', (ident,))
                self.db.execute('DELETE FROM history_turns WHERE event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id=?)', (ident,))
                self.db.execute('DELETE FROM conversation_turns WHERE conversation_id=?', (ident,))
                self.db.execute('DELETE FROM conversations WHERE id=?', (ident,))
                self._forget_journal(intent['run_ids'])
                forget_text(self.db, intent['run_ids'])
                forget_index(self.db, intent['run_ids'], conversation_id=ident)
                if self.db.execute('SELECT 1 FROM conversation_settings WHERE key=? AND value=?',
                                   ('active:' + character, ident)).fetchone():
                    self._create('新对话', character)
            if runs is not None:
                runs.hide_conversation_deletion(ident, intent['run_ids'])
        return intent, True

    def _deletion_targets(self, ident, runs):
        """Resolve ownership before deleting its source rows. Caller holds both store locks."""
        db = self.db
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
        for owner, raw in db.execute('SELECT conversation_id,result FROM personal_jobs WHERE result IS NOT NULL'):
            result = json.loads(raw)
            task_id = result.get('task_id') if isinstance(result, dict) else None
            if isinstance(task_id, str):
                (task_ids if owner == ident else other_tasks).add(task_id)
        return run_ids, task_ids - other_tasks

    def _forget_journal(self, run_ids):
        """Retire prompts and replies owned by these turns while preserving independent facts."""
        runs = ("SELECT run_id FROM memory_agent_runs WHERE prompt_version='conversation-v2' "
                "AND run_id IN (SELECT value FROM json_each(?))")
        self.db.execute(f'DELETE FROM memory_agent_events WHERE run_id IN ({runs})', (json.dumps(run_ids),))
        self.db.execute(f'DELETE FROM memory_agent_runs WHERE run_id IN ({runs})', (json.dumps(run_ids),))

    def _delete_jobs(self, where, args=()):
        """Under the lock: the personal_jobs rows matching where, with their events, leases and run ids."""
        for table in ('personal_job_events', 'personal_job_leases', 'personal_job_runs'):
            self.db.execute('DELETE FROM ' + table + ' WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE ' + where + ')', args)
        self.db.execute('DELETE FROM personal_jobs WHERE ' + where, args)

    def clear(self):
        # Caller holds history.lock. A queued or running job stays for its worker to settle, as delete() refuses it.
        self._delete_jobs("conversation_id IS NOT NULL AND state NOT IN ('queued','running')")
        self.db.execute('DELETE FROM conversation_turns')
        self.db.execute('DELETE FROM conversations')
        self.db.execute('DELETE FROM conversation_settings WHERE key NOT GLOB ?', (conversation_deletion.PENDING + '*',))
        if self.character_id is not None:
            self._create('新对话', self.character_id)
