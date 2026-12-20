"""agentd tails the Claude Code and Codex session logs only while coding-session sharing is on and not paused."""
from collections import Counter
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.agentd_server import AgentdServer  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from sessions import tail  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
