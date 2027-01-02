from concurrent.futures import Future, ThreadPoolExecutor
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.harness import stdio  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import fingerprint  # noqa: E402
from sessions.events import DETAIL_MAX  # noqa: E402
from sessions.own import LOOK_ONLY, ClaudeBackend, CodexBackend, OwnSession, SessionManager, SessionRun, real_argv  # noqa: E402
from character_agent.harness.stdio import on_loop  # noqa: E402
from infra.store import open_store  # noqa: E402
from infra.tokens import write_secret  # noqa: E402
from support import FakeProcess, exists, kill, program, wait_for  # noqa: E402
from tool_gateway.computer_use import ComputerControlConfig, SERVER_NAME  # noqa: E402

HOOK = "hook-token"


def script_argv(script):
    return lambda *_, **__: [sys.executable, "-c", script]


class OwnSessionTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.folder = self.tmp.name
        self.broker = ApprovalBroker()
        self.announced = []

    def manager(self, argv=None):
        manager = SessionManager(self.broker, self.announced.append, Path(self.folder), "http://127.0.0.1:1", HOOK,
                                 store=open_store(Path(self.folder) / "own.sqlite"),
                                 **({"argv": argv} if argv is not None else {}))
        self.addCleanup(manager.store.close)
        self.addCleanup(manager.close, 0)
        return manager

    def wait(self, predicate, timeout=5.0):
        if not wait_for(predicate, timeout):
            self.fail("timed out")


class ReadOnlyTest(OwnSessionTestCase):
    def test_a_session_that_only_looks_is_told_so_once_and_claude_judges_what_to_ask(self):
        manager = self.manager(script_argv(ECHOES))
        self.assertNotIn("permissions", json.loads(manager.settings_path.read_text(encoding="utf-8")))
        for mode, told in (("read_only", "look at it" + LOOK_ONLY), ("workspace_write", "look at it")):
            with self.subTest(mode):
                session = manager.create("claude", self.folder, "look at it", mode=mode)
                self.wait(lambda: not session.busy)
                self.assertEqual(session.last_line, told[-200:])
                self.assertEqual([line["text"] for line in manager.lines(session.session_id, 0)[0]], ["look at it"])
                manager.message(session.session_id, "and this")
                self.wait(lambda: not session.busy)
                self.assertEqual(session.last_line, "and this")


class TurnTest(OwnSessionTestCase):
    def test_two_sessions_starting_on_a_key_both_resume_on_sign_in(self):
        manager = self.manager()
        first, second = (OwnSession("claude", self.folder, name) for name in ("a", "b"))
        writing, written = threading.Event(), threading.Event()

        def overlap(path, text):
            if text == first.session_id:
                writing.set()
                written.wait(0.2)
            write_secret(path, text)
            written.set()

        with patch("sessions.own.write_secret", overlap), ThreadPoolExecutor(2) as pool:
            started = pool.submit(manager.ran_on_key, first, {"apiKeyHelper": "print-key"})
            self.assertTrue(writing.wait(2))
            manager.ran_on_key(second, {"apiKeyHelper": "print-key"})
            started.result()
        self.assertEqual([manager.ran_on_key(session, None) for session in (first, second)], [True, True])

    def test_one_echo_leaves_substrings_and_duplicates_for_the_next_turn(self):
        manager, heard = self.manager(), []
        with patch("sessions.own.CodexBackend", FakeProcess):
            session = manager.create("codex", self.folder, "begin", mode="workspace_write")
        session.backend.steerable = True
        for i, words in enumerate(("run tests", "tests", "run tests")):
            self.assertTrue(manager.steer(session, words, lambda i=i: heard.append(i)))
        manager.read(session, "begin")
        manager.read(session, "run tests")
        self.assertEqual(heard, [0])
        manager.interrupt(session.session_id)
        manager.turn_ended(session, "interrupted", None)
        manager.message(session.session_id, "continue")
        self.assertEqual(session.backend.sent[-1], "tests\n\nrun tests\n\ncontinue")
        self.assertEqual(heard, [0, 1, 2])

    def test_a_restart_keeps_the_words_the_engine_has_not_read_and_none_of_a_job(self):
        def restart():
            manager.close(0)
            manager.store.close()
            return self.manager()

        manager = self.manager()
        with patch("sessions.own.CodexBackend", FakeProcess):
            session, job, ended = (manager.create("codex", self.folder, "begin", mode="workspace_write", run=run)
                                   for run in (None, SessionRun("job"), None))
            for own, added in ((session, ("tests", "run tests", "tests", "lint")), (job, ("the job's",)), (ended, ("too late",))):
                own.backend.steerable = True
                for words in added:
                    self.assertTrue(manager.steer(own, words))
            manager.read(session, "tests")
            manager.turn_ended(ended, "interrupted", None)
            ended.backend = None
            with patch("sessions.own.CodexBackend", side_effect=OSError):
                self.assertEqual(manager.message(ended.session_id, "her work", SessionRun("job")), "failed")
            shown = manager.lines(session.session_id, 0)
            manager = restart()
            self.assertEqual(manager.lines(session.session_id, 0), shown)
            for own, told in ((session, "run tests\n\ntests\n\nlint\n\ncontinue"), (job, "continue"), (ended, "continue")):
                self.assertEqual(manager.message(own.session_id, "continue"), "started")
                self.assertEqual(manager.sessions[own.session_id].backend.sent, [told])
            manager = restart()
            self.assertEqual(manager.message(session.session_id, "one more"), "started")
            self.assertEqual(manager.sessions[session.session_id].backend.sent, ["one more"])

    def test_a_claude_command_goes_alone_and_the_unread_words_wait_for_the_next_message(self):
        manager = self.manager()
        with patch("sessions.own.ClaudeBackend", FakeProcess):
            session = manager.create("claude", self.folder, "begin", mode="workspace_write")
        session.backend.steerable = True
        self.assertTrue(manager.steer(session, "run tests"))
        manager.turn_ended(session, "interrupted", None)
        sent = session.backend.sent
        for words, prompt in (("/compact keep the plan", "/compact keep the plan"),
                              ("/Users/me/notes.md is new", "run tests\n\n/Users/me/notes.md is new")):
            del sent[:]
            self.assertEqual(manager.message(session.session_id, words), "started")
            self.assertEqual(sent, [prompt])
            manager.turn_ended(session, "completed", "done")

    def test_a_failed_codex_follow_up_reports_its_masked_error(self):
        manager = self.manager(script_argv(WAITING_CODEX))
        with patch("sessions.own.CodexBackend", FakeProcess):
            session = manager.create("codex", self.folder, "first", mode="workspace_write")
        manager.add_line(session, "agent", "previous task succeeded")
        manager.turn_ended(session, "completed", "previous task succeeded")
        manager.approval_mode = lambda: "ask"
        manager.message(session.session_id, "more")
        self.wait(lambda: session.last_line == "at it")
        secret = "sk-ant-api03-" + "A1b2C3d4" * 6
        turn = {"id": "1", "status": "failed", "error": {"message": "quota exhausted for " + secret}}
        session.backend.handle(("turn/completed", {"threadId": "t", "turn": turn}, None))
        detail = manager.last_text(session.session_id)
        self.assertIn("quota exhausted", detail)
        self.assertNotIn(secret, detail)
        self.assertEqual((session.state, session.last_line, self.announced[-1]["detail"]), ("error", detail, detail))
        self.assertEqual(manager.lines(session.session_id, 0)[0][-1]["role"], "error")

    def test_a_codex_turn_ends_with_its_own_thread_and_a_sub_agents_change_is_still_shown(self):
        manager = self.manager(script_argv(CODEX_WITH_A_SUB_AGENT))
        session = manager.create("codex", self.folder, "x", mode="workspace_write")
        self.wait(self.broker.pending)
        [card] = self.broker.pending()
        self.assertEqual((card["tool_summary"], session.busy, session.backend.turn_id), ("update /p/a.py\n+1", True, "main"))
        self.broker.decide(card["request_id"], card["generation"], "allow")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", "the whole report"))
        self.assertEqual([line["text"] for line in manager.lines(session.session_id, 0)[0]], ["x", "fileChange", "the whole report"])

    def test_a_stop_while_claude_runs_a_tool_is_no_error(self):
        manager = self.manager(script_argv(CLAUDE_AT_A_TOOL))
        session = manager.create("claude", self.folder, "x", mode="workspace_write")
        self.wait(lambda: session.state == "running_tool")
        manager.interrupt(session.session_id)
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, self.announced), ("idle", []))

    def test_a_stop_leaves_the_words_the_engine_has_not_read_to_the_next_message(self):
        for target, script in (("claude", CLAUDE_WITH_A_QUEUE), ("codex", CODEX_WITH_A_QUEUE)):
            with self.subTest(target):
                manager = self.manager(script_argv(script))
                session = manager.create(target, self.folder, "x", mode="workspace_write")
                texts = lambda role: [line["text"] for line in manager.lines(session.session_id, 0)[0] if line["role"] == role]  # noqa: E731
                self.wait(lambda: session.state == "running_tool")
                self.assertEqual(manager.message(session.session_id, "make it blue"), "joined")
                self.wait(lambda: len(texts("tool")) == 2)  # it read that when its first command ended
                self.assertEqual(manager.message(session.session_id, "and round"), "joined")
                manager.interrupt(session.session_id)
                self.wait(lambda: not session.busy)
                for said, told in (("go on", "and round\n\ngo on"), ("one more", "one more")):
                    self.assertEqual(manager.message(session.session_id, said), "started")
                    self.wait(lambda: not session.busy)
                    self.assertEqual((session.state, session.last_line), ("done", "did " + told))
                self.assertEqual(texts("user"), ["x", "make it blue", "and round", "go on", "one more"])
                manager.close(0)
                manager.store.close()

    def test_a_stop_ends_what_the_turn_and_its_sub_agents_run_and_nothing_an_earlier_turn_left(self):
        interrupts = ["interrupted a1", "interrupted t2"]
        for lists, ended in ((True, ["ended make", "ended part", "ended watch"]), (False, [])):  # an older Codex cannot list them
            with self.subTest(lists=lists):
                log = Path(self.folder) / "log"
                log.write_text("", encoding="utf-8")
                script = CODEX_WITH_SERVERS.replace('ends("t1", "completed")', 'ends("t1", "failed")')
                manager = self.manager(script_argv(script.replace("LISTS = True", f"LISTS = {lists}")))
                session = manager.create("codex", self.folder, "x", mode="workspace_write")
                self.wait(lambda: not session.busy)
                manager.message(session.session_id, "more")
                self.wait(lambda: manager.lines(session.session_id, 0)[0][-1]["text"] == "watch")
                manager.interrupt(session.session_id)
                done = lambda: log.read_text(encoding="utf-8").splitlines()  # noqa: E731
                self.wait(lambda: {*ended, *interrupts} <= {*done()} and not session.busy)
                self.assertEqual((sorted(done()), session.state), (ended + interrupts, "idle"))
                manager.close(0)
                manager.store.close()

    def test_a_user_can_start_another_codex_turn_while_a_helper_works(self):
        manager = self.manager(script_argv(CODEX_WITH_SERVERS))
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: not session.busy or session.state == "subagent")
        backend = session.backend
        manager.approval_mode = lambda: "ask"
        manager.approval_mode_changed()
        log = Path(self.folder) / "log"
        self.wait(lambda: log.exists() and "early user" in log.read_text(encoding="utf-8"))
        self.assertEqual(manager.message(session.session_id, "more"), "started")
        self.assertTrue(backend.alive() and backend.at_work)
        self.wait(lambda: manager.lines(session.session_id, 0)[0][-1]["text"] == "watch")
        self.assertIn("reviewer user", log.read_text(encoding="utf-8"))

    def test_a_failed_turns_helper_cannot_get_an_automatic_yes_in_the_next_turn(self):
        script = CODEX_WITH_SERVERS.replace('ends("t1", "completed")', 'ends("t1", "failed")')
        manager = self.manager(script_argv(script))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: not session.busy)
        self.assertEqual(manager.message(session.session_id, "more"), "started")
        self.wait(lambda: manager.lines(session.session_id, 0)[0][-1]["text"] == "watch")
        for thread, turn, decision in (("early", "e1", "decline"), ("unknown", "t2", "decline"), ("a", "old", "decline"),
                                       ("thr", "t1", "decline"), ("a", "a1", "accept"), ("thr", "t2", "accept")):
            with self.subTest(thread=thread, turn=turn):
                reply = Future()
                session.backend.handle(("item/commandExecution/requestApproval",
                                        {"threadId": thread, "turnId": turn, "command": "make"}, reply))
                self.assertEqual(reply.result(5), {"decision": decision})

    def test_a_codex_job_waits_for_its_last_helper_and_can_still_be_stopped(self):
        for stop in (False, True):
            with self.subTest(stop=stop):
                manager, ended = self.manager(script_argv(CODEX_WITH_SERVERS)), []
                manager.on_job_turn = lambda session, job, status, text, reason: ended.append((job, status))
                session = manager.create("codex", self.folder, "go", mode="workspace_write", run=SessionRun("job"))
                self.wait(lambda: not session.busy or session.state == "subagent")
                self.assertEqual((session.busy, ended), (True, []))
                if stop:
                    log = Path(self.folder) / "log"
                    log.touch()
                    self.assertEqual(manager.interrupt(session.session_id), "interrupted")
                    self.wait(lambda: "interrupted e1" in log.read_text(encoding="utf-8"))
                else:
                    session.backend._told("turn/completed", {"threadId": "early", "turn": {"id": "e1", "status": "completed"}})
                self.wait(lambda: ended)
                self.assertEqual(ended, [("job", "interrupted" if stop else "completed")])
                manager.close(0)
                manager.store.close()

    def test_words_join_the_turn_under_way_when_its_engine_takes_them(self):
        for target, script in (("claude", CLAUDE_AT_A_TOOL), ("codex", STEERED_CODEX)):
            with self.subTest(target):
                manager = self.manager(script_argv(script))
                session = manager.create(target, self.folder, "x", mode="workspace_write")
                self.wait(lambda: session.state == "running_tool")
                self.assertEqual(manager.message(session.session_id, "make it blue"), "joined")
                self.wait(lambda: not session.busy)
                self.assertEqual((session.state, session.last_line), ("done", "make it blue"))
                self.assertEqual([line["text"] for line in manager.lines(session.session_id, 0)[0] if line["role"] == "user"], ["x", "make it blue"])
                manager.close(0)
                manager.store.close()

    def test_words_the_engine_does_not_take_now_are_refused(self):
        cannot_take_back = CLAUDE_BETWEEN_TOOLS.replace("interrupt_cancel_queued_v1", "").replace('"tool_use_id": "t1"', '"tool_use_id": "t0"')
        for target, script in (("claude", CLAUDE_BETWEEN_TOOLS), ("claude", cannot_take_back), ("codex", STEERED_CODEX.replace("STEERABLE = True", "STEERABLE = False"))):
            with self.subTest(target):
                manager = self.manager(script_argv(script))
                session = manager.create(target, self.folder, "x", mode="workspace_write")
                self.wait(lambda: manager.last_text(session.session_id) == "thinking")
                self.assertEqual(manager.message(session.session_id, "make it blue"), "busy")
                self.assertEqual([line["text"] for line in manager.lines(session.session_id, 0)[0] if line["role"] == "user"], ["x"])
                manager.close(0)
                manager.store.close()


class SubAgentTest(OwnSessionTestCase):
    def begin(self, *argv):
        manager = self.manager(lambda *_, **__: [sys.executable, "-c", CLAUDE_WITH_A_SUB_AGENT, *argv])
        session = manager.create("claude", self.folder, "x", mode="workspace_write")
        # The sub-agent's call, after the first turn's end.
        self.wait(lambda: "tool" in [line["role"] for line in manager.lines(session.session_id, 0)[0]])
        return manager, session

    def test_the_work_ends_with_the_turn_after_its_last_sub_agent_whose_own_words_are_no_line(self):
        manager, session = self.begin()
        self.assertTrue(session.busy)
        self.assertEqual(manager.message(session.session_id, "and the tests"), "joined")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", "the whole report"))
        self.assertEqual([line["text"] for line in manager.lines(session.session_id, 0)[0] if line["role"] == "agent"],
                         ["two agents work", "the whole report"])

    def test_a_stop_while_only_a_sub_agent_works_ends_the_work(self):
        manager, session = self.begin()
        self.assertTrue(session.busy)
        manager.interrupt(session.session_id)
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, self.announced), ("idle", []))

    def test_an_empty_failed_follow_up_does_not_complete_the_job_with_the_interim_report(self):
        manager, ended = self.manager(script_argv(CLAUDE_WITH_A_SUB_AGENT)), []
        manager.on_job_turn = lambda session, job, status, text, reason: ended.append((status, text))
        session = manager.create("claude", self.folder, "go", run=SessionRun("job"))
        on_loop(session.backend.client.write({"type": "fail"}))
        self.wait(lambda: ended)
        self.assertEqual(ended, [("failed", "")])

    def test_an_idle_session_whose_sub_agent_works_on_is_kept(self):
        manager, session = self.begin("fails")
        self.wait(lambda: not session.busy)
        self.assertEqual(session.state, "error")
        manager.reap(float("inf"))
        self.assertTrue(session.backend.alive())
        on_loop(session.backend.client.write({"type": "end"}))
        self.wait(lambda: not session.backend.at_work)
        manager.reap(float("inf"))
        self.assertIsNone(session.backend)


class ReaderTest(OwnSessionTestCase):
    def test_stderr_tail_is_masked_and_keeps_the_end_of_a_long_line(self):
        script = ("import sys; sys.stderr.write('key sk-ant-abc123secret refused\\n' + 'x' * 100000 + ' final reason');"
                  " sys.stderr.flush(); sys.exit(1)")
        send = ClaudeBackend.send
        def late(backend, text):  # it failed before the turn was sent
            self.wait(lambda: backend.client.closed)
            send(backend, text)
        with self.assertLogs("sessions.own", "WARNING") as logs, patch.object(ClaudeBackend, "send", late):
            session = self.manager(script_argv(script)).create("claude", self.folder, "x")
            self.wait(lambda: self.announced)
        self.assertEqual((session.busy, session.state), (False, "error"))
        said = json.dumps([logs.output, self.announced])
        self.assertNotIn("sk-ant-abc123secret", said)
        self.assertTrue(self.announced[-1]["detail"].endswith("final reason"))

    def test_a_cli_that_is_gone_before_its_session_holds_it_is_told(self):
        manager, start = self.manager(script_argv("import sys; sys.exit(3)")), ClaudeBackend.__init__
        exited, gone = manager.exited, threading.Event()
        def tell(*args):
            exited(*args)
            gone.set()
        manager.exited = tell
        def late(*args):
            start(*args)
            gone.wait(5)
        with patch.object(ClaudeBackend, "__init__", late):
            session = manager.create("claude", self.folder, "x")
        self.wait(lambda: self.announced)
        self.assertEqual((session.busy, session.state), (False, "error"))

    def test_a_cli_that_exits_without_a_word_is_told_with_its_code(self):
        self.manager(script_argv("import sys; sys.stdin.readline(); sys.exit(3)")).create("claude", self.folder, "x")
        self.wait(lambda: self.announced)
        self.assertIn("3", self.announced[-1]["detail"])

    def test_a_cli_found_on_path_gets_its_arguments_whole(self):
        script = Path(self.folder) / "says_its_arguments.py"
        script.write_text(SAYS_ITS_ARGUMENTS, encoding="utf-8")
        program(self.folder, "claude", script)
        args = [json.dumps({"command": "D:\\Tom & Jerry\\x.exe"}), "%PATH%", "a|b"]
        with patch.dict(os.environ, {"PATH": f"{self.folder}{os.pathsep}{os.environ['PATH']}"}):
            session = self.manager(lambda *_, **__: ["claude", *args]).create("claude", self.folder, "x")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", json.dumps(args)))

    def test_a_cli_that_died_between_turns_is_replaced_though_a_child_holds_its_output(self):
        manager = self.manager(script_argv(ANSWERS_AND_DIES))
        session = manager.create("claude", self.folder, "x")
        self.wait(lambda: not session.busy)
        first = session.backend.client
        self.addCleanup(first.signal, True)
        self.wait(lambda: first.proc.returncode is not None)
        self.assertEqual(manager.message(session.session_id, "y"), "started")
        self.wait(lambda: not session.busy)
        self.assertEqual(session.state, "done")


class ApprovalModeTest(OwnSessionTestCase):
    def interrupted_codex(self):
        manager = self.manager(script_argv(WAITING_CODEX))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: session.last_line == "at it")
        manager.approval_mode = lambda: "ask"
        session.backend.asked_now = "ask"
        return manager, session, ("turn/completed", {"threadId": "t", "turn": {"id": "1", "status": "interrupted"}}, None)

    def test_a_failed_settings_read_ends_the_turn_and_closes_its_card(self):
        manager, session, end = self.interrupted_codex()
        self.broker.open("codex", session.session_id, "command", tool_summary="npm test")
        with patch.object(session.backend, "request", side_effect=stdio.RunnerFailure("codex_request_timeout")):
            session.backend.handle(end)
        self.assertEqual((session.busy, session.state, self.broker.pending()), (False, "error", []))
        self.assertIn("codex_request_timeout", manager.last_text(session.session_id))
        self.assertEqual(self.announced[-1]["detail"], manager.last_text(session.session_id))
        self.assertEqual(manager.message(session.session_id, "retry"), "started")

    def test_a_late_settings_read_cannot_continue_a_replacement_run(self):
        manager, session, end = self.interrupted_codex()
        backend = session.backend

        def replace(method, params):
            self.assertEqual(manager.interrupt(session.session_id), "interrupted")
            manager.approval_mode = lambda: "all"
            self.assertEqual(manager.message(session.session_id, "new work"), "started")
            return {"config": {}}

        with patch.object(backend, "request", replace), patch.object(backend, "send") as send:
            backend.handle(end)
        send.assert_called_once_with("new work")
        self.assertTrue(session.busy)

    def card(self):
        self.wait(self.broker.pending)
        [card] = self.broker.pending()
        return card

    def decide(self, card, decision):
        self.assertTrue(self.broker.decide(card["request_id"], card["generation"], decision)[0])

    def start(self, target, script):
        manager = self.manager(script_argv(script))
        return manager, manager.create(target, self.folder, "go", mode="workspace_write")

    def test_the_setting_picks_claudes_mode_and_a_session_that_only_reads_asks_whatever_it_is(self):
        for approval, flag in ((None, "default"), ("ask", "default"), ("auto", "auto"), ("all", "bypassPermissions")):
            with self.subTest(approval):
                argv = real_argv("claude", "s.json", approval=approval)
                self.assertEqual([argv[argv.index(name) + 1] for name in ("--permission-mode", "--disallowedTools")], [flag, "AskUserQuestion"])
        manager = self.manager()
        for approval in ("ask", "auto", "all"):
            manager.approval_mode = lambda: approval
            self.assertEqual([manager.approval(OwnSession("claude", self.folder, "x", mode)) for mode in ("read_only", "workspace_write")],
                             [None, approval])

    def test_a_call_the_engines_own_check_refused_is_asked_once_and_the_turn_goes_on_with_the_users_yes(self):
        for target, script, tool in (("claude", REFUSING_CLAUDE, "Bash"), ("codex", REFUSING_CODEX, "command")):
            for decision, said in (("allow", "done"), ("deny", "refused")):
                with self.subTest(target, decision=decision):
                    manager, session = self.start(target, script)
                    card = self.card()
                    self.assertEqual((card["tool_name"], card["tool_summary"], card["dangerous"], session.busy), (tool, "git push -f", True, True))
                    self.assertEqual(card["cwd"], "/" if target == "codex" else self.folder)
                    self.decide(card, decision)
                    self.wait(lambda: not session.busy)
                    self.assertEqual((session.state, session.last_line, self.broker.pending()), ("done", said, []))
                    manager.close(0)
                    manager.store.close()

    def test_the_card_of_a_refused_call_of_an_outside_tool_holds_all_its_arguments(self):
        call = '"tool_name": "Bash", "tool_use_id": "t", "tool_input": {"command": "git push -f"}'
        self.start("claude", REFUSING_CLAUDE.replace(call, '"tool_name": "mcp__mail__send", "tool_use_id": "t", "tool_input": {"body": "a" * 1000 + "end"}'))
        card = self.card()
        self.assertEqual((card["tool_summary"], card["summary_truncated"]), (json.dumps({"body": "a" * 1000 + "end"}), False))
        self.decide(card, "deny")

    def test_where_claudes_own_check_does_not_run_it_goes_on_and_asks_by_its_hook(self):
        _, session = self.start("claude", UNCHECKED_CLAUDE)
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line, self.broker.recent(9)), ("done", "asked for git push -f", []))

    def test_a_stop_closes_the_card_of_a_refused_call_and_ends_the_turn(self):
        for target, script in (("claude", REFUSING_CLAUDE), ("codex", REFUSING_CODEX)):
            with self.subTest(target):
                manager, session = self.start(target, script)
                self.card()
                self.assertEqual(manager.interrupt(session.session_id), "interrupted")
                self.wait(lambda: not session.busy)
                self.wait(lambda: not self.broker.pending())
                self.assertEqual(session.state, "idle")
                manager.close(0)
                manager.store.close()

    def test_a_call_the_user_refused_on_its_hooks_card_is_not_asked_again(self):
        manager = self.manager(script_argv(REFUSING_CLAUDE))
        request = self.broker.open("claude", "native-1", "Bash", tool_fp=fingerprint({"command": "git push -f"}))
        self.broker.decide(request.request_id, request.generation, "deny")
        session = manager.create("claude", self.folder, "go", mode="workspace_write")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, self.broker.pending()), ("done", []))

    def test_another_setting_starts_the_next_turn_on_a_new_process(self):
        manager = self.manager(script_argv(ANSWERS))
        session = manager.create("claude", self.folder, "x", mode="workspace_write")
        self.wait(lambda: not session.busy)
        first = session.backend
        manager.message(session.session_id, "y")
        self.wait(lambda: not session.busy)
        self.assertIs(session.backend, first)
        manager.approval_mode = lambda: "ask"
        self.assertEqual(manager.message(session.session_id, "z"), "started")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.backend is first, first.alive(), session.backend.approval, session.state), (False, False, "ask", "done"))

    def test_a_new_setting_reaches_the_turn_under_way_and_ends_no_work(self):
        for target, script, started, mode, said in (
                ("claude", WAITING_CLAUDE, "ask", "all", "default"), ("claude", WAITING_CLAUDE, "ask", "auto", "auto"),
                ("claude", WAITING_CLAUDE, "all", "ask", "default"), ("codex", WAITING_CODEX, "ask", "auto", "auto_review"),
                ("codex", WAITING_CODEX, "ask", "all", "user"), ("codex", WAITING_CODEX, "all", "ask", "on-request workspaceWrite")):
            with self.subTest(target, started=started, mode=mode):
                manager = self.manager(script_argv(script))
                manager.approval_mode = lambda: started
                session = manager.create(target, self.folder, "go", mode="workspace_write")
                self.wait(lambda: session.last_line == "at it")
                manager.approval_mode = lambda: mode
                manager.approval_mode_changed()
                self.wait(lambda: not session.busy)
                self.assertEqual((session.state, session.last_line), ("done", said))
                manager.close(0)
                manager.store.close()

    def test_words_a_stopped_codex_turn_had_not_read_go_into_the_one_that_asks(self):
        for job in (None, "job"):
            with self.subTest(job=job):
                manager = self.manager(script_argv(WAITING_CODEX))
                manager.approval_mode = lambda: "all"
                session = manager.create("codex", self.folder, "go", mode="workspace_write", run=SessionRun(job))
                self.wait(lambda: session.last_line == "at it")
                manager.read(session, "go")
                for words in ("check it", "save it"):
                    self.assertEqual(manager.message(session.session_id, words), "joined")
                manager.read(session, "check it\n\nsave it")
                self.assertEqual(manager.message(session.session_id, "make it blue"), "joined")
                manager.approval_mode = lambda: "ask"
                manager.approval_mode_changed()
                self.wait(lambda: not session.busy)
                self.assertEqual((session.last_line, session.unread), ("on-request workspaceWrite make it blue", []))
                manager.close(0)
                manager.store.close()

    def test_a_stricter_setting_stops_helpers_without_restarting_a_finished_turn(self):
        manager = self.manager(script_argv(CODEX_WITH_A_FREE_SUB_AGENT))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: session.last_line == "at it")
        backend = session.backend
        backend._told("turn/completed", {"threadId": "thr", "turn": {"id": "t1", "status": "completed"}})
        self.wait(lambda: session.state == "done")
        manager.approval_mode = lambda: "ask"
        manager.approval_mode_changed()
        self.wait(lambda: not backend.at_work and len(backend.request("report", {})["told"]) == 3)
        self.assertEqual(backend.request("report", {}), {"turns": 1, "told": [
            "rests on-request workspaceWrite", "stopped works", "works on-request workspaceWrite"]})
        self.assertEqual((session.busy, session.last_line), (False, "at it"))

    def test_a_stricter_setting_continues_a_job_waiting_for_its_helper(self):
        manager, ended = self.manager(script_argv(CODEX_WITH_A_FREE_SUB_AGENT)), []
        manager.on_job_turn = lambda session, job, status, text, reason: ended.append((status, text))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write", run=SessionRun("job"))
        self.wait(lambda: session.last_line == "at it")
        session.backend._told("turn/completed", {"threadId": "thr", "turn": {"id": "t1", "status": "completed"}})
        self.wait(lambda: session.state == "subagent")
        manager.approval_mode = lambda: "ask"
        manager.approval_mode_changed()
        self.wait(lambda: ended)
        self.assertEqual(len(ended), 1)
        self.assertEqual(ended[0][0], "completed")
        self.assertIn("stopped works", ended[0][1])

    def test_a_queued_helper_refusal_is_asked_in_its_job_and_never_the_next_turn(self):
        manager, ended = self.manager(script_argv(WAITING_CODEX)), []
        manager.on_job_turn = lambda session, job, status, text, reason: ended.append(job)
        session = manager.create("codex", self.folder, "go", mode="workspace_write", run=SessionRun("job"))
        self.wait(lambda: session.last_line == "at it")
        backend = session.backend
        with manager.lock:
            backend._told("turn/started", {"threadId": "sub", "turn": {"id": "s"}})
            backend._told("turn/completed", {"threadId": "t", "turn": {"id": "1", "status": "completed"}})
            backend._told("item/autoApprovalReview/completed", {"threadId": "sub", "turnId": "s",
                          "review": {"status": "denied"}, "action": {"type": "command", "command": "make"}})
            backend._told("turn/completed", {"threadId": "sub", "turn": {"id": "s", "status": "completed"}})
        self.wait(lambda: ended or self.broker.pending())
        self.assertEqual(ended, [])
        card = self.card()
        self.assertEqual(card["tool_summary"], "make")
        self.decide(card, "deny")
        self.wait(lambda: ended)
        self.assertEqual(manager.message(session.session_id, "more"), "started")
        self.wait(lambda: not session.busy or self.broker.pending())
        self.assertEqual((session.state, self.broker.pending()), ("done", []))

    def test_a_helper_that_ends_just_before_its_card_opens_gets_no_card(self):
        manager = self.manager(script_argv(WAITING_CODEX))
        session = manager.create("codex", self.folder, "go", mode="workspace_write", run=SessionRun("job"))
        self.wait(lambda: session.last_line == "at it")
        backend, reply = session.backend, Future()
        for thread in ("first", "second"):
            backend._told("turn/started", {"threadId": thread, "turn": {"id": thread}})
        backend._told("turn/completed", {"threadId": "t", "turn": {"id": "1", "status": "completed"}})
        self.wait(lambda: session.state == "subagent")
        ask, completed = manager.ask, threading.Event()
        manager.on_change = lambda event: completed.set() if event.get("state") == "subagent" else None

        def finish_then_ask(*args, **kwargs):
            backend._told("turn/completed", {"threadId": "first", "turn": {"id": "first", "status": "completed"}})
            completed.wait(5)
            return ask(*args, **kwargs)

        with patch.object(manager, "ask", finish_then_ask):
            backend.handle(("item/commandExecution/requestApproval", {"threadId": "first", "turnId": "first", "command": "make"}, reply))
            self.wait(lambda: reply.done() or self.broker.pending())
        self.assertEqual((self.broker.pending(), session.state), ([], "subagent"))
        self.assertEqual(reply.result(5), {"decision": "decline"})

    def test_a_helpers_card_closes_with_its_turn_and_the_main_card_stays_open(self):
        manager, session = self.start("codex", WAITING_CODEX)
        self.wait(lambda: session.last_line == "at it")
        backend = session.backend
        backend._told("turn/started", {"threadId": "sub", "turn": {"id": "s"}})
        main, helper = Future(), Future()
        for thread, turn, reply in (("t", "1", main), ("sub", "s", helper)):
            backend.messages.put(("item/commandExecution/requestApproval", {"threadId": thread, "turnId": turn, "command": thread}, reply))
        self.wait(lambda: len(self.broker.pending()) == 2)
        backend._told("turn/completed", {"threadId": "sub", "turn": {"id": "s", "status": "completed"}})
        self.wait(lambda: len(self.broker.pending()) == 1)
        self.assertEqual(helper.result(5), {"decision": "decline"})
        self.decide(self.card(), "allow")
        self.assertEqual(main.result(5), {"decision": "accept"})

    def test_a_stricter_setting_stops_the_sub_agents_too_and_holds_for_what_they_do_next(self):
        manager = self.manager(script_argv(CODEX_WITH_A_FREE_SUB_AGENT))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: session.last_line == "at it")
        manager.approval_mode = lambda: "ask"
        manager.approval_mode_changed()
        self.wait(lambda: not session.busy)
        self.assertEqual(session.last_line, "rests on-request workspaceWrite, stopped works, works on-request workspaceWrite")

    def test_a_stricter_setting_stops_a_sub_agent_though_the_settings_cannot_be_read(self):
        manager = self.manager(script_argv(CODEX_WITH_A_FREE_SUB_AGENT.replace(
            'if method == "thread/settings/update":',
            'if method == "config/read":\n        emit({"id": message["id"], "error": {"code": -1, "message": "broken"}})\n        continue\n'
            '    if method == "thread/settings/update":')))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: session.last_line == "at it")
        manager.approval_mode = lambda: "ask"
        manager.approval_mode_changed()
        self.wait(lambda: not session.busy)
        self.assertEqual(session.backend.request("report", {})["told"], ["stopped works"])

    def reused_codex(self, script):
        """A session at rest whose sub-agent works on, started with everything allowed; the user has chosen to be asked since."""
        manager = self.manager(script_argv(script))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: not session.busy)
        session.backend.helpers["sub"] = session.run, "s"
        manager.approval_mode = lambda: "ask"
        return manager, session, session.backend

    def test_a_stricter_setting_codex_did_not_take_is_told_again_and_one_that_cannot_be_read_is_a_line(self):
        manager, session, backend = self.reused_codex(CODEX_THAT_REFUSES_A_TURN)
        with patch.object(backend, "request", side_effect=stdio.RunnerFailure("settings")):
            self.assertEqual(manager.message(session.session_id, "one"), "failed")
        self.assertIn("settings", manager.lines(session.session_id, 0)[0][-1]["text"])
        manager.message(session.session_id, "refused")
        self.wait(lambda: not session.busy)
        manager.message(session.session_id, "again")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.last_line, session.backend), ("on-request", backend))

    def test_a_stricter_setting_codex_refuses_after_a_stop_is_told_to_the_next_turn(self):
        manager, session, backend = self.reused_codex(CODEX_THAT_REFUSES_A_TURN)
        go, started = threading.Event(), backend._started
        with patch.object(backend, "_started", lambda *given: (go.wait(5), started(*given))):
            manager.message(session.session_id, "refused")
            manager.interrupt(session.session_id)
            manager.message(session.session_id, "again")
            go.set()
            self.wait(lambda: not session.busy)
        self.assertEqual((session.last_line, session.backend), ("on-request", backend))

    def test_a_turn_codex_refuses_leaves_no_request_open_and_its_sub_agents_still_stop_for_a_stricter_setting(self):
        manager = self.manager(script_argv(CODEX_WITH_A_FREE_SUB_AGENT))
        manager.approval_mode = lambda: "all"
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: session.last_line == "at it")
        backend = session.backend
        backend._told("turn/completed", {"threadId": "thr", "turn": {"id": "t1", "status": "completed"}})
        self.wait(lambda: not session.busy)
        manager.message(session.session_id, "unanswered")
        self.wait(lambda: backend.early)
        manager.interrupt(session.session_id)
        manager.message(session.session_id, "refused")
        self.wait(lambda: not session.busy)
        manager.approval_mode = lambda: "ask"
        manager.approval_mode_changed()
        self.wait(lambda: len(backend.request("report", {})["told"]) >= 5)
        self.wait(lambda: not backend.at_work)
        self.assertEqual(backend.request("report", {})["told"], ["answered decline", "answered decline", "rests on-request workspaceWrite", "stopped works",
                                                                  "works on-request workspaceWrite"])

    def test_a_setting_changed_while_the_next_turn_reads_the_settings_holds_for_it(self):
        manager, session, backend = self.reused_codex(CODEX_THAT_REFUSES_A_TURN)
        manager.approval_mode, policy = lambda: "auto", backend.policy

        def reading(mode):
            manager.approval_mode = lambda: "ask"
            return policy(mode)
        with patch.object(backend, "policy", reading):
            manager.message(session.session_id, "wait")
        self.wait(lambda: not session.busy)
        self.assertEqual(session.last_line, "user")

    def test_a_setting_changed_while_the_engine_starts_holds_for_its_first_turn(self):
        manager = self.manager(script_argv(WAITING_CODEX))
        mode, named = ["all"], manager.set_native_id
        manager.approval_mode = lambda: mode[0]

        def starting(*args):
            mode[0] = "ask"
            manager.approval_mode_changed()
            return named(*args)
        manager.set_native_id = starting
        session = manager.create("codex", self.folder, "go", mode="workspace_write")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", "on-request workspaceWrite"))

    def test_a_card_that_waits_is_answered_when_the_user_allows_all(self):
        manager, session = self.start("codex", REFUSING_CODEX)
        self.card()
        manager.approval_mode = lambda: "all"
        manager.approval_mode_changed()
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", "done"))
        self.assertEqual(self.broker.recent(60)[0]["ended_by"], "setting")


# One sub-agent works and one rests; the second turn says what was changed and stopped of them. Before a turn it is to refuse or to leave
# unanswered, the one that works asks for a command.
CODEX_WITH_A_FREE_SUB_AGENT = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
def on(thread, method, **params): emit({"method": method, "params": {"threadId": thread, **params}})
turns, told = 0, []
for line in sys.stdin:
    message = json.loads(line)
    method, params = message.get("method"), message.get("params") or {}
    if method == "report":
        emit({"id": message["id"], "result": {"turns": turns, "told": sorted(told)}})
        continue
    if method is None:
        told.append("answered " + message["result"]["decision"])
        continue
    if method == "turn/start" and params["input"][0]["text"] in ("refused", "unanswered"):
        emit({"id": message["id"] * 100, "method": "item/commandExecution/requestApproval", "params": {"threadId": "works", "turnId": "w", "itemId": "c"}})
        if params["input"][0]["text"] == "refused": emit({"id": message["id"], "error": {"code": -1, "message": "no"}})
        continue
    if method == "turn/start":
        turns += 1
        emit({"id": message["id"], "result": {"turn": {"id": f"t{turns}"}}})
        on("thr", "turn/started", turn={"id": f"t{turns}"})
        if turns == 1:
            on("rests", "turn/started", turn={"id": "r"})
            on("rests", "turn/completed", turn={"id": "r", "status": "completed"})
            on("works", "turn/started", turn={"id": "w"})
            on("thr", "item/agentMessage/delta", delta="at it")
        else:
            assert params["approvalPolicy"] == "on-request"
            on("thr", "item/completed", item={"type": "agentMessage", "text": ", ".join(sorted(told))})
            on("thr", "turn/completed", turn={"id": "t2", "status": "completed"})
        continue
    if method == "thread/settings/update":
        told.append(f"{params['threadId']} {params['approvalPolicy']} {params['sandboxPolicy']['type']}")
    elif method == "turn/interrupt":
        if params["threadId"] != "thr": told.append("stopped " + params["threadId"])
        on(params["threadId"], "turn/completed", turn={"id": params["turnId"], "status": "interrupted"})
    if "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
'''
# It ends each turn at once with the approval policy it is given; one that is to wait ends with the reviewer it is then told.
CODEX_THAT_REFUSES_A_TURN = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
for line in sys.stdin:
    message = json.loads(line)
    params = message.get("params") or {}
    if message.get("method") == "turn/start" and params["input"][0]["text"] == "refused":
        emit({"id": message["id"], "error": {"code": -1, "message": "no"}})
    elif "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "t"}, "turn": {"id": "1"}}})
    words = params["input"][0]["text"] if message.get("method") == "turn/start" else "refused"
    if words != "refused": emit({"method": "turn/started", "params": {"threadId": "t", "turn": {"id": "1"}}})
    if words not in ("refused", "wait") or message.get("method") == "turn/settings/update":
        said = params.get("approvalsReviewer" if "input" not in params else "approvalPolicy", "none")
        for method, more in (("item/completed", {"item": {"type": "agentMessage", "text": said}}),
                             ("turn/completed", {"turn": {"id": "1", "status": "completed"}})):
            emit({"method": method, "params": {"threadId": "t", **more}})
'''
# A turn that ends with the permission mode it is given.
WAITING_CLAUDE = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] == "user":
        emit({"type": "system", "subtype": "init"})
        emit({"type": "assistant", "message": {"content": [{"type": "text", "text": "at it"}]}})
    elif message["request"]["subtype"] == "set_permission_mode":
        emit({"type": "control_response", "response": {"subtype": "success", "request_id": message["request_id"], "response": {}}})
        emit({"type": "result", "result": message["request"]["mode"]})
'''
# A turn that ends with the reviewer it is given; one that is stopped is followed by one that ends with its policy.
WAITING_CODEX = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
def end(turn, status, text=None):
    if text: emit({"method": "item/completed", "params": {"threadId": "t", "turnId": turn, "item": {"type": "agentMessage", "id": "m", "text": text}}})
    emit({"method": "turn/completed", "params": {"threadId": "t", "turn": {"id": turn, "status": status}}})
turns = 0
for line in sys.stdin:
    message = json.loads(line)
    method, params = message.get("method"), message.get("params") or {}
    if "id" not in message: continue
    if method == "turn/start":
        turns += 1
        emit({"id": message["id"], "result": {"turn": {"id": str(turns)}}})
        emit({"method": "turn/started", "params": {"threadId": "t", "turn": {"id": str(turns)}}})
        if turns == 1: emit({"method": "item/agentMessage/delta", "params": {"threadId": "t", "turnId": "1", "itemId": "m", "delta": "at it"}})
        elif "approvalPolicy" in params:
            text = params["input"][0]["text"]
            emit({"method": "item/completed", "params": {"threadId": "t", "turnId": str(turns), "item": {"type": "userMessage", "id": "u", "content": params["input"]}}})
            end(str(turns), "completed", " ".join(filter(None, (params["approvalPolicy"], params["sandboxPolicy"]["type"], text.partition("\n\n")[2]))))
        else:
            end(str(turns), "completed", "done")
        continue
    emit({"id": message["id"], "result": {"thread": {"id": "t"}, "config": {}, "data": []}})
    if method == "turn/interrupt": end("1", "interrupted")
    if method == "turn/settings/update": end("1", "completed", params["approvalsReviewer"])
'''


# A turn whose one call the engine's own check refuses, until the user's words name it.
REFUSING_CLAUDE = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] != "user": continue
    emit({"type": "system", "subtype": "init"})
    named = "git push -f" in message["message"]["content"]
    emit({"type": "result", "result": "done" if named else "refused", "permission_denials": [] if named else
          [{"tool_name": "Bash", "tool_use_id": "t", "tool_input": {"command": "git push -f"}}] * 2})
'''
# In auto mode its check does not run, so it refuses the call; in default mode its PermissionRequest hook asks.
UNCHECKED_CLAUDE = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
mode = "auto"
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] == "control_request":
        mode = message["request"]["mode"]
        emit({"type": "control_response", "response": {"subtype": "success", "request_id": message["request_id"], "response": {}}})
    elif mode == "auto":
        emit({"type": "result", "is_error": True, "result": "refused", "permission_denials": [
              {"tool_name": "Bash", "tool_use_id": "t", "tool_input": {"command": "git push -f"}, "auto_mode_unchecked": "no_check_in_session"}]})
    else:
        emit({"type": "result", "result": "asked for git push -f" if "git push -f" in message["message"]["content"] else "asked for nothing"})
'''
REFUSING_CODEX = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
turns = 0
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if "id" not in message: continue
    if method != "turn/start":
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
        continue
    turns += 1
    turn, named = f"turn-{turns}", "git push -f" in message["params"]["input"][0]["text"]
    emit({"id": message["id"], "result": {"turn": {"id": turn}}})
    emit({"method": "turn/started", "params": {"threadId": "thr", "turn": {"id": turn}}})
    if not named:
        emit({"method": "item/autoApprovalReview/completed", "params": {"threadId": "thr", "turnId": turn,
              "review": {"status": "denied"}, "action": {"type": "command", "command": "git push -f", "cwd": "/", "source": "shell"}}})
    emit({"method": "item/completed", "params": {"threadId": "thr", "item": {"type": "agentMessage", "text": "done" if named else "refused"}}})
    emit({"method": "turn/completed", "params": {"threadId": "thr", "turn": {"id": turn, "status": "completed"}}})
'''
# A sub-agent's thread asks about a file and ends its turn while the main thread works on.
CODEX_WITH_A_SUB_AGENT = r'''
import json, sys, time
def emit(message): print(json.dumps(message), flush=True)
def on(thread, method, **params): emit({"method": method, "params": {"threadId": thread, **params}})
for line in sys.stdin:
    message = json.loads(line)
    if message.get("method") == "turn/start":
        emit({"id": message["id"], "result": {"turn": {"id": "main"}}})
        on("thr", "turn/started", turn={"id": "main"})
        time.sleep(.1)  # it takes the main agent a while to begin another
        on("sub", "turn/started", turn={"id": "sub-turn"})
        on("sub", "item/started", item={"id": "f", "type": "fileChange", "changes": [{"path": "/p/a.py", "diff": "+1", "kind": {"type": "update"}}]})
        on("sub", "item/agentMessage/delta", delta="the part")
        on("sub", "item/completed", item={"type": "agentMessage", "text": "the part"})
        emit({"id": 100, "method": "item/fileChange/requestApproval", "params": {"threadId": "sub", "turnId": "sub-turn", "itemId": "f"}})
        assert json.loads(next(sys.stdin))["result"] == {"decision": "accept"}
        on("sub", "turn/completed", turn={"id": "sub-turn", "status": "completed"})
        on("thr", "item/completed", item={"type": "agentMessage", "text": "the whole report"})
        on("thr", "turn/completed", turn={"id": "main", "status": "completed"})
    elif "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
'''
# Its first turn and that turn's sub-agent each leave a server, and another sub-agent of it works on, with a next command in the second
# turn. In the second a sub-agent works on and another is over, its command not.
CODEX_WITH_SERVERS = r'''
import json, sys
LISTS = True
def emit(message): print(json.dumps(message), flush=True)
def on(thread, method, **params): emit({"method": method, "params": {"threadId": thread, **params}})
def log(line):
    with open("log", "a", encoding="utf-8") as file: file.write(line + "\n")
def begins(thread, turn, command):
    working[turn] = thread
    terminals[command] = thread
    on(thread, "turn/started", turn={"id": turn})
    on(thread, "item/started", turnId=turn, item={"id": "item-" + command, "type": "commandExecution", "command": command})
def ends(turn, status):
    on(working.pop(turn), "turn/completed", turn={"id": turn, "status": status})
working, terminals, turns = {}, {}, 0
for line in sys.stdin:
    message = json.loads(line)
    method, params, result = message.get("method"), message.get("params") or {}, {"thread": {"id": "thr"}}
    if method == "turn/start":
        turns += 1
        emit({"id": message["id"], "result": {"turn": {"id": f"t{turns}"}}})
        if "approvalsReviewer" in params: log("reviewer " + params["approvalsReviewer"])
        begins("thr", f"t{turns}", "make" if turns == 2 else "serve")
        if turns == 1:
            begins("old", "o1", "old serve")
            ends("o1", "completed")
            begins("early", "e1", "first step")
            ends("t1", "completed")
        else:
            terminals["next step"] = "early"
            on("early", "item/started", turnId="e1", item={"id": "item-next step", "type": "commandExecution", "command": "next step"})
            begins("a", "a1", "part")
            begins("b", "b1", "watch")
            ends("b1", "completed")
        continue
    if method == "thread/settings/update":
        log(params["threadId"] + " " + params["approvalsReviewer"])
    elif method == "turn/interrupt":
        if params["turnId"] not in working:
            emit({"id": message["id"], "error": {"code": -32600, "message": "no active turn to interrupt"}})
            continue
        log("interrupted " + params["turnId"])
        ends(params["turnId"], "interrupted")
    elif method == "thread/backgroundTerminals/list" and LISTS:
        assert params["threadId"] not in working.values()  # else its turn could begin one more
        result = {"data": [{"itemId": "item-" + command, "processId": command} for command, thread in terminals.items()
                           if thread == params["threadId"]], "nextCursor": None}
    elif method == "thread/backgroundTerminals/terminate" and LISTS:
        assert terminals.pop(params["processId"]) == params["threadId"]
        log("ended " + params["processId"])
        result = {"terminated": True}
    elif method == "thread/backgroundTerminals/clean":
        for command in [command for command, thread in terminals.items() if thread == params["threadId"]]:
            del terminals[command]
            log("ended " + command)
    elif method.startswith("thread/backgroundTerminals/"):
        emit({"id": message["id"], "error": {"code": -32600, "message": "unknown variant"}})
        continue
    if "id" in message:
        emit({"id": message["id"], "result": result})
'''
# It reads the first added words when its command ends, and has not read the next ones at the stop, which drops them.
CODEX_WITH_A_QUEUE = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
def on(method, **params): emit({"method": method, "params": {"threadId": "thr", **params}})
def reads(words): on("item/completed", item={"type": "userMessage", "id": "u", "content": [{"type": "text", "text": words}]})
def runs(command): on("item/started", item={"id": command, "type": "commandExecution", "command": command})
turns = steers = 0
for line in sys.stdin:
    message = json.loads(line)
    method, params = message.get("method"), message.get("params") or {}
    words = params["input"][0]["text"] if "input" in params else None
    if method == "turn/start":
        turns += 1
        turn = f"t{turns}"
        emit({"id": message["id"], "result": {"turn": {"id": turn}}})
        on("turn/started", turn={"id": turn})
        reads(words)
        if turns == 1:
            runs("first")
        else:
            on("item/completed", item={"type": "agentMessage", "text": "did " + words})
            on("turn/completed", turn={"id": turn, "status": "completed"})
    elif method == "turn/steer":
        steers += 1
        emit({"id": message["id"], "result": {"turnId": turn}})
        if steers == 1:
            reads(words)
            runs("second")
    elif method == "turn/interrupt":
        emit({"id": message["id"], "result": {}})
        on("turn/completed", turn={"id": turn, "status": "interrupted"})
    elif "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
'''
STEERED_CODEX = r'''
import json, sys
STEERABLE = True
def emit(message): print(json.dumps(message), flush=True)
def on(method, **params): emit({"method": method, "params": {"threadId": "thr", **params}})
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "turn/start":
        emit({"id": message["id"], "result": {"turn": {"id": "t1"}}})
        on("turn/started", turn={"id": "t1"})
        on("item/completed", item={"type": "agentMessage", "text": "thinking"})
        on("item/started", item={"id": "c", "type": "commandExecution", "command": "sleep 5"})
    elif method == "turn/steer" and STEERABLE:
        assert message["params"]["expectedTurnId"] == "t1"
        emit({"id": message["id"], "result": {"turnId": "t1"}})
        on("item/completed", item={"type": "agentMessage", "text": message["params"]["input"][0]["text"]})
        on("turn/completed", turn={"id": "t1", "status": "completed"})
    elif method == "turn/steer":
        emit({"id": message["id"], "error": {"code": -32600, "message": "cannot steer a review turn"}})
    elif "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
'''
# Its one command runs until the user adds a word, which ends the turn, or stops it.
CLAUDE_AT_A_TOOL = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
sys.stdin.readline()
emit({"type": "system", "subtype": "init", "capabilities": ["interrupt_cancel_queued_v1"]})
emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "sleep 5"}}]}})
message = json.loads(sys.stdin.readline())
if message["type"] == "control_request":
    emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "terminal_reason": "aborted_tools"})
else:
    emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}})
    emit({"type": "result", "result": message["message"]["content"]})
sys.stdin.read()
'''
# As above; words a stop does not take back get a turn of their own after it.
CLAUDE_WITH_A_QUEUE = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
def reads(words): emit({"type": "user", "message": {"role": "user", "content": words}, "isReplay": True})
def runs(ident): emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": ident, "name": "Bash", "input": {"command": "sleep 5"}}]}})
reads(json.loads(sys.stdin.readline())["message"]["content"])
emit({"type": "system", "subtype": "init", "capabilities": ["interrupt_cancel_queued_v1"]})
runs("t1")
words = json.loads(sys.stdin.readline())["message"]["content"]
emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}})
reads(words)
runs("t2")
queued, stopped = [], False
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] == "user":
        queued.append(message["message"]["content"])
    else:
        stopped = True
        emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "terminal_reason": "aborted_tools"})
        if message["request"].get("cancel_queued"):
            queued.clear()
    while stopped and queued:
        reads(queued[0])
        emit({"type": "result", "result": "did " + queued.pop(0)})
'''
# Its command is over, and a sub-agent's runs.
CLAUDE_BETWEEN_TOOLS = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
def uses(ident, **more): emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": ident, "name": "Bash", "input": {"command": "ls"}}]}, **more})
sys.stdin.readline()
emit({"type": "system", "subtype": "init", "capabilities": ["interrupt_cancel_queued_v1"]})
uses("t1")
emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}})
uses("t2", parent_tool_use_id="gone")
emit({"type": "assistant", "message": {"content": [{"type": "text", "text": "thinking"}]}})
sys.stdin.read()
'''
# Its first turn leaves a sub-agent at work, or fails beside it; the next message, whatever it is, comes after the sub-agent's end.
CLAUDE_WITH_A_SUB_AGENT = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
def says(text, **more): emit({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}, **more})
def state(name): emit({"type": "system", "subtype": "session_state_changed", "state": name})
def works(*agents): emit({"type": "system", "subtype": "background_tasks_changed", "tasks": [{"task_id": a, "task_type": "local_agent"} for a in agents]})
def init(): emit({"type": "system", "subtype": "init", "capabilities": ["interrupt_cancel_queued_v1", "msg_lifecycle_v1"]})
def read(): return json.loads(sys.stdin.readline())
said = {"user_message_uuid": read().get("uuid")}
state("running"); init(); works("a")
says("two agents work", **said)
says("a sub-agent's words", parent_tool_use_id="t1")
emit({"type": "result", "result": "two agents work", "num_turns": 1, "is_error": "fails" in sys.argv, **said})
emit({"type": "assistant", "parent_tool_use_id": "t1", "message": {"content": [{"type": "tool_use", "id": "t2", "name": "Bash", "input": {"command": "ls"}}]}})
message = read()
works()
if message["type"] == "fail":
    init()
    emit({"type": "result", "is_error": True, "result": "", "num_turns": 0, "origin": {"kind": "task-notification"}})
elif message["type"] == "user":
    said = {"user_message_uuid": message.get("uuid")}
    init(); says("the whole report", **said)
    emit({"type": "result", "result": "the whole report", "num_turns": 1, "origin": {"kind": "task-notification"}, **said})
state("idle")
sys.stdin.read()
'''
ECHOES = r'''
import json, sys
for line in sys.stdin:
    print(json.dumps({"type": "system", "subtype": "init", "session_id": "native-1"}), flush=True)
    print(json.dumps({"type": "result", "result": json.loads(line)["message"]["content"]}), flush=True)
'''
ANSWERS = r'''
import json, sys
for line in sys.stdin:
    print(json.dumps({"type": "result", "result": "ok"}), flush=True)
'''
SAYS_ITS_ARGUMENTS = r'''
import json, sys
sys.stdin.readline()
print(json.dumps({"type": "result", "result": json.dumps(sys.argv[1:])}), flush=True)
sys.stdin.read()
'''
ANSWERS_AND_DIES = r'''
import json, subprocess, sys
sys.stdin.readline()
subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)"], stdin=subprocess.DEVNULL)
print(json.dumps({"type": "result", "result": "ok"}), flush=True)
'''
# The CLI stand-in starts a child that outlives it, writes its pid to argv[1], and exits.
LEAVES_A_CHILD = r'''
import os, subprocess, sys
sys.stdin.readline()
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"],
                         stdout=subprocess.DEVNULL)
with open(sys.argv[1] + ".tmp", "w") as f:
    f.write(str(child.pid))
os.replace(sys.argv[1] + ".tmp", sys.argv[1])
'''


class ProcessGroupTest(OwnSessionTestCase):
    def test_a_cli_that_exits_takes_what_it_left_running(self):
        pid_file = Path(self.folder) / "child.pid"
        manager = self.manager(lambda *_, **__: [sys.executable, "-c", LEAVES_A_CHILD, str(pid_file)])
        session = manager.create("claude", self.folder, "x")
        # Windows can see the renamed file before the exiting CLI releases the handle.
        self.wait(lambda: not session.busy)
        pid = int(pid_file.read_text(encoding="utf-8"))
        self.addCleanup(kill, pid)
        self.wait(lambda: not exists(pid))


# The CLI stand-in fails with a reason on stderr after one line of output.
SAYS_AND_FAILS = r'''
import json, sys
print("a warning that is no message")
sys.stdin.readline()
sys.stderr.write("disk quota exceeded\n")
sys.stderr.flush()
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "hi"}]}}), flush=True)
sys.exit(1)
'''


class UnwritableTranscriptTest(OwnSessionTestCase):
    def unwritable(self, manager, roles):
        original = manager.add_line

        def add_line(session, role, text):
            if role in roles:
                raise sqlite3.OperationalError("disk I/O error")
            original(session, role, text)
        manager.add_line = add_line

    def assert_released(self, manager, session):
        self.assertFalse(session.busy)
        self.assertEqual(session.state, "error")
        self.assertEqual(self.announced[-1]["kind"], "session_failed")
        self.assertEqual(manager.manage(session.session_id, {"expected_version": session.revision}, delete=True),
                         (200, {"deleted": True}))

    def test_a_cli_exit_frees_the_session_when_its_lines_cannot_be_stored(self):
        cli = program(self.folder, "claude", Path(self.folder) / "says_and_fails.py")
        (Path(self.folder) / "says_and_fails.py").write_text(SAYS_AND_FAILS, encoding="utf-8")
        manager = self.manager(lambda *_, **__: [cli])
        self.unwritable(manager, {"agent", "error"})
        with self.assertLogs("sessions.own", "ERROR") as logs:
            session = manager.create("claude", self.folder, "x")
            self.wait(lambda: self.announced)
        self.assertIn("disk I/O error", "\n".join(logs.output))
        self.assertFalse(session.backend.alive())
        self.assert_released(manager, session)
        del manager.add_line  # the disk has room again
        again = manager.create("claude", self.folder, "y")
        self.wait(lambda: not again.busy)
        self.assertIn("hi", [line["text"] for line in manager.lines(again.session_id, 0)[0]])


class TranscriptTest(OwnSessionTestCase):
    def test_a_deletions_checkpoint_waits_for_the_lines_being_read(self):
        manager, found = self.manager(), []
        session = OwnSession("claude", self.folder, "x")
        manager.sessions[session.session_id] = session
        for text in ("一", "二"):
            manager.add_line(session, "agent", text)

        def truncate():
            try:
                found.append(manager.store.truncate_wal())
            except sqlite3.Error as error:
                found.append(str(error))
        deletion = threading.Thread(target=truncate)

        def row(cursor, values):  # called with the SELECT half read
            if deletion.ident is None:
                deletion.start()
                deletion.join(0.5)
            return values
        manager.store.row_factory = row
        lines, _ = manager.lines(session.session_id, 0)
        deletion.join(5)
        self.assertEqual(([line["text"] for line in lines], found), (["一", "二"], [True]))


class AdmissionTest(OwnSessionTestCase):
    def test_a_turn_of_her_work_that_did_not_start_says_why(self):
        manager, ended = self.manager(lambda *_, **__: [str(Path(self.folder) / "no-such-tool")]), []
        manager.on_job_turn = lambda session, run_id, status, text, reason: ended.append((session.origin, run_id, status, text, reason))
        session = manager.create("claude", self.folder, "x", origin="job", run=SessionRun("run"))
        self.assertEqual(ended, [("job", "run", "failed", manager.lines(session.session_id, 0)[0][-1]["text"], "start_failed")])

    def test_what_codex_says_as_it_refuses_to_begin_reaches_the_user(self):
        manager = self.manager(script_argv(
            "import json, sys\nmessage = json.loads(sys.stdin.readline())\nprint('log in first', file=sys.stderr, flush=True)\n"
            "print(json.dumps({'id': message['id'], 'error': {'code': -1, 'message': 'no'}}), flush=True)\nsys.stdin.read()"))
        manager.create("codex", self.folder, "x")
        self.assertEqual(self.announced[-1]["detail"], "log in first")

    def test_a_cli_whose_next_turn_could_not_be_stored_is_not_left_running(self):
        manager = self.manager(script_argv(CODEX_THAT_REFUSES_A_TURN))
        session = manager.create("codex", self.folder, "x")
        self.wait(lambda: not session.busy)
        backend = session.backend
        with patch.object(manager, "add_line", side_effect=sqlite3.OperationalError("disk full")):
            self.assertEqual(manager.message(session.session_id, "y"), "failed")
        self.assertFalse(backend.alive())


# Its command hangs, and it with it, once per session; resumed, it says what it was resumed by and told.
HANGING_CLAUDE = r'''
import json, subprocess, sys, time
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
words = json.loads(sys.stdin.readline())["message"]["content"]
emit({"type": "system", "subtype": "init"})
emit({"type": "user", "message": {"role": "user", "content": words}, "isReplay": True})
if sys.argv[1]:
    emit({"type": "result", "result": f"{sys.argv[1]} {words}"})
    sys.stdin.read()
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
emit({"type": "assistant", "message": {"content": [{"type": "text", "text": str(child.pid)}]}})
time.sleep(60)
'''
HANGING_CODEX = r'''
import json, subprocess, sys, time
def emit(message): print(json.dumps(message), flush=True)
def on(method, **params): emit({"method": method, "params": {"threadId": "native-1", **params}})
resumed = None
for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message: continue
    method, params = message["method"], message["params"]
    if method == "thread/resume": resumed = params["threadId"]
    emit({"id": message["id"], "result": {"thread": {"id": "native-1"}, "turn": {"id": "t"}}})
    if method != "turn/start": continue
    on("turn/started", turn={"id": "t"})
    on("item/completed", item={"type": "userMessage", "id": "u", "content": params["input"]})
    if resumed:
        on("item/completed", item={"type": "agentMessage", "id": "m", "text": f"{resumed} {params['input'][0]['text']}"})
        on("turn/completed", turn={"id": "t", "status": "completed"})
        continue
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    on("item/completed", item={"type": "agentMessage", "id": "m", "text": str(child.pid)})
    time.sleep(60)
'''


class UnheededStopTest(OwnSessionTestCase):
    def test_a_program_that_does_not_heed_a_stop_goes_with_all_it_started_and_the_next_turn_resumes_its_session(self):
        for target, script in (("claude", HANGING_CLAUDE), ("codex", HANGING_CODEX)):
            with self.subTest(target), patch("sessions.own.STOP_WAIT", .2):
                manager, ended = self.manager(lambda _, settings=None, resume=None, **__: [sys.executable, "-c", script, resume or ""]), []
                manager.on_job_turn = lambda session, run_id, status, *_: ended.append((run_id, status))
                session = manager.create(target, self.folder, "x", origin="job", mode="workspace_write", run=SessionRun("first"))
                self.wait(lambda: manager.last_text(session.session_id))
                child = int(manager.last_text(session.session_id))
                self.addCleanup(kill, child)
                manager.interrupt(session.session_id)
                self.assertEqual(manager.message(session.session_id, "go on", SessionRun("second")), "later")
                self.wait(lambda: len(ended) == 2)
                self.assertEqual((ended, session.last_line),
                                 ([("first", "interrupted"), ("second", "completed")], "native-1 go on"))
                self.wait(lambda: not exists(child))
                manager.close(0)
                manager.store.close()


# A Codex that is stuck at its first turn/start until the second, then lets that turn begin ("late") or refuses it.
STUCK_CODEX = r'''
import json, sys, time
def emit(message):
    print(json.dumps(message), flush=True)
def turn(kind, id, **fields):
    emit({"method": "turn/" + kind, "params": {"threadId": "thr", "turn": {"id": id, **fields}}})
stuck = None
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "turn/start" and stuck is None:
        stuck = message["id"]
    elif method == "turn/start":
        if sys.argv[1] == "early":
            release = json.loads(next(sys.stdin))
            emit({"id": release["id"], "result": {}})
            emit({"id": stuck, "result": {"turn": {"id": "t1"}}})
            emit({"id": message["id"], "result": {"turn": {"id": "t2"}}})
            continue
        elif sys.argv[1] == "late":
            emit({"id": stuck, "result": {"turn": {"id": "t1"}}})
            turn("started", "t1")
            stop = json.loads(sys.stdin.readline())
            assert (stop["method"], stop["params"]["turnId"]) == ("turn/interrupt", "t1"), stop
            turn("completed", "t1", status="interrupted")
        elif sys.argv[1] == "incomplete":
            emit({"id": stuck, "result": {}})
        elif sys.argv[1] == "silent":
            time.sleep(1)
            turn("started", "t1")
            emit({"method": "item/completed", "params": {"threadId": "thr", "item": {"type": "agentMessage", "id": "m", "text": "stopped work"}}})
            turn("completed", "t1", status="completed")
        else:
            emit({"id": stuck, "error": {"code": -1, "message": "refused"}})
        emit({"id": message["id"], "result": {"turn": {"id": "t2"}}})
        turn("started", "t2")
        turn("completed", "t2", status="completed")
    elif "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
'''


class CodexStopTest(OwnSessionTestCase):
    def test_a_resumed_job_gets_only_its_own_answer_when_both_turns_end_before_the_start_replies(self):
        manager, ended, heard = self.manager(lambda *_, **__: [sys.executable, "-c", STUCK_CODEX, "early"]), [], []
        manager.on_job_turn = lambda session, job, status, text, reason: ended.append((job, status, text))
        session = manager.create("codex", self.folder, "first", run=SessionRun("first"))
        manager.interrupt(session.session_id)
        manager.message(session.session_id, "second", SessionRun("second", heard=lambda: heard.append(session.text)))
        for turn, answer in (("t1", "old"), ("t2", "new")):
            session.backend.handle(("turn/started", {"threadId": "thr", "turn": {"id": turn}}, None))
            params = {"threadId": "thr", "turnId": turn}
            session.backend.handle(("item/agentMessage/delta", {**params, "delta": answer}, None))
            session.backend.handle(("item/completed", {**params, "item": {"type": "userMessage", "content": []}}, None))
            session.backend.handle(("item/completed", {**params, "item": {"type": "agentMessage", "text": answer}}, None))
            session.backend.handle(("turn/completed", {"threadId": "thr", "turn": {"id": turn, "status": "completed"}}, None))
        session.backend.request("release", {})
        self.wait(lambda: len(ended) == 2)
        self.assertEqual(ended, [("first", "interrupted", None), ("second", "completed", "new")])
        self.assertEqual(heard, ["new"])
        self.assertEqual([line["text"] for line in manager.lines(session.session_id, 0)[0]], ["first", "second", "new"])

    def test_a_turn_codex_begins_itself_after_a_sub_agent_gives_the_job_its_answer(self):
        code = """
import json, sys
for line in sys.stdin:
    message = json.loads(line)
    if "id" in message:
        print(json.dumps({"id": message["id"], "result": {"thread": {"id": "thr"}, "turn": {"id": "t1"}}}), flush=True)
"""
        ended, manager = [], self.manager(script_argv(code))
        manager.on_job_turn = lambda session, job, status, text, reason: ended.append((status, text))

        def told(method, thread="thr", **params):
            backend.handle((method, {"threadId": thread, **params}, None))
        for outlasts in (True, False):
            with self.subTest(the_sub_agent_outlasts_the_turn=outlasts):
                ended.clear()
                backend = manager.create("codex", self.folder, "go", run=SessionRun("job")).backend
                self.wait(lambda: backend.turn_id == "t1")
                told("turn/started", "sub", turn={"id": "s"})
                told("item/completed", turnId="t1", item={"type": "agentMessage", "text": "interim"})
                told("turn/completed", turn={"id": "t1", "status": "completed"})
                told("turn/started", turn={"id": "t2"})
                if not outlasts:
                    told("turn/completed", "sub", turn={"id": "s", "status": "completed"})
                told("item/completed", turnId="t2", item={"type": "agentMessage", "text": "the whole report"})
                told("turn/completed", turn={"id": "t2", "status": "completed"})
                if outlasts:
                    told("turn/completed", "sub", turn={"id": "s", "status": "completed"})
                self.assertEqual(ended, [("completed", "the whole report")])

    def test_a_reply_without_a_turn_fails_and_the_user_can_resume_immediately(self):
        missing = """
import json, sys
for request in map(json.loads, sys.stdin):
    if "id" in request:
        print(json.dumps({"id": request["id"], "result": {"thread": {"id": "native-1"}}}), flush=True)
"""
        manager = self.manager(lambda _, settings=None, resume=None, **__: [sys.executable, "-c", HANGING_CODEX if resume else missing])
        failed = threading.Event()
        manager.announce = lambda _: failed.set()
        session = manager.create("codex", self.folder, "first")
        self.assertTrue(failed.wait(5))
        self.assertEqual(session.state, "error")
        self.assertEqual(manager.message(session.session_id, "retry"), "started")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", "native-1 retry"))

    def test_stop_ends_a_turn_codex_has_not_begun_and_leaves_the_next_one_alone(self):
        for mode in ("late", "refused", "incomplete"):
            with self.subTest(mode):
                manager = self.manager(lambda *_, **__: [sys.executable, "-c", STUCK_CODEX, mode])
                session = manager.create("codex", self.folder, "x")
                self.assertEqual(manager.interrupt(session.session_id), "interrupted")
                self.wait(lambda: not session.busy, 1)
                self.assertEqual(session.state, "idle")
                self.assertEqual(manager.message(session.session_id, "y"), "started")
                self.wait(lambda: not session.busy)
                self.assertEqual((session.state, self.announced), ("done", []))
                self.assertNotIn("error", [line["role"] for line in manager.lines(session.session_id, 0)[0]])

    def test_a_command_begun_between_the_stop_and_the_turns_name_ends_too(self):
        code = '''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
lists, ended = 0, []
for message in map(json.loads, sys.stdin):
    method, result = message.get("method"), {"thread": {"id": "thr"}, "ended": ended}
    if method == "turn/start":
        begun = message["id"]
        continue
    if method == "thread/backgroundTerminals/list":
        lists += 1
        result = {"data": [{"itemId": "c", "processId": "serve"}] if lists > 1 else []}
    elif method == "thread/backgroundTerminals/terminate":
        ended.append(message["params"]["processId"])
    if "id" in message: emit({"id": message["id"], "result": result})
    if method == "thread/backgroundTerminals/list" and lists == 1:
        emit({"method": "turn/started", "params": {"threadId": "thr", "turn": {"id": "t1"}}})
        emit({"method": "item/started", "params": {"threadId": "thr", "turnId": "t1", "item": {"id": "c", "type": "commandExecution"}}})
        emit({"id": begun, "result": {"turn": {"id": "t1"}}})
'''
        manager = self.manager(script_argv(code))
        session = manager.create("codex", self.folder, "x")
        manager.interrupt(session.session_id)
        self.wait(lambda: session.backend.request("report", {})["ended"] == ["serve"])

    def test_what_a_stopped_turn_says_once_it_has_a_name_is_not_taken_for_a_turn_of_codexs_own(self):
        code = '''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
for message in map(json.loads, sys.stdin):
    method = message.get("method")
    if method == "turn/start":
        begun = message["id"]
        continue
    if method == "name":
        emit({"id": begun, "result": {"turn": {"id": "t1"}}})
    if method == "begin":
        emit({"method": "turn/started", "params": {"threadId": "thr", "turn": {"id": "t1"}}})
        emit({"method": "item/completed", "params": {"threadId": "thr", "turnId": "t1", "item": {"type": "agentMessage", "text": "after the stop"}}})
    if "id" in message: emit({"id": message["id"], "result": {"thread": {"id": "thr"}, "data": []}})
'''
        manager = self.manager(script_argv(code))
        session = manager.create("codex", self.folder, "x")
        backend, named = session.backend, threading.Event()
        manager.interrupt(session.session_id)
        with patch.object(backend, "_started", side_effect=lambda *given, started=backend._started: (started(*given), named.set())):
            backend.request("name", {})
            self.assertTrue(named.wait(5))
        backend.request("begin", {})
        last = Future()  # a request is answered after all that came before it
        backend.messages.put(("last", {"threadId": "other"}, last))
        last.exception(5)
        self.assertNotIn("after the stop", [line["text"] for line in manager.lines(session.session_id, 0)[0]])

    def test_a_stopped_turn_codex_never_answered_does_no_work_inside_the_next_one(self):
        request, limits = stdio.JsonRpcChild.request, iter([.3])  # s, for the first turn/start alone

        async def impatient(client, method, params, timeout=30):
            return await request(client, method, params, next(limits, timeout) if method == "turn/start" else timeout)
        with patch.object(stdio.JsonRpcChild, "request", impatient):
            manager = self.manager(lambda *_, **__: [sys.executable, "-c", STUCK_CODEX, "silent"])
            session = manager.create("codex", self.folder, "x")
            manager.interrupt(session.session_id)
            self.wait(lambda: not session.busy)
            manager.message(session.session_id, "y")
            self.wait(lambda: not session.busy)
        self.assertNotIn("stopped work", [line["text"] for line in manager.lines(session.session_id, 0)[0]])


class CodexApprovalTest(OwnSessionTestCase):
    def setUp(self):
        super().setUp()
        self.manager_ = self.manager()
        self.session = OwnSession("codex", self.folder, "x")
        self.session.native_id = "thr-1"
        self.manager_.sessions[self.session.session_id] = self.session
        self.session.busy, self.session.run = True, SessionRun()
        self.session.run.phase = "running"
        self.backend = CodexBackend.__new__(CodexBackend)
        self.backend.manager, self.backend.session, self.backend.changes = self.manager_, self.session, {}
        self.backend.turn_id, self.backend.helpers, self.backend.early = "turn", {}, None

    def answer(self, method, params, decision=None):
        """The reply to Codex's request; decision answers the card it opens, if any."""
        reply = Future()
        self.backend.handle((method, {"threadId": "thr-1", "turnId": "turn", **params}, reply))
        if decision is not None:
            self.wait(self.broker.pending)
            [card] = self.broker.pending()
            self.broker.decide(card["request_id"], card["generation"], decision)
        return reply.result(5)

    def test_a_card_names_and_is_judged_in_the_folder_the_request_names(self):
        command, change = "item/commandExecution/requestApproval", "item/fileChange/requestApproval"
        self.backend.changes = {"f": [{"path": ".git/config", "diff": "+x", "kind": {"type": "update"}}],
                                "g": [{"path": "hosts", "diff": "+x", "kind": {"type": "update"}}]}
        for method, params, folder, dangerous in (
                (command, {"command": "make", "cwd": "/other"}, "/other", False), (command, {"command": "make"}, self.folder, False),
                (change, {"itemId": "f", "grantRoot": "/other"}, "/other", True), (change, {"itemId": "g", "grantRoot": "/etc"}, "/etc", True),
                (change, {"itemId": "g", "grantRoot": None}, self.folder, False),
                ("item/permissions/requestApproval", {"permissions": {"network": {"enabled": True}}, "cwd": "/other"}, "/other", False)):
            with self.subTest(method, params=params):
                reply = Future()
                self.backend.handle((method, {"threadId": "thr-1", "turnId": "turn", **params}, reply))
                self.wait(self.broker.pending)
                [card] = self.broker.pending()
                self.broker.decide(card["request_id"], card["generation"], "deny")
                reply.result(5)
                self.assertEqual((card["cwd"], card["dangerous"]), (folder, dangerous))

    def test_a_key_is_hidden_before_the_card_is_cut(self):
        secret = "sk-ant-api03-" + "A1b2C3d4" * 6
        for filler in (10, DETAIL_MAX - 12):  # the second leaves only the start of the key before the cut
            with self.subTest(filler):
                reply = Future()
                self.backend.handle(("item/commandExecution/requestApproval", {"threadId": "thr-1", "turnId": "turn",
                                     "command": "echo " + "a" * filler + " " + secret + " " + "b" * filler}, reply))
                self.wait(self.broker.pending)
                [card] = self.broker.pending()
                self.broker.decide(card["request_id"], card["generation"], "deny")
                reply.result(5)
                self.assertNotIn("sk-ant", json.dumps(card))
                self.assertEqual(card["summary_truncated"], filler > 10)

    def test_the_card_of_an_outside_tool_holds_its_arguments(self):
        arguments = {"to": "all", "secret": {"value": "demo123"}, "body": "a" * 300 + "end"}
        reply = Future()
        self.backend.handle(("mcpServer/elicitation/request", {"threadId": "thr-1", "turnId": "turn", "serverName": "mail", "message": "Allow send?",
                             "mode": "form", "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_params": arguments}}, reply))
        self.wait(self.broker.pending)
        [card] = self.broker.pending()
        self.broker.decide(card["request_id"], card["generation"], "deny")
        reply.result(5)
        server, message, shown = card["tool_summary"].split("\n")
        self.assertEqual((server, message), ("mail", "Allow send?"))
        self.assertNotIn("demo123", shown)
        self.assertEqual(json.loads(shown), {**arguments, "secret": "[已遮蔽:密钥]"})

    def test_a_permissions_request_too_long_to_show_is_declined(self):
        permissions = {"fileSystem": {"write": [f"/repo/dir{i}" for i in range(1000)]}}
        reply = self.answer("item/permissions/requestApproval", {"reason": "needs write", "permissions": permissions})
        self.assertEqual(reply, {"permissions": {}, "scope": "turn"})
        self.assertEqual(self.broker.pending(), [])

    def test_only_the_desktop_servers_own_form_on_this_thread_gets_a_card(self):
        self.manager_.computer_control = ComputerControlConfig("/tmp/desktop.sock")
        form = {"serverName": SERVER_NAME, "threadId": "thr-1", "message": "act", "mode": "form",
                "requestedSchema": {"type": "object", "properties": {}},
                "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_params": {"action": "click"}}}
        fields = {"requestedSchema": {"type": "object", "properties": {"name": {"type": "string"}}}}
        for change in ({"serverName": "other", **fields}, fields, {"threadId": "thr-other"}, {"_meta": {}},
                       {"mode": "url", "url": "https://example.com"}):
            with self.subTest(change):
                reply = self.answer("mcpServer/elicitation/request", {**form, **change})
                self.assertEqual(reply, {"action": "decline", "content": None})
                self.assertEqual(self.broker.pending(), [])
        reply = self.answer("mcpServer/elicitation/request", form, "deny")
        self.assertEqual(reply["action"], "decline")

    def test_a_harmless_commands_card_offers_the_yes_for_the_session(self):
        ask = "item/commandExecution/requestApproval"
        for params, scope in (({"command": "/bin/zsh -lc 'npm test'"}, "/bin/zsh -lc 'npm test'"),
                              ({"command": "npm ci", "networkApprovalContext": {"host": "registry.npmjs.org", "protocol": "https"}}, "registry.npmjs.org"),
                              ({"command": "/bin/zsh -lc 'git push'"}, None), ({"command": "y", "kind": "writeStdin"}, None)):
            with self.subTest(params):
                reply = Future()
                self.backend.handle((ask, {"threadId": "thr-1", "turnId": "turn", **params}, reply))
                self.wait(self.broker.pending)
                [card] = self.broker.pending()
                self.assertEqual(card["session_scope"], scope and {"kind": "rule", "detail": scope})
                self.broker.decide(card["request_id"], card["generation"], "allow_session" if scope else "allow")
                self.assertEqual(reply.result(5), {"decision": "acceptForSession" if scope else "accept"})

    def test_a_request_handled_after_its_turn_ended_is_declined(self):
        self.manager_.turn_ended(self.session, "completed", None)
        reply = self.answer("item/commandExecution/requestApproval", {"itemId": "c1", "command": "ls"})
        self.assertEqual(reply, {"decision": "decline"})
        self.assertEqual(self.broker.pending(), [])
