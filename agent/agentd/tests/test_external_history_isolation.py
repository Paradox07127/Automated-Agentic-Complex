"""agentd reads the Claude Code and Codex logs only under their two roots and only while coding-session sharing is on;
it keeps only hook-shaped fields from them and never opens a hook body's transcript_path."""
import builtins
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import plugins  # noqa: E402
from observation.attention import AGENT_KINDS, AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from sessions import tail  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.logs import SessionLogs  # noqa: E402
from sessions.registry import AgentMeta  # noqa: E402
from support import deny_blacklist, enable_plugins, request, serve_in_thread  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "session_logs"
CANARY = "LOG-ONLY-CANARY"  # in the fixtures' thinking, toolUseResult, attachment, base_instructions and reasoning
# The keys a log-derived body may carry: the hook's own fields plus the forwarder's start time.
HOOK_FIELDS = {"prompt", "tool_name", "tool_input", "tool_response", "tool_output", "result", "last_assistant_message",
               "error_type", "error", "session_title", "agent_id", "turn_id", "prompt_id", "cwd", "notification_type",
               "hook_event_name", "session_id", "agentd_started_at"}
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
                                        Blacklist(deny_blacklist(self.base / "blacklist.json")))
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, broker=ApprovalBroker(hook_timeout=5.0, margin=0.5),
                                   attention=self.attention, tick_interval=1000)
        self.worker = serve_in_thread(self.server)
        self.addCleanup(self.close)
        self.server.agent_meta = AgentMeta()
        self.server.share_agent_sessions = True
        self.server.share_typed_text = True
        self.observed = []  # every body the observation store was given
        self.server.character_agent = SimpleNamespace(
            observations=SimpleNamespace(ingest_hook=lambda event, body, **kwargs: self.observed.append(body)),
            cancel=lambda *args: None, close=lambda: None)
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

    def raw(self):
        return self.attention.db.execute("SELECT * FROM events_raw ORDER BY id").fetchall()

    def prompts(self):
        return {r[0] for r in self.attention.db.execute("SELECT value FROM events_raw WHERE kind = 'prompt'")}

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
                 "paused": lambda: self.server.set_paused_until(self.server.clock() + 60)}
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
            self.server.set_paused_until(None)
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
        os.symlink(self.outside / "linked.jsonl", self.claude_dir / "link.jsonl")
        os.symlink(self.outside / "claude-dir", self.claude_dir / "dir-link")
        os.symlink(self.outside / "rollout-linked.jsonl", self.codex_dir / "rollout-link.jsonl")
        os.symlink(self.outside / "codex-dir", self.codex_dir / "dir-link")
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
        self.assertNotIn("OUTSIDE", json.dumps(self.raw()))
        self.assertNotIn("OUTSIDE", json.dumps(self.observed))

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
        self.assertIn("All fixture tests pass",
                      {r[0] for r in self.attention.db.execute("SELECT value FROM events_raw")})
        self.assertTrue(self.observed)
        for body in self.logged + self.observed:
            self.assertLessEqual(set(body), HOOK_FIELDS)
        sessions = [vars(s) for s in self.server.registry.sessions.values()]
        self.assertEqual({s["session_id"] for s in sessions}, {"fixture-claude", "fixture-codex"})
        for where, stored in (("events_raw", self.raw()), ("observations", self.logged + self.observed),
                              ("registry", sessions)):
            self.assertNotIn(CANARY, json.dumps(stored, default=str), where)

    def test_a_revoke_stops_the_tailer_drops_offsets_and_clears_the_rows(self):
        """Rule (d)."""
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.append(self.claude_dir / "s.jsonl", claude_prompt("s", "kept until revoke"))
        self.append(self.codex_dir / "rollout-s.jsonl", codex_meta("thr") + codex_prompt("u1", "kept until revoke"))
        self.append(self.base / "codex" / "session_index.jsonl", lines({"id": "thr", "thread_name": "kept"}))
        self.discover()
        self.assertEqual(self.prompts(), {"kept until revoke"})
        tailers = list(self.logs._tailers)
        self.assertTrue(all(t._files for t in tailers))
        self.server.share_agent_sessions = False
        self.server.sync_privacy()
        self.assertFalse(self.logs.running)
        self.assertEqual([t._files for t in tailers], [{}, {}, {}])
        self.assertEqual((self.logs._claude, self.logs._codex, self.logs._titles), ({}, {}, {}))
        kinds = ", ".join("?" * len(AGENT_KINDS))
        self.assertEqual(self.attention.db.execute(f"SELECT COUNT(*) FROM events_raw WHERE kind IN ({kinds})",
                                                   AGENT_KINDS).fetchone()[0], 0)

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


class HookOnlyHistoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.native=Path(self.tmp.name)/'native.jsonl';self.native.write_text('NATIVE-HISTORY-CANARY', encoding='utf-8')
        self.server=SimpleNamespace(agent_meta=AgentMeta())

    def test_metadata_is_only_the_hook_title(self):
        self.assertEqual(self.server.agent_meta.session('claude','old',str(self.native),'Live title'),{'title':'Live title'})


if __name__ == "__main__":
    unittest.main()
