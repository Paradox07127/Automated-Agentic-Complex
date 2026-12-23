"""`--reset-local-data`, which the control panel runs while agentd is stopped: every user-data store is cleared and checked."""
from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
import support  # noqa: E402
from support import deny_blacklist, HANG, lock_fact, NO_LOG  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from personal.commitments import Commitments  # noqa: E402
from personal.history import History  # noqa: E402
from character.judge import Judge  # noqa: E402
from personal.memory import Memory  # noqa: E402
from personal.rituals import Rituals
from character.proactive import Proactive  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon import lifecycle  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
from sessions.own import OwnSession, SessionManager  # noqa: E402
from support import enable_plugins
from character_agent.services.settings import RuntimeSettings  # noqa: E402
from character_agent.services.workspace import WorkspaceService  # noqa: E402
from infra import paths  # noqa: E402
from infra.store import checkpoint, open_store  # noqa: E402
from test_sessions import fake_argv  # noqa: E402
from test_server import KernelLines  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
from support import serve_in_thread  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from mocap.service import MocapService  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402
from motion.performer import TRIED_DIR, Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import test_motion_performer as motion_base  # noqa: E402
from test_motion_library import seed  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
KEPT = {"memory_settings", "capture_budget", "model_usage", "gate_day", "gate_mute", "semantic_attempts", "proactive_settings"}
ATTENTION = {"events", "context", "events_raw"}
CHECKED = {"period": "day", "trigger_kind": "daily", "created_from": "user", "state": "started",
           "status": "active"}  # columns a CHECK limits
LAUNCHER = Path(__file__).resolve().parents[3] / "app" / "Resources" / "agentd_launcher.py"


def reset_local_data(state):
    """agentd's `--reset-local-data` on state through the launcher, as the shell runs it: (exit code, its JSON line)."""
    done = subprocess.run([sys.executable, "-I", str(LAUNCHER), "--agentd-dir", str(Path(__file__).resolve().parents[1]),
                           "--", "--state-dir", str(state), "--reset-local-data"],
                          capture_output=True, text=True, encoding="utf-8", timeout=120)
    lines = done.stdout.splitlines()
    return done.returncode, json.loads(lines[-1]) if lines else done.stderr


class ResetTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.state = state = Path(self.tmp.name)
        self.db = state / "agentd.sqlite"
        server = self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        server.character = "aster"  # these fixtures start as aster and switch to birch
        server.character_agent = KernelLines(server)
        server.broker.window = 5.0
        server.history = History(open_store(self.db), character_id=server.character)
        server.memory = Memory(open_store(self.db))
        server.rituals = Rituals(open_store(self.db), memory=server.memory, character=lambda: server.character,
                                 on_change=lambda: None)
        server.trace = TraceStore(open_store(self.db), producer_epoch=server.registry.epoch)
        server.sessions = server.dispatcher.sessions = SessionManager(
            server.broker, server.announce, state, f"http://127.0.0.1:{server.server_port}", HOOK, hook_timeout=10,
            argv=fake_argv, store=open_store(self.db))
        server.attention = AttentionStore(state / "attention.sqlite", Blacklist(deny_blacklist(state / "blacklist.json")))
        server.capture = CaptureManager(server.feed, server.attention.blacklist, server.attention.focus,
                                        open_store(self.db))
        server.proactive = Proactive(server.attention, server.gate, server.feed.publish, server.busy,
                                     claim=server.claim_line, activity=lambda: None,
                                     sessions=server.registry.snapshot, log=NO_LOG,
                                     judge=Judge(None))
        server.egress = EgressPolicy()
        server.state = CharacterState(open_store(self.db), lambda cid: None)
        server.state.use("aster")
        server.load_receipts(open_store(self.db), server._receipts_lock)
        self.thread = serve_in_thread(server)

    def tearDown(self):
        self.stop()
        self.tmp.cleanup()

    def stop(self):
        """agentd's end, as before the shell deletes."""
        self.server.sessions.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        for owner in (self.server.history, self.server.memory, self.server.rituals, self.server.state, self.server.attention,
                      self.server.capture.budget):
            owner.db.close()

    def request(self, method, path, body=None, token=UI):
        return support.request(self, method, path, body, token, timeout=10)

    def count(self, name, table):
        with closing(sqlite3.connect(self.state / name)) as db:
            return db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]

    def turn(self, text):
        self.server.history.record(
            turn_id="t", source="text", character_id="aster", persona_revision=None, user_text=text,
            reply=f"回{text}", state="completed", started_at=time.time())

    def seed(self):
        server, now = self.server, time.time()
        self.turn("你好")
        session = OwnSession("claude", self.tmp.name, "看一下仓库")
        server.sessions.sessions[session.session_id] = session
        server.sessions.save(session)
        server.sessions.add_line(session, "user", "看一下仓库")
        server._open_trace("line-1", 1, "text", "你好")
        fact=server.memory.add("管理员喜欢猫", "asserted_by_user")
        server.memory.record_uses([(fact,1)],"seed-memory-line","injected")
        lock_fact(server.memory, fact)
        with server.memory.lock:
            server.memory.db.execute("INSERT INTO fact_sightings VALUES(?,'seed','2026-01-01',0.9)", (fact,)); server.memory.db.commit()
        server.rituals.begin("morning","seed-ritual")
        server.rituals.settled("seed-ritual","completed")
        server.memory.set_paused(False)
        server.attention.ingest({"ts": now, "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}})
        server.attention.ingest_browser({"type": "page", "ts": now, "url_host": "a.com", "title": "A",
                                         "text": "正文"})
        server.attention.ingest_events([{"ts": now, "kind": "value", "app": "Xcode", "value": "写一半"}])
        server.capture.budget.reserve("budget-1")
        server.state.on_event("dispatch_done")
        server.state.flush()
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
        conn.request("POST", "/say", body=json.dumps({"text": ""}).encode(),
                     headers={"Authorization": f"Bearer {UI}", "Content-Type": "application/json",
                              "Idempotency-Key": "seed-key"})
        conn.getresponse().read()
        conn.close()

    def fill(self):
        """A row in every agentd.sqlite table seed() left empty; the names of all of them."""
        now = time.time()
        with closing(sqlite3.connect(self.db)) as db, db:
            tables = {name for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
                      if not name.startswith("sqlite_") and "_fts" not in name}
            for table in tables:
                if db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone() is None:
                    row = {name: b"x" if kind == "BLOB" else now if kind == "REAL" else int(now) if kind == "INTEGER"
                           else CHECKED.get(name, "{}") for _, name, kind, *_ in db.execute(f"PRAGMA table_info({table})")}
                    db.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", (*row.values(),))
        return tables

    def test_every_store_is_emptied_and_the_settings_are_kept(self):
        self.seed()
        self.server.trace.flush()
        tables = self.fill()
        for table in ATTENTION:
            self.assertGreater(self.count("attention.sqlite", table), 0, table)
        workspace = WorkspaceService(paths.character_files(self.state))
        scope = workspace.create_scope([self.tmp.name])["scope_id"]
        workspace.close()
        settings = RuntimeSettings(self.state, lambda provider: None)
        settings.save({**settings.snapshot(), "scope_id": scope})
        clips, tried = self.state / "mocap-cache" / "clips", self.state / TRIED_DIR
        for directory in (clips, tried):
            directory.mkdir(parents=True)
            (directory / "keys.bin").write_bytes(b"keys")
        self.stop()
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertEqual(line["rows"], dict.fromkeys((tables | ATTENTION) - KEPT, 0))
        self.assertTrue(all(n > 0 for n in line["deleted"].values()), line["deleted"])
        self.assertEqual({table for table in tables if self.count("agentd.sqlite", table)}, KEPT)
        for table in ATTENTION:
            self.assertEqual(self.count("attention.sqlite", table), 0, table)
        self.assertIsNone(RuntimeSettings(self.state, lambda provider: None).snapshot()["scope_id"])
        self.assertEqual((clips.exists(), tried.exists()), (False, False))

    def test_a_history_clear_cut_off_between_its_two_stores_is_finished_by_the_next_clear(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        history, runs = self.server.history, controller.store
        conversation = history.conversations.active
        self.turn("你好")
        runs.begin("t", conversation, "aster", 0)
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'}, conversation_id=conversation)
        runs.begin(job['run_id'], conversation, 'aster', 0)

        def ledger():
            return {r[0] for r in runs.db.execute("SELECT run_id FROM character_runs")}
        with patch("personal.history.forget_index", side_effect=RuntimeError), patch.object(self.server, "handle_error"):
            self.request("DELETE", "/memory?scope=history")  # as a process that ends between the two stores' commits
        self.assertEqual((self.count("agentd.sqlite", "history_turns"), ledger()), (1, {job['run_id']}))
        self.request("DELETE", "/memory?scope=history")
        self.assertEqual((self.count("agentd.sqlite", "history_turns"), ledger()), (0, {job['run_id']}))
        runs.begin('again', conversation, 'aster', 0)  # the kept job may start another run


class ResetLocalDataTest(unittest.TestCase):
    """Also when a store will not open."""
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")))

    count = ResetTest.count

    def test_runtime_settings_that_cannot_be_saved_leave_no_user_data_behind(self):
        db = open_store(self.state / "agentd.sqlite")
        Commitments(db).add("喝水", time.time() + 600)
        db.close()
        settings = RuntimeSettings(self.state, lambda provider: None)
        settings.save({**settings.snapshot(), "scope_id": "s"})
        with patch("character_agent.services.settings.atomic_write_json", side_effect=OSError), self.assertRaises(OSError):
            lifecycle.reset_local_data(self.state)
        self.assertEqual(self.count("agentd.sqlite", "commitments"), 0)

    def test_a_corrupt_store_is_removed_and_the_others_are_still_cleared(self):
        attention = AttentionStore(self.state / "attention.sqlite", Blacklist(deny_blacklist(self.state / "blacklist.json")))
        attention.ingest_events([{"ts": time.time(), "kind": "value", "app": "Xcode", "value": "写一半"}])
        attention.close()
        self.assertGreater(self.count("attention.sqlite", "events_raw"), 0)
        (self.state / "agentd.sqlite").write_bytes(b"not a database " * 512)
        (self.state / "agentd.sqlite-wal").write_bytes(b"junk")
        (self.state / "capture.jsonl").write_text('{"ts": 1}\n', encoding="utf-8")
        (self.state / "proactive-judge.jsonl").write_text('{"state": {"title": "SECRET"}}', encoding="utf-8")
        (self.state / "trace-archive").mkdir()
        (self.state / "trace-archive" / "2026-10-01.jsonl.gz").write_bytes(b"archived trace text")
        paths.focus(self.state).write_text('{"ends_at": 1}', encoding="utf-8")
        inbox = Inbox(lambda event, data: None)
        inbox.keep(self.state / "inbox.json", "launch-1")
        inbox.add_unread({"kind": "line", "id": "l1", "text": "第一句。"})
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertEqual((line["removed_corrupt"], line["rows"]),
                         (["agentd.sqlite"], {"events": 0, "context": 0, "events_raw": 0}))
        self.assertGreater(line["deleted"]["events_raw"], 0)
        self.assertFalse((self.state / "agentd.sqlite").exists())
        self.assertFalse((self.state / "agentd.sqlite-wal").exists())
        self.assertEqual(self.count("attention.sqlite", "events_raw"), 0)
        for gone in (self.state / "inbox.json", self.state / "capture.jsonl", self.state / "proactive-judge.jsonl", self.state / "trace-archive", paths.focus(self.state)):
            self.assertFalse(gone.exists(), gone)
        open_store(self.state / "agentd.sqlite").close()  # agentd starts over on an empty store

    def test_a_user_store_from_a_newer_agentd_is_removed_whole(self):
        db = open_store(self.state / "agentd.sqlite")
        Commitments(db).add("喝水", time.time() + 600)
        db.execute("CREATE TABLE future_user_data (text TEXT)")
        db.execute("PRAGMA user_version = 99")
        db.commit()
        db.close()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line["removed_corrupt"]), (0, ["agentd.sqlite"]))
        open_store(self.state / "agentd.sqlite").close()  # agentd starts over on an empty store

    def test_the_inbox_and_focus_files_set_aside_as_unreadable_go_too_and_one_that_stays_is_said(self):
        settings = self.state / "voice-tuning.json.unreadable"  # a setting's, which stays
        aside = [self.state / name for name in ("inbox.json.unreadable", "inbox.json.unreadable-2", "focus.json.unreadable")]
        others = [self.state / name for name in ("inbox.json.unreadable-notes", "inbox.json.unreadable.bak", "focus.json.unreadable.bak")]
        for path in (settings, *aside, *others):
            path.write_text("私密想法", encoding="utf-8")
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertEqual([path.name for path in (settings, *aside, *others) if path.exists()],
                         [path.name for path in (settings, *others)])
        (self.state / "inbox.json.unreadable-3" / "copy").mkdir(parents=True)  # a name unlink cannot take
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line["error"]), (1, "reset_incomplete"))

    def test_a_table_it_does_not_know_stops_it_before_anything_is_deleted(self):
        db = open_store(self.state / "agentd.sqlite")
        Commitments(db).add("喝水", time.time() + 600)
        db.execute("CREATE TABLE future_user_data (text TEXT)")
        db.commit()
        db.close()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line), (1, {"error": "reset_schema_unclassified"}))
        self.assertEqual(self.count("agentd.sqlite", "commitments"), 1)

    def test_a_reader_that_keeps_the_deleted_words_in_the_wal_makes_it_incomplete(self):
        marker = "reset-marker-" + "7a1d4b" * 8
        db = open_store(self.state / "agentd.sqlite")
        self.addCleanup(db.close)
        for _ in range(20):
            Commitments(db).add(marker, time.time() + 600)
        db.execute("BEGIN")
        db.execute("SELECT COUNT(*) FROM commitments").fetchone()  # its snapshot still has the marker rows
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line.get("error")), (1, "reset_incomplete"), line)
        db.rollback()
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        for path in (self.state / "agentd.sqlite", self.state / "agentd.sqlite-wal"):
            self.assertNotIn(marker.encode(), path.read_bytes() if path.exists() else b"")


if __name__ == "__main__":
    unittest.main()
