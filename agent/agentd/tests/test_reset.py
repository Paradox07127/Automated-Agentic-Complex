"""`--reset-local-data`, which the control panel runs while agentd is stopped: every user-data store is cleared and checked."""
from contextlib import closing
from functools import partial
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
import support  # noqa: E402
from support import HOOK, NO_LOG, UI, KernelLines, enable_plugins, lock_fact, serve_in_thread  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from personal.timed import Timed, merge  # noqa: E402
from personal.rituals import Rituals
from character.thoughts import Thoughts  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon import lifecycle  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
from daemon.split_store import move_out  # noqa: E402
from sessions.own import OwnSession, SessionManager  # noqa: E402
from character_agent.services.settings import RuntimeSettings  # noqa: E402
from character_agent.services.store import RunStore  # noqa: E402
from character_agent.services.workspace import WorkspaceService  # noqa: E402
from infra import paths  # noqa: E402
from infra.secrets import ModelError  # noqa: E402
from infra.store import open_activity, open_store  # noqa: E402
from test_sessions import fake_argv  # noqa: E402
from motion.performer import TRIED_DIR  # noqa: E402
import test_user_store_migrations as migrations  # noqa: E402

KEPT = {"memory_settings", "capture_budget", "model_usage", "gate_day", "gate_mute", "proactive_settings"}
SERVER = Path(__file__).resolve().parents[1] / "server.py"


def reset_local_data(state):
    """agentd's `--reset-local-data` on state, as the shell runs it: (exit code, its JSON line)."""
    done = subprocess.run([sys.executable, "-I", str(SERVER), "--state-dir", str(state), "--reset-local-data"],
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
        server.character = "aster"
        support.give_stores(self, server, state)
        server.character_agent = KernelLines(server)
        server.broker.window = 5.0
        server.rituals = Rituals(open_store(self.db), memory=server.memory, character=lambda: server.character)
        server.sessions = SessionManager(
            server.broker, server.announce, state, f"http://127.0.0.1:{server.server_port}", HOOK,
            argv=fake_argv, store=open_store(self.db))
        server.attention = AttentionStore(state / "attention.sqlite", Blacklist(state / "blacklist.json"))
        server.capture = CaptureManager(server.feed, server.attention.blacklist, server.attention.focus,
                                        open_store(self.db))
        server.egress = EgressPolicy()
        server.thoughts = Thoughts(server.gate, server._proactive_publish, None, egress=server.egress, log=NO_LOG)
        server.load_receipts(open_store(self.db))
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
        for db in (*(owner.db for owner in (self.server.memory, self.server.rituals, self.server.attention,
                                            self.server.capture.budget)), self.server.activity_db, self.server.runs):
            db.close()

    request = support.request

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
        server.rituals.said(["morning"], "seed-ritual")
        server.memory.set_paused(False)
        server.attention.ingest({"ts": now, "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}}, absent=False)
        server.capture.budget.reserve("budget-1")
        self.request("POST", "/say", {"text": ""}, headers={"Idempotency-Key": "seed-key"})

    def test_every_store_is_emptied_and_the_settings_are_kept(self):
        self.seed()
        self.server.trace.flush()
        workspace = WorkspaceService(paths.character_files(self.state))
        scope = workspace.create_scope([self.tmp.name])["scope_id"]
        timeline = Timeline(paths.timeline_db(self.state), Blacklist(self.state / "blacklist.json"))
        with timeline.db:
            timeline.db.execute("INSERT INTO timeline (ts, text) VALUES (1, 'typed-words')")
            timeline.db.execute("INSERT INTO now VALUES (1, ?, 0)", (json.dumps({"window": "typed-words"}),))
        stores = {path: support.fill_tables(path) for path in self.state.rglob("*.sqlite")}
        workspace.close()
        timeline.close()
        settings = RuntimeSettings(self.state, lambda *_: None)
        settings.save({**settings.kept(), "scope_id": scope})
        outside = Path(self.enterContext(tempfile.TemporaryDirectory()), "the user's.txt")
        outside.write_text("text", encoding="utf-8")
        gone = {self.state / TRIED_DIR: "aster/test/keys.bin", self.state / "motion-run": "logs/server.out",
                self.state / "mocap-run": "tmp/mocap-interrupted/video.mp4", self.state / "motion-cache": "keys.bin",
                self.state / "mocap-cache": "keys.bin", paths.rig_cache(self.state): "rig", paths.runner(self.state): "codex/logs/run"}
        for directory, member in gone.items():
            path = directory / member
            path.parent.mkdir(parents=True)
            path.write_bytes(b"private")
            support.link_dir(directory / "link", outside.parent)
        self.server.memory.set_setting("agent_memory_history_cursor", "15")
        met = {"characters_met": '["aster"]', "character_came": '[[0, "aster"]]', "agent_memory_day_cursor": '{"aster": "2026-12-01"}'}
        for key, value in met.items():
            self.server.memory.set_setting(key, value)
        self.server.memory.set_setting("dailies_endfield", json.dumps({"tasks": ["mail"], "last": {"state": "done"}, "running": 1}))
        self.stop()
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        with closing(sqlite3.connect(self.db)) as db:
            settings = dict(db.execute("SELECT key, value FROM memory_settings"))
        self.assertEqual(settings.keys() & {"agent_memory_history_cursor", *met}, set())
        self.assertEqual(json.loads(settings["dailies_endfield"]), {"tasks": ["mail"]})
        self.assertEqual({path.name for path in stores}, {"agentd.sqlite", "activity.sqlite", "attention.sqlite", "timeline.sqlite",
                                                          "runs.sqlite", "character-workspace.sqlite"})
        self.assertFalse(any(line["rows"].values()), line["rows"])
        self.assertTrue(all(n > 0 for n in line["deleted"].values()), line["deleted"])
        self.assertEqual({path.name for path in stores if not path.exists()}, {"activity.sqlite", "attention.sqlite", "timeline.sqlite"})
        self.assertEqual({table for path, tables in stores.items() if path.exists() for table in tables
                          if self.count(path.relative_to(self.state), table)}, KEPT | {"character_metadata"})
        self.assertIsNone(RuntimeSettings(self.state, lambda *_: None).snapshot()["scope_id"])
        self.assertEqual([d for d in gone if d.exists()], [])
        self.assertTrue(outside.exists())


class ResetLocalDataTest(unittest.TestCase):
    """Also when a store will not open."""
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")))

    count = ResetTest.count

    def test_a_locked_user_store_survives_reset(self):
        path = paths.agentd_db(self.state)
        with closing(open_store(path)) as db:
            with db:
                db.execute("INSERT INTO memory_settings VALUES ('paused', '1')")
            db.execute("PRAGMA journal_mode = DELETE")
            db.execute("BEGIN EXCLUSIVE")
            with patch("sqlite3.connect", partial(sqlite3.connect, timeout=0)), self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                lifecycle.reset_local_data(self.state)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("SELECT value FROM memory_settings WHERE key='paused'").fetchone(), ("1",))

    def test_runtime_settings_that_cannot_be_saved_leave_no_user_data_behind(self):
        db = open_store(self.state / "agentd.sqlite")
        Timed(db).add("喝水", at=time.time() + 600)
        db.close()
        settings = RuntimeSettings(self.state, lambda *_: None)
        settings.save({**settings.kept(), "scope_id": "s"})
        with patch("character_agent.services.settings.atomic_write_json", side_effect=OSError):
            self.assertEqual(lifecycle.reset_local_data(self.state)[0], 500)
        self.assertEqual(self.count("agentd.sqlite", "timed"), 0)

    def test_settings_that_cannot_be_read_for_a_moment_are_told_and_left_as_they_are(self):
        settings = RuntimeSettings(self.state, lambda *_: None)
        settings.save({**settings.kept(), "scope_id": "s", "daily_token_cap": 50000})
        with patch("character_agent.services.settings.read_json", side_effect=ModelError("credential_permissions")):
            self.assertEqual(lifecycle.reset_local_data(self.state)[0], 500)
        self.assertEqual(lifecycle.reset_local_data(self.state)[0], 200)
        saved = RuntimeSettings(self.state, lambda *_: None).snapshot()
        self.assertEqual((saved["scope_id"], saved["daily_token_cap"]), (None, 50000))

    def test_the_names_for_the_user_that_an_older_build_kept_by_character_go_and_the_rest_of_her_choices_stay(self):
        path = self.state / "character-bindings.json"
        path.write_text(json.dumps({"revision": 3, "characters": {
            "aster": {"motion": {"driver": "game"}, "user_title": "队长"},
            "birch": {"motion": "damaged", "persona": {"overrides": {"user_title": "老师", "identity": "测试员"}}}}}), encoding="utf-8")
        damaged = path.with_name(path.name + ".unreadable")
        damaged.write_text('{"characters": {"aster": {"user_title": "队长"', encoding="utf-8")
        with patch("infra.set_aside.read_json", side_effect=OSError), self.assertLogs("character.binding"):
            status, result = lifecycle.reset_local_data(self.state)
        self.assertEqual((status, result.get("error")), (500, "reset_incomplete"))
        self.assertEqual(lifecycle.reset_local_data(self.state)[0], 200)
        self.assertFalse(damaged.exists())
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["characters"],
                         {"aster": {"motion": {"driver": "game"}}, "birch": {"motion": "damaged", "persona": {"overrides": {"identity": "测试员"}}}})

    def test_a_corrupt_store_is_removed_and_so_are_the_files_agentd_rebuilds_whatever_tables_they_hold(self):
        attention = AttentionStore(self.state / "attention.sqlite", Blacklist(self.state / "blacklist.json"))
        attention.ingest({"ts": time.time(), "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}}, absent=False)
        attention.close()
        with closing(open_activity(self.state / "activity.sqlite")) as db:
            db.execute("CREATE TABLE observation_content (text TEXT)")  # an earlier version's
        Timeline(paths.timeline_db(self.state), Blacklist(self.state / "blacklist.json")).close()
        (self.state / "timeline.sqlite-wal").write_bytes(b"junk")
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
                         (["agentd.sqlite"], {}))
        self.assertEqual(list(self.state.glob("*.sqlite*")), [])
        for gone in (self.state / "inbox.json", self.state / "capture.jsonl", self.state / "proactive-judge.jsonl", self.state / "trace-archive", paths.focus(self.state)):
            self.assertFalse(gone.exists(), gone)
        open_store(self.state / "agentd.sqlite").close()  # agentd starts over on an empty store

    def test_a_user_store_from_a_newer_agentd_is_removed_whole(self):
        db = open_store(self.state / "agentd.sqlite")
        Timed(db).add("喝水", at=time.time() + 600)
        db.execute("CREATE TABLE future_user_data (text TEXT)")
        db.execute("PRAGMA user_version = 99")
        db.commit()
        db.close()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line["removed_corrupt"]), (0, ["agentd.sqlite"]))
        open_store(self.state / "agentd.sqlite").close()  # agentd starts over on an empty store

    def test_a_user_store_whose_first_start_was_cut_off_before_its_tables_is_no_error(self):
        paths.agentd_db(self.state).touch()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line), (0, {"deleted": {}, "rows": {}, "removed_corrupt": []}))
        open_store(self.state / "agentd.sqlite").close()

    def test_a_user_store_whose_move_to_this_version_never_ended_is_cleared(self):
        migrations.version_2(self.state, moved=20)
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line.get("error")), (0, None), line)
        self.assertFalse(any(line["rows"].values()), line["rows"])
        for path in self.state.rglob("*.sqlite*"):
            for word in (migrations.MARKER, "叫我小林", "修复导出分页"):
                self.assertNotIn(word.encode(), path.read_bytes(), path.name)
        open_store(self.state / "agentd.sqlite", move_out, merge).close()

    def test_the_files_set_aside_as_unreadable_go_too_and_one_that_stays_is_said(self):
        settings = self.state / "voice-tuning.json.unreadable"  # a setting's, which stays
        aside = [self.state / name for name in ("inbox.json.unreadable", "inbox.json.unreadable-2", "focus.json.unreadable",
                                             "agentd.before-update.sqlite", "agentd.backup.sqlite", "agentd.backup.sqlite.new",
                                             "agentd.sqlite.unreadable", "agentd.sqlite-wal.unreadable-2",
                                             "character-agent/runs.sqlite.unreadable",
                                             "character-agent/runs.sqlite-wal.unreadable",
                                             "character-agent/files/character-workspace.sqlite.unreadable-2")]
        paths.character_files(self.state).mkdir(parents=True)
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

    def test_what_a_save_cut_off_by_a_kill_left_beside_its_file_goes_too(self):
        kill = (f"import os, sys\nsys.path.insert(0, {str(SERVER.parent)!r})\nfrom pathlib import Path\nfrom daemon.inbox import Inbox\n"
                f"inbox = Inbox(lambda *_: None)\ninbox.keep(Path({str(self.state / 'inbox.json')!r}), 'launch-1')\n"
                "sys.addaudithook(lambda event, args: os._exit(9) if event == 'os.rename' else None)\n"
                "inbox.add_unread({'kind': 'line', 'id': 'l1', 'text': 'private-reply'})")
        self.assertEqual(subprocess.run([sys.executable, "-I", "-c", kill], timeout=60).returncode, 9)
        self.assertTrue(any(b"private-reply" in path.read_bytes() for path in self.state.iterdir()))
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertEqual([path.name for path in self.state.iterdir() if b"private-reply" in path.read_bytes()], [])

    def test_a_table_it_does_not_know_stops_it_before_anything_is_deleted(self):
        db = open_store(self.state / "agentd.sqlite")
        Timed(db).add("喝水", at=time.time() + 600)
        db.execute("CREATE TABLE future_user_data (text TEXT)")
        db.commit()
        db.close()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line), (1, {"error": "reset_schema_unclassified"}))
        self.assertEqual(self.count("agentd.sqlite", "timed"), 1)

    def test_a_reader_that_keeps_the_deleted_words_in_the_wal_makes_it_incomplete(self):
        marker, connect = "reset-marker-" + "7a1d4b" * 8, sqlite3.connect
        db = open_store(self.state / "agentd.sqlite")
        self.addCleanup(db.close)
        for _ in range(20):
            Timed(db).add(marker, at=time.time() + 600)
        db.execute("BEGIN")
        db.execute("SELECT COUNT(*) FROM timed").fetchone()  # its snapshot still has the marker rows
        with patch("daemon.lifecycle.sqlite3.connect", partial(connect, timeout=0.2)):
            _, line = lifecycle.reset_local_data(self.state)
        self.assertEqual(line.get("error"), "reset_incomplete", line)
        db.rollback()
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        for path in (self.state / "agentd.sqlite", self.state / "agentd.sqlite-wal"):
            self.assertNotIn(marker.encode(), path.read_bytes() if path.exists() else b"")

    def test_a_reader_that_keeps_a_deleted_folder_or_run_in_the_wal_makes_it_incomplete(self):
        given = self.state / "private-folder"
        given.mkdir()
        with closing(WorkspaceService(paths.character_files(self.state))) as workspace:
            workspace.create_scope([str(given)])
        with closing(RunStore(paths.runs_db(self.state))) as runs:
            runs.db.execute("INSERT INTO character_runs (run_id, conversation_id, character_id, generation, state, result, started_at)"
                            " VALUES ('r1', 'c1', 'aster', 1, 'succeeded', '{\"text\": \"private-folder\"}', 1)")
            runs.db.commit()
        for path, table in ((paths.character_files(self.state) / paths.WORKSPACE_DB, "scopes"), (paths.runs_db(self.state), "character_runs")):
            with self.subTest(path.name), closing(sqlite3.connect(path)) as reader:
                reader.execute("BEGIN")
                reader.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
                with patch("daemon.lifecycle.sqlite3.connect", partial(sqlite3.connect, timeout=0.2)), \
                        patch("infra.store.PRIVATE_PRAGMAS", ("journal_mode=WAL", "busy_timeout=200", "secure_delete=ON")):
                    _, line = lifecycle.reset_local_data(self.state)
                self.assertEqual(line.get("error"), "reset_incomplete", line)
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        for path in paths.character_agent(self.state).rglob("*.sqlite*"):
            self.assertNotIn(b"private-folder", path.read_bytes(), path.name)
