from contextlib import nullcontext
import json
import re
import sqlite3
import threading
import time
import uuid

from character_agent.services.deliveries import forget_index
from personal import conversation_deletion
from traces.trace_store import forget_text

COLUMNS = ("id", "event_id", "turn_id", "source", "character_id", "persona_revision", "user_text", "reply",
           "state", "started_at", "ended_at", "raw_reply")
# a resumed row's user_text was shown on the row it resumes
SHOWN = ", ".join("CASE WHEN h.resume_run_id IS NULL THEN h.user_text ELSE '' END" if c == "user_text" else "h." + c
                  for c in COLUMNS)
SOURCES = ("text", "voice", "proactive", "announce", "ritual", "gift", "tap")
# An interrupted row's raw_reply is what the user heard of it.
MODEL_REPLY = "CASE WHEN state = 'interrupted' THEN COALESCE(raw_reply, reply) ELSE reply END"
MODEL_COLUMNS = ", ".join(MODEL_REPLY if c == "reply" else "h." + c for c in COLUMNS)
SELECT = f"SELECT {MODEL_COLUMNS} FROM history_turns h"
PAGE_MAX = 200
HEARD = "state IN ('completed', 'interrupted')"
# Leaves out the rows still running; its argument is History._running().
FINISHED = "event_id NOT IN (SELECT value FROM json_each(?))"
# conversation_settings key prefix of a row finish() has not ended, by event_id
RUNNING = "running:"
TOKEN = re.compile("[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+|[0-9a-z]+")


def terms(text):
    """Lowercased words; a run of CJK characters becomes its adjacent pairs."""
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


def _title_of(user_text):
    """retract() undoes a title by the same words."""
    return user_text.strip().splitlines()[0][:80]


class History:
    def __init__(self, db, lock=None, clock=time.time, *, character_id):
        self.db, self.clock = db, clock
        self.lock = threading.Lock() if lock is None else lock
        # event_ids of rows still running: the lists leave them out
        self.unfinished = set()
        self.conversations = Conversations(self, character_id)

    def _running(self):
        return json.dumps(list(self.unfinished))

    def record(self, *, turn_id, source, character_id, persona_revision, user_text, reply, state, started_at,
               raw_reply=None, conversation_id=None, resume_run_id=None, unfinished=False):
        """raw_reply: with its markers; resume_run_id: the run this resumes; unfinished: unlisted until finish()."""
        event_id = str(uuid.uuid4())
        with self.lock, self.db:
            row_id = self.db.execute(
                f"INSERT INTO history_turns ({', '.join(COLUMNS[1:])}, resume_run_id) VALUES ({', '.join('?' * 12)})",
                (event_id, turn_id, source, character_id, persona_revision, user_text, reply, state,
                 started_at, self.clock(), raw_reply, resume_run_id)).lastrowid
            self._index(row_id, user_text, state, reply, raw_reply)
            conversation_id = conversation_id or self.conversations._active(character_id)
            self.db.execute("INSERT INTO conversation_turns VALUES(?,?)", (event_id, conversation_id))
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
        """A row retracted meanwhile keeps what retract left."""
        with self.lock, self.db:
            self.db.execute("UPDATE history_turns SET reply = ?, raw_reply = ?, ended_at = ? WHERE event_id = ?"
                            " AND state = 'failed'", (reply, raw_reply, self.clock(), event_id))

    def finish(self, event_id, *, persona_revision, reply, state, raw_reply=None):
        """A row retracted meanwhile stays cancelled; one whose words were blanked is left as it is."""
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
        """(turn_id, source) of the rows an earlier process left running. Only before this process begins one."""
        with self.lock, self.db:
            rows = self.db.execute("SELECT h.turn_id, h.source FROM history_turns h JOIN conversation_settings s"
                                   " ON s.key = ? || h.event_id WHERE h.state = 'failed' ORDER BY h.id",
                                   (RUNNING,)).fetchall()
            self.db.execute("DELETE FROM conversation_settings WHERE key GLOB ?", (RUNNING + "*",))
        return rows

    def window(self, character_id, max_turns, names):
        """(turn_id, turn) of the last turns as heard, oldest first; other speakers are labelled."""
        with self.lock:
            # The API refuses an empty assistant turn before the last message.
            rows = self.db.execute("SELECT turn_id, character_id, user_text, COALESCE(raw_reply, reply)"
                                   f" FROM history_turns WHERE {HEARD}"
                                   " AND TRIM(COALESCE(raw_reply, reply), char(32, 9, 10, 13, 12288)) != ''"
                                   " AND event_id IN (SELECT event_id FROM conversation_turns WHERE conversation_id=?)"
                                   " ORDER BY id DESC LIMIT ?",
                                   (self.conversations._selected(character_id), max_turns)).fetchall()
        turns = []
        for turn_id, cid, user_text, reply in reversed(rows):
            if cid != character_id:
                reply = f"(said by {names.get(cid, cid)}) {reply}"
            turns.append((turn_id, [{"role": "user", "content": user_text}, {"role": "assistant", "content": reply}]))
        return turns

    def page(self, before=None, limit=50, model=False):
        """model: as her model reads the rows, else as the page shows them."""
        if not 1 <= limit <= PAGE_MAX:
            raise ValueError(f"limit must be 1-{PAGE_MAX}")
        where, args = ("", ()) if before is None else (" AND h.id < ?", (before,))
        with self.lock:
            rows = self.db.execute(f"SELECT {MODEL_COLUMNS if model else SHOWN}, t.conversation_id FROM history_turns h"
                                   f" LEFT JOIN conversation_turns t ON t.event_id = h.event_id WHERE h.{FINISHED}{where}"
                                   " ORDER BY h.id DESC LIMIT ?", (self._running(), *args, limit + 1)).fetchall()
        rows = [dict(zip((*COLUMNS, "conversation_id"), row)) for row in rows]
        return rows[:limit], (rows[limit - 1]["id"] if len(rows) > limit else None)

    def retract(self, turn_id, blank=False):
        """blank: their words go too."""
        words = ", user_text = '', reply = '', raw_reply = NULL" if blank else ""
        with self.lock, self.db:
            if blank:  # a title record() took from these words goes with them
                said = self.db.execute("SELECT t.conversation_id, h.user_text FROM history_turns h JOIN conversation_turns t"
                                       " USING (event_id) WHERE h.turn_id = ? AND h.source IN ('text', 'voice')",
                                       (turn_id,)).fetchall()
                self.db.executemany("UPDATE conversations SET title='新对话',revision=revision+1 WHERE id=? AND title=?",
                                    [(ident, _title_of(text)) for ident, text in said if text.strip()])
            self.db.execute(f"UPDATE history_turns SET state = 'cancelled'{words} WHERE turn_id = ?", (turn_id,))
            self.db.execute("DELETE FROM history_fts WHERE rowid IN (SELECT id FROM history_turns WHERE turn_id = ?)",
                            (turn_id,))

    def interrupt(self, turn_id, heard, cut=False):
        """heard: what her model reads of it; cut: the line still streamed, so its cancelled rows change too."""
        with self.lock, self.db:
            for row_id, user_text in self.db.execute(
                    "UPDATE history_turns SET state = 'interrupted', raw_reply = ? WHERE turn_id = ?"
                    " AND (state IN ('completed', 'interrupted') OR ? AND state = 'cancelled') RETURNING id, user_text",
                    (heard, turn_id, cut)).fetchall():
                self._index(row_id, user_text, "interrupted", "", heard)

    def clear(self, pending=None):
        """pending: a conversation_settings key that keeps the run ids for conversation_deletion.recover."""
        with self.lock:
            with self.db:
                live = "SELECT run_id FROM personal_job_runs WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE state IN ('queued','running'))"
                run_ids = [row[0] for row in self.db.execute(
                    "SELECT turn_id FROM history_turns UNION SELECT run_id FROM personal_deliveries WHERE conversation_id IS NOT NULL"
                    f" UNION SELECT run_id FROM personal_job_runs WHERE conversation_id IS NOT NULL EXCEPT {live}")]
                # A tasks-page job waiting on the user outlives the chat, and so does its task.
                open_jobs = ("SELECT run_id FROM personal_job_runs WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE state IN"
                             " ('queued','running') OR conversation_id IS NULL AND state IN ('waiting_user','needs_review','succeeded'))")
                settled = f"target='character' AND task_id NOT IN (SELECT 'character-' || run_id FROM ({open_jobs}))"
                self.db.execute(f"DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM tasks WHERE {settled})")
                self.db.execute(f"DELETE FROM tasks WHERE {settled}")
                forget_index(self.db, run_ids)
                self.db.execute("DELETE FROM history_turns")
                self.db.execute("DELETE FROM history_fts")
                conversations = self.conversations
                conversations._forget_journal()
                # A queued or running job stays for its worker to settle.
                conversations._delete_jobs("conversation_id IS NOT NULL AND state NOT IN ('queued','running')")
                self.db.execute('DELETE FROM conversation_turns')
                self.db.execute('DELETE FROM conversations')
                self.db.execute('DELETE FROM conversation_settings WHERE key NOT GLOB ?',
                                (conversation_deletion.PENDING + '*',))
                if conversations.character_id is not None:
                    conversations._create('新对话', conversations.character_id)
                if pending is not None:  # with those of an earlier clear whose ledger step failed
                    left = self.db.execute("SELECT value FROM conversation_settings WHERE key=?", (pending,)).fetchone()
                    run_ids = sorted({*run_ids, *(json.loads(left[0])["run_ids"] if left else ())} - {None})
                    self.db.execute("INSERT OR REPLACE INTO conversation_settings VALUES(?,?)",
                                    (pending, json.dumps({"revision": 0, "character": "", "run_ids": run_ids})))
            self.unfinished.clear()  # once committed: a rolled-back clear leaves running rows running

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
        """The turns of character_id's topics whose words the page shows hold every term of query, newest first; user_text
        is empty where the user typed none: an event, a resumed turn."""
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
                if words <= set(terms(f"{row[2]} {row[3]}")):  # the index also holds the words left out above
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
        """A deleted conversation refuses the runs that end late."""
        with self.lock:
            return self.db.execute('SELECT 1 FROM conversation_settings WHERE key IN (?,?)',
                (f'{conversation_deletion.PENDING}{ident}', f'{conversation_deletion.DONE}{ident}')).fetchone() is None

    def owners_of_turns(self, turn_ids):
        """turn_id -> conversation id; unowned turns are absent."""
        turn_ids = list(turn_ids)
        with self.lock:
            rows = self.db.execute("SELECT h.turn_id, c.id FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id "
                "JOIN conversations c ON c.id=t.conversation_id WHERE h.turn_id IN (" + ",".join("?" * len(turn_ids)) + ") "
                "ORDER BY h.id", turn_ids).fetchall()
        return dict(rows)

    def turns(self, ident, before=None, limit=100, model=False):
        if not self.get(ident): raise ValueError('unknown_conversation')
        if not 1 <= limit <= 200 or before is not None and before < 1: raise ValueError('invalid_cursor')
        columns = SHOWN.replace("h.reply", MODEL_REPLY) if model else SHOWN
        with self.lock:
            cursor = self.db.execute("SELECT " + columns + " FROM history_turns h JOIN conversation_turns t ON t.event_id=h.event_id WHERE t.conversation_id=? AND h." + FINISHED + " AND (? IS NULL OR h.id<?) ORDER BY h.id DESC LIMIT ?", (ident, self.history._running(), before, before, limit + 1))
            rows = [dict(zip(COLUMNS, row)) for row in cursor.fetchall()]
        return {'turns': list(reversed(rows[:limit])), 'before': rows[limit - 1]['id'] if len(rows) > limit else None}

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

    def update(self, ident, body, *, activate=False):
        # The schema of an action takes other bodies too, and that of an update one that changes nothing.
        if set(body) != {'expected_version'} if activate else len(body) < 2:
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
            if body.get('archived') and self.db.execute(
                    "SELECT 1 FROM conversation_settings WHERE key=? AND value=?", (active_key, ident)).fetchone():
                self._create('新对话', character_id)
        return self.get(ident)

    def begin_delete(self, ident, body, *, runs=None, busy_character=None):
        """(intent, whether this call deleted it); the replay record commits with the cleanup."""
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
                intent = {'character': character, 'revision': revision, 'run_ids': sorted(run_ids)}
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
        """Caller holds both store locks."""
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
        for owner, task_id in db.execute("SELECT conversation_id,json_extract(result,'$.task_id') FROM personal_jobs"
                                         " WHERE json_extract(result,'$.task_id') IS NOT NULL"):
            (task_ids if owner == ident else other_tasks).add(task_id)
        return run_ids, task_ids - other_tasks

    def _forget_journal(self, run_ids=None):
        """run_ids None: every turn's."""
        runs, args = "SELECT run_id FROM memory_agent_runs WHERE prompt_version='conversation-v2'", ()
        if run_ids is not None:
            runs, args = runs + " AND run_id IN (SELECT value FROM json_each(?))", (json.dumps(run_ids),)
        self.db.execute(f'DELETE FROM memory_agent_events WHERE run_id IN ({runs})', args)
        self.db.execute(f'DELETE FROM memory_agent_runs WHERE run_id IN ({runs})', args)

    def _delete_jobs(self, where, args=()):
        for table in ('personal_job_events', 'personal_job_leases', 'personal_job_runs'):
            self.db.execute('DELETE FROM ' + table + ' WHERE job_id IN (SELECT job_id FROM personal_jobs WHERE ' + where + ')', args)
        self.db.execute('DELETE FROM personal_jobs WHERE ' + where, args)
