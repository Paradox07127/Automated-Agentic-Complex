"""agentd's shared SQLite file (0600, WAL): one table per feature; the caller names the file."""
from contextlib import closing
import json
import logging
import os
from pathlib import Path
import sqlite3
import threading
import time

from fsutil import atomic_write_text

LOG = logging.getLogger(__name__)

# The DDL of the character_agent tables; each owner module reads it here.
DELIVERY_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS personal_job_runs (job_id TEXT NOT NULL, run_id TEXT PRIMARY KEY, generation INTEGER NOT NULL,"
    " conversation_id TEXT, character_id TEXT, source_run_id TEXT, created_at REAL NOT NULL, first_event_seq INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS personal_job_runs_job ON personal_job_runs(job_id,generation)",
    "CREATE TABLE IF NOT EXISTS personal_deliveries (delivery_id TEXT PRIMARY KEY, canonical_task_id TEXT NOT NULL,"
    " run_id TEXT NOT NULL UNIQUE, task_id TEXT, job_id TEXT, goal_id TEXT, conversation_id TEXT, character_id TEXT NOT NULL,"
    " source_run_id TEXT, parent_run_id TEXT, scope_id TEXT, generation INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,"
    " state TEXT NOT NULL, outcome TEXT NOT NULL, verification_source TEXT NOT NULL, decision_source TEXT,"
    " title TEXT NOT NULL, payload TEXT NOT NULL, produced_at REAL NOT NULL, presented_at REAL, viewed_at REAL, decided_at REAL,"
    " redacted INTEGER NOT NULL DEFAULT 0, schema_version INTEGER NOT NULL DEFAULT 1,"
    " delivery_version INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS personal_deliveries_owner ON personal_deliveries(conversation_id,produced_at)",
    "CREATE UNIQUE INDEX IF NOT EXISTS personal_delivery_version ON personal_deliveries(canonical_task_id,delivery_version)",
    "CREATE TABLE IF NOT EXISTS personal_delivery_events (delivery_id TEXT NOT NULL, revision INTEGER NOT NULL,"
    " state TEXT NOT NULL, at REAL NOT NULL, actor TEXT NOT NULL, PRIMARY KEY(delivery_id,revision))",
)


OBSERVATION_BRIEF_SCHEMA = (
    'CREATE TABLE IF NOT EXISTS observation_briefs (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, period TEXT NOT NULL, date TEXT NOT NULL, timezone TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL, updated_at REAL NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, body TEXT, dependencies TEXT, consent_epoch INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS observation_briefs_character ON observation_briefs(character_id,updated_at)',
    'CREATE INDEX IF NOT EXISTS observation_briefs_expiry ON observation_briefs(updated_at)',
    'CREATE TABLE IF NOT EXISTS observation_brief_failures (brief_id TEXT PRIMARY KEY, code TEXT NOT NULL, validation_path TEXT, at REAL NOT NULL)',
    'CREATE INDEX IF NOT EXISTS episodes_brief_window ON episodes(start,id)',
)

CONTINUOUS_OBSERVATION_SCHEMA = (
    'CREATE TABLE IF NOT EXISTS observation_content (hash TEXT PRIMARY KEY,text TEXT NOT NULL,image BLOB,created_at REAL NOT NULL)',
    # created_at sits after the image in the table row.
    'CREATE INDEX IF NOT EXISTS observation_content_created ON observation_content(hash,created_at)',
    # Content still holding a screenshot or text, oldest first, for the retention tiers.
    'CREATE INDEX IF NOT EXISTS observation_content_image ON observation_content(created_at,hash) WHERE image IS NOT NULL',
    "CREATE INDEX IF NOT EXISTS observation_content_text ON observation_content(created_at,hash) WHERE text!=''",
    'CREATE TABLE IF NOT EXISTS observation_frames (id TEXT PRIMARY KEY,character_id TEXT NOT NULL,at REAL NOT NULL,origin TEXT NOT NULL,source_key TEXT NOT NULL,revision TEXT NOT NULL,consent_epoch INTEGER NOT NULL,requires TEXT NOT NULL,metadata TEXT NOT NULL,content_hash TEXT NOT NULL,previous_id TEXT)',
    'CREATE INDEX IF NOT EXISTS observation_frame_time ON observation_frames(character_id,at)',
    'CREATE INDEX IF NOT EXISTS observation_frame_expiry ON observation_frames(at)',
    'CREATE INDEX IF NOT EXISTS observation_frame_content ON observation_frames(content_hash)',
    "CREATE INDEX IF NOT EXISTS observation_ready_queue ON observation_frames(COALESCE(json_extract(metadata,'$.transport_page'),0),character_id,at,id)",
    'CREATE INDEX IF NOT EXISTS observation_frame_latest_hash ON observation_frames(character_id,source_key,at,id,content_hash)',
    # The few frames of a source that still carry their accessibility tree.
    "CREATE INDEX IF NOT EXISTS observation_frame_nodes ON observation_frames(character_id,source_key,id) WHERE json_type(metadata,'$.nodes')='array'",
    'CREATE TABLE IF NOT EXISTS observation_analyses (id TEXT PRIMARY KEY,character_id TEXT NOT NULL,at REAL NOT NULL,run_id TEXT NOT NULL,body TEXT NOT NULL,dependencies TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS observation_analyses_character ON observation_analyses(character_id,at)',
    'CREATE INDEX IF NOT EXISTS observation_analyses_expiry ON observation_analyses(at)',
    'CREATE TABLE IF NOT EXISTS observation_processed (id TEXT PRIMARY KEY,analysis_id TEXT NOT NULL,interpreted_at REAL NOT NULL)',
    'CREATE TABLE IF NOT EXISTS observation_input_identity (fingerprint TEXT PRIMARY KEY,observation_id TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS observation_input_frame ON observation_input_identity(observation_id)',
    'CREATE TABLE IF NOT EXISTS observation_aliases (id TEXT PRIMARY KEY,canonical_id TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS observation_alias_target ON observation_aliases(canonical_id)',
    'CREATE TABLE IF NOT EXISTS observation_work_events (id TEXT PRIMARY KEY,character_id TEXT NOT NULL,at REAL NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,dependencies TEXT NOT NULL,analysis_id TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS observation_work_events_expiry ON observation_work_events(at)',
)

WORKLOG_SCHEMA = (
    'CREATE TABLE IF NOT EXISTS session_summaries (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, session_key TEXT NOT NULL, project TEXT, cwd TEXT, day TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, task_id TEXT, yours INTEGER NOT NULL DEFAULT 0, agent_events INTEGER NOT NULL DEFAULT 0, away INTEGER NOT NULL DEFAULT 0, requires TEXT NOT NULL, sources TEXT NOT NULL, input_sha256 TEXT NOT NULL, run_id TEXT, model TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL)',
    'CREATE INDEX IF NOT EXISTS session_summaries_day ON session_summaries(character_id, day, start)',
    'CREATE INDEX IF NOT EXISTS session_summaries_task ON session_summaries(task_id)',
    'CREATE INDEX IF NOT EXISTS session_summaries_key ON session_summaries(session_key, start)',
    "CREATE TABLE IF NOT EXISTS task_cards (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, project TEXT, title TEXT NOT NULL, goal TEXT NOT NULL, goal_authority TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','done','parked','uncertain')), status_authority TEXT NOT NULL, progress TEXT NOT NULL, next_step TEXT, blockers TEXT NOT NULL DEFAULT '[]', first_at REAL NOT NULL, last_at REAL NOT NULL, revision INTEGER NOT NULL DEFAULT 1, edited INTEGER NOT NULL DEFAULT 0, requires TEXT NOT NULL, run_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL)",
    'CREATE INDEX IF NOT EXISTS task_cards_status ON task_cards(character_id, status, last_at)',
    "CREATE TABLE IF NOT EXISTS day_summaries (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, period TEXT NOT NULL CHECK (period IN ('day','week')), date TEXT NOT NULL, timezone TEXT NOT NULL, headline TEXT NOT NULL, body TEXT NOT NULL, inject TEXT NOT NULL, partial INTEGER NOT NULL, sources TEXT NOT NULL, requires TEXT NOT NULL, state TEXT NOT NULL, run_id TEXT, model TEXT, generated_at REAL NOT NULL)",
    'CREATE UNIQUE INDEX IF NOT EXISTS day_summaries_unique ON day_summaries(character_id, period, date)',
)

SCHEDULE_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS schedules (schedule_id TEXT PRIMARY KEY, title TEXT NOT NULL, instruction TEXT NOT NULL,"
    " trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('daily','weekly','session_done')), trigger_json TEXT NOT NULL,"
    " enabled INTEGER NOT NULL DEFAULT 0, created_from TEXT NOT NULL CHECK (created_from IN ('user','agent_proposal')),"
    " conversation_id TEXT, next_run_at REAL, last_run_at REAL, last_job_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL, scope_id TEXT,"
    " accepted_at REAL)",
    "CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled,next_run_at)",
    "CREATE TABLE IF NOT EXISTS schedule_runs (run_id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, due_at REAL NOT NULL,"
    " started_at REAL, job_id TEXT, state TEXT NOT NULL CHECK (state IN ('started','skipped','missed','failed')), error TEXT)",
    "CREATE INDEX IF NOT EXISTS schedule_runs_schedule ON schedule_runs(schedule_id,due_at)",
)

CONVERSATION_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,"
    " archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL, character_id TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS conversation_turns (event_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS conversation_turns_conversation ON conversation_turns(conversation_id)",
    "CREATE TABLE IF NOT EXISTS conversation_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
)

SESSION_MANAGEMENT_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS session_management (session_id TEXT PRIMARY KEY, pinned INTEGER NOT NULL,"
    " archived INTEGER NOT NULL, revision INTEGER NOT NULL)",
)

SEMANTIC_ATTEMPTS_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS semantic_attempts (id INTEGER PRIMARY KEY, purpose TEXT NOT NULL,"
    " outcome TEXT NOT NULL, at REAL NOT NULL, day TEXT NOT NULL,"
    " counted INTEGER NOT NULL, conversation INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS semantic_attempts_window ON semantic_attempts(at)",
    "CREATE INDEX IF NOT EXISTS semantic_attempts_day ON semantic_attempts(day,purpose)",
)


LOG_RETENTION = 7 * 86400  # seconds a PrunedLog row is kept

MEMORY_AGENT_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS agent_memory_processed (source_id TEXT PRIMARY KEY, version TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS memory_tombstones (digest TEXT PRIMARY KEY, at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS fact_sightings (fact_id TEXT NOT NULL, source_id TEXT NOT NULL,"
    " day TEXT NOT NULL, confidence REAL NOT NULL, PRIMARY KEY(fact_id,source_id))",
    "CREATE TABLE IF NOT EXISTS personal_job_leases (job_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS personal_goals (goal_id TEXT PRIMARY KEY, title TEXT NOT NULL, objective TEXT NOT NULL,"
    " state TEXT NOT NULL, revision INTEGER NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS personal_jobs (job_id TEXT PRIMARY KEY, goal_id TEXT, title TEXT NOT NULL,"
    " state TEXT NOT NULL, run_id TEXT NOT NULL, previous_run_id TEXT, payload TEXT, result TEXT,"
    " created_at REAL NOT NULL, updated_at REAL NOT NULL, conversation_id TEXT, source_turn_id TEXT,"
    " generation INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS personal_job_events (event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, seq INTEGER NOT NULL,"
    " state TEXT NOT NULL, at REAL NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, UNIQUE(job_id,seq))",
    "CREATE INDEX IF NOT EXISTS personal_job_events_pending ON personal_job_events(at) WHERE delivered=0",
    "CREATE TABLE IF NOT EXISTS memory_agent_runs (run_id TEXT PRIMARY KEY, backend TEXT NOT NULL, model TEXT NOT NULL,"
    " character_id TEXT NOT NULL, started_at REAL NOT NULL, finished_at REAL, state TEXT NOT NULL,"
    " prompt_version TEXT NOT NULL, input_sha256 TEXT NOT NULL, detail TEXT, redacted_reason TEXT)",
    "CREATE TABLE IF NOT EXISTS memory_agent_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, at REAL NOT NULL,"
    " event TEXT NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(run_id, seq))",
)

SCHEMA = (
    # resume_run_id: the character-agent run this row resumes; NULL for a row that resumes none
    "CREATE TABLE IF NOT EXISTS history_turns (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,"
    " turn_id TEXT, source TEXT NOT NULL, character_id TEXT NOT NULL, persona_revision TEXT,"
    " user_text TEXT NOT NULL, reply TEXT NOT NULL, state TEXT NOT NULL, started_at REAL NOT NULL,"
    " ended_at REAL NOT NULL, raw_reply TEXT, resume_run_id TEXT)",
    "CREATE INDEX IF NOT EXISTS history_turns_turn ON history_turns(turn_id)",
    # rowid = history_turns.id; body is history.terms() joined by spaces
    "CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(body, tokenize='unicode61')",
    "CREATE TABLE IF NOT EXISTS own_sessions (session_id TEXT PRIMARY KEY, origin TEXT, target TEXT NOT NULL,"
    " cwd TEXT NOT NULL, title TEXT NOT NULL, native_id TEXT, state TEXT NOT NULL, last_line TEXT,"
    " started_at REAL NOT NULL, updated_at REAL NOT NULL, mode TEXT NOT NULL DEFAULT 'read_only',"
    " seq INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS trace_events (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,"
    " trace_id TEXT NOT NULL, turn_id TEXT, producer TEXT NOT NULL, producer_epoch INTEGER NOT NULL,"
    " seq INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, t_wall TEXT NOT NULL, t_recv_wall TEXT,"
    " day TEXT NOT NULL, stored_at REAL NOT NULL, event TEXT NOT NULL, text TEXT)",
    "CREATE INDEX IF NOT EXISTS trace_events_trace ON trace_events (trace_id)",
    "CREATE INDEX IF NOT EXISTS trace_events_kind ON trace_events (kind, stored_at)",
    "CREATE INDEX IF NOT EXISTS trace_events_stored ON trace_events (stored_at)",
    "CREATE INDEX IF NOT EXISTS trace_events_day ON trace_events (day)",
    "CREATE INDEX IF NOT EXISTS trace_events_day_kind ON trace_events (day, kind)",
    "CREATE INDEX IF NOT EXISTS trace_events_inputs ON trace_events (kind, julianday(t_wall) DESC, id) WHERE kind='input.received'",
    "CREATE INDEX IF NOT EXISTS trace_events_input_turn ON trace_events (turn_id, id) WHERE kind='input.received'",
    "CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY, fact_id TEXT NOT NULL, version INTEGER NOT NULL,"
    " kind TEXT NOT NULL, text TEXT, source TEXT NOT NULL, evidence TEXT NOT NULL, occurred_at REAL,"
    " recorded_at REAL NOT NULL, state TEXT NOT NULL, last_used_at REAL, reinforcement REAL NOT NULL DEFAULT 0,"
    " reinforced_at REAL, owner TEXT, changed_by TEXT, UNIQUE(fact_id, version))",
    "CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(body, tokenize='unicode61')",
    # one row per fact the user locked or marked 不再提及 on the memory page; a fact with no row is neither
    "CREATE TABLE IF NOT EXISTS fact_marks (fact_id TEXT PRIMARY KEY, locked INTEGER NOT NULL DEFAULT 0,"
    " quiet INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS memory_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS fact_uses (fact_id TEXT NOT NULL, version INTEGER NOT NULL, line_id TEXT NOT NULL,"
    " used_at REAL NOT NULL, mode TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS fact_uses_fact ON fact_uses (fact_id, used_at)",
    "CREATE INDEX IF NOT EXISTS fact_uses_recent ON fact_uses (mode, used_at, fact_id)",
    "CREATE TABLE IF NOT EXISTS capture_budget (id INTEGER PRIMARY KEY, request_id TEXT UNIQUE NOT NULL,"
    " state TEXT NOT NULL, look INTEGER NOT NULL, reserved_at REAL NOT NULL, settled_at REAL)",
    "CREATE TABLE IF NOT EXISTS model_usage (id INTEGER PRIMARY KEY, day TEXT NOT NULL, model TEXT NOT NULL,"
    " call TEXT NOT NULL, calls INTEGER NOT NULL, input_tokens INTEGER NOT NULL,"
    " cache_creation_input_tokens INTEGER NOT NULL, cache_read_input_tokens INTEGER NOT NULL,"
    " output_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, channel_json TEXT NOT NULL DEFAULT '{}',"
    " UNIQUE(day, model, call))",
    "CREATE TABLE IF NOT EXISTS character_state (character_id TEXT PRIMARY KEY, energy REAL, valence REAL,"
    " causes TEXT, updated_at REAL)",
    # one row per write of a changed character_state: at epoch seconds; cause: the last change's, NULL for drift alone
    "CREATE TABLE IF NOT EXISTS character_state_log (id INTEGER PRIMARY KEY, character_id TEXT NOT NULL,"
    " at REAL NOT NULL, energy REAL NOT NULL, valence REAL NOT NULL, cause TEXT)",
    "CREATE INDEX IF NOT EXISTS character_state_log_at ON character_state_log (character_id, at)",
    # character.desk_log: kind pat, pinch, greet, drag or wheel is one row per time, until NULL; kind visible or edge is
    # one row per span, until its end, or while it runs the last time it was seen to hold; at, until: epoch seconds
    "CREATE TABLE IF NOT EXISTS desk_log (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at REAL NOT NULL, until REAL)",
    "CREATE INDEX IF NOT EXISTS desk_log_at ON desk_log (at)",
    "CREATE TABLE IF NOT EXISTS ritual_log (day TEXT NOT NULL, kind TEXT NOT NULL, line_id TEXT NOT NULL,"
    " state TEXT NOT NULL, at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS own_session_lines (session_id TEXT NOT NULL, seq INTEGER NOT NULL,"
    " role TEXT NOT NULL, text TEXT NOT NULL, ts REAL NOT NULL, PRIMARY KEY (session_id, seq))",
    "CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, target TEXT NOT NULL, cwd TEXT NOT NULL,"
    " title TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, verify_cmd TEXT, session_id TEXT,"
    " created_at REAL NOT NULL, updated_at REAL NOT NULL, result_json TEXT, requested_by TEXT)",
    "CREATE TABLE IF NOT EXISTS task_events (task_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,"
    " at REAL NOT NULL, attrs_json TEXT, PRIMARY KEY (task_id, seq))",
    # due_at NULL: a reminder waiting for its trigger; series_at: a repeating one's own next time while due_at holds a
    # snoozed re-delivery, else NULL; handled_at: when the user completed, cancelled or snoozed what last came due, NULL
    # until then
    "CREATE TABLE IF NOT EXISTS commitments (id TEXT PRIMARY KEY, text TEXT NOT NULL, due_at REAL,"
    " state TEXT NOT NULL, created_at REAL NOT NULL, created_line TEXT, delivered_line TEXT,"
    " updated_at REAL NOT NULL, revision INTEGER NOT NULL DEFAULT 1, repeat TEXT, trigger TEXT, seen_at REAL,"
    " series_at REAL, handled_at REAL)",
    "CREATE INDEX IF NOT EXISTS commitments_due ON commitments (due_at)",
    # request: the JSON of [path, body] it answered; answer: the JSON of its (code, body)
    "CREATE TABLE IF NOT EXISTS idempotency_receipts (key TEXT PRIMARY KEY, request TEXT NOT NULL,"
    " answer TEXT NOT NULL, at REAL NOT NULL)",
    # day: a local date, ISO; count: proactive lines said that day; blocked: non-P0 lines refused that day
    "CREATE TABLE IF NOT EXISTS gate_day (day TEXT PRIMARY KEY, count INTEGER NOT NULL, blocked INTEGER NOT NULL)",
    # kind: a gate category the user muted (the character's settings tool)
    "CREATE TABLE IF NOT EXISTS gate_mute (kind TEXT PRIMARY KEY)",
    "CREATE TABLE IF NOT EXISTS proactive_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS proactive_log (id TEXT PRIMARY KEY, channel TEXT NOT NULL, trigger TEXT NOT NULL,"
    " subject TEXT, text TEXT NOT NULL, offer TEXT, reply TEXT, shown_at REAL NOT NULL, outcome TEXT, outcome_at REAL)",
    # threads, open_questions, apps, hosts, titles: JSON arrays; titles: the window titles of the span's events;
    # typed: 1 when an event of the span had typed text (a value, selection or prompt); presence, user_actions and
    # agent_actions: JSON arrays; version: 3; run_id: the memory_agent_runs row that wrote it; edited: 1 once the user
    # edited its title or description
    # AUTOINCREMENT: a deleted id is never given again, so a fact's "episode:<id>@<day>" evidence names one episode
    "CREATE TABLE IF NOT EXISTS episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, start REAL NOT NULL, end REAL NOT NULL,"
    " title TEXT NOT NULL, description TEXT NOT NULL, threads TEXT NOT NULL, open_questions TEXT NOT NULL,"
    " apps TEXT NOT NULL, hosts TEXT NOT NULL, created_at REAL NOT NULL, titles TEXT NOT NULL, typed INTEGER NOT NULL,"
    " presence TEXT, user_actions TEXT NOT NULL, agent_actions TEXT NOT NULL,"
    " version INTEGER NOT NULL, run_id TEXT, edited INTEGER NOT NULL DEFAULT 0, owner TEXT)",
    # rowid = episodes.id; body is history.terms() of the title, description and threads joined by spaces
    "CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(body, tokenize='unicode61')",
) + (MEMORY_AGENT_SCHEMA + DELIVERY_SCHEMA + OBSERVATION_BRIEF_SCHEMA + CONTINUOUS_OBSERVATION_SCHEMA
     + WORKLOG_SCHEMA + SCHEDULE_SCHEMA + CONVERSATION_SCHEMA + SESSION_MANAGEMENT_SCHEMA + SEMANTIC_ATTEMPTS_SCHEMA) + (
    """CREATE TRIGGER IF NOT EXISTS observation_frame_cleanup AFTER DELETE ON observation_frames BEGIN
        DELETE FROM observation_processed WHERE id=OLD.id;
        DELETE FROM observation_input_identity WHERE observation_id=OLD.id;
        DELETE FROM observation_aliases WHERE id=OLD.id OR canonical_id=OLD.id;
        DELETE FROM observation_content WHERE hash=OLD.content_hash
            AND NOT EXISTS (SELECT 1 FROM observation_frames WHERE content_hash=OLD.content_hash);
    END""",)


class _Checkpoints:
    """The one thread that runs each connection's idle checkpoint once it falls due."""
    def __init__(self):
        self._wake = threading.Condition()
        self._due = {}  # connection -> time.monotonic() its checkpoint falls due
        self._thread = None

    def schedule(self, db, delay):
        with self._wake:
            self._due[db] = time.monotonic() + delay
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name="sqlite-checkpoint", daemon=True)
                self._thread.start()
            self._wake.notify()

    def cancel(self, db):
        with self._wake:
            self._due.pop(db, None)

    def _run(self):
        while True:
            with self._wake:
                now = time.monotonic()
                ready = [db for db, at in self._due.items() if at <= now]
                for db in ready:
                    del self._due[db]
                if not ready:
                    self._wake.wait(min(self._due.values()) - now if self._due else None)
                    continue
            for db in ready:
                try:
                    db._idle_checkpoint()
                except Exception:  # one connection's failure must not end every other connection's checkpoints
                    LOG.exception("sqlite idle checkpoint failed")


checkpoints = _Checkpoints()


class IdleConnection(sqlite3.Connection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._idle_lock = threading.RLock()
        self._idle_scheduled = False
        self._written_at = None
        self._checkpoint_at = None
        self._changes = self.total_changes
        self._closed = False
        self._wal_owed = False  # a truncate after a delete did not empty the WAL; the idle checkpoint and close retry it

    def execute(self, *args, **kwargs):
        with self._idle_lock:
            result = super().execute(*args, **kwargs)
            self._after_write()
            return result

    def executemany(self, *args, **kwargs):
        with self._idle_lock:
            result = super().executemany(*args, **kwargs)
            self._after_write()
            return result

    def executescript(self, *args, **kwargs):
        with self._idle_lock:
            result = super().executescript(*args, **kwargs)
            self._after_write()
            return result

    def commit(self):
        with self._idle_lock:
            super().commit()
            self._after_write()

    def rollback(self):
        with self._idle_lock:
            super().rollback()

    def __exit__(self, *args):
        with self._idle_lock:
            result = super().__exit__(*args)
            self._after_write()
            return result

    # sqlite3 swaps these callbacks holding the GIL while it waits for the connection's mutex, which a statement that
    # runs the old callback holds while it waits for the GIL: a swap waits for the statements under _idle_lock instead.
    def set_authorizer(self, *args, **kwargs):
        with self._idle_lock:
            super().set_authorizer(*args, **kwargs)

    def set_trace_callback(self, *args, **kwargs):
        with self._idle_lock:
            super().set_trace_callback(*args, **kwargs)

    def _after_write(self):
        if self.total_changes != self._changes:
            self._changes = self.total_changes
            self._written_at = time.monotonic()
            if not self._idle_scheduled:
                self._schedule_checkpoint(30)

    def _schedule_checkpoint(self, delay):
        self._idle_scheduled = True
        checkpoints.schedule(self, delay)

    def truncate_wal(self):
        """After a delete: the WAL goes into the file and is truncated, so no copy of the deleted rows is left. False
        when a reader's snapshot kept it from being emptied; the idle checkpoint then retries until it is."""
        with self._idle_lock:
            self._wal_owed = True
            try:
                self._wal_owed = super().execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] != 0
            finally:
                if self._wal_owed:
                    self._schedule_checkpoint(30)
            return not self._wal_owed

    def owe_truncate(self):
        """At open: a -wal a run left behind (it crashed or quit before a blocked truncate was retried; the flag lived
        only in memory) may still hold deleted rows, so the first idle checkpoint truncates it."""
        with self._idle_lock:
            self._wal_owed = True
            self._schedule_checkpoint(30)

    def _checkpoint_wal(self):
        if self._wal_owed:
            self._wal_owed = super().execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] != 0
        else:
            super().execute("PRAGMA wal_checkpoint(PASSIVE)")

    def _idle_checkpoint(self):
        with self._idle_lock:
            if self._closed:
                return
            self._idle_scheduled = False
            now = time.monotonic()
            delay = 0 if self._wal_owed or self._written_at is None else max(0, self._written_at + 30 - now,
                                                 0 if self._checkpoint_at is None else self._checkpoint_at + 300 - now)
            if self.in_transaction:
                delay = max(delay, 30)
            if delay:
                self._schedule_checkpoint(delay)
                return
            self._checkpoint_at = now
            try:
                self._checkpoint_wal()
            except sqlite3.OperationalError as error:
                if error.sqlite_errorcode not in (sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_BUSY):
                    LOG.warning("sqlite idle checkpoint failed: %s", type(error).__name__)
                self._schedule_checkpoint(300)
            else:
                if self._wal_owed:  # a reader still holds a snapshot from before the delete
                    self._schedule_checkpoint(300)

    def close(self):
        with self._idle_lock:
            self._closed = True
            if self._idle_scheduled:
                checkpoints.cancel(self)
                self._idle_scheduled = False
            try:
                if self._wal_owed and not self.in_transaction:
                    self._checkpoint_wal()
            except sqlite3.Error as error:  # a close never fails; what is left is truncated at the next open
                LOG.warning("sqlite close checkpoint failed: %s", type(error).__name__)
            finally:
                super().close()


# secure_delete zeroes deleted rows, so a checkpoint leaves no copy of them.
PRIVATE_PRAGMAS = ("journal_mode=WAL", "busy_timeout=5000", "journal_size_limit=4194304", "secure_delete=ON")

USER_VERSION = 2
# What moves a store from the version before each key to it; SCHEMA already has every table as it is now.
MIGRATIONS = {2: ("ALTER TABLE commitments ADD COLUMN handled_at REAL",
                  *(f"ALTER TABLE model_usage DROP COLUMN {name}" for name in ("incomplete", "failed", "cancelled", "local")))}


def _wal_left(path):
    """A -wal with frames in it before this run opens the file: a run that ended without its last truncate."""
    try:
        return os.path.getsize(f"{path}-wal") > 0
    except (OSError, ValueError):
        return False


class NewerStoreError(Exception):
    """The user store was written by a newer agentd (its user_version is above USER_VERSION)."""
    code = "local_data_newer_version"

    def __init__(self, path, version):
        super().__init__(f"{path} is at user_version {version}; this agentd reads up to {USER_VERSION}")


def open_store(path):
    """The user store at path, at USER_VERSION; NewerStoreError, the file untouched, when a newer agentd wrote it."""
    os.close(os.open(path, os.O_CREAT, 0o600))  # created private before SQLite opens it
    left = _wal_left(path)
    db = sqlite3.connect(str(path), check_same_thread=False, factory=IdleConnection)
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version > USER_VERSION:
        db.close()
        raise NewerStoreError(path, version)
    for pragma in PRIVATE_PRAGMAS:
        db.execute(f"PRAGMA {pragma}")
    # Reads go through the OS page cache instead of pread into SQLite's 2 MB heap cache; mapped pages are reclaimable.
    db.execute("PRAGMA mmap_size=268435456")
    with db:
        db.execute("BEGIN IMMEDIATE")
        # A build before user_version left version 1's tables at 0.
        if version == 0 and db.execute("SELECT 1 FROM sqlite_master WHERE name = 'commitments'").fetchone():
            version = 1
        for step in range(version + 1, USER_VERSION + 1) if version else ():
            for statement in MIGRATIONS[step]:
                db.execute(statement)
        for statement in SCHEMA:
            db.execute(statement)
        for index in sorted(FTS):  # a deleted row's words leave the index pages too, not only the row
            db.execute(f"INSERT INTO {index}({index}, rank) VALUES('secure-delete', 1)")
        db.execute(f"PRAGMA user_version = {USER_VERSION}")
    if left:
        db.owe_truncate()
    return db


def open_derived(path, version):
    """A file agentd rebuilds from what it observes: one at another schema version (PRAGMA user_version) is emptied in
    place and starts over at version, and a corrupt file is removed and recreated cleanly; a lock or a disk error
    raises with the file left as it is. Bump version with every schema or stored-shape change; there is no migration."""
    def _open():
        left = _wal_left(path)
        db = sqlite3.connect(str(path), check_same_thread=False, factory=IdleConnection)
        try:
            if db.execute("PRAGMA user_version").fetchone()[0] != version:
                db.setconfig(sqlite3.SQLITE_DBCONFIG_RESET_DATABASE, True)
                db.execute("VACUUM")
                db.setconfig(sqlite3.SQLITE_DBCONFIG_RESET_DATABASE, False)
                db.execute(f"PRAGMA user_version = {int(version)}")
            elif db.execute("PRAGMA quick_check").fetchone()[0] != "ok":  # a header that reads can sit on lost pages
                error = sqlite3.DatabaseError("database disk image is malformed")
                error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
                raise error
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA synchronous=NORMAL")
            db.execute("PRAGMA busy_timeout=5000")
            db.execute("PRAGMA journal_size_limit=67108864")
            if left:
                db.owe_truncate()
            return db
        except BaseException:
            db.close()
            raise

    try:
        return _open()
    except sqlite3.DatabaseError as error:
        target = str(path)
        corrupt = error.sqlite_errorcode & 0xff in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB)
        if corrupt and target != ":memory:" and not target.startswith("file:"):
            for suffix in ("", "-wal", "-shm"):
                try:
                    os.unlink(target + suffix)
                except FileNotFoundError:
                    pass
            return _open()
        raise


def path_of(db):
    """The file a connection has open."""
    return db.execute("PRAGMA database_list").fetchone()[2]


def compact(path):
    """VACUUM, then copy the WAL into the file and truncate it: deleted rows stay in neither free pages nor the WAL.
    False when a reader's snapshot kept the WAL from being emptied within the busy timeout."""
    db = sqlite3.connect(path)
    try:
        db.execute("VACUUM")
        return db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
    finally:
        db.close()


def open_private_db(path, schema, *, row_factory=None):
    """Open an isolated 0600 WAL SQLite file (idle checkpoints, optional row factory) and apply its DDL."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.touch(mode=0o600, exist_ok=True)
    left = _wal_left(path)
    db = sqlite3.connect(path, check_same_thread=False, factory=IdleConnection)
    if row_factory is not None:
        db.row_factory = row_factory
    for pragma in PRIVATE_PRAGMAS:
        db.execute(f"PRAGMA {pragma}")
    db.execute("PRAGMA synchronous=NORMAL")
    db.executescript(schema)
    db.commit()
    if left:
        db.owe_truncate()
    return db


def checkpoint(owner):
    """After a partial delete: the WAL goes into the file and is truncated, so no copy of the zeroed rows is left.
    owner: a store with db and lock. False when a reader's snapshot kept the WAL from being emptied; it is retried."""
    with owner.lock:
        return owner.db.truncate_wal()


def count_rows(path, table):
    """COUNT(*) of table on a connection of its own."""
    db = sqlite3.connect(path)
    try:
        return db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    finally:
        db.close()


def rewrite_jsonl(path, keep):
    if path is None or not Path(path).exists():
        return
    path = Path(path)
    kept = []
    with path.open(encoding="utf-8") as source:
        for number, line in enumerate(source, 1):
            try:
                record = json.loads(line)
            except ValueError:
                LOG.warning("dropping unreadable line %s:%d", path, number)
                continue
            if keep(record):
                kept.append(line if line.endswith("\n") else line + "\n")
    atomic_write_text(path, "".join(kept))


class PrunedLog:
    """A diagnostic JSONL file of rows with ts: rows over LOG_RETENTION old go at open and, at most hourly, on append.
    path None: nothing is written. The owner serializes calls under its own lock."""
    def __init__(self, path, clock):
        self.path, self.clock = path, clock
        self._pruned_at = clock()
        rewrite_jsonl(path, lambda row: row.get("ts", 0) >= self._pruned_at - LOG_RETENTION)

    def append(self, record, **dumps):
        """dumps: this log's json.dumps options."""
        if self.path is None:
            return
        now = self.clock()
        if now - self._pruned_at >= 3600:
            rewrite_jsonl(self.path, lambda row: row.get("ts", 0) >= now - LOG_RETENTION)
            self._pruned_at = now
        with open(self.path, "a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, **dumps) + "\n")

    def truncate(self):
        """The file emptied; False without one."""
        if self.path is None:
            return False
        with open(self.path, "w", encoding="utf-8"):
            return True

    def forget_where(self, keep):
        rewrite_jsonl(self.path, keep)

    def forget_since(self, cutoff):
        self.forget_where(lambda row: row.get("ts", 0) < cutoff)


# Shared-store data ownership. New tables must declare a reset policy before deletion succeeds.
USER_DATA = frozenset(("history_turns", "own_sessions", "trace_events", "facts", "fact_uses", "fact_sightings", "fact_marks",
                       "character_state", "character_state_log", "ritual_log", "own_session_lines", "tasks",
                       "task_events", "commitments", "schedules", "schedule_runs", "idempotency_receipts", "desk_log",
                       "episodes", "memory_agent_runs", "memory_agent_events",
                       "personal_goals", "personal_jobs", "personal_job_events", "personal_job_leases",
                       "agent_memory_processed", "memory_tombstones", "conversations", "conversation_turns",
                       "conversation_settings", "session_management", "personal_job_runs", "personal_deliveries",
                       "personal_delivery_events", "observation_briefs", "observation_brief_failures",
                       "observation_content", "observation_frames", "observation_analyses", "observation_work_events", "observation_processed",
                       "observation_input_identity", "observation_aliases", "session_summaries", "task_cards",
                       "day_summaries", "proactive_log"))
# FTS5 indexes of user data: cleared through the virtual table, never counted (their rows repeat history_turns/episodes/facts).
FTS = frozenset(("history_fts", "episodes_fts", "facts_fts"))
# Settings and spent budgets survive reset: deletion must not reset a user's opt-out or evade a cap.
RETAINED = frozenset(("memory_settings", "capture_budget", "model_usage", "gate_day", "gate_mute", "semantic_attempts",
                      "proactive_settings"))


class DataLifecycle:
    def __init__(self, connections):
        self.paths = {path_of(db) for db in connections if db is not None}
        self.paths.discard("")
        self.tables = {}
        for path in self.paths:
            with closing(sqlite3.connect(path)) as db:
                tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
                          if not r[0].startswith("sqlite_")
                          and not any(r[0].startswith(f"{fts}_") for fts in FTS)}  # FTS5 shadow tables
            if tables - USER_DATA - FTS - RETAINED:
                raise ValueError("unclassified user-data table")
            self.tables[path] = tables & (USER_DATA | FTS)

    def counts(self):
        counts = {}
        for path, tables in self.tables.items():
            with closing(sqlite3.connect(path)) as db:
                for table in tables - FTS:
                    counts[table] = counts.get(table, 0) + db.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
        return counts

    def clear(self):
        for path, tables in self.tables.items():
            with closing(sqlite3.connect(path)) as db, db:
                for table in tables:
                    db.execute(f'DELETE FROM "{table}"')
