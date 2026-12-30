"""agentd reads the Claude Code and Codex logs only under their two roots and only while coding-session sharing is on;
it keeps only hook-shaped fields from them and never opens a hook body's transcript_path."""
import builtins
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest import mock

from support import enable_plugins, give_stores, link_dir, linked_file, request, serve_in_thread
from brain.egress import EgressPolicy
from daemon.agentd_server import AgentdServer
from infra import plugins
from observation.attention import AttentionStore, CLOCK_TICK
from observation.blacklist import Blacklist
from sessions import tail
from sessions.approvals import ApprovalBroker
from sessions.coding_log import CodingLog, KEEP_S, OUTPUT_EDGE
from sessions.logs import SessionLogs

HOOK, UI = "hook-token", "ui-token"
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "session_logs"
CANARY = "LOG-ONLY-CANARY"  # in the fixtures' thinking, toolUseResult, attachment, base_instructions and reasoning
WRITE = builtins.open  # the test's own writes, unseen by watch()


def lines(*records):
    return b"".join(json.dumps(r).encode() + b"\n" for r in records)


def claude_prompt(session, text):
    return lines({"type": "user", "sessionId": session, "cwd": "/work/demo", "isSidechain": False,
                  "message": {"role": "user", "content": text}})


def codex_meta(thread):
    return lines({"type": "session_meta", "payload": {"id": thread, "cwd": "/work/codex", "source": "cli",
                                                      "originator": "codex_cli_rs"}})


def codex_prompt(turn, text):
    return lines({"type": "event_msg", "payload": {"type": "task_started", "turn_id": turn}},
                 {"type": "response_item", "payload": {"type": "message", "role": "user",
                                                       "content": [{"type": "input_text", "text": text}]}})


class SessionPollingTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "coding_sessions")
        with mock.patch("daemon.agentd_server.LocalServer.__init__", return_value=None):
            self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=1000)
        give_stores(self, self.server)
        self.addCleanup(self.server.shutdown_cleanly)
        self.server.share_agent_sessions = True
        self.server.session_logs = self.logs = SessionLogs(lambda *_: None, spawn=lambda target: None)

    def test_unchanged_privacy_does_not_wait_for_a_scan(self):
        with ThreadPoolExecutor(1) as worker:
            for shared in (True, False):
                self.server.share_agent_sessions = shared
                self.server.sync_privacy()
                self.assertEqual(self.logs.running, shared)
                with self.logs._lock:
                    worker.submit(self.server.sync_privacy).result(timeout=1)

    def test_a_privacy_sync_during_shutdown_cannot_restart_the_reader(self):
        self.server.sync_privacy()
        self.assertTrue(self.logs.running)
        with mock.patch.object(self.logs, "join", side_effect=lambda timeout: self.server.sync_privacy()):
            self.server.shutdown_cleanly()
        self.assertFalse(self.logs.running)

    def test_after_a_crash_only_the_last_confirmed_minute_can_be_read(self):
        server = self.server
        now = 100
        server.clock = lambda: now
        server.sync_session_logs()
        now += 60
        server.sync_session_logs()
        now += 30
        restarted = CodingLog(server.activity_db, server.stored_blacklist, server.clock)
        self.assertEqual(restarted.spans(110), [(110, 160)])
        server.coding.clear(130)
        self.assertEqual(restarted.spans(0), [(100 + CLOCK_TICK, 130), (190 + CLOCK_TICK, 190)])
        now += KEEP_S
        restarted.expire(now)
        self.assertEqual(restarted.spans(0), [(190 + CLOCK_TICK, 190)])
        server.share_agent_sessions = False
        server.sync_privacy()
        self.assertEqual(restarted.spans(0), [])


class SessionLogIsolationTest(unittest.TestCase):
    request = request

    def setUp(self):
        enable_plugins(self, "coding_sessions")
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(os.path.realpath(temporary.name))
        self.roots = (self.base / "claude" / "projects", self.base / "codex" / "sessions")
        self.claude_dir = self.roots[0] / "-work-demo"
        self.codex_dir = self.roots[1] / "2026" / "12" / "03"
        self.outside = self.base / "outside"
        for directory in (self.claude_dir, self.codex_dir, self.outside):
            directory.mkdir(parents=True)
        environ = mock.patch.dict(os.environ, CLAUDE_CONFIG_DIR=str(self.base / "claude"),
                                  CODEX_HOME=str(self.base / "codex"))
        environ.start()
        self.addCleanup(environ.stop)
        self.attention = AttentionStore(self.base / "attention.sqlite",
                                        Blacklist(self.base / "blacklist.json"))
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, broker=ApprovalBroker(hook_timeout=5.0, margin=0.5),
                                   attention=self.attention, tick_interval=1000)
        self.server.share_agent_sessions = True
        self.server.share_typed_text = True
        give_stores(self, self.server, self.base)
        self.worker = serve_in_thread(self.server)
        self.addCleanup(self.close)
        self.server.character = "aster"
        self.logged = []  # every body the session logs handed to the server
        self.now = 0.0

        def on_event(event, body):
            self.logged.append(body)
            self.server.observe_agent_event(event, body, logged=True)
        # os.stat looked up per call, so the patches of watch() see the tailer's stats too
        self.server.session_logs = self.logs = SessionLogs(on_event, clock=lambda: self.now,
                                                           stat=lambda path: os.stat(path), spawn=lambda target: None)
        self.addCleanup(self.logs.stop)

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(2)
        self.attention.close()

    def tick(self, seconds=tail.TICK_S):
        self.now += seconds
        self.logs.poll_once()

    def discover(self):
        self.tick(tail.DISCOVER_S)
        self.tick()

    def append(self, path, data):
        with WRITE(path, "ab") as stream:
            stream.write(data)

    def hook(self, source, name, session, **extra):
        return self.request("POST", f"/hook/{source}", {"hook_event_name": name, "session_id": session,
                                                         "cwd": "/w", **extra}, token=HOOK)

    def steps(self):
        return self.server.activity_db.execute("SELECT * FROM coding_entries ORDER BY id").fetchall()

    def texts(self, role):
        return {r[0] for r in self.server.activity_db.execute("SELECT text FROM coding_entries WHERE role = ?", (role,))}

    def prompts(self):
        return self.texts("prompt_submit")

    def watch(self):
        """[(call, path)] of every stat, lstat, scandir and open until the returned stop() is called."""
        seen = []

        def recording(name, real):
            def call(path, *args, **kwargs):
                if isinstance(path, (str, bytes, os.PathLike)):
                    seen.append((name, os.fsdecode(path)))
                return real(path, *args, **kwargs)
            return call
        patches = [mock.patch.object(os, name, recording("os." + name, getattr(os, name)))
                   for name in ("stat", "lstat", "scandir", "open")]
        patches += [mock.patch.object(io, "open", recording("io.open", io.open)),
                    mock.patch.object(builtins, "open", recording("open", builtins.open))]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

        def stop():
            for patch in patches:
                patch.stop()
            return seen
        return stop

    def within(self, path, directories):
        return any(path == str(d) or path.startswith(str(d) + os.sep) for d in directories)

    def test_off_switches_stat_and_open_nothing_under_either_root(self):
        """Rule (a): consent off, plugin off or paused, neither logs nor hook transcript paths are touched."""
        transcript = self.claude_dir / "live.jsonl"
        self.append(transcript, claude_prompt("live", "already there"))
        self.append(self.codex_dir / "rollout-live.jsonl", codex_meta("thr") + codex_prompt("u0", "already there"))
        cases = {"consent": lambda: setattr(self.server, "share_agent_sessions", False),
                 "plugin": lambda: plugins.resolved.update(coding_sessions=False),
                 "paused": lambda: self.server.set_quiet_until(self.server.clock() + 60)}
        for name, switch_off in cases.items():
            with self.subTest(name), mock.patch.dict(plugins.resolved):
                switch_off()
                stop = self.watch()
                try:
                    self.server.sync_privacy()
                    self.server.sync_session_logs()
                    self.discover()
                    self.append(transcript, claude_prompt("live", "while off"))
                    self.hook("claude", "UserPromptSubmit", "live", prompt="hook prompt",
                              transcript_path=str(transcript))
                    self.hook("claude", "Stop", "live", transcript_path=str(transcript))
                    self.discover()
                finally:
                    seen = stop()
                self.assertEqual([(call, path) for call, path in seen if self.within(path, self.roots)], [])
                self.assertEqual(self.logged, [])
                self.assertFalse(self.logs.running)
            self.server.share_agent_sessions = True
            self.server.set_quiet_until(None)
        stop = self.watch()
        self.server.sync_session_logs()
        self.discover()
        self.assertTrue(self.logs.running)
        self.assertTrue([path for _, path in stop() if self.within(path, self.roots)])

    def test_on_opens_only_files_under_the_roots(self):
        """Rule (b): not a hook's transcript_path, a file beside the roots, or one a symlink leads out to."""
        transcript = self.outside / "transcript.jsonl"
        self.append(transcript, claude_prompt("live", "OUTSIDE transcript"))
        beside = [self.base / "claude" / "history.jsonl", self.base / "codex" / "history.jsonl"]
        (self.outside / "claude-dir").mkdir()
        (self.outside / "codex-dir").mkdir()
        targets = {self.claude_dir / "link.jsonl": self.outside / "linked.jsonl",
                   self.claude_dir / "dir-link" / "x.jsonl": self.outside / "claude-dir" / "x.jsonl",
                   self.codex_dir / "rollout-link.jsonl": self.outside / "rollout-linked.jsonl",
                   self.codex_dir / "dir-link" / "rollout-x.jsonl": self.outside / "codex-dir" / "rollout-x.jsonl"}
        linked_file(self.claude_dir / "link.jsonl", self.outside / "linked.jsonl")
        link_dir(self.claude_dir / "dir-link", self.outside / "claude-dir")
        linked_file(self.codex_dir / "rollout-link.jsonl", self.outside / "rollout-linked.jsonl")
        link_dir(self.codex_dir / "dir-link", self.outside / "codex-dir")
        for path in [*beside, *targets.values()]:
            self.append(path, b"")
        stop = self.watch()
        try:
            self.server.sync_session_logs()
            self.logs.poll_once()
            self.append(self.claude_dir / "inside.jsonl", claude_prompt("inside", "INSIDE claude"))
            self.append(self.codex_dir / "rollout-inside.jsonl",
                        codex_meta("inside") + codex_prompt("u1", "INSIDE codex"))
            for path in beside:
                self.append(path, claude_prompt("beside", "OUTSIDE beside"))
            for path in targets.values():
                if "rollout" in path.name:
                    self.append(path, codex_meta("linked") + codex_prompt("u1", "OUTSIDE linked"))
                else:
                    self.append(path, claude_prompt("linked", "OUTSIDE linked"))
            for name, extra in (("UserPromptSubmit", {"prompt": "hook prompt"}),
                                ("Notification", {"notification_type": "idle_prompt"}), ("Stop", {})):
                self.assertEqual(self.hook("claude", name, "live", transcript_path=str(transcript), **extra),
                                 (200, {}))
            self.discover()
            self.discover()
        finally:
            seen = stop()
        self.assertTrue(self.logs.running)
        # Resolved, so a path through a directory symlink shows where it leads.
        resolved = {(call, os.path.realpath(path)) for call, path in seen}
        opened = {path for call, path in resolved if call in ("os.open", "io.open", "open")}
        self.assertEqual({(call, path) for call, path in resolved
                          if self.within(path, [self.outside, *beside])}, set())
        index = str(self.base / "codex" / "session_index.jsonl")  # Codex's thread names, read for a rollout first seen
        self.assertEqual({path for path in opened if path.endswith(".jsonl") and not self.within(path, self.roots)
                          and path != index}, set())
        self.assertLessEqual({str(self.claude_dir / "inside.jsonl"), str(self.codex_dir / "rollout-inside.jsonl")},
                             opened)
        self.assertEqual(self.prompts(), {"INSIDE claude", "INSIDE codex"})
        self.assertNotIn("OUTSIDE", json.dumps(self.steps()))

    def test_only_hook_shaped_fields_leave_the_logs(self):
        """Rule (c): thinking, toolUseResult, attachments, base_instructions and reasoning never reach a store."""
        self.server.sync_session_logs()
        self.logs.poll_once()
        shutil.copyfile(FIXTURES / "claude" / "canary.jsonl", self.claude_dir / "canary.jsonl")
        shutil.copyfile(FIXTURES / "codex" / "rollout-canary.jsonl", self.codex_dir / "rollout-canary.jsonl")
        self.discover()
        self.assertEqual({(b["hook_event_name"], b["session_id"]) for b in self.logged},
                         {(name, session) for session in ("fixture-claude", "fixture-codex")
                          for name in ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop")})
        self.assertEqual(self.prompts(), {"Run the fixture tests"})
        self.assertIn("All fixture tests pass", self.texts("stop"))
        sessions = [vars(s) for s in self.server.registry.sessions.values()]
        self.assertEqual({s["session_id"] for s in sessions}, {"fixture-claude", "fixture-codex"})
        for where, stored in (("the steps", self.steps()), ("the logs", self.logged),
                              ("registry", sessions)):
            self.assertNotIn(CANARY, json.dumps(stored, default=str), where)

    def test_an_address_where_a_long_output_is_cut_is_masked_whole(self):
        self.server.egress = EgressPolicy()
        self.server.sync_session_logs()
        self.logs.poll_once()
        said = "3 passed, sent to orchid@mail.example.org\n"
        output = "." * (OUTPUT_EDGE - said.index(".example") - 1) + "\n" + said + "." * 3 * OUTPUT_EDGE  # the head ends at "orchid@mail"
        claude = {"sessionId": "s", "cwd": "/work", "isSidechain": False}
        self.append(self.claude_dir / "s.jsonl", lines(
            {**claude, "type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": "t", "name": "Bash", "input": {"command": "pytest"}}]}},
            {**claude, "type": "user", "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t", "content": output}]}}))
        self.append(self.codex_dir / "rollout-s.jsonl", codex_meta("thr") + lines(
            {"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "call_id": "c",
                                                  "arguments": json.dumps({"cmd": "pytest"})}},
            {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "c", "output": output}}))
        self.discover()
        said = [r[0] for r in self.server.activity_db.execute("SELECT text FROM coding_entries WHERE role = 'tool_end'")]
        self.assertEqual([("3 passed" in text, "orchid" in text) for text in said], [(True, False)] * 2, said)

    def test_a_revoke_stops_the_tailer_and_clears_the_rows(self):
        """Rule (d)."""
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.append(self.claude_dir / "s.jsonl", claude_prompt("s", "kept until revoke"))
        self.append(self.codex_dir / "rollout-s.jsonl", codex_meta("thr") + codex_prompt("u1", "kept until revoke"))
        self.append(self.base / "codex" / "session_index.jsonl", lines({"id": "thr", "thread_name": "kept"}))
        self.discover()
        self.assertEqual(self.prompts(), {"kept until revoke"})
        self.server.share_agent_sessions = False
        self.server.sync_privacy()
        self.assertFalse(self.logs.running)
        self.assertEqual(self.steps(), [])

    def test_lines_present_when_reading_starts_are_not_ingested(self):
        """Rule (e): a file there at the start is read from its end; one that appears later from its start."""
        self.append(self.claude_dir / "old.jsonl", claude_prompt("old", "BEFORE claude"))
        self.append(self.codex_dir / "rollout-old.jsonl", codex_meta("old") + codex_prompt("u0", "BEFORE codex"))
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.append(self.claude_dir / "old.jsonl", claude_prompt("old", "AFTER claude"))
        self.append(self.codex_dir / "rollout-old.jsonl", codex_prompt("u1", "AFTER codex"))
        self.append(self.claude_dir / "new.jsonl", claude_prompt("new", "NEW claude"))
        self.discover()
        self.assertEqual(self.prompts(), {"AFTER claude", "AFTER codex", "NEW claude"})
