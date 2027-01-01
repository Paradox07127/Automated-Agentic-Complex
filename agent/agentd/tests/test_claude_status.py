import itertools
import json
from pathlib import Path
import subprocess
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import until
from character_agent.engine import Engine
from character_agent.harness.discovery import DiscoveryService
from character_agent.services.settings import RuntimeSettings
from daemon.start_sessions import follow_clients
from infra import plugins
from sessions.events import normalize_claude, normalize_codex
from sessions.logs import SessionLogs
from sessions.registry import Registry


class ClaudeStatusTest(unittest.TestCase):
    def setUp(self):
        self.registry = Registry(clock=lambda: 10)
        self.poked = threading.Event()
        self.program = Mock(return_value="chosen-claude")
        self.native_ids = Mock(return_value={"mine": None})
        self.run = self.enterContext(patch("infra.platform.run_tree"))
        self.enterContext(patch.object(SessionLogs, "poll_once"))
        self.kept = {}
        self.enterContext(patch("sessions.claude_status.coding_sessions", side_effect=lambda server: self.kept))
        server = SimpleNamespace(registry=self.registry, closing=False, sync_session_logs=lambda: None,
                                 character_agent=SimpleNamespace(engine=SimpleNamespace(program=self.program)),
                                 sessions=SimpleNamespace(native_ids=self.native_ids),
                                 presence_feed=SimpleNamespace(poke=self.poked.set))
        with patch("daemon.start_sessions.plugins.on", return_value=True):
            follow_clients(server, False)
        self.logs = server.session_logs
        self.addCleanup(self.logs.join, 2)
        self.addCleanup(self.logs.stop)

    def prompt(self, ident, **extra):
        self.registry.ingest(normalize_claude({"hook_event_name": "UserPromptSubmit", "session_id": ident, **extra}, now=1))

    def test_only_the_users_known_sessions_show_prompts_and_gain_jump_targets(self):
        self.prompt("mine")
        self.prompt("a")
        self.prompt("b", agentd_origin={"kind": "terminal", "pid": 42})
        self.prompt("c", agentd_origin={"kind": "unknown"})
        self.prompt("d", agentd_origin={"kind": "terminal", "bundle_id": "org.terminal"})
        self.prompt("e")
        self.run.return_value = subprocess.CompletedProcess([], 0, json.dumps([
            {"sessionId": "a", "status": "waiting", "waitingFor": "permission prompt", "kind": "interactive", "pid": 11},
            {"sessionId": "b", "status": "waiting", "waitingFor": "dialog open", "kind": "desktop", "pid": 12},
            {"sessionId": "c", "status": "waiting", "waitingFor": "sandbox request", "program": "claude-desktop", "pid": 13},
            {"sessionId": "d", "status": "waiting", "kind": "terminal", "pid": 14},
            {"sessionId": "mine", "status": "waiting"}, {"sessionId": "e", "state": "blocked", "kind": "background"},
            {"sessionId": "other", "status": "busy"}, {"status": "idle"}]))
        self.logs.start(lambda key: None, lambda: None)
        self.assertTrue(self.poked.wait(2))
        self.program.assert_called_once_with("claude")
        self.assertEqual(self.run.call_args.args[0], ["chosen-claude", "agents", "--json"])
        rows = {s["session_id"]: s for s in self.registry.snapshot()["sessions"]}
        self.assertEqual({key: s["effective_state"] for key, s in rows.items()},
                         {"mine": "thinking", "a": "awaiting_approval", "b": "awaiting_input",
                          "c": "awaiting_approval", "d": "awaiting_input", "e": "thinking"})
        self.assertEqual([(r["origin"]["kind"], r["origin"]["pid"]) for r in rows.values() if r["origin"]],
                         [("unknown", 11), ("terminal", 12), ("desktop", 13), ("terminal", 14)])
        self.assertEqual(rows["d"]["origin"]["bundle_id"], "org.terminal")
        self.poked.clear()
        self.logs.stop()
        self.assertTrue(self.poked.is_set())
        self.assertEqual(self.registry.sessions["claude", "a"].effective_state, "thinking")

    def test_no_program_is_looked_up_for_codex_or_her_own_claude_session(self):
        self.enterContext(patch("sessions.claude_status.POLL_S", 0.02))
        self.prompt("mine")
        self.registry.ingest(normalize_codex({"hook_event_name": "UserPromptSubmit", "session_id": "c"}, now=1))
        self.run.return_value = subprocess.CompletedProcess([], 0, '[{"sessionId":"a","status":"waiting"}]')
        self.logs.start(lambda key: None, lambda: None)
        self.assertFalse(self.poked.wait(0.1))
        self.program.assert_not_called()
        self.prompt("a")
        self.assertTrue(self.poked.wait(1))

    def test_a_session_open_since_before_agentd_started_comes_back_and_is_asked_after_until_it_closes(self):
        self.enterContext(patch("sessions.claude_status.POLL_S", 0.02))
        row = {"cwd": "/work", "at": 5, "live": None}
        self.kept = {f"{agent}:{ident}": {**row, "agent": agent, "session": ident}
                     for agent, ident in (("claude", "open"), ("claude", "works"), ("claude", "closed"), ("claude", "dropped"), ("codex", "x"))}
        self.registry.forget_session("claude", "dropped")
        reply = lambda *rows: subprocess.CompletedProcess([], 0, json.dumps(rows))  # noqa: E731
        idle = {"sessionId": "open", "status": "idle", "kind": "interactive", "pid": 11}
        self.run.return_value = reply(idle, {"sessionId": "works", "status": "busy", "pid": 12}, {"sessionId": "dropped", "status": "idle"},
                                      {"sessionId": "other", "status": "idle"})
        changes = []
        self.registry.on_session = lambda event: changes.append((event["session_id"], event["state"]))
        self.assertFalse(self.logs.knows_open)
        self.logs.start(lambda key: None, lambda: None)
        self.assertTrue(self.poked.wait(2))
        self.assertTrue(self.logs.knows_open)
        rows = {s["session_id"]: s for s in self.registry.snapshot()["sessions"]}
        self.assertEqual({key: (s["effective_state"], s["cwd"], s["observed_at"], s["origin"]["pid"]) for key, s in rows.items()},
                         {"open": ("idle", "/work", 5, 11), "works": ("thinking", "/work", 5, 12)})
        self.assertEqual(sorted(changes), [("open", "idle"), ("works", "thinking")])
        self.registry.clock = lambda: 5 + 1800
        self.run.return_value = reply(idle)
        until(self, lambda: list(self.registry.snapshot()["sessions"]) and len(self.registry.sessions) == 1, 1)
        self.assertEqual(list(self.registry.sessions), [("claude", "open")])
        self.run.return_value = reply()
        until(self, lambda: not self.registry.snapshot()["sessions"], 1)

    def test_with_chat_off_the_program_is_found_without_asking_any_cli_about_its_sign_in(self):
        self.enterContext(patch("sessions.claude_status.POLL_S", 0.02))
        self.enterContext(patch.dict(plugins.resolved, {"light_ai": False, "coding_sessions": True}))
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        cli = root / "claude"
        cli.touch()
        cli.chmod(0o755)
        self.enterContext(patch.object(DiscoveryService, "_local_candidates", return_value=[
            ("codex", "local_cli", cli), ("claude", "local_cli", root / "missing"), ("claude", "local_cli", cli)]))
        probe = self.enterContext(patch("character_agent.harness.discovery._probe"))
        engine = Engine(self.logs.server, root, RuntimeSettings(root, lambda *_: False), None, threading.RLock(), harness_sites=None,
                        session_factory=None, permission=None, busy=None, configure=None)
        self.program.side_effect = engine.program
        self.prompt("a")
        self.run.return_value = subprocess.CompletedProcess([], 0, '[{"sessionId":"a","status":"waiting"}]')
        self.logs.start(lambda key: None, lambda: None)
        self.assertTrue(self.poked.wait(2))
        until(self, lambda: self.run.call_count > 2, 1)
        self.assertEqual(self.run.call_args.args[0], [str(cli), "agents", "--json"])
        self.assertEqual(self.registry.sessions["claude", "a"].effective_state, "awaiting_input")
        probe.assert_not_called()

    def test_stopping_during_program_discovery_prevents_the_query(self):
        self.prompt("a")
        self.run.return_value = subprocess.CompletedProcess([], 0, "[]")

        def discovered(target):
            self.logs.stop()
            return "claude"

        self.program.side_effect = discovered
        self.logs.start(lambda key: None, lambda: None)
        self.logs.join(2)
        self.assertEqual(self.run.call_count, 0)

    def test_a_reply_after_stop_cannot_restore_a_wait(self):
        self.prompt("a")
        asked, release = threading.Event(), threading.Event()

        def answer(*args, **kwargs):
            asked.set()
            release.wait(2)
            return subprocess.CompletedProcess([], 0, '[{"sessionId":"a","status":"waiting"}]')

        self.run.side_effect = answer
        self.logs.start(lambda key: None, lambda: None)
        self.assertTrue(asked.wait(2))
        self.logs.stop()
        release.set()
        self.logs.join(2)
        self.assertFalse(self.poked.is_set())
        self.assertEqual(self.registry.sessions["claude", "a"].effective_state, "thinking")

    def test_it_knows_what_is_open_only_once_it_asked_and_until_the_logs_stop(self):
        self.enterContext(patch("sessions.claude_status.POLL_S", 0.02))
        self.run.return_value = subprocess.CompletedProcess([], 0, "[]")
        self.logs.start(lambda key: None, lambda: None)
        until(self, lambda: self.native_ids.call_count > 2, 1)
        self.assertFalse(self.logs.knows_open)
        self.prompt("a")
        until(self, lambda: self.logs.knows_open, 1)
        observe = self.registry.observe_claude

        def stopped(asked, answers):  # the last round of the thread is before this
            self.logs.knows_open = True
            return observe(asked, answers)

        with patch.object(self.registry, "observe_claude", stopped):
            self.logs.stop()
        self.assertFalse(self.logs.knows_open)

    def test_a_failed_query_is_tried_again_later_and_told_once(self):
        self.enterContext(patch("sessions.claude_status.POLL_S", 0.02))
        self.enterContext(patch("sessions.claude_status.RETRY_S", 9))
        self.prompt("a")
        with self.assertLogs("sessions.claude_status", level="INFO") as logged:
            for n, (program, rc, text) in enumerate(((None, 0, "[]"), ("claude", 1, "[]"),
                                                      ("claude", 0, "unknown option"), ("claude", 0, "{}"), ("claude", 0, "[null]")), 1):
                self.program.return_value = program
                self.run.return_value = subprocess.CompletedProcess([], rc, text)
                self.logs.start(lambda key: None, lambda: None)
                until(self, lambda: len(logged.output) == n, 1)
                self.assertFalse(self.logs.knows_open)
                self.assertFalse(self.poked.wait(0.05))
                self.logs.stop()
                self.logs.join(2)
        self.assertEqual(self.run.call_count, 4)
        waits, slow = subprocess.CompletedProcess([], 0, '[{"sessionId":"a","status":"waiting"}]'), subprocess.TimeoutExpired("claude", 10)
        self.run.side_effect = itertools.chain([waits, slow, slow, slow], itertools.repeat(waits))
        changes = []
        self.registry.on_session = lambda event: changes.append(event["state"])
        with patch("sessions.claude_status.RETRY_S", 0.02), self.assertLogs("sessions.claude_status", level="INFO") as logged:
            self.logs.start(lambda key: None, lambda: None)
            until(self, lambda: len(changes) == 3, 1)
        self.assertEqual(changes, ["awaiting_input", "thinking", "awaiting_input"])
        self.assertTrue(self.logs.knows_open)
        self.assertEqual(len(logged.output), 1)
