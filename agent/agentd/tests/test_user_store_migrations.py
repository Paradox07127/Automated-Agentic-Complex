"""agentd.sqlite's PRAGMA user_version: open_store creates, adopts and refuses a newer store."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import NO_QUIET, Gate  # noqa: E402
from daemon import start_storage  # noqa: E402
from daemon.split_store import move_out  # noqa: E402
from character_agent.services.store import ADDED, RunStore  # noqa: E402
from infra import paths, store  # noqa: E402
from infra.errors_generated import ERRORS  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.now import EMPTY  # noqa: E402
from observation.summary import Summaries  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from personal.timed import Timed, merge  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from sessions.coding_log import CodingLog  # noqa: E402
import support  # noqa: E402


# The two tables version 2 changed, as version 1 created them.
V1_COMMITMENTS = ("CREATE TABLE commitments (id TEXT PRIMARY KEY, text TEXT NOT NULL, due_at REAL,"
                  " state TEXT NOT NULL, created_at REAL NOT NULL, created_line TEXT, delivered_line TEXT,"
                  " updated_at REAL NOT NULL, revision INTEGER NOT NULL DEFAULT 1, repeat TEXT, trigger TEXT, seen_at REAL,"
                  " series_at REAL)")
V1_MODEL_USAGE = ("CREATE TABLE model_usage (id INTEGER PRIMARY KEY, day TEXT NOT NULL, model TEXT NOT NULL,"
                  " call TEXT NOT NULL, calls INTEGER NOT NULL, input_tokens INTEGER NOT NULL,"
                  " cache_creation_input_tokens INTEGER NOT NULL, cache_read_input_tokens INTEGER NOT NULL,"
                  " output_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, incomplete INTEGER NOT NULL DEFAULT 0,"
                  " failed INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0, local INTEGER NOT NULL DEFAULT 0,"
                  " channel_json TEXT NOT NULL DEFAULT '{}', UNIQUE(day, model, call))")


# The tables version 3 moved out, as version 2 had them.
V2_MOVED = (
    "CREATE TABLE observation_briefs (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, period TEXT NOT NULL, date TEXT NOT NULL,"
    " timezone TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL, updated_at REAL NOT NULL, state TEXT NOT NULL,"
    " attempts INTEGER NOT NULL, body TEXT, dependencies TEXT, consent_epoch INTEGER NOT NULL)",
    "CREATE TABLE observation_brief_failures (brief_id TEXT PRIMARY KEY, code TEXT NOT NULL, validation_path TEXT, at REAL NOT NULL)",
    "CREATE TABLE observation_content (hash TEXT PRIMARY KEY, text TEXT NOT NULL, image BLOB, created_at REAL NOT NULL)",
    "CREATE TABLE observation_frames (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, at REAL NOT NULL, origin TEXT NOT NULL,"
    " source_key TEXT NOT NULL, revision TEXT NOT NULL, consent_epoch INTEGER NOT NULL, requires TEXT NOT NULL,"
    " metadata TEXT NOT NULL, content_hash TEXT NOT NULL, previous_id TEXT)",
    "CREATE TABLE observation_analyses (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, at REAL NOT NULL, run_id TEXT NOT NULL,"
    " body TEXT NOT NULL, dependencies TEXT NOT NULL)",
    "CREATE TABLE observation_processed (id TEXT PRIMARY KEY, analysis_id TEXT NOT NULL, interpreted_at REAL NOT NULL)",
    "CREATE TABLE observation_input_identity (fingerprint TEXT PRIMARY KEY, observation_id TEXT NOT NULL)",
    "CREATE TABLE observation_aliases (id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL)",
    "CREATE TABLE observation_work_events (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, at REAL NOT NULL, title TEXT NOT NULL,"
    " body TEXT NOT NULL, dependencies TEXT NOT NULL, analysis_id TEXT NOT NULL)",
    "CREATE TRIGGER observation_frame_cleanup AFTER DELETE ON observation_frames BEGIN"
    " DELETE FROM observation_processed WHERE id=OLD.id; END",
    "CREATE TABLE semantic_attempts (id INTEGER PRIMARY KEY, purpose TEXT NOT NULL, outcome TEXT NOT NULL, at REAL NOT NULL,"
    " day TEXT NOT NULL, counted INTEGER NOT NULL, conversation INTEGER NOT NULL)",
    "CREATE TABLE memory_agent_runs (run_id TEXT PRIMARY KEY, backend TEXT NOT NULL, model TEXT NOT NULL,"
    " character_id TEXT NOT NULL, started_at REAL NOT NULL, finished_at REAL, state TEXT NOT NULL,"
    " prompt_version TEXT NOT NULL, input_sha256 TEXT NOT NULL, detail TEXT, redacted_reason TEXT)",
    "CREATE TABLE memory_agent_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, at REAL NOT NULL, event TEXT NOT NULL,"
    " metadata TEXT NOT NULL, PRIMARY KEY(run_id, seq))",
    "CREATE TABLE trace_events (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, trace_id TEXT NOT NULL, turn_id TEXT,"
    " producer TEXT NOT NULL, producer_epoch INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,"
    " t_wall TEXT NOT NULL, t_recv_wall TEXT, day TEXT NOT NULL, stored_at REAL NOT NULL, event TEXT NOT NULL, text TEXT)")
# The tables version 4 made one of, as version 3 had them.
V3_TIMED = (
    "CREATE TABLE schedules (schedule_id TEXT PRIMARY KEY, title TEXT NOT NULL, instruction TEXT NOT NULL,"
    " trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('daily','weekly','session_done')), trigger_json TEXT NOT NULL,"
    " enabled INTEGER NOT NULL DEFAULT 0, created_from TEXT NOT NULL CHECK (created_from IN ('user','agent_proposal')),"
    " conversation_id TEXT, next_run_at REAL, last_run_at REAL, last_job_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL, scope_id TEXT,"
    " accepted_at REAL)",
    "CREATE TABLE schedule_runs (run_id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, due_at REAL NOT NULL,"
    " started_at REAL, job_id TEXT, state TEXT NOT NULL CHECK (state IN ('started','skipped','missed','failed')), error TEXT)",
    V1_COMMITMENTS.replace(" series_at REAL)", " series_at REAL, handled_at REAL)"))
MARKER = "MOVED-WORDS-" + "7d1c02" * 6
# Version 5 had it.
V5_TASK_CARDS = ("CREATE TABLE task_cards (id TEXT PRIMARY KEY, character_id TEXT NOT NULL, project TEXT, title TEXT NOT NULL,"
                 " goal TEXT NOT NULL, goal_authority TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','done','parked','uncertain')),"
                 " status_authority TEXT NOT NULL, progress TEXT NOT NULL, next_step TEXT, blockers TEXT NOT NULL DEFAULT '[]',"
                 " first_at REAL NOT NULL, last_at REAL NOT NULL, revision INTEGER NOT NULL DEFAULT 1, edited INTEGER NOT NULL DEFAULT 0,"
                 " requires TEXT NOT NULL, run_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL)",
                 "CREATE INDEX task_cards_status ON task_cards(character_id, status, last_at)")
STATE_CURVES = ("character_state", "character_state_log")
NOON = 1793800800.0  # the start of a ten-minute segment


def rows(path):
    """{table: its rows} of the file at path."""
    with closing(sqlite3.connect(path)) as db:
        names = [name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%\\_fts%' ESCAPE '\\'"
                                              " AND name NOT LIKE 'sqlite_%'")]
        return {name: sorted(map(repr, db.execute(f"SELECT * FROM {name}"))) for name in names}


def local(day, hour, minute=0):
    return time.mktime((2026, 11, day, hour, minute, 0, 0, 0, -1))


def old_entries(db):
    """Reminders and schedules of every kind, written as version 3 kept them."""
    for statement in V3_TIMED:
        db.execute(statement)
    done = json.dumps({"kind": "session_done", "agent": None})
    codex = json.dumps({"kind": "session_done", "agent": "codex", "session_id": "s1"})
    for ident, due_at, state, updated, revision, repeat, trigger, seen, series, handled in (
            ("once", local(6, 9), "armed", 1.0, 1, None, None, None, None, None),
            ("daily", local(6, 9), "armed", 5.0, 3, "daily", None, 5.0, None, 5.0),
            ("weekdays", local(6, 8, 30), "armed", 1.0, 1, "weekdays", None, None, None, None),
            ("snoozed", local(5, 12, 10), "armed", 5.0, 4, "daily", None, None, local(6, 7), 5.0),
            ("due", local(5, 11, 59), "triggered", 5.0, 2, None, None, None, None, None),
            ("done", local(4, 9), "fulfilled", 5.0, 3, None, None, 5.0, None, None),
            ("missed", local(4, 9), "missed", 5.0, 2, None, None, None, None, None),
            ("cancelled", local(6, 9), "cancelled", 5.0, 2, None, None, None, None, None),
            ("any session", None, "armed", 1.0, 1, None, done, None, None, None),
            ("codex session", None, "armed", 1.0, 1, None, codex, None, None, None),
            ("approval", None, "armed", 1.0, 1, None, json.dumps({"kind": "approval_waiting", "minutes": 10}), None, None, None)):
        db.execute("INSERT INTO commitments (id, text, due_at, state, created_at, updated_at, revision, repeat, trigger, seen_at, series_at,"
                   " handled_at) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?, ?)",
                   (ident, "提醒 " + ident, due_at, state, updated, revision, repeat, trigger, seen, series, handled))
    for ident, kind, trigger, enabled, next_run_at, scope in (
            ("days", "daily", {"kind": "daily", "at": "18:30", "weekdays": [1, 3]}, 1, local(9, 18, 30), "scope-1"),
            ("weekly", "weekly", {"kind": "weekly", "weekday": 5, "at": "17:00"}, 1, local(6, 17), None),
            ("off", "daily", {"kind": "daily", "at": "08:00", "weekdays": [2]}, 0, None, None),
            ("session", "session_done", {"kind": "session_done", "target": "claude", "project": "Endfield"}, 1, None, None),
            ("sessions", "session_done", {"kind": "session_done", "target": None, "project": None}, 1, None, None)):
        db.execute("INSERT INTO schedules VALUES (?, ?, ?, ?, ?, ?, 'agent_proposal', 'c1', ?, 3.0, 'job-1', 1.0, 2.0, ?, 1.0)",
                   (ident, "任务 " + ident, "做 " + ident, kind, json.dumps(trigger), enabled, next_run_at, scope))
    for run, schedule, state, error in (("r1", "days", "failed", "unavailable"), ("r2", "days", "started", None),
                                        ("r3", "weekly", "started", None), ("r4", "weekly", "missed", None),
                                        ("r5", "off", "failed", "scope_revoked")):
        db.execute("INSERT INTO schedule_runs VALUES (?, ?, 1.0, 1.0, NULL, ?, ?)", (run, schedule, state, error))


def expected_entries():
    """Those of old_entries as the one list keeps them: {id: its columns but the times of creation and change}."""
    empty = dict.fromkeys(("instruction", "at", "clock", "days", "event", "conversation_id", "scope_id", "last_run_at", "last_job_id",
                           "last_error", "seen_at", "handled_at"))
    tell = {**empty, "does": "tell", "state": "on", "snoozed": False, "revision": 1}
    work = {**tell, "does": "work", "conversation_id": "c1", "last_run_at": 3.0, "last_job_id": "job-1"}
    went = {"last_run_at": 5.0}
    session = {"kind": "session_done"}
    found = {
        "once": {**tell, "at": local(6, 9)},
        "daily": {**tell, **went, "at": local(6, 9), "clock": "09:00", "days": [1, 2, 3, 4, 5, 6, 7], "revision": 3, "seen_at": 5.0,
                  "handled_at": 5.0},
        "weekdays": {**tell, "at": local(6, 8, 30), "clock": "08:30", "days": [1, 2, 3, 4, 5]},
        "snoozed": {**tell, **went, "at": local(5, 12, 10), "clock": "07:00", "days": [1, 2, 3, 4, 5, 6, 7], "snoozed": True, "revision": 4,
                    "handled_at": 5.0},
        "due": {**tell, **went, "at": local(5, 11, 59), "state": "on", "revision": 2},
        "done": {**tell, **went, "at": local(4, 9), "state": "done", "revision": 3, "seen_at": 5.0},
        "missed": {**tell, **went, "at": local(4, 9), "state": "missed", "revision": 2},
        "cancelled": {**tell, "at": local(6, 9), "state": "done", "revision": 2},
        "any session": {**tell, "event": session},
        "codex session": {**tell, "event": {**session, "agent": "codex", "session_id": "s1"}},
        "approval": {**tell, "event": {"kind": "approval_waiting", "minutes": 10}},
        "days": {**work, "at": local(9, 18, 30), "clock": "18:30", "days": [1, 3], "scope_id": "scope-1"},
        "weekly": {**work, "at": local(6, 17), "clock": "17:00", "days": [5], "last_error": "missed"},
        "off": {**work, "state": "off", "clock": "08:00", "days": [2], "last_error": "scope_revoked"},
        "session": {**work, "event": {**session, "agent": "claude", "project": "Endfield", "every": True}},
        "sessions": {**work, "event": {**session, "every": True}}}
    return {ident: {**item, "id": ident, "text": ("提醒 " if item["does"] == "tell" else "任务 ") + ident,
                    "instruction": None if item["does"] == "tell" else "做 " + ident} for ident, item in found.items()}


def entries(db):
    return {item["id"]: {key: value for key, value in item.items() if key not in ("created_at", "updated_at")}
            for item in Timed(db, clock=lambda: local(5, 12)).list()}


def old_cards(db):
    for statement in V5_TASK_CARDS:
        db.execute(statement)
    db.execute("INSERT INTO task_cards (id, character_id, title, goal, goal_authority, status, status_authority, progress, first_at,"
               " last_at, requires, created_at, updated_at) VALUES ('t', 'aster', ?, '', 'inferred', 'active', 'inferred', '', 0, 0, '[]', 0, 0)",
               (MARKER,))


def version_2(state, moved=2000):
    """The files version 2 left in state: a row in every user table, moved run records, two ten-minute summaries, and
    runs with their second record. Returns the user rows."""
    path = state / "agentd.sqlite"
    open_store(path).close()
    user = support.fill_tables(path) - {"screen_summaries", "timed", *STATE_CURVES}
    with closing(sqlite3.connect(path)) as db:
        db.execute("DROP TABLE timed")
        old_entries(db)
        old_cards(db)
        for table in ("screen_summaries", "screen_summaries_fts"):
            db.execute(f"DROP TABLE {table}")
        for table in ("day_summaries", *STATE_CURVES):
            db.execute(f"DELETE FROM {table}")
        for statement in V2_MOVED:
            db.execute(statement)
        for n in range(moved):
            db.execute("INSERT INTO observation_content VALUES (?, ?, NULL, 0)", (f"h{n}", f"{MARKER} {n} " + "x" * 900))
            db.execute("INSERT INTO observation_frames VALUES (?, 'aster', 0, 'native_ax', 'k', 'r', 0, '[]', ?, ?, NULL)",
                       (f"f{n}", json.dumps({"title": MARKER}), f"h{n}"))
            db.execute("INSERT INTO trace_events VALUES (NULL, ?, 't', NULL, 'p', 0, ?, 'k', 'ok', '', NULL, '', 0, '{}', ?)",
                       (f"e{n}", n, MARKER))
        db.execute("PRAGMA user_version = 2")
        db.commit()
        db.execute("PRAGMA auto_vacuum=NONE")
        db.execute("PRAGMA journal_mode=DELETE")
        db.execute("VACUUM")
        db.execute("PRAGMA journal_mode=WAL")
    with closing(sqlite3.connect(state / "timeline.sqlite")) as db, db:
        db.execute("CREATE VIRTUAL TABLE summaries USING fts5(words, text UNINDEXED, screen UNINDEXED, typed UNINDEXED,"
                   " windows UNINDEXED, tokenize='unicode61')")
        db.executemany("INSERT INTO summaries (rowid, words, text, screen, typed, windows) VALUES (?, '', ?, ?, ?, ?)",
                       [(int(NOON), "修复导出分页", 1, 0, '[["Secret", "x.Secret", null, "网页"]]'), (int(NOON) + 600, "回了邮件", 0, 1, "[]")])
        db.execute("PRAGMA user_version = 2")
    (state / "character-agent").mkdir(exist_ok=True)
    with closing(RunStore(state / "character-agent" / "runs.sqlite")) as runs:
        for run_id in ("extract", "said", "old"):
            runs.begin(run_id, "c", "aster", 0)
            runs.finish(run_id, "completed")
        for name in ADDED:
            runs.db.execute(f"ALTER TABLE character_runs DROP COLUMN {name}")
        runs.db.commit()
    now = time.time()
    with closing(sqlite3.connect(path)) as db, db:
        request = json.dumps({"evidence": {"evidence": {"sources": [{"source_id": "history:t1", "kind": "conversation"}]}}})
        for run_id, purpose, state_, at, detail in (
                ("extract", "memory_extract-v2", "committed", now, {"request": request, "proposals": [], "output": "{}", "usage": {"input_tokens": 7}}),
                ("said", "conversation", "completed", now, {"user_input": "叫我小林", "proposals": [{"proposal": {}, "receipt": {}}]}),
                ("old", "memory_extract", "committed", now - 3 * 86400, {"proposals": [], "output": "{}"})):
            db.execute("INSERT INTO memory_agent_runs VALUES (?, 'codex', 'm', 'aster', ?, ?, ?, ?, '', ?, NULL)",
                       (run_id, at, at, state_, purpose, json.dumps(detail)))
    before = rows(path)
    return {name: before[name] for name in user}


def columns(db, table):
    return {row[1] for row in db.execute(f"PRAGMA table_info({table})")}


def user_version(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("PRAGMA user_version").fetchone()[0]


class UserStoreMigrationsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.sqlite"

    def test_an_older_store_gains_the_handled_mark_and_loses_the_unread_usage_columns(self):
        for version in (0, 1):  # 0: a build before user_version
            with self.subTest(version=version):
                path = Path(self.tmp.name) / f"v{version}.sqlite"
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute(V1_COMMITMENTS)
                    db.execute(V1_MODEL_USAGE)
                    db.execute("INSERT INTO commitments (id, text, due_at, state, created_at, updated_at)"
                               " VALUES ('c1', '喝水', 1.0, 'fulfilled', 1.0, 2.0)")
                    db.execute("INSERT INTO model_usage (day, model, call, calls, input_tokens, cache_creation_input_tokens,"
                               " cache_read_input_tokens, output_tokens, cost_usd, failed, local)"
                               " VALUES ('2026-12-11', 'm', 'mouth', 3, 1, 0, 0, 2, 0.5, 1, 0)")
                    db.execute(f"PRAGMA user_version = {version}")
                with closing(open_store(path, move_out, merge)) as db:
                    self.assertEqual(db.execute("SELECT id, text, at, state, handled_at FROM timed").fetchall(),
                                     [("c1", "喝水", 1.0, "done", None)])
                    self.assertEqual(db.execute("SELECT calls, cost_usd FROM model_usage").fetchall(), [(3, 0.5)])
                    self.assertFalse({"incomplete", "failed", "cancelled", "local"} & columns(db, "model_usage"))
                self.assertEqual(user_version(path), store.USER_VERSION)

    def assert_split(self, state, user):
        """The files in state after a start of this version: every user row, the summaries, the runs with what they used."""
        path = state / "agentd.sqlite"
        after = rows(path)
        self.assertEqual({name: after[name] for name in user}, user)
        self.assertEqual(user_version(path), store.USER_VERSION)
        self.assertFalse({"trace_events", "observation_frames", "memory_agent_runs", "semantic_attempts"} & set(after))
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA auto_vacuum").fetchone()[0], 2)
            self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")
        for suffix in ("", "-wal"):
            left = Path(f"{path}{suffix}")
            self.assertNotIn(MARKER.encode(), left.read_bytes() if left.exists() else b"", suffix)
        with closing(open_store(path)) as db:
            self.assertEqual(entries(db), expected_entries())
            summaries = Summaries(db, Blacklist(state / "blacklist.json"), lambda requires: True)
            self.assertEqual([row["text"] for row in summaries.latest()], ["回了邮件", "修复导出分页"])
            self.assertEqual(summaries.search("分页"), [{"segment": int(NOON), "text": "修复导出分页"}])
        with closing(RunStore(state / "character-agent" / "runs.sqlite")) as runs:
            extract, said, old = map(runs.detail, ("extract", "said", "old"))
            self.assertEqual((extract["purpose"], extract["backend"], extract["model"], extract["usage"], extract["result"]),
                             ("memory_extract", "codex", "m", {"input_tokens": 7}, {"outcome": "committed"}))
            self.assertEqual(extract["detail"]["sources"], [{"source_id": "history:t1", "kind": "conversation"}])
            self.assertEqual((said["purpose"], said["detail"]["user_input"]), ("conversation", "叫我小林"))
            self.assertIsNone(old["purpose"])  # its two days are over
            self.assertEqual([run["run_id"] for run in runs.list(purposes=("memory_extract",))], ["extract"])

    def version_3(self):
        open_store(self.path).close()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DROP TABLE timed")
            old_entries(db)
            db.execute("INSERT INTO memory_settings VALUES ('kept', '1')")
            db.execute("PRAGMA user_version = 3")
        return rows(self.path)

    def test_every_reminder_and_schedule_goes_into_the_one_list_with_its_next_time(self):
        before = self.version_3()
        with closing(open_store(self.path, move_out, merge)) as db:
            self.assertEqual(entries(db), expected_entries())
        after = rows(self.path)
        same = set(before) - {"commitments", "schedules", "schedule_runs"}
        self.assertEqual({name: after[name] for name in same}, {name: before[name] for name in same})
        self.assertEqual(set(after), same | {"timed"})
        copy = paths.before_update(self.path.parent)
        self.assertEqual(rows(copy), {name: before[name] for name in set(before) - same})
        if sys.platform != "win32":
            self.assertEqual(copy.stat().st_mode & 0o777, 0o600)

    def test_a_deleted_entry_leaves_the_copy_made_before_the_update_too(self):
        self.version_3()
        copy = paths.before_update(self.path.parent)
        with closing(open_store(self.path, move_out, merge)) as db:
            timed = Timed(db, clock=lambda: local(5, 12))
            os.utime(copy, (1000, 1000))
            timed.delete("once")
            timed.delete("days")
            self.assertEqual([text in copy.read_bytes() for text in ("提醒 once".encode(), "做 days".encode(), "提醒 daily".encode())],
                             [False, False, True])
            self.assertEqual(copy.stat().st_mtime, 1000)  # its 14 days do not start again
            copy.write_bytes(b"damaged" * 1000)
            with self.assertLogs("personal.timed", "WARNING"):
                timed.delete("daily")
            self.assertNotIn("daily", [item["id"] for item in timed.list()])

    def test_a_merge_that_fails_at_any_statement_leaves_the_old_store_and_the_next_start_does_it_all(self):
        before, execute, failed = self.version_3(), store.StoreConnection.execute, 0
        while True:
            left, opened = failed + 1, None  # the statements that still run

            def fails(db, statement, *args):
                nonlocal left, opened
                left, opened = left - 1, db
                if not left:
                    raise sqlite3.OperationalError("disk I/O error")
                return execute(db, statement, *args)
            try:
                with mock.patch.object(store.StoreConnection, "execute", fails):
                    open_store(self.path, move_out, merge).close()
            except sqlite3.OperationalError:
                failed += 1
                with self.assertRaisesRegex(sqlite3.ProgrammingError, "closed"):  # Windows cannot delete a file that is open
                    execute(opened, "SELECT 1")
                if user_version(self.path) == 3:
                    self.assertEqual({name: found for name, found in rows(self.path).items() if name in before}, before)
                    continue
            break
        self.assertGreater(failed, 25)
        with closing(open_store(self.path, move_out, merge)) as db:
            self.assertEqual(entries(db), expected_entries())

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_repeating_reminder_set_in_another_time_zone_keeps_the_hour_it_was_set_for(self):
        with support.zone("Asia/Shanghai"):
            self.version_3()
            nine = local(6, 9)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO memory_settings VALUES ('reminder_offsets', ?)", (json.dumps({str(nine): 8 * 3600}),))
        with support.zone("America/New_York"), closing(open_store(self.path, move_out, merge)) as db:
            timed = Timed(db, clock=lambda: local(5, 12))
            timed.next_due()
            daily = timed.get("daily")
            self.assertEqual((daily["clock"], daily["at"]), ("09:00", local(6, 9)))

    def test_the_split_keeps_every_user_row_and_takes_the_run_records_off_the_disk(self):
        state = Path(self.tmp.name)
        user = version_2(state)
        size = self.path.stat().st_size
        open_store(self.path, move_out, merge).close()
        self.assertLess(self.path.stat().st_size, size / 4)
        self.assert_split(state, user)

    def test_a_kill_at_any_statement_of_the_split_loses_nothing(self):
        """The files as they are before each statement are what a kill there leaves; the next start opens them."""
        state, kept, seen = Path(self.tmp.name) / "live", Path(self.tmp.name) / "killed", {}
        state.mkdir()
        user = version_2(state, moved=1500)

        def keep(statement):
            files = {path.relative_to(state): path.read_bytes() for path in state.rglob("*") if path.is_file() and not path.name.endswith("-shm")}
            key = hashlib.sha256(repr(sorted((str(name), hashlib.sha256(data).hexdigest()) for name, data in files.items())).encode()).digest()
            if key not in seen:
                seen[key] = statement[:60]
                for name, data in files.items():
                    target = kept / str(len(seen)) / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
        execute = store.StoreConnection.execute

        def watched(db, statement, *args):
            keep(statement)
            return execute(db, statement, *args)
        with mock.patch.object(store.StoreConnection, "execute", watched):
            open_store(state / "agentd.sqlite", move_out, merge).close()
        keep("closed")
        self.assertIn("VACUUM", seen.values())  # after the commit, before the file shrinks
        self.assertGreater(len(seen), 3)
        for number, statement in enumerate(seen.values(), 1):
            with self.subTest(statement):
                killed = kept / str(number)
                open_store(killed / "agentd.sqlite", move_out, merge).close()
                self.assert_split(killed, user)

    def test_a_split_that_cannot_compact_the_file_opens_and_compacts_at_the_next_start(self):
        state = Path(self.tmp.name)
        user = version_2(state)
        execute = store.StoreConnection.execute

        def full(db, statement, *args):
            if statement == "VACUUM":
                raise sqlite3.OperationalError("database or disk is full")
            return execute(db, statement, *args)
        with mock.patch.object(store.StoreConnection, "execute", full), self.assertLogs("infra.store", "WARNING"):
            open_store(self.path, move_out, merge).close()
        after = rows(self.path)
        self.assertEqual({name: after[name] for name in user}, user)
        open_store(self.path, move_out, merge).close()
        self.assert_split(state, user)

    def test_a_locked_timeline_leaves_the_summaries_and_their_report_for_the_next_start(self):
        state = self.path.parent
        version_2(state, moved=0)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO observation_briefs VALUES ('b', 'aster', 'daily', '2026-11-04', 'UTC', 0, 0, ?, 'completed', 1, ?, ?, 0)",
                       (NOON, json.dumps({"observed_details": [{"detail": "交了周报"}]}),
                        json.dumps([{"kind": "timeline_summary", "id": str(int(NOON))}])))
        connect = sqlite3.connect
        with closing(connect(paths.timeline_db(state))) as locker:
            locker.execute("BEGIN EXCLUSIVE")
            with mock.patch.object(sqlite3, "connect", lambda *a, **k: connect(*a, timeout=0, **k)), \
                    self.assertRaises(sqlite3.OperationalError):
                open_store(self.path, move_out, merge).close()
        self.assertEqual(user_version(self.path), 2)
        with closing(open_store(self.path, move_out, merge)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM screen_summaries").fetchone()[0], 2)
            self.assertEqual(WorkLog(db, lambda: "aster").day("2026-11-04")["headline"], "交了周报")

    def test_reports_of_the_version_before_are_carried_over_with_what_their_sources_need(self):
        state, sunday = Path(self.tmp.name), "2026-11-01"
        version_2(state, moved=0)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM episodes")
            db.execute("INSERT INTO observation_frames VALUES ('obs-1', 'aster', ?, 'native_ax', 'k', 'r', 0, '[]',"
                       " '{\"app\": \"Mail\", \"window\": \"收件箱\"}', 'h', NULL)", (NOON,))
            db.execute("INSERT INTO observation_work_events VALUES ('work-1', 'aster', ?, 't', '{}',"
                       " '[{\"id\": \"obs-1\", \"requires\": [\"page_text\"]}]', 'a')", (NOON,))
            db.execute("INSERT INTO episodes (id, start, end, title, description, threads, open_questions, apps, hosts, created_at,"
                       " titles, typed, user_actions, agent_actions, version) VALUES (7, 0, 1, 't', 'd',"
                       " '[{\"requires\": [\"typed_text\"]}]', '[]', '[]', '[]', 0, '[\"草稿\"]', 1, '[]', '[]', 3)")
            db.execute("INSERT INTO day_summaries (id, character_id, period, date, timezone, headline, body, inject, partial, sources,"
                       " requires, state, generated_at) VALUES ('w', 'aster', 'day', '2026-11-02', '', '已有的一份', '{}', '', 0, '[]', '[]', 'completed', 0)")
            summary, work, episode = ("timeline_summary", str(int(NOON))), ("work_event", "work-1"), ("episode", "7")
            body = json.dumps({"observed_details": [{"detail": "交了周报"}, {"detail": "回了邮件"}], "recurring_problems": [],
                               "next_steps": [{"action": "补附件", "reason": "对方在等"}], "unknowns": []})
            for period, date, report, sources in (("daily", "2026-11-04", "completed", [summary, work, episode]),
                                                  ("weekly", "2026-10-26", "completed", [episode]), ("daily", "2026-11-02", "completed", [episode]),
                                                  ("daily", sunday, "completed", [("episode", "99")]), ("daily", "2026-10-31", "dismissed", [])):
                db.execute("INSERT INTO observation_briefs VALUES (?, 'aster', ?, ?, 'UTC', 0, 0, ?, ?, 1, ?, ?, 0)",
                           (date, period, date, NOON, report, body, json.dumps([{"kind": kind, "id": ident} for kind, ident in sources])))
        lists = Blacklist(state / "blacklist.json")
        with closing(open_store(self.path, move_out, merge)) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name = 'observation_briefs'").fetchone())
            log = WorkLog(db, lambda: "aster", blacklist=lists)
            self.assertEqual([(r["period"], r["date"], r["headline"]) for r in log.reports()],
                             [("day", "2026-11-04", "交了周报"), ("day", "2026-11-02", "已有的一份"), ("week", "2026-10-26", "交了周报")])
            self.assertEqual((log.day_state("2026-10-31"), log.day_state(sunday)), ("dismissed", None))
            row = log.day("2026-11-04")
            self.assertEqual((row["requires"], row["generated_at"], row["body"]["projects"], row["body"]["suggestions"]),
                             (["page_text", "typed_text", "window_text"], NOON, [{"project": "", "summary": "回了邮件"}], ["补附件: 对方在等"]))
            for field, value in (("app_names", "secret"), ("app_names", "mail"), ("titles", "草稿")):
                lists.add(field, value)
                self.assertIsNone(log.day("2026-11-04"), value)
                lists.remove(field, value)
            self.assertIsNotNone(log.day("2026-11-04"))

    def test_summaries_and_reports_whose_windows_had_no_title_are_read_again(self):
        """Version 7 has them too: an earlier start carried them over as they were."""
        state, lists = self.path.parent, Blacklist(self.path.parent / "blacklist.json")
        untitled = [["Mail", "x.Mail", None], ["Safari", "x.Safari", "a.example"]]

        def read(db):
            summaries, log = Summaries(db, lists, lambda requires: True), WorkLog(db, lambda: "aster", blacklist=lists)
            self.assertEqual([s["text"] for s in summaries.between(NOON, NOON + 1)], ["修复导出分页"])
            self.assertEqual(log.day("2026-11-04")["headline"], "交了周报")
            lists.add("app_names", "mail")
            self.assertEqual((summaries.between(NOON, NOON + 1), log.day("2026-11-04")), ([], None))
            lists.remove("app_names", "mail")

        version_2(state, moved=0)
        with closing(sqlite3.connect(paths.timeline_db(state))) as db, db:
            db.execute("UPDATE summaries SET windows = ? WHERE rowid = ?", (json.dumps(untitled), int(NOON)))
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO observation_briefs VALUES ('b', 'aster', 'daily', '2026-11-04', 'UTC', 0, 0, ?, 'completed', 1, ?, ?, 0)",
                       (NOON, json.dumps({"observed_details": [{"detail": "交了周报"}]}),
                        json.dumps([{"kind": "timeline_summary", "id": str(int(NOON))}])))
        with self.subTest("version 2"), closing(open_store(self.path, move_out, merge)) as db:
            read(db)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE screen_summaries SET windows = ? WHERE segment = ?", (json.dumps(untitled), int(NOON)))
            db.execute("UPDATE day_summaries SET body = json_set(body, '$.windows', json(?), '$.own', json(?))",
                       (json.dumps(untitled), json.dumps({"sources": [], "windows": untitled})))
            db.execute("PRAGMA user_version = 7")
        with self.subTest("version 7"), closing(open_store(self.path)) as db:
            read(db)
            own = json.loads(db.execute("SELECT body FROM day_summaries").fetchone()[0])["own"]
            self.assertEqual(own, {"sources": [], "windows": [["Mail", "x.Mail", None, None, True], ["Safari", "x.Safari", "a.example", None, True]]})

    def test_the_task_cards_go_with_their_words_and_every_other_row_stays(self):
        open_store(self.path).close()
        kept = support.fill_tables(self.path) - {*STATE_CURVES}
        with closing(sqlite3.connect(self.path)) as db, db:
            old_cards(db)
            db.execute("PRAGMA user_version = 5")
        before = rows(self.path)
        copy = paths.daily_copy(self.path.parent)
        copy.write_bytes(self.path.read_bytes())
        with closing(open_store(self.path)):
            self.assertFalse(copy.exists())
            for suffix in ("", "-wal"):
                self.assertNotIn(MARKER.encode(), Path(f"{self.path}{suffix}").read_bytes(), suffix)
        after = rows(self.path)
        self.assertEqual({name: after[name] for name in kept}, {name: before[name] for name in kept})
        self.assertEqual(set(before) - set(after), {"task_cards"})
        with closing(open_store(self.path)):  # nor does the next start make it again
            self.assertNotIn("task_cards", rows(self.path))

    def test_the_sources_of_a_session_become_the_digest_that_keeps_it_from_being_summarised_again(self):
        sources = [f"rec-{n}" for n in range(3)]
        with closing(open_store(self.path)) as db:
            ident = WorkLog(db, lambda: "aster").add_segment("agent_session", "s1", NOON, NOON + 60, input_sha256="h", requires=[],
                                                             sources=sources)
            written = db.execute("SELECT sources_sha256 FROM session_summaries").fetchall()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE session_summaries RENAME COLUMN sources_sha256 TO sources")
            db.execute("UPDATE session_summaries SET sources = ?", (json.dumps(sources),))
            db.execute("PRAGMA user_version = 4")
        with closing(open_store(self.path)) as db:
            self.assertEqual(db.execute("SELECT id, sources_sha256 FROM session_summaries").fetchall(), [(ident, *written[0])])

    def test_a_stored_value_that_is_not_json_does_not_stop_a_start(self):
        """A row an older version left stays as it is; a setting reads as absent."""
        def consents(db):
            with mock.patch.object(start_storage, "read_consent", return_value=(None, True)):
                start_storage.merge_text_consents(Memory(db), None)

        def sources(db):
            db.execute("ALTER TABLE session_summaries RENAME COLUMN sources_sha256 TO sources")
            store._digest_sources(db)

        def came(db):
            self.assertEqual(Memory(db).character_came("aster"), 0)

        def quiet(db):
            with db:
                db.execute("INSERT INTO proactive_settings VALUES ('quiet_enabled', 'true')")
            self.assertEqual(Gate(db=db).quiet_settings, NO_QUIET)

        def follow(db):
            start_storage.follow_work_records(Memory(db))

        def worklog(db):
            WorkLog(db, "aster").delete_permissions({"typed_text"})
        typed, week = '["typed_text"]', {"period": "week", "sources": "{bad"}
        tasks = {"target": "claude", "state": "succeeded"}
        for n, (act, table, values) in enumerate((
                (follow, "session_summaries", {"requires": '["typed_text"'}),
                (follow, "day_summaries", {**week, "requires": typed}),
                (start_storage.make_coding_tasks_jobs, "tasks", {**tasks, "result_json": "{bad"}),
                (start_storage.make_coding_tasks_jobs, "tasks", {**tasks, "requested_by": "{bad"}),
                (consents, "day_summaries", {"period": "day", "sources": '["tl-1"]', "requires": "{bad"}),
                (consents, "day_summaries", {**week, "requires": "[]"}),
                (consents, "episodes", {"apps": '["Notes"]', "threads": "{bad"}),
                (consents, "facts", {"source": "observed_context", "evidence": "{bad"}),
                (lambda db: Episodes(db).reindex(), "episodes", {"threads": "{bad", "user_actions": "[]", "agent_actions": "[]"}),
                (lambda db: Episodes(db).delete_permissions({"typed_text"}), "episodes", {"threads": "{bad"}),
                (worklog, "session_summaries", {"requires": "{bad"}),
                (worklog, "day_summaries", {**week, "requires": "[]"}),
                (sources, "session_summaries", {"sources_sha256": "{bad"}),
                (came, "memory_settings", {"key": "character_came", "value": "{bad"}),
                (quiet, "proactive_settings", {"key": "quiet_minute_ranges", "value": "{bad"}))):
            with self.subTest(act.__name__, table=table, values=values), closing(open_store(Path(self.tmp.name) / f"{n}.sqlite")) as db:
                needed = {name: 1 if kind in ("INTEGER", "REAL") else "x" for _, name, kind, notnull, default, key
                          in db.execute(f"PRAGMA table_info({table})") if (notnull or key) and default is None} | values
                with db:
                    db.execute(f"INSERT INTO {table} ({', '.join(needed)}) VALUES ({', '.join('?' * len(needed))})", [*needed.values()])
                before = db.execute(f"SELECT * FROM {table}").fetchall()
                act(db)
                if act not in (came, quiet):  # they write
                    self.assertEqual(db.execute(f"SELECT * FROM {table}").fetchall(), before)
        with self.subTest("now.state"):
            path, lists = Path(self.tmp.name) / "timeline.sqlite", Blacklist(Path(self.tmp.name) / "blacklist.json")
            Timeline(path, lists).close()
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("INSERT INTO now VALUES (1, '{bad', 0)")
            with closing(Timeline(path, lists)) as timeline:
                self.assertEqual(timeline.state, EMPTY)

    def test_a_store_from_a_newer_version_is_refused_untouched(self):
        open_store(self.path).close()
        with closing(sqlite3.connect(self.path)) as db:
            db.execute(f"PRAGMA user_version = {store.USER_VERSION + 1}")
        before = self.path.read_bytes()
        with self.assertRaises(store.NewerStoreError) as raised:
            open_store(self.path)
        self.assertIn(raised.exception.code, ERRORS)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(user_version(self.path), store.USER_VERSION + 1)

    def test_open_derived_opens_a_corrupt_or_cut_file_whole_and_caps_wal(self):
        """A file cut at every page and its log cut at every frame, as a kill or a full disk can leave them, or not a
        database at all: what opens reads clean and holds whole commits only, or starts over empty."""
        written = Path(self.tmp.name) / "written.sqlite"
        db = store.open_derived(written, 3)
        db.execute("CREATE TABLE probe (x TEXT)")
        commits = [0]
        for n, rows in enumerate((40, 1, 25, 60, 3)):
            with db:
                db.executemany("INSERT INTO probe VALUES (?)", [(f"{n}-{i}" * 30,) for i in range(rows)])
            commits.append(commits[-1] + rows)
            if n == 1:
                db.execute("PRAGMA wal_checkpoint(TRUNCATE)")  # the rest stays in the log
        page = db.execute("PRAGMA page_size").fetchone()[0]
        files = written.read_bytes(), Path(f"{written}-wal").read_bytes()  # as they are while agentd runs
        db.close()
        frame = 24 + page
        cases = [("not a database", b"not a sqlite database at all" * 100, b"stale wal")]
        cases += [(f"file cut at {n}", files[0][:n], files[1]) for n in (*range(0, len(files[0]), page), 99, page + 7)]
        cases += [(f"log cut at {n}", files[0], files[1][:n])
                  for n in (*range(32, len(files[1]) + 1, frame), 0, 20, 32 + frame + 100)]
        for name, data, wal in cases:
            with self.subTest(name, cases=len(cases)):
                derived = Path(self.tmp.name) / f"{name}.sqlite"
                derived.write_bytes(data)
                Path(f"{derived}-wal").write_bytes(wal)
                Path(f"{derived}-shm").write_bytes(b"stale shm")
                with closing(store.open_derived(derived, 3)) as db:
                    self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")
                    self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 3)
                    self.assertEqual(db.execute("PRAGMA journal_size_limit").fetchone()[0], 67108864)
                    db.execute("CREATE TABLE IF NOT EXISTS probe (x TEXT)")
                    self.assertIn(db.execute("SELECT COUNT(*) FROM probe").fetchone()[0], commits)
                    db.execute("INSERT INTO probe VALUES ('next')")
                    db.commit()

    def test_damage_in_a_derived_file_after_a_clean_end_empties_it_at_the_next_start_and_a_sound_one_stays(self):
        paths = [Path(self.tmp.name) / f"{name}.sqlite" for name in ("damaged", "sound")]
        for path in paths:
            with closing(store.open_derived(path, 3)) as db, db:
                db.execute("CREATE TABLE probe (x TEXT)")
                db.executemany("INSERT INTO probe VALUES (?)", [(f"{n}" * 300,) for n in range(400)])
        page = 4096
        data = paths[0].read_bytes()
        paths[0].write_bytes(data[:5 * page] + b"\xff" * page + data[6 * page:])
        opened = [store.open_derived(path, 3) for path in paths]
        with self.assertLogs("infra.store", "WARNING"):
            store.check_derived(paths)
        for db in opened:
            db.close()
        rows = []
        for path in paths:
            with closing(store.open_derived(path, 3)) as db:
                self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")
                rows.append(db.execute("SELECT COUNT(*) FROM sqlite_master WHERE name = 'probe'").fetchone()[0])
        self.assertEqual(rows, [0, 1])

    def test_a_damaged_page_of_the_session_steps_starts_the_activity_file_over_before_the_startup_clears_them(self):
        path = Path(self.tmp.name) / "activity.sqlite"
        with closing(store.open_activity(path)) as db, db:
            db.executemany("INSERT INTO coding_entries (character_id, at, agent, session, role, text) VALUES ('a', 1, 'claude', 's', 'stop', ?)",
                           [("x" * 900,) for _ in range(40)])
            page = db.execute("SELECT rootpage FROM sqlite_master WHERE name = 'coding_entries'").fetchone()[0]
        data = path.read_bytes()
        path.write_bytes(data[:(page - 1) * 4096] + b"\xff" * 4096 + data[page * 4096:])
        with closing(store.open_activity(path)) as db:
            CodingLog(db, lambda: None).clear()
            self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")

    def test_a_checkpoint_a_reader_blocks_is_retried_until_the_deleted_text_is_off_disk(self):
        marker = "wal-marker-" + "5e17c0" * 8
        wal = Path(f"{self.path}-wal")
        for retry in ("idle", "own read", "close", "relaunch"):
            with self.subTest(retry=retry):
                db = open_store(self.path)
                db.execute("PRAGMA busy_timeout=50")
                db.execute("INSERT INTO memory_settings VALUES ('note', ?)", (marker,))
                db.commit()
                if retry == "own read":  # a list another thread still takes row by row
                    reader = db.execute("SELECT name FROM sqlite_master")
                    reader.fetchone()
                else:
                    reader = sqlite3.connect(self.path)
                    reader.execute("BEGIN")
                    reader.execute("SELECT COUNT(*) FROM memory_settings").fetchone()  # its snapshot holds the marker
                db.execute("DELETE FROM memory_settings")
                db.commit()
                self.assertFalse(store.checkpoint(types.SimpleNamespace(db=db, lock=db.lock)))
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                path = self.path
                if retry == "relaunch":  # the run quits without closing its store, and the next one opens what it left
                    path = Path(self.tmp.name) / "next.sqlite"
                    for suffix in ("", "-wal"):
                        shutil.copy(f"{self.path}{suffix}", f"{path}{suffix}")
                    db.close()
                    db = open_store(path)
                elif retry != "close":
                    store.truncate_owed()  # as the daemon does each minute
                if retry != "close":
                    other = None
                else:
                    other = sqlite3.connect(self.path)  # db is not the last connection, so SQLite keeps the -wal
                    other.execute("SELECT 1").fetchone()
                    db.close()
                left = Path(f"{path}-wal")
                self.assertFalse(marker.encode() in (left.read_bytes() if left.exists() else b""), "left in the -wal")
                self.assertFalse(marker.encode() in path.read_bytes(), "left in the main file")
                for connection in (db, other):
                    if connection is not None:
                        connection.close()

    def test_a_damaged_private_file_is_moved_aside_and_starts_empty_and_a_locked_one_raises(self):
        path = Path(self.tmp.name) / "runs.sqlite"
        schema = "CREATE TABLE IF NOT EXISTS kept (x TEXT)"
        for suffix in ("", "-wal", "-shm"):
            Path(f"{path}{suffix}").write_bytes(b"not a database " * 512)
        with self.assertLogs("infra.store", "WARNING") as logged, closing(store.open_private_db(path, schema)) as db, db:
            db.execute("INSERT INTO kept VALUES ('new')")
        self.assertEqual(len(logged.output), 1)
        self.assertIn("runs.sqlite is damaged", logged.output[0])
        self.assertEqual(Path(f"{path}.unreadable").read_bytes(), b"not a database " * 512)
        connect = sqlite3.connect
        with closing(connect(path)) as locker:
            locker.execute("PRAGMA locking_mode=EXCLUSIVE")
            locker.execute("BEGIN EXCLUSIVE")
            with mock.patch.object(store.sqlite3, "connect", lambda *a, **k: connect(*a, **{**k, "timeout": 0.05})), \
                    self.assertRaises(sqlite3.OperationalError):
                store.open_private_db(path, schema)
        with closing(store.open_private_db(path, schema)) as db:
            self.assertEqual([tuple(row) for row in db.execute("SELECT x FROM kept")], [("new",)])

    def test_open_derived_leaves_a_locked_or_unreadable_file_as_it_is(self):
        path = Path(self.tmp.name) / "derived.sqlite"
        with closing(store.open_derived(path, 1)) as db:
            db.execute("CREATE TABLE kept (x TEXT)")
            db.execute("INSERT INTO kept VALUES ('昨天的记录')")
            db.commit()
        connect = sqlite3.connect
        locker = connect(path)
        locker.execute("PRAGMA locking_mode=EXCLUSIVE")
        locker.execute("BEGIN EXCLUSIVE")
        with mock.patch.object(store.sqlite3, "connect", lambda *a, **k: connect(*a, **{**k, "timeout": 0.05})):
            with self.assertRaises(sqlite3.OperationalError):
                store.open_derived(path, 1)
        locker.close()
        io_error = sqlite3.OperationalError("disk I/O error")
        io_error.sqlite_errorcode = sqlite3.SQLITE_IOERR_READ
        with mock.patch.object(store.sqlite3, "connect", side_effect=io_error):
            with self.assertRaises(sqlite3.OperationalError):
                store.open_derived(path, 1)
        with closing(store.open_derived(path, 1)) as db:
            self.assertEqual(db.execute("SELECT x FROM kept").fetchall(), [("昨天的记录",)])
