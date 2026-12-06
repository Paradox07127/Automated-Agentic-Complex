"""agentd tails the Claude Code and Codex session logs only while coding-session sharing is on and not paused."""
from collections import Counter
from datetime import datetime, timezone
import builtins
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.observation import HOOK_CHARS, clip  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import plugins  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from sessions import tail  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.codex_log import CodexLog  # noqa: E402
from sessions.logs import SessionLogs  # noqa: E402
from support import deny_blacklist, enable_plugins, request, serve_in_thread, wait_for  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


def stamp():
    return datetime.now(timezone.utc).isoformat()


def claude(kind, session, **extra):
    return {"type": kind, "sessionId": session, "cwd": "/work/demo", "isSidechain": False, "timestamp": stamp(),
            **extra}


def codex(kind, payload):
    return {"type": kind, "timestamp": stamp(), "payload": payload}


def meta(thread, originator):
    return codex("session_meta", {"id": thread, "cwd": "/work/codex", "source": "cli", "originator": originator,
                                  "base_instructions": {"text": "BASE-INSTRUCTIONS-CANARY"}})


def lines(*records):
    return b"".join(json.dumps(r).encode() + b"\n" for r in records)


class SessionTailWiringTest(unittest.TestCase):
    request = request

    def setUp(self):
        enable_plugins(self, "coding_sessions")
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(os.path.realpath(temporary.name))
        self.claude_dir = self.base / "claude" / "projects" / "-work-demo"
        self.codex_dir = self.base / "codex" / "sessions" / "2026" / "12" / "03"
        self.claude_dir.mkdir(parents=True)
        self.codex_dir.mkdir(parents=True)
        environ = mock.patch.dict(os.environ, CLAUDE_CONFIG_DIR=str(self.base / "claude"),
                                  CODEX_HOME=str(self.base / "codex"))
        environ.start()
        self.addCleanup(environ.stop)
        self.attention = AttentionStore(self.base / "attention.sqlite",
                                        Blacklist(deny_blacklist(self.base / "blacklist.json")))
        broker = ApprovalBroker(hook_timeout=5.0, margin=0.5)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, broker=broker, attention=self.attention,
                                   tick_interval=1000)
        self.worker = serve_in_thread(self.server)
        self.addCleanup(self.close)
        self.server.share_agent_sessions = True
        self.now = 0.0
        self.stats = Counter()
        self.server.session_logs = self.logs = SessionLogs(
            lambda event, body: self.server.observe_agent_event(event, body, logged=True),
            clock=lambda: self.now, stat=self.stat, spawn=lambda target: None)
        self.addCleanup(self.logs.stop)

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(2)
        self.attention.close()

    def stat(self, path):
        self.stats[str(path)] += 1
        return os.stat(path)

    def tick(self, seconds=tail.TICK_S):
        self.now += seconds
        self.logs.poll_once()

    def discover(self):
        self.tick(tail.DISCOVER_S)

    def append(self, path, data):
        with open(path, "ab") as stream:
            stream.write(data)

    def hook(self, source, name, session, **extra):
        return self.request("POST", f"/hook/{source}", {"hook_event_name": name, "session_id": session,
                                                         "cwd": "/w", **extra}, token=HOOK)

    def state(self, source, session):
        found = self.server.registry.sessions.get((source, session))
        return found and found.state

    def touched(self):
        """Counts every stat, lstat, scandir and open of a path under the temporary roots."""
        seen = Counter()
        under = lambda path: isinstance(path, (str, bytes, os.PathLike)) \
            and os.fsdecode(path).startswith(str(self.base / "c"))  # noqa: E731

        def counting(name, real):
            def call(path, *args, **kwargs):
                if under(path):
                    seen[name] += 1
                return real(path, *args, **kwargs)
            return call
        patches = [mock.patch.object(os, name, counting(name, getattr(os, name)))
                   for name in ("stat", "lstat", "scandir", "open")]
        patches += [mock.patch.object(io, "open", counting("io.open", io.open)),
                    mock.patch.object(builtins, "open", counting("open", builtins.open))]
        return seen, patches

    def test_off_switches_touch_nothing_under_either_root(self):
        self.append(self.claude_dir / "s.jsonl", lines(claude("user", "s", message={"content": "hi"})))
        cases = {"consent": lambda: setattr(self.server, "share_agent_sessions", False),
                 "plugin": lambda: plugins.resolved.update(coding_sessions=False),
                 "paused": lambda: self.server.set_paused_until(self.server.clock() + 60)}
        for name, switch_off in cases.items():
            with self.subTest(name), mock.patch.dict(plugins.resolved):
                switch_off()
                seen, patches = self.touched()
                for patch in patches:
                    patch.start()
                try:
                    self.server.sync_privacy()
                    self.server.sync_session_logs()
                    self.discover()
                    self.discover()
                finally:
                    for patch in patches:
                        patch.stop()
                self.assertFalse(self.logs.running)
                self.assertEqual((sum(self.stats.values()), sum(seen.values())), (0, 0))
            self.server.share_agent_sessions = True
            self.server.set_paused_until(None)
        self.server.sync_session_logs()
        self.discover()
        self.assertTrue(self.logs.running)
        self.assertGreater(sum(self.stats.values()), 0)

    def test_a_revoke_stops_the_tailer_within_one_tick_and_drops_offsets(self):
        path = self.claude_dir / "s.jsonl"
        self.append(path, b"")
        self.server.session_logs = self.logs = SessionLogs(
            lambda event, body: self.server.observe_agent_event(event, body, logged=True), clock=lambda: self.now)
        self.addCleanup(self.logs.stop)
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.append(path, lines(claude("user", "s", message={"content": "first"})))
        self.discover()
        self.assertTrue(wait_for(lambda: self.state("claude", "s") == "thinking"))
        self.server.registry.set_title(("claude", "s"), "first")  # as _log_title keeps it with typed_text
        self.assertEqual(list(self.server.registry.titles().values()), ["first"])
        at_clear = []
        clear = self.attention.clear_agent_sessions
        with mock.patch.object(self.attention, "clear_agent_sessions",
                               lambda *a, **k: at_clear.append(self.logs.running) or clear(*a, **k)):
            self.server.share_agent_sessions = False
            self.server.sync_privacy()
        self.assertEqual(at_clear, [False])
        self.assertEqual(self.server.registry.titles(), {})  # a log-given title can be the first prompt
        self.assertFalse(self.logs.running)
        self.assertTrue(wait_for(lambda: not self.logs._threaded, timeout=tail.TICK_S + 1.0))
        self.append(path, lines(claude("assistant", "s", requestId="r", message={
            "id": "m", "stop_reason": "end_turn", "content": [{"type": "text", "text": "while off"}]})))
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.assertTrue(self.logs.running)
        self.logs.poll_once()
        self.discover()
        self.assertEqual(self.state("claude", "s"), "thinking")  # the stop written while off is never read

    def test_an_event_read_as_sharing_is_turned_off_does_not_go_in(self):
        def revoked_first(event, body):
            self.server.share_agent_sessions = False
            self.server.sync_privacy()
            self.server.observe_agent_event(event, body, logged=True)
        self.server.session_logs = self.logs = SessionLogs(revoked_first, clock=lambda: self.now,
                                                           spawn=lambda target: None)
        self.addCleanup(self.logs.stop)
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.append(self.claude_dir / "s.jsonl", lines(claude("user", "s", message={"content": "late"})))
        self.discover()
        self.tick()
        self.assertFalse(self.logs.running)
        self.assertIsNone(self.state("claude", "s"))

    def test_nothing_a_log_gains_goes_in_during_a_reset_and_shutdown_stops_the_tailer(self):
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.server.resetting = True
        self.append(self.claude_dir / "s.jsonl", lines(claude("user", "s", message={"content": "during reset"})))
        self.discover()
        self.tick()
        self.assertIsNone(self.state("claude", "s"))
        self.server.resetting = False
        with mock.patch.object(self.server, "observe_agent_event", wraps=self.server.observe_agent_event) as observe:
            self.server.shutdown_cleanly(timeout=1.0)
            self.assertFalse(self.logs.running)
            self.append(self.claude_dir / "s.jsonl", lines(claude("user", "s", message={"content": "on shutdown"})))
            self.tick()
            observe.assert_not_called()
        self.assertIsNone(self.state("claude", "s"))

    def test_own_sessions_are_skipped(self):
        self.server.sessions = SimpleNamespace(native_ids=lambda: {"own-claude": object()}, sessions={})
        mid_own, mid_ext = self.codex_dir / "rollout-own.jsonl", self.codex_dir / "rollout-ext.jsonl"
        self.append(mid_own, lines(meta("thr-own", "endfield_personal_agent")))
        self.append(mid_ext, lines(meta("thr-ext", "codex_cli_rs")))
        self.server.sync_session_logs()
        self.logs.poll_once()
        for name in ("own-claude", "ext-claude"):
            self.append(self.claude_dir / f"{name}.jsonl", lines(claude("user", name, message={"content": "go"})))
        turn = lines(codex("event_msg", {"type": "task_started", "turn_id": "u1"}),
                     codex("response_item", {"type": "message", "role": "user",
                                             "content": [{"type": "input_text", "text": "list"}]}))
        self.append(mid_own, turn)
        self.append(mid_ext, turn)
        self.discover()
        self.tick()
        self.assertIsNone(self.state("claude", "own-claude"))
        self.assertEqual(self.state("claude", "ext-claude"), "thinking")
        self.assertIsNone(self.state("codex", "thr-own"))
        self.assertEqual(self.state("codex", "thr-ext"), "thinking")
        self.assertEqual(self.server.registry.sessions[("codex", "thr-ext")].cwd, "/work/codex")

    def test_a_claude_log_tool_end_retires_the_pending_card(self):
        self.server.sync_session_logs()
        self.logs.poll_once()
        tool_input = {"command": "rm -rf build", "description": "Clean"}
        answer = {}
        waiting = threading.Thread(target=lambda: answer.update(reply=self.hook(
            "claude", "PermissionRequest", "card", tool_name="Bash", tool_input=tool_input)))
        waiting.start()
        self.assertTrue(wait_for(lambda: self.request("GET", "/approvals")[1]["approvals"]))
        # A log line comes after the hook it follows. Windows' clock ticks every 15.6 ms, and a stamp floored to the
        # microsecond in the hook's tick would read as older than the hook.
        asked = lambda: self.server.registry.sessions.get(("claude", "card"))  # noqa: E731
        self.assertTrue(wait_for(lambda: asked() and datetime.now(timezone.utc).timestamp() > asked().last_event))
        path = self.claude_dir / "card.jsonl"
        self.append(path, lines(
            claude("assistant", "card", requestId="r", message={"id": "m", "stop_reason": "tool_use", "content": [
                {"type": "tool_use", "id": "toolu_1", "name": "Bash",
                 "input": {"description": "Clean", "command": "rm -rf build"}}]}),
            claude("user", "card", message={"content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "removed"}]})))
        self.discover()
        self.tick()
        waiting.join(3)
        self.assertEqual(answer.get("reply"), (200, {}))
        self.assertEqual(self.request("GET", "/approvals")[1]["approvals"], [])

    def test_a_tool_answered_in_the_terminal_retires_its_card_while_sessions_are_not_shared(self):
        self.server.share_agent_sessions = False
        self.server.sync_privacy()
        tool_input = {"command": "rm -rf build", "description": "Clean"}
        answer = {}
        waiting = threading.Thread(target=lambda: answer.update(reply=self.hook(
            "claude", "PermissionRequest", "card", tool_name="Bash", tool_input=tool_input)))
        waiting.start()
        self.assertTrue(wait_for(lambda: self.request("GET", "/approvals")[1]["approvals"]))
        asked = lambda: self.server.registry.sessions.get(("claude", "card"))  # noqa: E731
        self.assertTrue(wait_for(lambda: asked() and datetime.now(timezone.utc).timestamp() > asked().last_event))
        self.assertEqual(self.hook("claude", "PostToolUse", "card", tool_name="Bash", tool_input=tool_input,
                                   tool_response={"stdout": "removed"}), (200, {}))
        waiting.join(3)
        self.assertEqual(answer.get("reply"), (200, {}))
        self.assertEqual(self.request("GET", "/approvals")[1]["approvals"], [])
        self.assertEqual(self.attention.db.execute("SELECT count(*) FROM events_raw").fetchone(), (0,))

    def test_a_log_stop_sets_the_session_done(self):
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.append(self.claude_dir / "done.jsonl", lines(
            claude("user", "done", message={"content": "fix it"}),
            claude("assistant", "done", requestId="r", message={
                "id": "m", "stop_reason": "end_turn", "content": [{"type": "text", "text": "fixed"}]})))
        self.discover()
        self.tick()
        self.assertEqual(self.state("claude", "done"), "done")

    def test_a_subagent_stop_read_after_a_later_parent_event_in_one_poll_still_ends_the_subagent(self):
        self.server.sync_session_logs()
        self.logs.poll_once()
        parent, child = self.claude_dir / "s.jsonl", self.claude_dir / "s" / "subagents" / "agent-a1.jsonl"
        child.parent.mkdir(parents=True)
        at = lambda ago: datetime.fromtimestamp(time.time() - ago, timezone.utc).isoformat()  # noqa: E731

        def tool(n, ago):
            return claude("assistant", "s", timestamp=at(ago), requestId=f"r{n}", message={
                "id": f"m{n}", "stop_reason": "tool_use",
                "content": [{"type": "tool_use", "id": f"t{n}", "name": "Bash", "input": {}}]})
        self.append(parent, lines(claude("user", "s", timestamp=at(30), message={"content": "go"})))
        self.append(child, lines(tool(1, 20)))
        self.discover()
        self.tick()
        self.assertIn("a1", self.server.registry.sessions[("claude", "s")].subagents)
        # The parent's file is read first; its event is the later one.
        self.append(child, lines(claude("assistant", "s", timestamp=at(10), requestId="r2", message={
            "id": "m2", "stop_reason": "end_turn", "content": [{"type": "text", "text": "done"}]})))
        self.append(parent, lines(tool(3, 5)))
        self.tick()
        self.assertNotIn("a1", self.server.registry.sessions[("claude", "s")].subagents)

    def test_only_an_own_sessions_hooks_besides_permission_requests_are_recorded(self):
        self.server.sessions = SimpleNamespace(native_ids=lambda: {"own": object()}, sessions={})
        # a late call of an old observe hook: answered, not recorded
        self.assertEqual(self.hook("claude", "PreToolUse", "user", tool_name="Bash", tool_input={"command": "ls"}),
                         (200, {}))
        self.assertEqual(self.hook("claude", "Notification", "user", notification_type="idle_prompt"), (200, {}))
        self.assertIsNone(self.state("claude", "user"))
        self.assertEqual(self.hook("claude", "PreToolUse", "own", tool_name="Bash", tool_input={"command": "ls"}),
                         (200, {}))
        self.assertEqual(self.state("claude", "own"), "running_tool")  # an own session reports through its hooks
        self.hook("claude", "Notification", "own", notification_type="idle_prompt")
        self.assertEqual(self.state("claude", "own"), "awaiting_input")
        waiting = threading.Thread(target=self.hook, args=("claude", "PermissionRequest", "user"),
                                   kwargs={"tool_name": "Bash", "tool_input": {"command": "ls"}})
        waiting.start()
        self.assertTrue(wait_for(lambda: self.request("GET", "/approvals")[1]["approvals"]))
        card, = self.server.broker.pending()
        self.server.broker.decide(card["request_id"], card["generation"], "deny")
        waiting.join(3)

    def test_a_clipped_text_is_not_clipped_again(self):
        long = "x" * (HOOK_CHARS * 3)
        self.assertEqual(clip(clip(long)), clip(long))
        self.assertIn(f"[truncated {len(long) - HOOK_CHARS} chars]", clip(clip(long)))

    def test_codex_tool_output_is_clipped_like_the_hook_path(self):
        log = CodexLog()
        long = "y" * (HOOK_CHARS * 2)
        log.feed(meta("thr", "codex_cli_rs"))
        log.feed(codex("response_item", {"type": "function_call", "call_id": "c", "name": "shell",
                                         "arguments": "{}"}))
        (_, post), = log.feed(codex("response_item", {"type": "function_call_output", "call_id": "c",
                                                      "output": long}))
        self.assertEqual(post["tool_response"], clip(long))


if __name__ == "__main__":
    unittest.main()
