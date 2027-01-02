from contextlib import closing, contextmanager, suppress
import json
import logging
import os
from pathlib import Path
import sqlite3
import threading
import weakref

from infra import paths
from infra.canonical_json import digest
from infra.set_aside import delete_all, forget_set_aside, move_aside


LOG = logging.getLogger(__name__)
SUFFIXES = ("", "-wal", "-shm")  # of the files of one database


SCHEMA = (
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
    'CREATE TABLE IF NOT EXISTS session_summaries (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, session_key TEXT NOT NULL, project TEXT, cwd TEXT, day TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, task_id TEXT, yours INTEGER NOT NULL DEFAULT 0, agent_events INTEGER NOT NULL DEFAULT 0, away INTEGER NOT NULL DEFAULT 0, requires TEXT NOT NULL, sources_sha256 TEXT NOT NULL, input_sha256 TEXT NOT NULL, run_id TEXT, model TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL)',
    'CREATE INDEX IF NOT EXISTS session_summaries_day ON session_summaries(character_id, day, start)',
    'CREATE INDEX IF NOT EXISTS session_summaries_task ON session_summaries(task_id)',
    'CREATE INDEX IF NOT EXISTS session_summaries_key ON session_summaries(session_key, start)',
    "CREATE TABLE IF NOT EXISTS day_summaries (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, period TEXT NOT NULL CHECK (period IN ('day','week')), date TEXT NOT NULL, timezone TEXT NOT NULL, headline TEXT NOT NULL, body TEXT NOT NULL, inject TEXT NOT NULL, partial INTEGER NOT NULL, sources TEXT NOT NULL, requires TEXT NOT NULL, state TEXT NOT NULL, run_id TEXT, model TEXT, generated_at REAL NOT NULL)",
    'CREATE UNIQUE INDEX IF NOT EXISTS day_summaries_unique ON day_summaries(character_id, period, date)',
    "CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,"
    " archived INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL, character_id TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS conversation_turns (event_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS conversation_turns_conversation ON conversation_turns(conversation_id)",
    "CREATE TABLE IF NOT EXISTS conversation_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS session_management (session_id TEXT PRIMARY KEY, pinned INTEGER NOT NULL,"
    " archived INTEGER NOT NULL, revision INTEGER NOT NULL)",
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
    "CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY, fact_id TEXT NOT NULL, version INTEGER NOT NULL,"
    " kind TEXT NOT NULL, text TEXT, source TEXT NOT NULL, evidence TEXT NOT NULL, occurred_at REAL,"
    " recorded_at REAL NOT NULL, state TEXT NOT NULL, last_used_at REAL, reinforcement REAL NOT NULL DEFAULT 0,"
    " reinforced_at REAL, owner TEXT, changed_by TEXT, UNIQUE(fact_id, version))",
    "CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(body, tokenize='unicode61')",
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
    # cause: the last change's, NULL for drift alone
    "CREATE TABLE IF NOT EXISTS character_state_log (id INTEGER PRIMARY KEY, character_id TEXT NOT NULL,"
    " at REAL NOT NULL, energy REAL NOT NULL, valence REAL NOT NULL, cause TEXT)",
    "CREATE INDEX IF NOT EXISTS character_state_log_at ON character_state_log (character_id, at)",
    # until: NULL for a touch; the end of a time she was visible, or while it runs the last time it held
    "CREATE TABLE IF NOT EXISTS desk_log (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at REAL NOT NULL, until REAL)",
    "CREATE INDEX IF NOT EXISTS desk_log_at ON desk_log (at)",
    "CREATE TABLE IF NOT EXISTS ritual_log (day TEXT NOT NULL, kind TEXT NOT NULL, line_id TEXT NOT NULL,"
    " state TEXT NOT NULL, at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS letters (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,"
    " at REAL NOT NULL, unread INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS own_session_lines (session_id TEXT NOT NULL, seq INTEGER NOT NULL,"
    " role TEXT NOT NULL, text TEXT NOT NULL, ts REAL NOT NULL, PRIMARY KEY (session_id, seq))",
    "CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, target TEXT NOT NULL, cwd TEXT NOT NULL,"
    " title TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, verify_cmd TEXT, session_id TEXT,"
    " created_at REAL NOT NULL, updated_at REAL NOT NULL, result_json TEXT, requested_by TEXT)",
    "CREATE TABLE IF NOT EXISTS task_events (task_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,"
    " at REAL NOT NULL, attrs_json TEXT, PRIMARY KEY (task_id, seq))",
    "CREATE TABLE IF NOT EXISTS idempotency_receipts (key TEXT PRIMARY KEY, request TEXT NOT NULL,"
    " answer TEXT NOT NULL, at REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS gate_day (day TEXT PRIMARY KEY, count INTEGER NOT NULL, blocked INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS gate_mute (kind TEXT PRIMARY KEY)",
    "CREATE TABLE IF NOT EXISTS proactive_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS proactive_log (id TEXT PRIMARY KEY, channel TEXT NOT NULL, trigger TEXT NOT NULL,"
    " subject TEXT, text TEXT NOT NULL, offer TEXT, reply TEXT, shown_at REAL NOT NULL, outcome TEXT, outcome_at REAL)",
    # AUTOINCREMENT: a deleted id is never given again, so a fact's "episode:<id>@<day>" evidence names one episode
    "CREATE TABLE IF NOT EXISTS episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, start REAL NOT NULL, end REAL NOT NULL,"
    " title TEXT NOT NULL, description TEXT NOT NULL, threads TEXT NOT NULL, open_questions TEXT NOT NULL,"
    " apps TEXT NOT NULL, hosts TEXT NOT NULL, created_at REAL NOT NULL, titles TEXT NOT NULL, typed INTEGER NOT NULL,"
    " presence TEXT, user_actions TEXT NOT NULL, agent_actions TEXT NOT NULL,"
    " version INTEGER NOT NULL, run_id TEXT, edited INTEGER NOT NULL DEFAULT 0, owner TEXT)",
    # rowid = episodes.id; body is history.terms() of the title, description and threads joined by spaces
    "CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(body, tokenize='unicode61')",
    'CREATE INDEX IF NOT EXISTS episodes_brief_window ON episodes(start,id)',
    # segment: the ten minutes' start; screen: observation.timeline's FROM_ bits; windows: WINDOW rows
    "CREATE TABLE IF NOT EXISTS screen_summaries (segment INTEGER PRIMARY KEY, text TEXT NOT NULL, screen INTEGER NOT NULL,"
    " typed INTEGER NOT NULL, windows TEXT NOT NULL)",
    # rowid = screen_summaries.segment; body is history.terms() of the text joined by spaces
    "CREATE VIRTUAL TABLE IF NOT EXISTS screen_summaries_fts USING fts5(body, tokenize='unicode61')",
)

# at: its next time, NULL while it waits for its event; clock, days: the local HH:MM and ISO weekdays of a repeating one;
# snoozed: at is a time this occurrence alone was put off to; the _at of seen and handled: of the last time it came due.
TIMED = (
    "CREATE TABLE IF NOT EXISTS timed (id TEXT PRIMARY KEY, does TEXT NOT NULL CHECK (does IN ('tell','work')), text TEXT NOT NULL,"
    " instruction TEXT, at REAL, clock TEXT, days TEXT, event TEXT,"
    " state TEXT NOT NULL CHECK (state IN ('on','due','done','missed','off')), snoozed INTEGER NOT NULL DEFAULT 0,"
    " conversation_id TEXT, scope_id TEXT, last_run_at REAL, last_job_id TEXT, last_error TEXT, seen_at REAL, handled_at REAL,"
    " revision INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL, updated_at REAL NOT NULL)",
    "CREATE INDEX IF NOT EXISTS timed_next ON timed (state, at)",
)

# What activity.sqlite holds: open_derived empties it when this number changes.
ACTIVITY_VERSION = 2

ACTIVITY = (
    # the pictures her semantic runs may open; image: NULL past IMAGE_KEEP_S
    "CREATE TABLE IF NOT EXISTS observation_frames (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, at REAL NOT NULL,"
    " requires TEXT NOT NULL, source TEXT NOT NULL, metadata TEXT NOT NULL, hash TEXT NOT NULL, image BLOB)",
    'CREATE INDEX IF NOT EXISTS observation_frame_time ON observation_frames(character_id,at)',
    'CREATE TABLE IF NOT EXISTS observation_analyses (id TEXT PRIMARY KEY,character_id TEXT NOT NULL,at REAL NOT NULL,run_id TEXT NOT NULL,body TEXT NOT NULL,dependencies TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS observation_analyses_character ON observation_analyses(character_id,at)',
    'CREATE INDEX IF NOT EXISTS observation_analyses_expiry ON observation_analyses(at)',
    # event: the fields without a column of their own, as JSON; day: the local date of stored_at
    "CREATE TABLE IF NOT EXISTS trace_events (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,"
    " trace_id TEXT NOT NULL, turn_id TEXT, producer TEXT NOT NULL, producer_epoch INTEGER NOT NULL,"
    " seq INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, t_wall TEXT NOT NULL, t_recv_wall TEXT,"
    " day TEXT NOT NULL, stored_at REAL NOT NULL, event TEXT NOT NULL, text TEXT)",
    "CREATE INDEX IF NOT EXISTS trace_events_trace ON trace_events (trace_id)",
    "CREATE INDEX IF NOT EXISTS trace_events_kind ON trace_events (kind, stored_at)",
    "CREATE INDEX IF NOT EXISTS trace_events_stored ON trace_events (stored_at)",
    "CREATE INDEX IF NOT EXISTS trace_events_day_kind ON trace_events (day, kind)",
    "CREATE INDEX IF NOT EXISTS trace_events_inputs ON trace_events (kind, julianday(t_wall) DESC, id) WHERE kind='input.received'",
    "CREATE INDEX IF NOT EXISTS trace_events_input_turn ON trace_events (turn_id, id) WHERE kind='input.received'",
    # Forgetting a turn visits all of its events, but not the much larger stream of independent activity.
    "CREATE INDEX IF NOT EXISTS trace_events_turn ON trace_events (turn_id) WHERE turn_id IS NOT NULL",
    # one step of a coding agent's session as sessions.coding_log keeps it; tag: the kind of line the work record
    # makes of it, NULL for none
    "CREATE TABLE IF NOT EXISTS coding_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, character_id TEXT NOT NULL,"
    " at REAL NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL, role TEXT NOT NULL, tool TEXT, cwd TEXT, title TEXT,"
    " bundle_id TEXT, tag TEXT, text TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS coding_entries_at ON coding_entries (at)",
    "CREATE INDEX IF NOT EXISTS coding_entries_session ON coding_entries (agent, session)",
    "CREATE TABLE IF NOT EXISTS coding_spans (started REAL NOT NULL, through REAL NOT NULL)",
    "CREATE TABLE IF NOT EXISTS coding_floor (at REAL NOT NULL)",
)


_owed = set()  # the open connections whose -wal may still hold deleted rows, or a file that is to shrink
GIVE_BACK = 250  # free pages of one give_back(), 1 MB: a writer waits up to 50 ms for it


def _emptied(*columns):
    return " OR ".join(f"(COALESCE(old.{name}, '') != '' AND COALESCE(new.{name}, '') = '')" for name in columns)


def _changed(*columns):
    return " OR ".join(f"(COALESCE(old.{name}, '') != '' AND new.{name} IS NOT old.{name})" for name in columns)


def _said(row):
    """The words of the user's in the payload of a job."""
    return (f"SELECT atom FROM json_tree(IIF(json_valid({row}.payload), {row}.payload, '{{}}')) WHERE type = 'text' AND atom != ''"
            " AND (fullkey IN ('$.instruction', '$.\"user_request\"', '$.shown') OR fullkey LIKE '$.added%' OR fullkey LIKE '$.\"named_files\"%')")


# What takes words of the user's out of agentd.sqlite: (event, table, when). A REPLACE runs no DELETE trigger.
FORGETS = (
    *(("DELETE", table, "1") for table in (
        "history_turns", "facts", "letters", "timed", "episodes", "screen_summaries", "session_summaries",
        "day_summaries", "proactive_log", "personal_jobs", "personal_deliveries", "personal_goals", "tasks", "own_sessions",
        "own_session_lines")),
    ("DELETE", "conversations", "old.title != '新对话'"),
    ("DELETE", "conversation_settings", "old.value != ''"),  # '' marks a reply under way, which goes with each turn
    ("UPDATE", "history_turns", _emptied("user_text")),  # her words alone: History.retract, as a reply cut short empties them too
    ("UPDATE", "facts", f"{_emptied('text')} OR new.state = old.state AND length(new.evidence) < length(old.evidence)"),
    ("UPDATE", "proactive_log", _emptied("text", "offer", "reply")),
    ("UPDATE", "personal_jobs", f"{_changed('title')} OR EXISTS ({_said('old')} EXCEPT {_said('new')})"
                                " OR json_extract(old.result, '$.reply') != '' AND json_extract(new.result, '$.reply') = ''"),
    ("UPDATE", "personal_deliveries", _changed("title", "payload")),
    ("UPDATE", "tasks", _changed("title")),
    ("INSERT", "day_summaries", "new.state = 'dismissed'"),
)
# What the user edits or sets, which a restore would undo and not name: the same.
WISHES = (
    ("UPDATE", "conversations", f"old.title != '新对话' AND {_changed('title')} OR new.pinned != old.pinned OR new.archived != old.archived"),
    ("INSERT", "own_sessions", "new.title != (SELECT title FROM own_sessions WHERE session_id = new.session_id)"),
    ("INSERT", "session_management", " OR ".join(  # written with each line of a session, mostly as it was
        f"new.{column} != COALESCE((SELECT {column} FROM session_management WHERE session_id = new.session_id), 0)"
        for column in ("pinned", "archived"))),
    ("UPDATE", "facts", "new.state = 'corrected' AND old.state != 'corrected'"),
    ("UPDATE", "timed", f"new.handled_at IS NOT old.handled_at OR {_changed('text', 'instruction')}"  # paused, retimed, put off or done
                        " OR old.state = 'on' AND new.state = 'done' AND old.event IS NOT NULL"),  # its one event came: it would wait for another
    ("INSERT", "fact_marks", "new.quiet != COALESCE((SELECT quiet FROM fact_marks WHERE fact_id = new.fact_id), 0)"),
    ("INSERT", "memory_settings", "new.key IN ('paused', 'lines_withheld_until', 'observations_forgotten_at', 'quiet_until', 'quiet_hours_skipped',"
                                  " 'observation_brief_settings', 'observation_permission_signature', 'observation_held_signatures', 'character_came')"
                                  " AND new.value IS NOT (SELECT value FROM memory_settings WHERE key = new.key)"),
    ("DELETE", "memory_settings", "old.key IN ('quiet_until', 'observation_held_signatures')"),
    ("INSERT", "proactive_settings", "new.value IS NOT (SELECT value FROM proactive_settings WHERE key = new.key)"),
    ("DELETE", "proactive_settings", "1"),
    ("INSERT", "gate_mute", "1"),
    ("DELETE", "gate_mute", "1"),
)


def drop_copies(path):
    """The daily copy of the store at path goes, with one not finished and the damaged files set aside. What stays of them, which
    stale() tells the next start too: the words are deleted from the store only after this."""
    copy = paths.daily_copy(path.parent)
    left = delete_all((copy, journal(copy), *unfinished(copy)))
    left += [aside for suffix in SUFFIXES for aside in forget_set_aside(Path(f"{path}{suffix}"))]
    if left:
        stale(copy).touch(0o600)
        return left
    return delete_all((stale(copy),))


def stale(copy):
    """Beside a copy or a damaged file that was to go and could not. No start restores that copy."""
    return Path(f"{copy}.stale")


def journal(copy):
    """Beside a copy whose change for a restore was cut off."""
    return Path(f"{copy}-journal")


def unfinished(copy):
    """The names a copy has until it is whole, with those SQLite gives the files beside it."""
    return [Path(f"{copy}.new{suffix}") for suffix in (*SUFFIXES, "-journal")]


class StoreConnection(sqlite3.Connection):
    """lock: its users on several threads hold it around a transaction and until a SELECT's rows are
    read, as a checkpoint fails meanwhile; each statement takes it too."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.lock = threading.RLock()
        self.path = None  # of the user's store
        self.forgot = 0  # times words left the user's store
        self.copies_gone = False  # what drop_copies takes, and no copy was made since
        self.damaged = False  # the user's store was, when last looked at
        self._expiring = False
        # [the time before which memory has read every job that ended]; a new list for one finished again, which a read under way leaves alone
        self.unread_from = [0]

    def watch(self, path):
        """From here on what takes words out of the user's store takes its copies first, before the change is committed."""
        self.path, me = path, weakref.ref(self)
        self.create_function("forget_copies", 1, lambda deleted: me().forget_copies(deleted))
        for deleted, rows in ((1, FORGETS), (0, WISHES)):
            for n, (event, table, when) in enumerate(rows):  # BEFORE: the row an INSERT replaces is still there
                self.execute(f"CREATE TEMP TRIGGER forget_{deleted}_{n} BEFORE {event} ON main.{table} WHEN {when}"
                             f" BEGIN SELECT forget_copies({deleted}); END")

    @contextmanager
    def expiring(self):
        """What is deleted within goes by its time limit and not by the user."""
        with self.lock:
            self._expiring = True
            try:
                yield
            finally:
                self._expiring = False

    def forget_copies(self, deleted=True):
        """deleted: by the user, whose words leave the copy whatever becomes of the store. Anything else leaves the copy of a damaged
        store, the only good one, to the next start."""
        self.forgot += 1
        _owed.add(self)
        if not self.copies_gone:
            if self._expiring or not deleted:
                self.damaged = self.damaged or not sound(self.path)
                if self.damaged:
                    return
            left = drop_copies(self.path)
            self.copies_gone = not left
            if left:
                LOG.warning("a copy of agentd.sqlite could not be deleted, tried again within a minute: %s", ", ".join(p.name for p in left))

    def execute(self, *args, **kwargs):
        with self.lock:
            return super().execute(*args, **kwargs)

    def executemany(self, *args, **kwargs):
        with self.lock:
            return super().executemany(*args, **kwargs)

    def commit(self):
        with self.lock:
            super().commit()

    def rollback(self):
        with self.lock:
            super().rollback()

    def __exit__(self, *args):
        with self.lock:
            return super().__exit__(*args)

    def truncate_wal(self):
        """After a delete: no copy of the rows stays in the WAL. False while a reader's snapshot holds it, or a read of this connection
        that is not at its end: it stays owed then."""
        with self.lock:
            _owed.add(self)
            try:
                done = super().execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
            except sqlite3.OperationalError as error:
                if error.sqlite_errorcode != sqlite3.SQLITE_LOCKED:
                    raise
                return False
            if done:
                _owed.discard(self)
            return done

    def give_back(self):
        """Some of the pages that deletes left free go back to the disk. The file shrinks when the WAL is truncated next."""
        with self.lock:
            if super().execute("PRAGMA freelist_count").fetchone()[0]:
                super().execute(f"PRAGMA incremental_vacuum({GIVE_BACK})").fetchall()
                _owed.add(self)

    def retry_truncate(self):
        with self.lock:
            if self in _owed and not self.in_transaction:
                try:
                    self.truncate_wal()
                except sqlite3.Error as error:  # it stays owed: to the next retry, the close or the next open
                    LOG.warning("sqlite wal not truncated: %s", type(error).__name__)

    def close(self):
        with self.lock:
            self.retry_truncate()
            _owed.discard(self)
            super().close()


def truncate_owed():
    for db in tuple(_owed):
        db.retry_truncate()


PRIVATE_PRAGMAS = ("journal_mode=WAL", "busy_timeout=5000", "journal_size_limit=4194304", "secure_delete=ON")

USER_VERSION = 8
MIGRATIONS = {2: ("ALTER TABLE commitments ADD COLUMN handled_at REAL",
                  *(f"ALTER TABLE model_usage DROP COLUMN {name}" for name in ("incomplete", "failed", "cancelled", "local")))}


def _wal_left(path):
    try:
        return os.path.getsize(f"{path}-wal") > 0
    except OSError:
        return False


class NewerStoreError(Exception):
    code = "local_data_newer_version"

    def __init__(self, path, version):
        super().__init__(f"{path} is at user_version {version}; this agentd reads up to {USER_VERSION}")


def _digest_sources(db):
    """A session's list of source ids becomes the digest it is compared by; none is summarised again."""
    if not db.execute("SELECT 1 FROM pragma_table_info('session_summaries') WHERE name = 'sources'").fetchone():
        return
    db.execute("ALTER TABLE session_summaries RENAME COLUMN sources TO sources_sha256")
    for ident, sources in db.execute("SELECT id, sources_sha256 FROM session_summaries WHERE json_valid(sources_sha256)").fetchall():
        db.execute("UPDATE session_summaries SET sources_sha256 = ? WHERE id = ?", (digest(json.loads(sources)), ident))


def _whole_windows(db):
    """[app, bundle_id, url_host] of a summary or a report gets the title it lacks, as unplaced: nobody can say whose its text was."""
    def mend(windows):
        return [[*window, None, True] if len(window) == 3 else window for window in windows]
    short = "EXISTS (SELECT 1 FROM json_each({}) WHERE json_array_length(value) = 3)"
    for segment, windows in db.execute("SELECT segment, windows FROM screen_summaries WHERE json_valid(windows) AND "
                                       + short.format("windows")).fetchall():
        db.execute("UPDATE screen_summaries SET windows = ? WHERE segment = ?",
                   (json.dumps(mend(json.loads(windows)), ensure_ascii=False), segment))
    for ident, raw in db.execute("SELECT id, body FROM day_summaries WHERE json_valid(body) AND "
                                 + short.format("body, '$.windows'")).fetchall():
        body = json.loads(raw)
        for held in (body, body.get("own", {})):
            if "windows" in held:
                held["windows"] = mend(held["windows"])
        db.execute("UPDATE day_summaries SET body = ? WHERE id = ?", (json.dumps(body, ensure_ascii=False), ident))


def _back_up(db, path):
    """The tables merge() reads and drops, in a file of their own."""
    os.close(os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600))  # sqlite keeps the mode of an empty file
    db.execute("ATTACH ? AS before", (str(path),))
    for table, in db.execute("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN"
                             " ('commitments', 'schedules', 'schedule_runs')").fetchall():
        db.execute(f"CREATE TABLE before.{table} AS SELECT * FROM main.{table}")
    db.execute("DETACH before")


def open_store(path, split=None, merge=None):
    """NewerStoreError, the file untouched, when a newer agentd wrote it. split(db, path) moves out of a file from before
    version 3 what other files hold now; merge(db) makes the timed list of one from before version 4, whose tables _back_up copies first."""
    os.close(os.open(path, os.O_CREAT, 0o600))  # created private before SQLite opens it
    left = _wal_left(path)
    db = sqlite3.connect(str(path), check_same_thread=False, factory=StoreConnection)
    try:
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version > USER_VERSION:
            raise NewerStoreError(path, version)
        loose = os.path.getsize(path) > 0 and not db.execute("PRAGMA auto_vacuum").fetchone()[0]
        db.execute("PRAGMA auto_vacuum=INCREMENTAL")  # before the first write, or a file that exists keeps its own until a VACUUM
        for pragma in PRIVATE_PRAGMAS:
            db.execute(f"PRAGMA {pragma}")
        # Reads go through the OS page cache instead of pread into SQLite's 2 MB heap cache; mapped pages are reclaimable.
        db.execute("PRAGMA mmap_size=268435456")
        with db:
            db.execute("BEGIN IMMEDIATE")
            # A build before user_version left version 1's tables at 0.
            if version == 0 and db.execute("SELECT 1 FROM sqlite_master WHERE name = 'commitments'").fetchone():
                version = 1
            for step in range(version + 1, max(MIGRATIONS) + 1) if version else ():
                for statement in MIGRATIONS[step]:
                    db.execute(statement)
            for statement in SCHEMA:
                db.execute(statement)
            for table in ("character_state", "character_state_log"):  # her old energy and mood curves: nothing reads them
                db.execute(f"DELETE FROM {table}")
            if 0 < version < 3:
                split(db, Path(path))
            for index in sorted(FTS):  # a deleted row's words leave the index pages too, not only the row
                db.execute(f"INSERT INTO {index}({index}, rank) VALUES('secure-delete', 1)")
            if 0 < version < 4:
                db.execute("PRAGMA user_version = 3")
        if loose:  # the VACUUM that takes the split tables' text out of the file is still due
            try:
                db.execute("VACUUM")
            except sqlite3.OperationalError as error:
                LOG.warning("agentd.sqlite not compacted, tried again at the next start: %s", error)
        if 0 < version < 4:
            _back_up(db, paths.before_update(Path(path).parent))
        with db:
            db.execute("BEGIN IMMEDIATE")
            for statement in TIMED:
                db.execute(statement)
            if 0 < version < 4:
                merge(db)
            if 0 < version < 5:
                _digest_sources(db)
            if 0 < version < 6:
                db.execute("DROP TABLE IF EXISTS task_cards")
            if 0 < version < 8:
                _whole_windows(db)
            db.execute(f"PRAGMA user_version = {USER_VERSION}")
        if 0 < version < 6:
            db.execute("PRAGMA incremental_vacuum").fetchall()  # gives the dropped pages back to the disk
        if left or 0 < version < 6:
            db.truncate_wal()
        db.watch(Path(path))
        if 0 < version < 6:
            db.forget_copies(deleted=False)  # they hold the dropped table's words
        return db
    except BaseException:
        db.close()
        raise


def _damaged(error):
    return error.sqlite_errorcode & 0xff in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB)


def _check(db, table=""):
    """Raises for a damaged page of the table, by default of the whole file."""
    if db.execute(f"PRAGMA quick_check({table})" if table else "PRAGMA quick_check").fetchone()[0] != "ok":
        error = sqlite3.DatabaseError("database disk image is malformed")
        error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
        raise error


def open_derived(path, version, setup=lambda db: None):
    """A file agentd can rebuild: another version, or damage seen here, starts over empty; a lock or disk error raises.
    After a clean end check_derived looks for damage instead, once agentd is ready. setup(db): its first reads; damage they
    meet counts, and they run again on the empty file."""
    def _open():
        left = _wal_left(path)
        db = sqlite3.connect(str(path), check_same_thread=False, factory=StoreConnection)
        try:
            if db.execute("PRAGMA user_version").fetchone()[0] != version:
                db.setconfig(sqlite3.SQLITE_DBCONFIG_RESET_DATABASE, True)
                db.execute("VACUUM")
                db.setconfig(sqlite3.SQLITE_DBCONFIG_RESET_DATABASE, False)
                db.execute("PRAGMA auto_vacuum=INCREMENTAL")
                db.execute("VACUUM")
                db.execute(f"PRAGMA user_version = {int(version)}")
            elif left:  # a header that reads can sit on lost pages
                _check(db)
            for pragma in ("journal_mode=WAL", "synchronous=NORMAL", "busy_timeout=5000",
                           "journal_size_limit=67108864", "secure_delete=ON"):
                db.execute(f"PRAGMA {pragma}")
            if left:
                db.truncate_wal()
            setup(db)
            return db
        except BaseException:
            db.close()
            raise

    try:
        return _open()
    except sqlite3.DatabaseError as error:
        if not _damaged(error):
            raise
        for suffix in SUFFIXES:
            with suppress(FileNotFoundError):
                os.unlink(f"{path}{suffix}")
        return _open()


def open_activity(path):
    """The run records and screen records, which an update may empty."""
    def setup(db):
        with db:
            for statement in ACTIVITY:
                db.execute(statement)
        for table in ("coding_entries", "observation_analyses", "observation_frames"):  # a start may delete from these
            _check(db, table)
    return open_derived(path, ACTIVITY_VERSION, setup)


def sound(path):
    """Whether every page of the file reads; writes nothing."""
    with closing(sqlite3.connect(f"{Path(path).resolve().as_uri()}?mode=ro", uri=True)) as db:
        try:
            return db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        except sqlite3.DatabaseError as error:
            if not _damaged(error):
                raise
            return False


def check_derived(paths):
    """Reads each open derived file whole; a damaged one starts over empty at the next open."""
    for path in paths:
        if not sound(path):
            LOG.warning("%s is damaged; it starts over empty at the next start", os.path.basename(path))
            with closing(sqlite3.connect(path)) as db:
                db.execute("PRAGMA user_version = 0")


def path_of(db):
    return db.execute("PRAGMA database_list").fetchone()[2]


def compact(path):
    with closing(sqlite3.connect(path)) as db:
        db.execute("VACUUM")
        return db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0


def open_private_db(path, schema):
    """A damaged file is moved aside and starts over empty; a lock or disk error raises."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)

    def _open():
        path.touch(mode=0o600, exist_ok=True)
        left = _wal_left(path)
        db = sqlite3.connect(path, check_same_thread=False, factory=StoreConnection)
        try:
            db.row_factory = sqlite3.Row
            for pragma in PRIVATE_PRAGMAS:
                db.execute(f"PRAGMA {pragma}")
            db.execute("PRAGMA synchronous=NORMAL")
            db.executescript(schema)
            db.commit()
            if left:
                db.truncate_wal()
            return db
        except BaseException:
            db.close()
            raise

    try:
        return _open()
    except sqlite3.DatabaseError as error:
        if not _damaged(error):
            raise
        for suffix in SUFFIXES:
            with suppress(FileNotFoundError):
                move_aside(Path(f"{path}{suffix}"))
        LOG.warning("%s is damaged; it was moved aside and starts over empty", path.name)
        return _open()


def checkpoint(owner):
    with owner.lock:
        return owner.db.truncate_wal()


# DataLifecycle refuses a table that is in none of these three sets.
USER_DATA = frozenset(("history_turns", "own_sessions", "trace_events", "facts", "fact_uses", "fact_sightings", "fact_marks",
                       "character_state", "character_state_log", "ritual_log", "letters", "own_session_lines", "tasks",
                       "task_events", "timed", "idempotency_receipts", "desk_log",
                       "episodes", "screen_summaries",
                       "personal_goals", "personal_jobs", "personal_job_events", "personal_job_leases",
                       "agent_memory_processed", "memory_tombstones", "conversations", "conversation_turns",
                       "conversation_settings", "session_management", "personal_job_runs", "personal_deliveries",
                       "personal_delivery_events", "observation_frames", "observation_analyses",
                       "session_summaries", "day_summaries", "proactive_log",
                       "commitments", "schedules", "schedule_runs", "task_cards"))  # the last four: before this version
FTS = frozenset(("history_fts", "episodes_fts", "facts_fts", "screen_summaries_fts"))
# Settings and spent budgets survive reset: deletion must not reset a user's opt-out or evade a cap.
RETAINED = frozenset(("memory_settings", "capture_budget", "model_usage", "gate_day", "gate_mute", "proactive_settings"))


class DataLifecycle:
    def __init__(self, connections):
        self.paths = {path_of(db) for db in connections if db is not None}
        self.paths.discard("")
        self.tables = {}
        for path in self.paths:
            with closing(sqlite3.connect(path)) as db:
                tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
                          if not r[0].startswith("sqlite_")
                          and not any(r[0].startswith(f"{fts}_") for fts in FTS)}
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
