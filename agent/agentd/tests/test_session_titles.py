"""A coding session's title from its logs: the name the user gave it, else its first human prompt, readable or none."""
from datetime import datetime, timezone
import itertools
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.agentd_server import AgentdServer  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from sessions import tail  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.logs import SessionLogs  # noqa: E402
from support import deny_blacklist, enable_plugins, serve_in_thread  # noqa: E402


TURNS = itertools.count()


def stamp():
    return datetime.now(timezone.utc).isoformat()


def claude(session, content, **extra):
    return {"type": "user", "sessionId": session, "cwd": "/work/demo", "isSidechain": False, "timestamp": stamp(),
            "message": {"role": "user", "content": content}, **extra}


def renamed(session, name):
    return {"type": "custom-title", "customTitle": name, "sessionId": session}


def stop(session):
    turn = next(TURNS)  # unique ids: a repeated (message id, requestId) is a duplicate end_turn
    return {"type": "assistant", "sessionId": session, "cwd": "/work/demo", "isSidechain": False, "timestamp": stamp(),
            "requestId": f"r-{turn}",
            "message": {"id": f"m-{turn}", "stop_reason": "end_turn",
                        "content": [{"type": "text", "text": "done"}]}}


def codex_meta(thread):
    return {"type": "session_meta", "timestamp": stamp(),
            "payload": {"id": thread, "cwd": "/work/codex", "source": "cli", "originator": "codex_cli_rs"}}


def codex_prompt(turn, *texts):
    return [{"type": "event_msg", "timestamp": stamp(), "payload": {"type": "task_started", "turn_id": turn}},
            {"type": "response_item", "timestamp": stamp(),
             "payload": {"type": "message", "role": "user",
                         "content": [{"type": "input_text", "text": t} for t in texts]}}]


def lines(*records):
    return b"".join(json.dumps(r).encode() + b"\n" for r in records)


class SessionLogTitleTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "coding_sessions")
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(os.path.realpath(temporary.name))
        self.claude_dir = self.base / "claude" / "projects" / "-work-demo"
        self.codex_home = self.base / "codex"
        self.codex_dir = self.codex_home / "sessions" / "2026" / "12" / "03"
        self.claude_dir.mkdir(parents=True)
        self.codex_dir.mkdir(parents=True)
        environ = mock.patch.dict(os.environ, CLAUDE_CONFIG_DIR=str(self.base / "claude"),
                                  CODEX_HOME=str(self.codex_home))
        environ.start()
        self.addCleanup(environ.stop)
        self.attention = AttentionStore(self.base / "attention.sqlite",
                                        Blacklist(deny_blacklist(self.base / "blacklist.json")))
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", "ui-token",
                                   broker=ApprovalBroker(hook_timeout=5.0, margin=0.5), attention=self.attention,
                                   tick_interval=1000)
        self.worker = serve_in_thread(self.server)
        self.addCleanup(self.close)
        self.server.share_agent_sessions = True
        self.server.share_typed_text = True
        self.now = 0.0
        self.server.session_logs = self.logs = SessionLogs(
            lambda event, body: self.server.observe_agent_event(event, body, logged=True),
            clock=lambda: self.now, spawn=lambda target: None, hides=self.server.title_hidden)
        self.addCleanup(self.logs.stop)
        self.server.sync_session_logs()
        self.logs.poll_once()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(2)
        self.attention.close()

    def write(self, path, *records):
        with open(path, "ab") as stream:
            stream.write(lines(*records))
        self.now += tail.DISCOVER_S
        self.logs.poll_once()  # a file found by this scan is read from the next tick
        self.now += tail.TICK_S
        self.logs.poll_once()

    def titles(self):
        return self.server.registry.titles()

    def test_the_first_prompt_of_a_brand_new_session_is_its_title(self):
        self.write(self.claude_dir / "new.jsonl", claude("new", "Fix the flaky upload test"))
        self.write(self.claude_dir / "new.jsonl", claude("new", "and then the docs"))
        self.assertEqual(self.titles(), {"claude:new": "Fix the flaky upload test"})

    def test_a_claude_custom_title_beats_the_first_prompt_and_replaces_a_prompt_title(self):
        path = self.claude_dir / "s.jsonl"
        self.write(path, claude("s", "Fix the flaky upload test"))
        self.assertEqual(self.titles(), {"claude:s": "Fix the flaky upload test"})
        self.write(path, renamed("s", "Upload work"), stop("s"))
        self.assertEqual(self.titles(), {"claude:s": "Upload work"})
        self.write(path, claude("s", "next prompt"))
        self.assertEqual(self.titles(), {"claude:s": "Upload work"})
        self.write(path, renamed("s", "Upload work 2"), stop("s"))
        self.assertEqual(self.titles(), {"claude:s": "Upload work 2"})
        self.write(self.claude_dir / "t.jsonl", renamed("t", "Named first"), claude("t", "a prompt"))
        self.assertEqual(self.titles()["claude:t"], "Named first")

    def test_a_codex_thread_name_beats_the_first_prompt(self):
        index = self.codex_home / "session_index.jsonl"
        rollout = self.codex_dir / "rollout-thr.jsonl"
        self.write(index, {"id": "other", "thread_name": "Someone else", "updated_at": stamp()})
        self.write(rollout, codex_meta("thr"), *codex_prompt("u1", "List the open ports"))
        self.assertEqual(self.titles(), {"codex:thr": "List the open ports"})
        self.write(index, {"id": "thr", "thread_name": "Port audit", "updated_at": stamp()})
        self.write(rollout, *codex_prompt("u2", "again"))
        self.assertEqual(self.titles(), {"codex:thr": "Port audit"})

    def test_machine_prompts_are_skipped(self):
        path = self.claude_dir / "m.jsonl"
        self.write(path, claude("m", "<command-name>/clear</command-name><command-message>clear</command-message>"
                                     "<command-args></command-args>"),
                   claude("m", "<local-command-stdout>cleared</local-command-stdout>"),
                   claude("m", [{"type": "text", "text": "<system-reminder>Tool output ready</system-reminder>"}]),
                   claude("m", "[Request interrupted by user]"),
                   claude("m", "Rename the export job"))
        rollout = self.codex_dir / "rollout-env.jsonl"
        self.write(rollout, codex_meta("env"),
                   *codex_prompt("u1", " <environment_context><cwd>/w</cwd></environment_context>"),
                   *codex_prompt("u2", "Check the disk", "<environment_context><shell>zsh</shell></environment_context>"))
        self.assertEqual(self.titles(), {"claude:m": "Rename the export job", "codex:env": "Check the disk"})

    def test_a_prompt_of_only_tags_or_control_characters_gives_no_title_and_the_next_one_is_used(self):
        path = self.claude_dir / "c.jsonl"
        self.write(path, claude("c", "<a></a><br/>\x00\x07\x1b[0m‮"))
        self.assertEqual(self.titles(), {})
        self.write(path, claude("c", "‏�  \t"))
        self.assertEqual(self.titles(), {})
        self.write(path, claude("c", "  整理\x07 构建\n\n日志  "))
        self.assertEqual(self.titles(), {"claude:c": "整理 构建 日志"})

    def test_without_typed_text_no_title_is_kept(self):
        self.server.share_typed_text = False
        path = self.claude_dir / "q.jsonl"
        self.write(path, claude("q", "Fix the flaky upload test"), renamed("q", "Upload work"), stop("q"))
        self.server.share_typed_text = True
        self.assertEqual(self.titles(), {})

    def test_while_paused_no_title_is_kept(self):
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "p", "cwd": "/w", "prompt": "paused prompt"}
        self.server.paused_until = time.time() + 60
        self.server.observe_agent_event(normalize_claude(payload), payload, logged=True)
        self.server.paused_until = None
        self.assertIn(("claude", "p"), self.server.registry.sessions)
        self.assertEqual(self.titles(), {})

    def test_a_blacklisted_custom_title_hides_the_session_title(self):
        self.attention.blacklist.add("title_patterns", "Payroll")
        self.write(self.claude_dir / "b.jsonl", renamed("b", "Payroll export"), claude("b", "Run it"))
        self.assertEqual(self.titles(), {})

    def rows(self, session):
        return self.attention.db.execute("SELECT kind, value FROM events_raw WHERE label = ?", (session,)).fetchall()

    def test_a_session_whose_first_prompt_the_blacklist_hides_is_neither_titled_nor_recorded(self):
        self.attention.blacklist.add("title_patterns", "Payroll")
        path = self.claude_dir / "p.jsonl"
        self.write(path, claude("p", "Payroll export for March"))
        self.write(path, claude("p", "now the totals"), stop("p"))
        self.write(self.claude_dir / "o.jsonl", claude("o", "Fix the flaky upload test"))
        self.assertEqual(self.titles(), {"claude:o": "Fix the flaky upload test"})
        self.assertEqual(self.rows("p"), [])
        self.assertEqual(self.rows("o"), [("prompt", "Fix the flaky upload test")])
        self.assertEqual(self.server.registry.sessions[("claude", "p")].state, "done")

    def test_without_typed_text_a_blacklisted_name_still_keeps_the_session_out(self):
        self.attention.blacklist.add("title_patterns", "Payroll")
        self.server.share_typed_text = False
        self.server.sync_privacy()
        self.write(self.claude_dir / "x.jsonl", renamed("x", "Payroll export"), claude("x", "Run it"), stop("x"))
        self.write(self.codex_home / "session_index.jsonl", {"id": "y", "thread_name": "Payroll", "updated_at": stamp()})
        self.write(self.codex_dir / "rollout-y.jsonl", codex_meta("y"), *codex_prompt("u1", "Run it"))
        self.assertEqual((self.rows("x"), self.rows("y")), ([], []))
        self.assertEqual(self.titles(), {})

    def test_a_session_named_before_the_logs_were_read_is_judged_by_that_name(self):
        self.attention.blacklist.add("title_patterns", "Payroll")
        self.logs.stop()
        path, rollout = self.claude_dir / "e.jsonl", self.codex_dir / "rollout-z.jsonl"
        with open(path, "ab") as stream:
            stream.write(lines(claude("e", "Run it"), renamed("e", "Payroll export"), stop("e")))
        with open(self.codex_home / "session_index.jsonl", "ab") as stream:
            stream.write(lines({"id": "z", "thread_name": "Payroll", "updated_at": stamp()}))
        with open(rollout, "ab") as stream:
            stream.write(lines(codex_meta("z")))
        self.server.sync_session_logs()
        self.logs.poll_once()  # every file present now is read from its end
        self.write(path, claude("e", "next step"), stop("e"))
        self.write(rollout, *codex_prompt("u1", "next step"))
        self.assertEqual((self.rows("e"), self.rows("z")), ([], []))
        self.assertEqual(self.titles(), {})

    def test_a_name_given_without_typed_text_is_never_a_title(self):
        self.server.share_typed_text = False
        self.server.sync_privacy()
        path = self.claude_dir / "n.jsonl"
        self.write(path, renamed("n", "Named while off"), stop("n"))
        self.server.share_typed_text = True
        self.server.sync_privacy()
        self.write(path, claude("n", "Fix the flaky upload test"))
        self.assertEqual(self.titles(), {"claude:n": "Fix the flaky upload test"})

    def test_turning_typed_text_off_forgets_the_names(self):
        path = self.claude_dir / "f.jsonl"
        self.write(path, renamed("f", "Upload work"), claude("f", "Fix the flaky upload test"))
        self.assertEqual(self.titles(), {"claude:f": "Upload work"})
        self.server.share_typed_text = False
        self.server.sync_privacy()
        self.server.share_typed_text = True
        self.server.sync_privacy()
        self.write(path, claude("f", "next prompt"))
        self.assertEqual(self.titles(), {"claude:f": "next prompt"})

    def test_a_session_hidden_by_its_name_stays_hidden_once_typed_text_is_off(self):
        self.attention.blacklist.add("title_patterns", "Payroll")
        path = self.claude_dir / "k.jsonl"
        self.write(path, renamed("k", "Payroll export"), claude("k", "Run it"))
        self.server.share_typed_text = False
        self.server.sync_privacy()
        self.write(path, stop("k"))
        self.assertEqual(self.rows("k"), [])

    def test_a_title_read_while_sharing_is_turned_off_is_not_written_back(self):
        ingest = self.server.registry.ingest

        def revoked_meanwhile(event):
            ingest(event)
            self.server.share_agent_sessions = False
            self.server.sync_privacy()
        with mock.patch.object(self.server.registry, "ingest", side_effect=revoked_meanwhile):
            self.write(self.claude_dir / "w.jsonl", claude("w", "Fix the flaky upload test"))
        self.assertIn(("claude", "w"), self.server.registry.sessions)
        self.assertEqual(self.titles(), {})

    def test_a_long_title_is_cut_between_graphemes(self):
        family = "\U0001F468‍\U0001F469‍\U0001F467"
        accented = "é"
        path = self.claude_dir / "g.jsonl"
        self.write(path, claude("g", "x" * 58 + family + accented + "tail"))
        self.assertEqual(self.titles(), {"claude:g": "x" * 58 + family + accented})
        self.write(self.claude_dir / "h.jsonl", claude("h", "y" * 59 + accented + "z"))
        self.assertEqual(self.titles(), {"claude:g": "x" * 58 + family + accented, "claude:h": "y" * 59 + accented})


if __name__ == "__main__":
    unittest.main()
