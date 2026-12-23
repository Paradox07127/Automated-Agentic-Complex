"""Run main in an isolated process: what each plug-in switch lets it read, keep, send and write."""
import contextlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(AGENTD), str(AGENTD / "tests")]

from infra.store import open_store  # noqa: E402
from test_user_store_migrations import V2_MOVED  # noqa: E402

IDS = ("light_ai", "voice", "screen_awareness", "screen_reading", "daily_brief", "coding_sessions", "personal_agent",
       "harness_bridge", "computer_use", "external_access", "motion_generation", "motion_capture",
       "dance", "card_game", "screen_live")


def probe():
    import threading
    from contextlib import closing
    from unittest.mock import patch

    sys.path[:0] = [str(AGENTD), str(AGENTD / "tests")]
    from character_agent.harness.discovery import DiscoveryService
    from character_agent.services.jobs import JobStore
    from character_agent.services.semantic import SemanticService
    from character_agent.services.workspace import WorkspaceService
    from daemon.main import AgentdServer, main
    from daemon.split_store import move_out
    from infra import paths, plugins
    from motion.performer import Performer
    from observation.attention import AttentionStore
    from observation import summary
    from observation.blacklist import Blacklist
    from personal.memory import Memory
    from test_plugin_routes import request

    state = Path(sys.argv[sys.argv.index("--state-dir") + 1])
    state.mkdir(exist_ok=True)
    # Recovery starts the job workers only when there is queued work.
    with closing(open_store(paths.agentd_db(state), move_out)) as db:
        JobStore(Memory(db)).submit("fixture", {})
        if os.environ.get("TEST_SETTLE"):  # a line gone quiet long enough for memory extraction to ask the model
            from personal.history import History
            History(db, character_id="birch").record(
                turn_id=os.urandom(8).hex(), source="text", character_id="birch", persona_revision="1", user_text="I drink tea at nine",
                reply="Noted", state="completed", started_at=time.time() - 1200)

    directory = state / "character-agent" / "files"
    if os.environ.get("TEST_PLUGIN_RESET"):
        with closing(AttentionStore(paths.attention_db(state), Blacklist(paths.blacklist(state)))) as attention:
            attention.db.execute("INSERT INTO events_raw (ts, kind) VALUES (?, 'test')", (attention.clock(),))
            attention.db.commit()
        with closing(WorkspaceService(directory)) as workspace:
            workspace.create_scope(files=[str(paths.__file__)])

    asked = []  # every model call asked for
    ask = SemanticService.run

    def run(service, purpose, *args, **kwargs):
        asked.append(purpose)
        return ask(service, purpose, *args, **kwargs)

    def stored():
        """{table: rows} of what the screen plug-ins keep, in the files that exist."""
        counts = {}
        for path, tables in ((paths.activity_db(state), ("observation_frames", "observation_content")),
                             (paths.attention_db(state), ("events", "context", "events_raw")),
                             (paths.timeline_db(state), ("timeline",))):
            if path.is_file():
                with closing(sqlite3.connect(path)) as db:
                    counts.update({t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in tables})
        return counts

    observed = threading.Event()

    def candidates(_discovery):
        observed.wait(15)
        return []

    def serve(server):
        while server.startup_stage != "ready":
            time.sleep(.01)
        assert paths.ui_runtime(state).is_file()
        for thread in threading.enumerate():
            if thread.name == "mcp-entry-removal":
                thread.join(10)
        code, caps = request(server, "GET", "/capabilities")
        assert code == 200
        agent = server.character_agent
        snapshot = {"caps": caps, "degraded": server.degraded}
        if os.environ.get("TEST_USER_COARSE"):
            assert request(server, "POST", "/user/coarse", {"ts": time.time(), "idle_s": 0})[0] == 200
            snapshot["attention_db"] = paths.attention_db(state).exists()
            snapshot["privacy_rules"] = paths.blacklist(state).exists()
            snapshot["ambient_capture"] = server.capture is not None
        if os.environ.get("TEST_PLUGIN_RESET"):
            status, answer = server.reset()
            assert status == 200, answer
            with closing(WorkspaceService(directory)) as workspace, closing(AttentionStore(
                    paths.attention_db(state), Blacklist(paths.blacklist(state)))) as attention:
                snapshot["remaining"] = [len(workspace.list_scopes()),
                                         attention.db.execute("SELECT COUNT(*) FROM events_raw").fetchone()[0]]
        if os.environ.get("TEST_CONTEXT"):
            now = time.time()
            for i in range(121):
                request(server, "POST", "/user/coarse", {
                    "ts": now - 130 + i, "idle_s": 0.0, "locked": False, "asleep": False,
                    "window": {"front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7, "title": "notes"},
                               "mouse": None, "secure_input": False}})
            # Today starts before the beats even just after midnight.
            with patch("daemon.context.midnight", return_value=now - 3600):
                snapshot["context"] = server.context()
                server.gate.set_muted({"break"})
                snapshot["context_break_muted"] = server.context()
        if kept := os.environ.get("TEST_KEPT"):
            from support import add_episode
            observations, consents = agent.observations, ("background_screenshots", "screenshots", "window_text")
            if kept == "store":
                png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2 + b"kept-frame-pixels"
                assert observations.ingest_image(7, "request", png, {"app": "Canvas"}, consent="background_screenshots")
                for consent in consents:
                    add_episode(server.episodes, time.time() - 60, time.time(), consent, f"kept-{consent}-words",
                                projects=[{"subject": consent}],
                                requires=[consent])
                server.proactive_log.shown("kept", "thought", "scene", None, "kept-thought-words", None, None, time.time())
            else:
                if kept != "read":  # the settings the shell saves meanwhile; the daemon's poll alone applies them
                    Path(sys.argv[sys.argv.index("--privacy-config") + 1]).write_text(kept, encoding="utf-8")
                server.sync_privacy()
            snapshot["frames"] = len(observations.search(limit=30)["items"]) if observations is not None else \
                server.activity_db.execute("SELECT count(*) FROM observation_frames").fetchone()[0]
            snapshot["episodes"] = sorted(e["title"] for e in server.episodes.between(0, time.time()))
            on_disk = b"".join(Path(f"{file(state)}{suffix}").read_bytes() for file in (paths.agentd_db, paths.activity_db) for suffix in ("", "-wal"))
            snapshot["on_disk"] = [on_disk.count(b"kept-frame-pixels"),
                                   sorted(c for c in consents if f"kept-{c}-words".encode() in on_disk),
                                   b"kept-thought-words" in on_disk]
        if clear := os.environ.get("TEST_CLEAR"):
            if clear == "store":
                png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2 + b"pixels"
                assert agent.observations.ingest_image(7, "request", png, {"app": "Canvas"}, consent="background_screenshots")
                with server.attention.lock:
                    server.attention.db.execute("INSERT INTO events (bucket, start, duration, data) VALUES ('window', ?, 1, '{}')", (time.time(),))
                    server.attention.db.execute("INSERT INTO context (ts, kind, text) VALUES (?, 'page', 'seen')", (time.time(),))
                    server.attention.db.execute("INSERT INTO events_raw (ts, kind) VALUES (?, 'test')", (time.time(),))
                    server.attention.db.commit()
                with server.timeline.lock:
                    server.timeline.db.execute("INSERT INTO timeline (ts, kind) VALUES (?, 'key')", (time.time(),))
                    server.timeline.db.commit()
            else:
                snapshot["before"] = stored()
                for path in ("/observation?range=15m", "/attention"):
                    assert request(server, "DELETE", path)[0] == 200
                snapshot["left"] = stored()
        if settle := os.environ.get("TEST_SETTLE"):
            summary.CHECK_EVERY = 0
            # As the shell does once agentd is ready: whether she is shown.
            assert request(server, "PUT", "/avatar/visibility", {"visible": settle == "shown", "reason": "user"})[0] == 200

            now = time.time()
            if plugins.on("screen_awareness"):  # ten minutes that ended while she was hidden, due for their summary once she is shown
                record = dict.fromkeys(("bundle_id", "pid", "window_id", "url_host", "target", "keys", "text", "tree"))
                server.timeline.ingest([{**record, "ts": now // 600 * 600 - 1200 + i, "kind": "window", "app": "Editor",
                                         "window_title": f"draft {i}"} for i in range(3)])
            # The shell's screen intake for each screen plug-in that runs: heartbeats and a window's text.
            before, intake = stored(), []
            if plugins.on("screen_awareness"):
                intake += [request(server, "POST", "/user/coarse", {
                    "ts": now - 3 + i, "idle_s": 0.0, "locked": False, "asleep": False,
                    "window": {"front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7, "title": "notes"},
                               "mouse": None, "secure_input": False}}) for i in range(3)]
            if plugins.on("screen_awareness") or plugins.on("screen_reading"):
                intake.append(request(server, "POST", "/context/text", {"window_id": 7, "app": "Editor", "bundle_id": "x.Editor",
                                                                       "title": "notes", "text": "tea at nine", "source": "ax"}))
            time.sleep(1.2)  # the ticker's beats and the workers' first rounds
            snapshot.update(intake=intake, kept=[before, stored()])
            snapshot["asked"] = asked
        print("snapshot " + json.dumps(snapshot), flush=True)
        observed.set()

    def bind(server):
        server.server_port = server.server_address[1]

    with patch.object(AgentdServer, "server_bind", bind), patch.object(AgentdServer, "server_activate"), \
            patch.object(AgentdServer, "serve_forever", serve), patch.object(AgentdServer, "shutdown"), \
            patch.object(DiscoveryService, "_local_candidates", candidates), \
            patch.object(Performer, "prewarm"), \
            patch.object(SemanticService, "run", run):
        main()
    assert not paths.ui_runtime(state).exists(), "orderly shutdown left the daemon address published"


class PluginStartupTest(unittest.TestCase):
    def run_main(self, *flags, directory=None, settings=None, **env):
        with tempfile.TemporaryDirectory() if directory is None else contextlib.nullcontext(directory) as directory:
            config = Path(directory) / "config.json"
            config.write_text(json.dumps({"mute": True, **(settings or {})}), encoding="utf-8")
            return subprocess.run([sys.executable, "-I", str(Path(__file__).resolve()),
                                   "--port", "48810", "--state-dir", str(Path(directory) / "state"),
                                   "--no-exit-with-parent", "--privacy-config", str(config), *flags],
                                  env={**os.environ, "HOME": directory, "USERPROFILE": directory,
                                       "CLAUDE_CONFIG_DIR": str(Path(directory) / "claude"),
                                       "CODEX_HOME": str(Path(directory) / "codex"), **env},
                                  capture_output=True, text=True,
                                  encoding="utf-8", timeout=25)

    def snapshot(self, *flags, **env):
        result = self.run_main(*flags, **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("Exception in thread", result.stderr)
        return json.loads(next(line[9:] for line in result.stdout.splitlines() if line.startswith("snapshot ")))

    def test_a_plug_in_that_is_off_or_a_character_hidden_does_no_background_work(self):
        with tempfile.TemporaryDirectory() as directory:
            for on, shown in ((True, "hidden"), (True, "shown"), (False, "shown")):
                with self.subTest(on=on, shown=shown):
                    flags = [arg for i in IDS for arg in ("--plugin-on" if on else "--plugin-off", i)]
                    state = self.snapshot(*flags, directory=directory, settings={"share_window_text": True}, TEST_SETTLE=shown)
                    self.assertEqual((state["caps"]["plugins"], state["degraded"]), (dict.fromkeys(IDS, on), []))
                    self.assertEqual({"memory_extract", "observation_summary"} & set(state["asked"]),
                                     {"memory_extract", "observation_summary"} if on and shown == "shown" else set())
                    # Hidden, the screen intake takes nothing; shown, it takes the heartbeats.
                    answers, (before, after) = [answer for _, answer in state["intake"]], state["kept"]
                    if on and shown == "shown":
                        self.assertNotEqual(after, before)
                    else:
                        self.assertEqual((state["asked"], after), ([], before))
                        self.assertEqual([answer["paused"] for answer in answers], [True] * 4 if on else [])

    def test_what_screen_awareness_declares_it_sends_goes_with_each_turn_only_while_it_runs(self):
        # The activity category, today's active time and the most used apps, with every sharing switch off.
        items = ("Scene: ", "Active today: 2 min; most used: Editor 2 min", "At the computer for ")
        state = self.snapshot("--plugin-on", "screen_awareness", TEST_CONTEXT="1")
        on = state["context"]
        off = self.snapshot("--plugin-off", "screen_awareness", TEST_CONTEXT="1")["context"]
        for item in items:
            self.assertIn(item, on)
            self.assertNotIn(item, off)
        self.assertNotIn("Editor", off)
        self.assertEqual([item in state["context_break_muted"] for item in items], [True, True, False])

    def test_reports_of_the_version_before_survive_a_start_without_the_daily_brief(self):
        with tempfile.TemporaryDirectory() as directory:
            state, now = Path(directory) / "state", time.time()
            state.mkdir()
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                for statement in V2_MOVED:
                    db.execute(statement)
                db.execute("PRAGMA user_version = 2")
                frame = ("obs-1", "aster", now, "native_ax", "k", "r", 0, '["window_text"]', '{"app": "Mail"}', "h", None)
                db.execute(f"INSERT INTO observation_frames VALUES ({', '.join('?' * len(frame))})", frame)
                db.execute("INSERT INTO observation_work_events VALUES ('work-1', 'aster', ?, 't', '{}', ?, 'a')",
                           (now, json.dumps([{"id": "obs-1", "requires": ["window_text"]}])))
                db.execute("INSERT INTO observation_briefs VALUES ('b', 'aster', 'daily', '2026-11-04', 'UTC', 0, 0, ?, 'completed', 1, ?, ?, 0)",
                           (now, json.dumps({"observed_details": [{"detail": "wrote the report"}]}),
                            json.dumps([{"kind": "work_event", "id": "work-1"}])))
                db.commit()
            for brief in ("--plugin-off", "--plugin-on"):
                self.snapshot("--plugin-on", "screen_awareness", "--plugin-off", "light_ai", brief, "daily_brief",
                              directory=directory, settings={"share_window_text": True})
            with contextlib.closing(sqlite3.connect(state / "agentd.sqlite")) as db:
                self.assertEqual(db.execute("SELECT date, headline FROM day_summaries").fetchall(), [("2026-11-04", "wrote the report")])
                self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name = 'observation_briefs'").fetchone())

    def test_reset_clears_data_from_disabled_plugins(self):
        state = self.snapshot("--plugin-off", "light_ai", TEST_PLUGIN_RESET="1")
        self.assertEqual(state["remaining"], [0, 0])

    def test_a_start_with_chat_off_begins_no_topic_and_drops_an_earlier_version_s_trace_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            (state / "trace-archive").mkdir(parents=True)
            (state / "trace-archive" / "2026-10-01.jsonl.gz").write_bytes(b"archived trace text")
            for chat, topics in (("--plugin-off", 0), ("--plugin-on", 1)):
                self.snapshot(chat, "light_ai", "--plugin-off", "harness_bridge", directory=directory,
                              AGENTD_DEV_CATALOG=str(AGENTD / "tests/fixtures/characters/current.json"))
                with contextlib.closing(sqlite3.connect(state / "agentd.sqlite")) as db:
                    self.assertEqual(db.execute("SELECT COUNT(*) FROM conversations").fetchone()[0], topics)
            self.assertFalse((state / "trace-archive").exists())

    def test_live_alone_initializes_window_privacy_without_observers(self):
        state = self.snapshot("--plugin-on", "screen_live", "--plugin-off", "screen_awareness",
                              "--plugin-off", "screen_reading", TEST_USER_COARSE="1")
        self.assertTrue(state["privacy_rules"])
        self.assertFalse(state["ambient_capture"])
        self.assertFalse(state["attention_db"])

    def test_a_restart_keeps_what_the_screenshot_switches_still_allow_and_takes_what_they_no_longer_do(self):
        background, attached, text = "background_screenshots", "screenshots", "window_text"
        awareness, reading = ("--plugin-on", "screen_awareness"), ("--plugin-off", "screen_awareness", "--plugin-on", "screen_reading")
        both = {"share_window_text": True, "share_screenshots": True, "share_background_screenshots": True}
        for name, flags, settings, frames, episodes, *kept in (
                ("unchanged", awareness, both, 1, [background, attached, text]),
                ("background off", awareness, {**both, "share_background_screenshots": False}, 0, [attached, text]),
                ("all off", awareness, {}, 0, []),
                ("screen reading alone", reading, both, 1, [attached, text]),
                ("screen reading alone, background turned off live", reading, both, 0, [attached, text],
                 json.dumps({**both, "share_background_screenshots": False}))):
            with self.subTest(name), tempfile.TemporaryDirectory() as directory:
                catalog = str(AGENTD / "tests/fixtures/characters/current.json")
                run = lambda kept, flags, settings: self.snapshot(  # noqa: E731
                    *flags, directory=directory, settings=settings, TEST_KEPT=kept, AGENTD_DEV_CATALOG=catalog)
                self.assertEqual(run("store", awareness, both)["frames"], 1)
                state = run(*kept or ["read"], flags, settings)
                self.assertEqual((state["frames"], state["episodes"]), (frames, episodes))
                self.assertEqual(state["on_disk"], [frames, episodes, settings == both and not kept],
                                 "deleted, but left in the file or its -wal")

    def test_with_awareness_off_the_deletes_take_what_it_stored(self):
        both = {"share_window_text": True, "share_screenshots": True, "share_background_screenshots": True}
        stored = {"observation_frames": 1, "observation_content": 1, "events": 1, "context": 1, "events_raw": 1, "timeline": 1}
        with tempfile.TemporaryDirectory() as directory:
            run = lambda clear, *flags: self.snapshot(  # noqa: E731
                *flags, directory=directory, settings=both, TEST_CLEAR=clear,
                AGENTD_DEV_CATALOG=str(AGENTD / "tests/fixtures/characters/current.json"))
            run("store", "--plugin-on", "screen_awareness")
            state = run("off")
        self.assertEqual((state["before"], state["left"]), (stored, dict.fromkeys(stored, 0)))

    def claude_settings(self, text):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "settings.json"
        path.write_text(text, encoding="utf-8")
        return path

    def test_coding_sessions_off_removes_only_our_approval_hook(self):
        user = {"hooks": [{"type": "command", "command": "my-unrelated-hook"}]}
        ours = {"hooks": [{"type": "command", "timeout": 65, "command": "python3 /opt/Endfield/codex_hook_forward.py "
                           "--endpoint /hook/claude --timeout 62 --url http://127.0.0.1:48810"}]}
        original = {"model": "keep-me", "hooks": {"Stop": [user], "PermissionRequest": [user, ours]}}
        for flag, expected in (("--plugin-on", original),
                               ("--plugin-off", {"model": "keep-me", "hooks": {"Stop": [user], "PermissionRequest": [user]}})):
            with self.subTest(flag=flag):
                path = self.claude_settings(json.dumps(original))
                state = self.snapshot(flag, "coding_sessions", "--plugin-off", "light_ai",
                                      CLAUDE_CONFIG_DIR=str(path.parent))
                self.assertEqual(json.loads(path.read_text(encoding="utf-8")), expected)
                self.assertEqual(state["degraded"], [])

    def test_coding_sessions_off_leaves_invalid_settings_alone(self):
        path = self.claude_settings("{bad json")
        state = self.snapshot("--plugin-off", "coding_sessions", "--plugin-off", "light_ai",
                              CLAUDE_CONFIG_DIR=str(path.parent))
        self.assertEqual(path.read_text(encoding="utf-8"), "{bad json")
        self.assertEqual(state["degraded"], [])

    def test_external_access_off_removes_only_this_installations_mcp_server(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        bin_dir = Path(directory.name) / "support" / "bin"
        launcher = bin_dir / ("agentic-complex.cmd" if sys.platform == "win32" else "agentic-complex")
        server = '["/c", ' + json.dumps(str(launcher)) + ', "mcp"]' if sys.platform == "win32" else '["mcp"]'
        command = '"cmd"' if sys.platform == "win32" else json.dumps(str(launcher))
        original = (f'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "o"\n\n'
                    f'[mcp_servers.agentic-complex]\ncommand = {command}\nargs = {server}\n')
        removed = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "o"\n'
        # The switch alone decides: on without a prerequisite that runs keeps the entry.
        for name, flags, expected in (
                ("on, prerequisite off", ("--plugin-on", "external_access", "--plugin-off", "harness_bridge",
                                          "--plugin-off", "light_ai", "--bin-dir", str(bin_dir)), original),
                ("off", ("--plugin-off", "external_access", "--bin-dir", str(bin_dir)), removed),
                ("off without --bin-dir", ("--plugin-off", "external_access"), original)):
            with self.subTest(name):
                path = Path(directory.name) / "config.toml"
                path.write_text(original, encoding="utf-8")
                state = self.snapshot(*flags, CODEX_HOME=directory.name)
                self.assertEqual(path.read_text(encoding="utf-8"), expected)
                self.assertEqual(state["degraded"], [])


if __name__ == "__main__":
    probe()
