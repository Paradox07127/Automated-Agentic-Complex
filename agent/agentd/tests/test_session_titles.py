"""What a coding session's log may give: its title, what was said in it, and nothing once sharing is off, hidden or being reset."""
from datetime import datetime, timezone
import itertools
import json
import math
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api.handler import Handler  # noqa: E402
from character_agent.services.coding_sessions import CodingSessionsTurn, session_brief, turn_at  # noqa: E402
from character_agent.services.jobs import JobStore  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra import schema  # noqa: E402
from observation import desktop_presence  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist, judges  # noqa: E402
from sessions import tail, transcript  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.claude_log import epoch  # noqa: E402
from sessions.coding_log import CodingLog  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.logs import SessionLogs  # noqa: E402
from support import clock_tick, enable_plugins, fetch, give_stores  # noqa: E402
from test_external_history_isolation import lines  # noqa: E402


TURNS = itertools.count()
SCHEMAS = Path(__file__).resolve().parents[3] / "protocol/C6-agentd-api/schemas"


def stamp():
    clock_tick()  # a time of one tick, cut to microseconds, can come before the start of reading in that tick
    return datetime.now(timezone.utc).isoformat()


def claude(session, content, **extra):
    return {"type": "user", "sessionId": session, "cwd": "/work/demo", "isSidechain": False, "timestamp": stamp(),
            "message": {"role": "user", "content": content}, **extra}


def renamed(session, name):
    return {"type": "custom-title", "customTitle": name, "sessionId": session}


def tool(ident, name, **given):
    return {"type": "tool_use", "name": name, "id": ident, "input": given}


def result(ident, text, failed=False):
    return {"type": "tool_result", "tool_use_id": ident, "content": text, "is_error": failed}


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


def item(kind, **fields):
    return {"type": "response_item", "timestamp": stamp(), "payload": {"type": kind, **fields}}


def ran(command, output, code):
    return completed("CommandExecution", id=command, command=["/bin/zsh", "-lc", command], aggregated_output=output, exit_code=code,
                     status="failed" if code else "completed")


def changed(*paths, status="completed"):
    return completed("FileChange", id=paths[0], changes={path: {"type": "update"} for path in paths}, status=status)


def completed(kind, **fields):
    return {"type": "event_msg", "timestamp": stamp(), "payload": {"type": "item_completed", "item": {"type": kind, **fields}}}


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
                                        Blacklist(self.base / "blacklist.json"))
        self.addCleanup(self.attention.close)
        with mock.patch("daemon.agentd_server.LocalServer.__init__", return_value=None):
            self.server = AgentdServer(("127.0.0.1", 0), "hook-token", "ui-token",
                                       broker=ApprovalBroker(hook_timeout=5.0, margin=0.5), attention=self.attention,
                                       tick_interval=1000)
        give_stores(self, self.server, self.base)
        self.server.character = "aster"
        self.server.egress = EgressPolicy()
        self.addCleanup(self.server.shutdown_cleanly)
        self.server.share_agent_sessions = True
        self.now = 0.0
        self.server.session_logs = self.logs = SessionLogs(
            lambda event, body: self.server.observe_agent_event(event, body, logged=True),
            clock=lambda: self.now, spawn=lambda target: None)
        self.addCleanup(self.logs.stop)
        self.server.sync_session_logs()
        self.logs.poll_once()

    def write(self, path, *records):
        with open(path, "ab") as stream:
            stream.write(lines(*records))
        # Scans are DISCOVER_S apart, so a change always moves the folder's time; these writes can share one Windows clock tick.
        os.utime(path.parent, (self.now, self.now))
        self.now += tail.DISCOVER_S
        self.logs.poll_once()  # a file found by this scan is read from the next tick
        self.now += tail.TICK_S
        self.logs.poll_once()

    def titles(self):
        return self.server.registry.titles()

    def rows(self, session):
        return self.server.activity_db.execute("SELECT role, text FROM coding_entries WHERE session = ?", (session,)).fetchall()

    def test_a_session_whose_first_prompt_the_blacklist_hides_is_neither_titled_nor_recorded(self):
        self.attention.blacklist.add("titles", "Payroll")
        path = self.claude_dir / "p.jsonl"
        self.write(path, claude("p", "Payroll export for March"))
        self.write(path, claude("p", "now the totals"), stop("p"))
        self.write(self.claude_dir / "o.jsonl", claude("o", "Fix the flaky upload test"))
        self.assertEqual(self.titles(), {"claude:o": "Fix the flaky upload test"})
        self.assertEqual(self.rows("p"), [])
        self.assertEqual(self.rows("o"), [("prompt_submit", "Fix the flaky upload test")])
        self.assertEqual(self.server.registry.sessions[("claude", "p")].state, "done")

    def test_a_session_of_a_hidden_folder_stays_out_where_its_log_names_no_folder(self):
        self.attention.blacklist.add("titles", "Payroll")
        self.server.signals = mock.Mock()
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "Run the export", cwd="/work/Payroll"))
        self.write(path, claude("a", "now the totals", cwd=None), {**stop("a"), "cwd": None})
        self.assertEqual((self.rows("a"), self.titles(), self.server.signals.method_calls), ([], {}, []))

    def test_hiding_a_folder_takes_the_lines_that_named_none_too(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "Run the export", cwd="/work/Payroll"), claude("a", "now the totals", cwd=None))
        self.assertEqual(len(self.rows("a")), 2)
        self.attention.blacklist.add("titles", "Payroll")
        self.assertEqual(self.server.coding.prompts(0), [])
        self.server.coding.delete_hidden(self.attention.blacklist.hides)
        self.assertEqual(self.rows("a"), [])

    def test_a_blacklisted_name_keeps_the_session_out(self):
        self.attention.blacklist.add("titles", "Payroll")
        self.write(self.claude_dir / "x.jsonl", renamed("x", "Payroll export"), claude("x", "Run it"), stop("x"))
        self.write(self.codex_home / "session_index.jsonl", {"id": "y", "thread_name": "Payroll", "updated_at": stamp()})
        self.write(self.codex_dir / "rollout-y.jsonl", codex_meta("y"), *codex_prompt("u1", "Run it"))
        self.assertEqual((self.rows("x"), self.rows("y")), ([], []))
        self.assertEqual(self.titles(), {})

    def test_a_name_claude_code_gave_stands_until_the_user_gives_one(self):
        path = self.claude_dir / "n.jsonl"
        given = lambda name: {"type": "ai-title", "aiTitle": name, "sessionId": "n"}  # noqa: E731
        self.write(path, claude("n", "why is it red"), given("Upload test failure"), stop("n"))
        self.write(path, claude("n", "go on"))
        self.assertEqual(self.titles(), {"claude:n": "Upload test failure"})
        self.write(path, renamed("n", "Upload work"), given("Upload retries"), claude("n", "go on"))
        self.assertEqual(self.titles(), {"claude:n": "Upload work"})

    def reader(self):
        turn = CodingSessionsTurn(self.server, SimpleNamespace(saw=False), lambda: None, lambda: True)
        turn.open(lambda: True)
        return turn

    def read(self, **args):
        return self.reader().call("coding_sessions", args)

    def detail(self, ident, **query):
        handler = object.__new__(Handler)
        handler.server, handler.query = self.server, {k: [str(v)] for k, v in query.items()}
        handler.json = lambda status, body: (status, body)
        status, body = handler._coding_session(ident)
        self.assertEqual(status, 200, body)
        self.assertEqual(list(schema.problems(schema.load(SCHEMAS / "coding-session.json"), body)), [])
        return body

    def test_a_pause_leaves_a_gap_in_the_steps_and_the_turn_after_reading_resumes(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "before"))
        clock_tick()
        self.server.set_quiet_until(self.server.clock() + 60)
        clock_tick()
        self.write(path, claude("a", "while quiet"), stop("a"))
        clock_tick()
        self.server.set_quiet_until(None)
        self.logs.poll_once()
        self.write(path, stop("a"))
        answer = self.read(id="claude:a")
        self.assertEqual([step["text"] for step in answer["steps"]], ["before", "done"])
        self.assertEqual(answer["turn"]["asked"], "before")
        self.assertEqual(self.read(id="claude:a", query="quiet")["steps"], [])
        detail = self.detail("claude:a")
        self.assertEqual([step["text"] for step in detail["steps"]], ["before", "done"])
        self.assertEqual(detail["turn"], answer["turn"])
        self.server.coding.clear()
        self.assertEqual(self.detail("claude:a")["unread"], "nothing_shared")
        answer = self.read(id="claude:a")
        self.assertEqual((answer.get("unread"), "to_go_on" in answer), ("nothing_shared", False))
        self.write(path, claude("a", "new"))
        path.unlink()
        self.assertEqual(self.detail("claude:a")["unread"], "no_log")

    def test_the_list_finds_words_of_a_title_or_folder_and_tells_where_a_session_waits(self):
        started = {"hook_event_name": "SessionStart", "session_id": "a", "cwd": "/work/demo"}
        self.server.observe_agent_event(normalize_claude(started), started, logged=True)
        found = lambda query: [(row["id"], row["title"]) for row in self.read(query=query)["sessions"]]  # noqa: E731
        self.assertEqual((found("DEMO"), found("none")), ([("claude:a", None)], []))
        with mock.patch.object(self.server.broker, "pending", lambda: [{"display_session": "claude:a"}]):
            self.assertIn("card on the desktop", self.read()["sessions"][0]["state"])

    def test_a_pause_whose_start_could_not_be_stored_is_not_shared(self):
        coding = self.server.coding
        started = time.time()
        coding.clock = lambda: started + 30
        with mock.patch.object(coding, "db", mock.MagicMock(execute=mock.Mock(side_effect=sqlite3.OperationalError))), \
                self.assertRaises(sqlite3.Error):
            coding.follow(False)
        coding.clock = lambda: started + 90
        self.assertEqual(coding.spans(0)[-1][1], started + 30)
        coding.follow(True)
        self.assertEqual([round(through - started) for _, through in coding.spans(0)][-2:], [30, 90])

    def beat(self, secure):
        handler = object.__new__(Handler)
        handler.server = self.server
        handler._window_beat({"ts": time.time(), "front": {"app": "Terminal", "window_id": 7}, "mouse": None, "idle_s": 0, "secure_input": secure})
        clock_tick()

    def test_what_was_said_during_secure_input_or_in_an_excluded_folder_is_not_read_from_the_log(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "before"))
        clock_tick()
        self.beat(False)
        self.write(path, claude("a", "as the field opened"))  # no beat tells when between two of them it did
        self.beat(True)
        secret = claude("a", "a password")
        self.write(path, secret)
        with self.assertRaisesRegex(ValueError, "session_busy"):
            session_brief(self.server, "claude:a")
        with mock.patch.object(self.server, "clock", lambda: epoch(secret["timestamp"])):  # one Windows clock tick holds both
            self.beat(False)
        self.write(path, claude("a", "after"))
        self.attention.blacklist.add("titles", "Payroll")
        self.write(path, claude("a", "the salaries", cwd="/work/Payroll"), claude("a", "again"), stop("a"))
        self.assertEqual([step["text"] for step in self.read(id="claude:a")["steps"]], ["before", "after", "again", "done"])

    def test_a_line_of_the_log_without_a_folder_stands_in_the_last_one_named_before_it(self):
        def bare(text):
            return {key: value for key, value in claude("a", text).items() if key != "cwd"}
        self.attention.blacklist.add("titles", "Payroll")
        self.write(self.claude_dir / "a.jsonl", claude("a", "before"), bare("still there"), claude("a", "the salaries", cwd="/work/Payroll"),
                   bare("and the bonuses"), claude("a", "after"), bare("at last"))
        self.assertEqual([step["text"] for step in self.read(id="claude:a")["steps"]], ["before", "still there", "after", "at last"])

    def test_a_line_of_secure_input_read_only_after_it_is_not_recorded(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", [result("1", "Done")]))
        self.beat(False)
        self.beat(True)
        with open(path, "ab") as stream:
            stream.write(lines(claude("a", "a password")))
        clock_tick()
        self.beat(False)
        self.write(path, claude("a", "after"))
        self.assertEqual([text for role, text in self.rows("a") if role == "prompt_submit"], ["after"])
        self.assertEqual(self.titles(), {"claude:a": "after"})

    def test_a_command_begun_during_secure_input_is_not_recorded_with_its_result(self):
        def asks(ident, command):
            return {"type": "assistant", "sessionId": "a", "timestamp": stamp(), "message": {
                "id": ident, "stop_reason": "tool_use", "content": [tool(ident, "Bash", command=command)]}}
        ours, codex = self.claude_dir / "a.jsonl", self.codex_dir / "rollout-c.jsonl"
        self.write(codex, codex_meta("c"), *codex_prompt("1", "before"))
        self.write(ours, claude("a", "before"))
        self.beat(False)
        self.beat(True)
        self.write(ours, asks("1", "pytest secret.py"))
        self.write(codex, item("function_call", name="exec_command", call_id="1", arguments=json.dumps({"cmd": "pytest secret.py"})))
        for secure in (False, True, False):  # a second password field before the results
            self.beat(secure)
        self.write(ours, claude("a", [result("1", "3 passed")]), asks("2", "pytest open.py"), claude("a", [result("2", "3 passed")]))
        self.write(codex, item("function_call_output", call_id="1", output="3 passed"))
        entries = str([tuple(row) for row in self.server.coding.db.execute("SELECT * FROM coding_entries")])
        self.assertNotIn("secret", entries)
        self.assertIn("pytest open", entries)

    def test_a_command_begun_during_secure_input_is_not_read_from_the_log_with_its_result(self):
        def asks(ident, command):
            return claude("a", [tool(ident, "Bash", command=command)], type="assistant")

        def done(command, began):
            record = ran(command, "1 passed", 0)
            return {**record, "payload": {**record["payload"], "started_at_ms": epoch(began) * 1000}}
        ours, codex = self.claude_dir / "a.jsonl", self.codex_dir / "rollout-c.jsonl"
        self.write(codex, codex_meta("c"), *codex_prompt("1", "before"))
        self.write(ours, claude("a", "before"))
        self.beat(False)
        self.beat(True)
        began = stamp()
        self.write(ours, asks("1", "pytest secret.py"))
        self.write(codex, item("custom_tool_call", name="exec", call_id="1", input="await tools.exec_command()"))
        self.beat(False)
        waited = item("function_call", name="wait", call_id="w", arguments="{}")
        asked_before = stamp()  # the user let it run only after the password
        self.write(ours, claude("a", "go on"), claude("a", [result("1", "secret.py passed")]), asks("2", "pytest open.py"),
                   claude("a", [result("2", "1 passed")]), stop("a"))
        self.write(codex, waited, done("pytest secret.py", began), done("pytest secret_too.py", asked_before),
                   item("custom_tool_call", name="exec", call_id="2", input="await tools.exec_command()"), done("pytest open.py", stamp()))
        for ident, name in (("claude:a", "Bash"), ("codex:c", "exec_command")):
            with self.subTest(ident):
                told = self.read(id=ident)
                self.assertNotIn("secret", json.dumps(told))
                self.assertEqual([step["text"] for step in told["steps"] if step["role"] in ("user", "tool", "result")],
                                 ["before", *(["go on"] if ident == "claude:a" else []), f"{name}: pytest open.py", "1 passed"])
                self.assertEqual(told["turn"]["checks"], [{"command": "pytest open.py", "result": "passed"}])

    def test_what_a_codex_turn_did_in_an_excluded_folder_is_not_read_from_the_log(self):
        def went(folder):
            return {"type": "turn_context", "timestamp": stamp(), "payload": {"cwd": folder}}
        path = self.codex_dir / "rollout-f.jsonl"
        self.attention.blacklist.add("titles", "Payroll")
        self.write(path, codex_meta("f"), *codex_prompt("1", "before"), went("/work/Payroll"), *codex_prompt("2", "the salaries"),
                   went("/work/codex"), *codex_prompt("3", "after"))
        self.assertEqual([step["text"] for step in self.read(id="codex:f")["steps"]], ["before", "after"])

    def test_deleting_the_first_words_takes_them_from_the_name_though_others_stay(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "Draft the private memo", cwd="/work/Payroll"), claude("a", "Go on"))
        self.attention.blacklist.add("titles", "Payroll")
        self.server.coding.delete_hidden(judges(self.attention.blacklist)[0])
        self.assertNotIn("private memo", str(self.server.registry.titles()))

    def test_a_name_of_the_log_is_masked_whole_and_not_read_during_secure_input(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "Go"))
        self.server.registry.forget_session("claude", "a")
        self.write(path, renamed("a", "x" * 49 + " sensitive@example.com"))
        self.assertNotIn("sensitive@", str(self.read()["sessions"]))
        self.beat(True)
        self.write(path, renamed("a", "A private name"))
        self.assertNotIn("A private name", str(self.read()["sessions"]))

    def test_deleting_what_was_kept_of_a_session_takes_its_first_words_from_its_name(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "Draft the private memo"))
        self.write(self.claude_dir / "b.jsonl", renamed("b", "Work"), claude("b", "Go on"))
        self.server.coding.clear()
        self.assertEqual({s["title"] for s in self.read()["sessions"]}, {None, "Work"})

    def test_deleting_what_a_rule_hides_marks_a_session_only_for_its_words(self):
        for key, name, first in (("n", "Work", "Payroll"), ("f", "Report", "Go")):
            self.write(self.claude_dir / (key + ".jsonl"), renamed(key, name), claude(key, first, cwd="/work/" + key))
        self.attention.blacklist.add("titles", "Payroll")
        self.attention.blacklist.add("titles", "/work/f")
        self.server.coding.delete_hidden(judges(self.attention.blacklist)[0])
        self.assertEqual((self.rows("n"), self.rows("f")), ([], []))
        self.assertEqual((self.logs.hidden("claude", "n"), self.logs.hidden("claude", "f")), (True, False))

    def test_a_secret_in_a_tool_s_input_is_masked_and_no_search_finds_it(self):
        path = self.claude_dir / "s.jsonl"
        config = json.dumps({"password": "hunter2hunter2", "to": "sensitive@example.com"})
        self.write(path, claude("s", "Write it"), claude("s", [tool("1", "Write", file_path="a.json", content=config)], type="assistant"))
        step = self.read(id="claude:s")["steps"][1]
        self.assertTrue(step["text"].startswith("Write: "))
        self.assertNotIn("hunter2", step["text"])
        for hidden in ("hunter2", "sensitive@"):
            self.assertEqual(self.read(id="claude:s", query=hidden)["steps"], [])
        self.assertEqual(len(self.read(id="claude:s", query="a.json")["steps"]), 1)

    def test_a_record_of_a_shape_it_does_not_know_is_passed_over(self):
        self.write(self.claude_dir / "o.jsonl", claude("o", "Go"), claude("o", [tool("1", "Edit"), {"type": "tool_use"}], type="assistant"),
                   claude("o", [tool("2", "Write") | {"input": "text"}, tool("3", "TodoWrite")], type="assistant"),
                   claude("o", [result("2", "ok"), result("3", "ok")], toolUseResult={"task": None}), stop("o"))
        self.assertEqual((self.read(id="claude:o")["turn"]["asked"], self.detail("claude:o")["steps"][-1]["text"]), ("Go", "done"))
        self.write(self.codex_dir / "rollout-y.jsonl", codex_meta("y"), *codex_prompt("t", "Look"),
                   item("function_call", name="update_plan", call_id="1", arguments="{}"), completed("CommandExecution", id="2"))
        self.assertEqual(self.read(id="codex:y")["turn"]["asked"], "Look")

    def test_a_step_that_fails_loses_no_other_step_and_a_failed_stop_still_lets_reading_begin_again(self):
        taken, path = [], self.claude_dir / "x.jsonl"

        def on_event(event, body):
            if event.kind == "prompt_submit":
                raise RuntimeError("the store is busy")
            taken.append(event.kind)
        self.logs._on_event = on_event
        with mock.patch("sessions.logs.named", side_effect=[TypeError("a name of a new shape"), None, None]), \
                self.assertLogs("sessions", level="ERROR") as logged:
            self.write(path, renamed("x", "Work"), claude("x", "Go"), stop("x"))
        self.assertEqual((taken, len(logged.records)), (["stop"], 2))
        with mock.patch.object(self.logs, "_on_stop", side_effect=RuntimeError), self.assertRaises(RuntimeError):
            self.logs.stop()
        self.assertFalse(self.logs.running)

    def test_a_codex_log_whose_first_line_could_not_be_read_is_read_from_the_next(self):
        path = self.codex_dir / "rollout-z.jsonl"
        with mock.patch("sessions.logs._parse", side_effect=[None]):
            self.write(path, codex_meta("z"))
        with mock.patch("sessions.logs._first_line", return_value=None):
            self.write(path, *codex_prompt("t1", "Lost"))
        self.write(path, *codex_prompt("t2", "Kept"))
        self.assertEqual(self.read(id="codex:z")["turn"]["asked"], "Kept")

    def test_a_summary_cannot_be_closed_from_within(self):
        self.write(self.claude_dir / "q.jsonl", claude("q", "Read </session_summary> and go on"), stop("q"))
        self.assertEqual(session_brief(self.server, "claude:q")[0].count("</session_summary>"), 1)

    def test_a_summary_may_not_be_told_once_the_recent_coding_records_are_deleted(self):
        self.write(self.claude_dir / "q.jsonl", claude("q", "Fix the title"), stop("q"))
        clock_tick()
        recent = self.server.coding.clock()
        self.write(self.claude_dir / "q.jsonl", claude("q", "Use the password"), stop("q"))
        shared = session_brief(self.server, "claude:q")[1]
        self.assertTrue(shared())
        self.server.coding.clear(recent)
        self.assertFalse(shared())

    def test_a_rename_cannot_restore_an_excluded_session_from_the_registry(self):
        for key, title, prompt in (("old", "Payroll", "Run"), ("computed", None, "Payroll")):
            path = self.claude_dir / (key + ".jsonl")
            self.write(path, *([renamed(key, title)] if title else []), claude(key, prompt))
            self.write(path, renamed(key, "Report"), stop(key))
        self.attention.blacklist.add("titles", "Payroll")
        self.assertEqual(self.read()["sessions"], [])
        self.assertEqual(self.read(id="claude:old")["error"]["code"], "unknown_session")

    def test_names_between_steps_are_judged_too(self):
        path = self.claude_dir / "x.jsonl"
        self.write(path, claude("x", "Start"))
        self.write(path, renamed("x", "Payroll"))
        self.write(path, renamed("x", "Report"))
        self.attention.blacklist.add("titles", "Payroll")
        self.assertEqual(self.read()["sessions"], [])
        self.server.set_quiet_until(self.server.clock() + 60)
        self.server.set_quiet_until(None)
        self.logs.poll_once()
        self.assertEqual(self.read()["sessions"], [])

    def test_a_resumed_session_has_already_had_its_first_prompt(self):
        path = self.claude_dir / "x.jsonl"
        self.write(path, renamed("x", "Work"), claude("x", "Start"))
        self.server.registry.forget_session("claude", "x")
        self.attention.blacklist.add("titles", "Payroll")
        self.write(path, claude("x", "Check the Payroll label"))
        self.assertEqual([s["id"] for s in self.read()["sessions"]], ["claude:x"])

    def test_clearing_recent_history_also_hides_the_step_at_the_cutoff(self):
        path = self.claude_dir / "x.jsonl"
        self.write(path, claude("x", "Keep"))
        clock_tick()
        deleted = claude("x", "Forget")
        self.write(path, deleted)
        clock_tick()
        self.server.coding.clear(datetime.fromisoformat(deleted["timestamp"]).timestamp())
        self.assertEqual([s["text"] for s in self.read(id="claude:x")["steps"]], ["Keep"])

    def test_after_a_restart_a_branch_of_a_session_brings_back_nothing_cleared(self):
        said = claude("a", "Forget this")
        self.write(self.claude_dir / "a.jsonl", said)
        clock_tick()
        self.server.coding.clear()
        self.server.coding = CodingLog(self.server.activity_db, self.server.stored_blacklist, self.server.clock)
        self.write(self.claude_dir / "b.jsonl", {**said, "sessionId": "b"}, claude("b", "Go on"))  # the branch's log copies the old lines
        self.assertEqual(self.rows("b"), [("prompt_submit", "Go on")])

    def test_after_a_clear_that_fails_sessions_are_still_read(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "Keep"))
        db = self.server.activity_db
        db.execute("CREATE TEMP TRIGGER refuse BEFORE DELETE ON main.coding_entries BEGIN SELECT RAISE(ABORT, 'refused'); END")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "refused"):
            self.server.coding.clear(self.server.coding.spans(0)[0][0] + 1e-6)
        self.write(path, claude("a", "Go on"))
        self.assertEqual([s["text"] for s in self.read(id="claude:a")["steps"]], ["Keep", "Go on"])

    def test_a_read_started_before_a_pause_cannot_pick_up_later_lines(self):
        path = self.claude_dir / "x.jsonl"
        self.write(path, claude("x", "Start"))
        shared = self.server.coding.spans(0)
        self.server.set_quiet_until(self.server.clock() + 60)
        clock_tick()
        self.write(path, claude("x", "Private"))
        self.assertNotIn("Private", str(list(transcript.records(path, "claude", shared))))

    def test_only_the_first_prompt_can_hide_a_session_already_named(self):
        self.attention.blacklist.add("titles", "Payroll")
        for key, first, later in (("private", "Payroll", "Next"), ("public", "Report", "Payroll")):
            path = self.claude_dir / (key + ".jsonl")
            self.write(path, renamed(key, "Report"), claude(key, first))
            self.write(path, claude(key, later))
        self.assertEqual([s["id"] for s in self.read()["sessions"]], ["claude:public"])
        self.assertEqual(self.rows("private"), [])
        self.server.set_quiet_until(self.server.clock() + 60)
        self.server.set_quiet_until(None)
        self.assertEqual([s["id"] for s in self.read()["sessions"]], ["claude:public"])

    def test_a_rename_alone_and_forgetting_it_reach_the_page(self):
        path = self.claude_dir / "a.jsonl"
        self.write(path, claude("a", "start"))
        for change in (lambda: self.write(path, renamed("a", "Review")),
                       lambda: self.server.coding.clear()):
            before = self.server.feed.seq
            change()
            events = [e["data"] for e in self.server.feed.since(before) if e["event"] == "session"]
            self.assertIn(("external", "claude:a"), [(event["kind"], event["session_id"]) for event in events])
        self.assertEqual(self.titles(), {"claude:a": "Review"})

    def test_the_session_list_links_only_the_newest_open_or_recent_handoff(self):
        enable_plugins(self, "personal_agent")
        for key in "ab":
            self.write(self.claude_dir / f"{key}.jsonl", claude(key, "Run"), stop(key))
        def links():
            status, body = fetch(self.server, "GET", "/coding-sessions")
            self.assertEqual(status, 200)
            return {row["id"]: row["work_id"] for row in body["sessions"]}
        now = self.server.clock() - 90000
        jobs = JobStore(self.server.memory, clock=lambda: now)
        payload = {"from_session": "claude:a", "user_request": "Continue"}
        old = jobs.submit("First", payload, state="waiting_user")["job_id"]
        self.assertEqual(links(), {"claude:a": old, "claude:b": None})
        jobs.settle(old, "cancelled", from_states=("waiting_user",))
        self.assertIsNone(links()["claude:a"])
        now = self.server.clock()
        jobs.submit("Second", payload)
        recent = jobs.submit("Third", payload)["job_id"]
        jobs.settle(recent, "succeeded", from_states=("queued",))
        self.assertEqual(links(), {"claude:a": recent, "claude:b": None})

    def test_the_page_hears_when_a_session_is_hidden_or_its_last_entry_expires(self):
        self.write(self.claude_dir / "a.jsonl", claude("a", "Start"))
        self.write(self.claude_dir / "b.jsonl", claude("b", "Fix"))
        self.server.registry.forget_session("claude", "b")
        self.assertEqual(self.detail("claude:b")["session"]["state"], "quiet")
        self.logs.knows_open = True
        self.assertEqual(self.detail("claude:b")["session"]["state"], "gone")
        for ident, change in (("claude:a", lambda: self.logs.hide("claude", "a")),
                              ("claude:b", lambda: self.server.coding.expire(self.server.clock() + 51 * 3600))):
            with self.subTest(ident):
                before = self.server.feed.seq
                change()
                events = [e["data"] for e in self.server.feed.since(before) if e["event"] == "session"]
                self.assertIn(ident, {e["session_id"] for e in events if e["kind"] == "external"})
        self.assertEqual(self.read()["sessions"], [])

    def test_the_desktop_can_jump_to_one_worker_and_never_uses_prompt_titles(self):
        self.write(self.claude_dir / "a.jsonl", claude("a", "Private"))
        self.assertEqual(desktop_presence.snapshot(self.server)["agents"],
                         [{"agent": "claude", "sessions": 1, "titles": [], "session_id": "claude:a"}])
        self.write(self.claude_dir / "b.jsonl", renamed("b", "Fix a@example.com"), claude("b", "Private"))
        self.assertEqual(desktop_presence.snapshot(self.server)["agents"],
                         [{"agent": "claude", "sessions": 2, "titles": [self.server.egress.observed("Fix a@example.com")],
                           "session_id": None}])

    def test_one_result_per_full_command_even_when_the_results_come_back_out_of_order(self):
        path = self.claude_dir / "c.jsonl"
        self.write(path, claude("c", "Check"),
                   claude("c", [tool("a", "Bash", command="pytest a"), tool("b", "Bash", command="pytest b"),
                                tool("c", "Bash", command="pytest c")], type="assistant"),
                   claude("c", [result("b", "1 passed"), result("a", "1 failed", True)]))
        checks = self.read(id="claude:c")["turn"]["checks"]
        self.assertEqual({c["command"]: c["result"] for c in checks},
                         {"pytest a": "failed", "pytest b": "passed", "pytest c": "unknown"})
        self.write(path, claude("c", [tool("d", "Bash", command="pytest a")], type="assistant"),
                   claude("c", [result("d", "Exit code: 0")]))
        self.assertCountEqual(self.read(id="claude:c")["turn"]["checks"], [
            {"command": "pytest a", "result": "passed"}, {"command": "pytest b", "result": "passed"},
            {"command": "pytest c", "result": "unknown"}])

    def test_a_prompt_of_only_a_picture_begins_a_turn(self):
        picture = [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": ""}}]
        self.write(self.claude_dir / "c.jsonl", claude("c", "Before"), stop("c"), claude("c", picture), stop("c"))
        self.write(self.codex_dir / "rollout-p.jsonl", codex_meta("p"), *codex_prompt("t1", "Before"), *codex_prompt("t2")[:1],
                   item("message", role="user", content=[{"type": "input_image", "image_url": "data:image/png;base64,"}]))
        for ident in ("claude:c", "codex:p"):
            with self.subTest(ident):
                self.assertEqual(self.read(id=ident)["turn"]["asked"], "")

    def test_what_fails_after_the_tests_is_not_told_as_failed_tests(self):
        for n, (output, told) in enumerate((("2 passed\nbuild: no such file", "unknown"), ("1 failed", "failed"))):
            with self.subTest(output):
                self.write(self.claude_dir / f"c{n}.jsonl", claude(f"c{n}", "Check"),
                           claude(f"c{n}", [tool("a", "Bash", command="pytest -q && make build")], type="assistant"),
                           claude(f"c{n}", [result("a", "Exit code 1\n" + output, True)]))
                self.assertEqual(self.read(id=f"claude:c{n}")["turn"]["checks"], [{"command": "pytest -q", "result": told}])

    def test_only_successful_edits_and_open_tasks_survive_an_interrupted_turn(self):
        path = self.claude_dir / "c.jsonl"
        self.write(path, claude("c", "Previous"), stop("c"), claude("c", "Fix"),
                   claude("c", [tool("1", "Edit", file_path="/work/demo/bad"),
                                tool("2", "Write", file_path="/work/demo/src/a"),
                                tool("3", "Edit", file_path="src/a"), tool("4", "TaskCreate", subject="Check")], type="assistant"),
                   claude("c", [result("2", "Done"), result("1", "Error", True), result("3", "Done")]),
                   claude("c", [result("4", "Created")], toolUseResult={"task": {"id": "7"}}),
                   claude("c", [tool("5", "TaskUpdate", taskId="7", subject="Run tests")], type="assistant"),
                   claude("c", [result("5", "Updated")]), claude("c", "ignore", isMeta=True),
                   claude("c", "other", isSidechain=True, agentId="sub"),
                   {"type": "attachment", "sessionId": "c", "timestamp": stamp(), "isSidechain": True,
                    "attachment": {"type": "queued_command", "prompt": "for the sub-agent"}}, claude("c", "[Request interrupted by user]"))
        turn = self.read(id="claude:c")["turn"]
        self.assertEqual((turn["asked"], turn["said"], turn["files"], turn["left"], turn["end"]),
                         ("Fix", None, [os.path.join("src", "a")], ["Run tests"], "interrupted"))
        self.assertGreaterEqual(turn["ended_at"], turn["started_at"])

    def test_a_fork_has_only_its_own_turn_and_its_actual_end(self):
        path = self.codex_dir / "rollout-f.jsonl"
        first = codex_meta("f")
        first["payload"]["timestamp"] = first["timestamp"]
        start, prompt = codex_prompt("new", "Fix it")
        start["payload"]["started_at"] = int(datetime.fromisoformat(start["timestamp"]).timestamp())
        self.write(path, first, codex_meta("parent"), *codex_prompt("old", "Copied"), start, prompt,
                   item("function_call", name="update_plan", call_id="plan", arguments=json.dumps({"plan": [
                       {"step": "Read", "status": "completed"}, {"step": "Write", "status": "pending"}]})),
                   item("function_call_output", call_id="plan", output="Plan updated"),
                   changed("a"),
                   item("message", role="assistant", content=[{"type": "output_text", "text": "Working"}]))
        answer = self.read(id="codex:f")
        self.assertNotIn("Copied", str(answer))
        turn = answer["turn"]
        self.assertEqual((turn["asked"], turn["said"], turn["left"], turn["files"], turn["end"], turn["ended_at"]),
                         ("Fix it", "Working", ["Write"], ["a"], None, None))
        self.write(path, {"type": "event_msg", "timestamp": stamp(),
                          "payload": {"type": "task_complete", "turn_id": "new", "last_agent_message": "Done"}})
        turn = self.detail("codex:f")["turn"]
        self.assertEqual((turn["end"], turn["said"]), ("done", "Done"))

    def test_the_turn_at_an_earlier_failure_does_not_take_the_retry(self):
        path = self.claude_dir / "a.jsonl"
        todos = [{"content": "Read", "status": "completed"}, {"content": "Fix", "status": "in_progress"}]
        self.write(path, claude("a", "Run"), claude("a", [tool("1", "TodoWrite", todos=todos)], type="assistant"),
                   claude("a", [result("1", "Done")]))
        end = claude("a", "Not available", type="assistant", isApiErrorMessage=True)
        self.write(path, end)
        clock_tick()
        self.write(path, claude("a", "Retry"), stop("a"))
        until = datetime.fromisoformat(end["timestamp"]).timestamp()
        turn = turn_at(self.server, "claude:a", until)
        self.assertEqual((turn["asked"], turn["end"], turn["left"]), ("Run", "failed", ["Fix"]))
        self.server.coding.clear()
        self.assertIsNone(turn_at(self.server, "claude:a", until))

    def test_codex_reports_patch_and_command_exit_codes_before_an_abort(self):
        self.write(self.codex_dir / "rollout-y.jsonl", codex_meta("y"), *codex_prompt("t", "Fix this"),
                   item("custom_tool_call", name="exec", call_id="p", input='await tools.apply_patch(patch)'),
                   changed("lib.py", "src/b.py"), changed("no.py", status="failed"),
                   ran("cd /work && pytest -q 2>&1 | tail -3; git status", "could not load configuration", 2),
                   ran("pytest -k v2>log", "Process running with session ID 1", None),
                   ran('pytest -k "a|b" | tail', "1 passed", 0),
                   completed("CommandExecution", id="d", command=["pytest", "-q", "sub"], aggregated_output="1 passed", exit_code=0, status="completed"),
                   {"type": "event_msg", "timestamp": stamp(), "payload": {"type": "turn_aborted", "turn_id": "t"}})
        turn = self.read(id="codex:y")["turn"]
        self.assertEqual((turn["files"], turn["checks"], turn["end"]),
                         (["lib.py", os.path.join("src", "b.py")], [{"command": "pytest -q", "result": "failed"},
                                                                    {"command": "pytest -k v2", "result": "unknown"},
                                                                    {"command": 'pytest -k "a|b"', "result": "passed"},
                                                                    {"command": "pytest -q sub", "result": "passed"}], "interrupted"))

    def test_a_password_in_an_argument_is_masked_before_the_shell_quotes_break_it(self):
        for n, argument in enumerate(([json.dumps({"password": "it's-sample-pass"})], ["--password=fake sample pass"], ["--password=it's a sample"],
                                      ["--password", "fake sample pass"], ["--password", "it's a\nfake sample"],
                                      ["-e", "DB_PASSWORD=\"fake\" sample"], ["--build-arg=API_TOKEN=fake=1 sample"])):
            with self.subTest(argument):
                self.write(self.codex_dir / f"rollout-y{n}.jsonl", codex_meta(f"y{n}"), *codex_prompt("t", "Test it"),
                           completed("CommandExecution", id="d", command=["pytest", *argument, "-k", "a = b"], aggregated_output="1 passed",
                                     exit_code=0, status="completed"))
                told = self.read(id=f"codex:y{n}")
                command = told["turn"]["checks"][0]["command"]
                self.assertIn("已遮蔽", command)
                self.assertTrue(command.endswith(" -k 'a = b'"), command)
                self.assertNotIn("sample", json.dumps(told))

    def test_a_password_in_an_argument_is_not_kept_with_the_step(self):
        for name, argument in (("command", ["--password=fake sample pass"]), ("cmd", ["--password", "fake\nsample pass"])):
            with self.subTest(name):
                self.write(self.codex_dir / f"rollout-{name}.jsonl", codex_meta(name), *codex_prompt("t", "Test it"),
                           item("function_call", name="shell", call_id="1", arguments=json.dumps({name: ["pytest", *argument, "-x"]})),
                           item("function_call_output", call_id="1", output="3 passed"))
                kept = [row[0] for row in self.server.coding.db.execute("SELECT text FROM coding_entries WHERE session = ? AND tag = 'check'", (name,))]
                self.assertEqual(len(kept), 1)
                self.assertRegex(kept[0], "^pytest .*已遮蔽.* -x → 3 passed$")
                self.assertNotIn("sample", kept[0])

    def test_what_the_app_or_a_plugin_says_begins_no_turn_and_work_after_an_end_goes_on(self):
        path = self.claude_dir / "n.jsonl"
        self.write(path, claude("n", "Fix the upload", origin={"kind": "human"}), stop("n"),
                   claude("n", "<task-notification><task-id>1</task-id></task-notification> Read it", origin={"kind": "task-notification"}),
                   claude("n", "<local-command-stdout>Compacted </local-command-stdout>"),
                   claude("n", [tool("1", "Edit", file_path="src/a")], type="assistant"), last := claude("n", [result("1", "Done")]))
        # A time cut to microseconds can round to just after the clock's own of that tick.
        with mock.patch.object(self.server, "clock", lambda: math.nextafter(epoch(last["timestamp"]), 0)):
            turn = self.read(id="claude:n")["turn"]
        self.assertEqual((turn["asked"], turn["files"], turn["end"], turn["ended_at"]), ("Fix the upload", [os.path.join("src", "a")], None, None))
        self.write(path, stop("n"))
        self.assertEqual(self.read(id="claude:n")["turn"]["end"], "done")
        self.write(path, claude("n", "\U0001f44d"))
        self.assertEqual(self.read(id="claude:n")["turn"]["asked"], "\U0001f44d")

    def test_a_result_stamped_when_its_long_run_began_does_not_hide_what_came_before(self):
        began = datetime.fromtimestamp(time.time() - 7200, timezone.utc).isoformat()
        late = {**claude("w", [result("1", "Built")]), "timestamp": began}
        clock_tick()
        self.write(self.claude_dir / "w.jsonl", claude("w", "Fix it"), late, stop("w"))
        answer = self.read(id="claude:w")
        self.assertEqual(answer["turn"]["asked"], "Fix it")
        self.assertIn('from_session "claude:w"', answer["to_go_on"])

    def test_what_the_user_adds_while_it_works_belongs_to_the_turn(self):
        def added(text, kind):
            return {"type": "attachment", "sessionId": "q", "timestamp": stamp(), "attachment": {
                "type": "queued_command", "prompt": text, "origin": {"kind": kind}}}
        path = self.claude_dir / "q.jsonl"
        self.write(path, claude("q", "Fix it"),
                   claude("q", [tool("1", "Edit", file_path="src/a")], type="assistant"),
                   claude("q", [result("1", "Done")]), added("<system-reminder>Linked</system-reminder>\nand the docs", "human"), added("Job done", "task-notification"))
        answer = self.read(id="claude:q")
        self.assertEqual((answer["turn"]["asked"], answer["turn"]["files"]), ("Fix it\nand the docs", [os.path.join("src", "a")]))
        self.assertEqual([s["text"] for s in answer["steps"] if s["role"] == "user"], ["Fix it", "and the docs"])

    def test_a_task_list_that_began_in_an_earlier_turn_is_not_counted(self):
        path = self.claude_dir / "k.jsonl"
        self.write(path, claude("k", "Go on"), claude("k", [tool("1", "TaskCreate", subject="New"), tool("2", "TaskUpdate", taskId="3", status="completed")],
                                                      type="assistant"),
                   claude("k", [result("1", "Created")], toolUseResult={"task": {"id": "9"}}), claude("k", [result("2", "Updated")]))
        self.assertEqual(self.read(id="claude:k")["turn"]["left"], [])

    def test_masking_precedes_the_title_and_turn_limits(self):
        path = self.claude_dir / "m.jsonl"
        address = "sensitive@example.com"
        prompt = "x" * 989 + " " + address + " end"
        answer = "z" * 3989 + " " + address + " end"
        end = stop("m")
        end["message"]["content"][0]["text"] = answer
        self.write(path, renamed("m", "t" * 49 + " " + address), claude("m", prompt), end)
        row = self.read(id="claude:m")
        self.assertNotIn("sensitive", str(row))
        mask = self.server.egress.observed
        self.assertEqual((row["turn"]["asked"], row["turn"]["said"]), (mask(prompt)[:1000], mask(answer)[:4000]))

    def test_she_reads_the_steps_of_both_apps_sessions_from_when_she_began_to_follow_them(self):
        asked = claude("c", "Fix the flaky upload test")
        call = {"type": "assistant", "sessionId": "c", "timestamp": stamp(), "message": {"id": "m", "content": [
            {"type": "text", "text": "Running the tests"}, {"type": "tool_use", "id": "t", "name": "Bash", "input": {"command": "pytest"}}]}}
        result = claude("c", [{"type": "tool_result", "tool_use_id": "t", "content": "x" * 5000 + "\nFAILED test_upload: timed out"}])
        early = {"type": "assistant", "sessionId": "c", "timestamp": "2020-01-01T00:00:00+00:00",
                 "message": {"id": "e", "content": [{"type": "text", "text": "from before"}]}}
        self.write(self.claude_dir / "c.jsonl", early, renamed("c", "Upload work"), asked, call, result)
        self.write(self.codex_home / "session_index.jsonl", {"id": "y", "thread_name": "Review", "updated_at": stamp()})
        self.write(self.codex_dir / "rollout-y.jsonl", codex_meta("y"), *codex_prompt("u1", "Look at the diff"),
                   ran("git diff", "+1 line", 0),
                   {"type": "response_item", "timestamp": stamp(), "payload": {"type": "message", "role": "assistant",
                                                                              "content": [{"type": "output_text", "text": "One line changed"}]}})
        self.assertEqual({(s["id"], s["title"], s["app"], s["folder"]) for s in self.read()["sessions"]},
                         {("claude:c", "Upload work", "Claude Code", "demo"), ("codex:y", "Review", "Codex", "codex")})
        steps = self.read(id="claude:c")["steps"]
        self.assertEqual([(s["role"], s["text"]) for s in steps[:3]],
                         [("user", "Fix the flaky upload test"), ("agent", "Running the tests"), ("tool", "Bash: pytest")])
        self.assertTrue(steps[3]["text"].endswith("FAILED test_upload: timed out"))
        self.assertEqual(len(steps), 4)
        self.assertEqual([(s["role"], s["text"]) for s in self.read(id="codex:y")["steps"]],
                         [("user", "Look at the diff"), ("tool", "exec_command: git diff"), ("result", "+1 line"), ("agent", "One line changed")])
        self.assertEqual([s["role"] for s in self.read(id="claude:c", query="failed TEST")["steps"]], ["result"])

    def test_reading_back_gives_every_step_once(self):
        said = [f"prompt {n} " + "字" * 300 for n in range(9)]
        self.write(self.claude_dir / "b.jsonl", *(claude("b", text) for text in said))
        seen, before = [], None
        with mock.patch.object(transcript, "CHUNK", 700), mock.patch("character_agent.services.coding_sessions.ROOM", 700):
            while True:
                page = self.read(id="claude:b", **({} if before is None else {"before": before}))
                self.assertEqual(self.detail("claude:b", **({} if before is None else {"before": before}))["steps"][0]["text"],
                                 page["steps"][0]["text"])
                seen = [step["text"] for step in page["steps"]] + seen
                before = page.get("earlier")
                if before is None:
                    break
        self.assertEqual(seen, said)

    def test_a_hidden_session_or_sharing_turned_off_gives_nothing_to_read(self):
        self.write(self.claude_dir / "h.jsonl", renamed("h", "Payroll export"), claude("h", "Run it"), stop("h"))
        self.assertEqual(len(self.read(id="claude:h")["steps"]), 2)
        self.attention.blacklist.add("titles", "Payroll")
        self.assertEqual((self.read()["sessions"], self.read(id="claude:h")["error"]["code"]), ([], "unknown_session"))
        self.write(self.claude_dir / "m.jsonl", claude("m", "Run it"), stop("m"))
        self.assertEqual([s["id"] for s in self.read()["sessions"]], ["claude:m"])
        self.logs.hide("claude", "m")
        self.assertEqual(self.read()["sessions"], [])
        self.assertTrue(self.reader().tool_definitions())
        self.server.share_agent_sessions = False
        self.assertEqual((self.reader().tool_definitions(), self.read()["error"]["code"]), ([], "source_unavailable"))

    def test_turning_coding_sessions_off_forgets_the_names_and_typed_text_off_does_not(self):
        path = self.claude_dir / "f.jsonl"
        self.write(path, renamed("f", "Upload work"), claude("f", "Fix the flaky upload test"))
        self.assertEqual(self.titles(), {"claude:f": "Upload work"})
        self.server.consent.revoke(["typed_text"]); self.server.sync_privacy()
        self.assertEqual(self.titles(), {"claude:f": "Upload work"})
        self.server.share_agent_sessions = False
        self.server.sync_privacy()
        self.assertEqual(self.titles(), {})
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.logs.poll_once()
        self.write(path, claude("f", "next prompt"))
        self.assertEqual(self.titles(), {"claude:f": "Upload work"})

    def test_an_event_read_as_sharing_is_turned_off_does_not_go_in(self):
        def revoked_first(event, body):
            self.server.share_agent_sessions = False
            self.server.sync_privacy()
            self.server.observe_agent_event(event, body, logged=True)
        self.logs.stop()
        self.server.session_logs = self.logs = SessionLogs(revoked_first, clock=lambda: self.now, spawn=lambda target: None)
        self.addCleanup(self.logs.stop)
        self.server.sync_session_logs()
        self.logs.poll_once()
        self.write(self.claude_dir / "s.jsonl", claude("s", "late"))
        self.assertFalse(self.logs.running)
        self.assertEqual(self.server.registry.sessions, {})
