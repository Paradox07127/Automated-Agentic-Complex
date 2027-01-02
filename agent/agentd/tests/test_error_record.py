"""agentd-error.jsonl: the envelope and its folding, route errors, failed turns, speech failures and missing grants."""
import json
import logging
from pathlib import Path
import socket
import sqlite3
import ssl
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest.mock import patch

import httpx

import support
from character_agent.harness.transport import HarnessError
from daemon.agentd_server import AgentdServer
from daemon.error_record import WINDOW_S, ErrorLog, appender, exception_detail, failure, record_unhandled
from infra.fault import cause_of, errno_of, fault, located, slip, told_by
from infra.secrets import ModelError
import test_trace_server

HOOK, UI = "hook-token", support.UI


def records(lines):
    return [json.loads(line) for line in lines]


class CauseTest(unittest.TestCase):
    def test_a_service_that_was_slow_or_said_no_is_not_told_as_no_network(self):
        said_no = urllib.error.HTTPError("http://x", 500, "no", {}, None)
        self.addCleanup(said_no.close)
        for error, cause in ((httpx.ReadTimeout("slow"), "timed_out"), (httpx.ConnectError("none"), "offline"),
                             (urllib.error.URLError(TimeoutError("slow")), "timed_out"), (said_no, "service_error"),
                             (urllib.error.URLError(ConnectionRefusedError()), "offline")):
            with self.subTest(error=error):
                self.assertEqual(cause_of(error), cause)

    def test_the_own_numbers_of_tls_and_name_lookup_are_not_read_as_system_errors(self):
        for error, name in ((ssl.SSLError(1, "bad record"), None), (socket.gaierror(8, "not known"), None),
                            (PermissionError(1, "no"), "EPERM")):
            with self.subTest(error=error):
                self.assertEqual(errno_of(error), name)


class ExceptionDetailTest(unittest.TestCase):
    def test_exception_detail_redacts_secrets(self):
        try:
            raise RuntimeError("failed with Authorization: Bearer sk-ant-secret12345678901234567890 for user@example.com")
        except RuntimeError as exc:
            detail = exception_detail(exc)
        self.assertNotIn("sk-ant-secret", detail)
        self.assertNotIn("user@example.com", detail)
        self.assertIn("[已遮蔽:密钥]", detail)


class ToldByTest(unittest.TestCase):
    def test_a_process_that_ran_out_of_memory_tells_it_in_its_last_lines(self):
        for line, cause in (("torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB", "gpu_out_of_memory"),
                            ("ggml_vulkan: Device memory allocation of size 90 failed. vk::Device: ErrorOutOfDeviceMemory", "gpu_out_of_memory"),
                            ("ggml_metal: error: Insufficient Memory (kIOGPUCommandBufferCallbackErrorOutOfMemory)", "gpu_out_of_memory"),
                            ("terminate called after throwing an instance of 'std::bad_alloc'", "out_of_memory"),
                            ("vk::Queue::submit: ErrorDeviceLost", "gpu_lost")):
            with self.subTest(line):
                self.assertEqual(told_by(["loading", line, "exiting"]), {"cause": cause})

    def test_other_output_and_what_came_long_before_tell_no_cause(self):
        self.assertEqual(told_by(["CUDA out of memory"] + ["ready"] * 30), {})
        self.assertEqual(told_by([]), {})
        recovered = ["Traceback (most recent call last):", '  File "/s/tts.py", line 5, in run', "torch.OutOfMemoryError: CUDA out of memory."]
        self.assertEqual(told_by([*recovered, *["ready"] * 30, "vk::Queue::submit: ErrorDeviceLost"]), {"cause": "gpu_lost"})


class UnhandledTest(unittest.TestCase):
    def setUp(self):
        self.lines = []
        self.errors = ErrorLog(self.lines.append)
        root = logging.getLogger()
        self.addCleanup(setattr, threading, "excepthook", threading.excepthook)
        self.addCleanup(setattr, root, "handlers", root.handlers[:])
        root.handlers = []
        record_unhandled(self.errors)

    def run_thread(self, target):
        thread = threading.Thread(target=target)
        thread.start()
        thread.join()

    def test_what_ends_a_thread_is_recorded_once_with_its_count(self):
        def look():
            raise ValueError("unknown character None")
        for _ in range(3):
            self.run_thread(look)
        self.errors.flush(everything=True)
        found = records(self.lines)
        self.assertEqual([(r["code"], r["count"]) for r in found], [("internal_error", 1), ("internal_error", 2)])
        self.assertIn("ValueError", found[0]["message"])
        self.assertIn("unknown character None", found[0]["detail"])

    def test_a_thread_that_leaves_with_system_exit_is_no_error(self):
        def leave():
            raise SystemExit(1)
        self.run_thread(leave)
        self.assertEqual(self.lines, [])

    def test_an_exception_a_loop_logs_and_survives_is_recorded_and_a_warning_is_not(self):
        log = logging.getLogger("fixture")
        try:
            raise KeyError("events")
        except KeyError:
            log.warning("tried again", exc_info=True)
            log.exception("step failed")
        found = records(self.lines)
        self.assertEqual([r["message"] for r in found], ["step failed: KeyError in test_error_record.py " + self._testMethodName])


    def test_a_fault_is_recorded_once_with_its_origin_and_no_word_of_its_text(self):
        log = logging.getLogger("fixture")
        try:
            try:
                Path("/Users/jane/Secret plan.docx").read_text(encoding="utf-8")
            except OSError as error:
                raise ValueError("Secret plan") from error
        except ValueError as error:
            log.error("job failed", extra=fault(error, stage="job"))
            log.exception("and again on its way up")
        [found] = records(self.lines)
        self.assertEqual((found["code"], found["message"], found["stage"], found["cause"], found["errno"]),
                         ("internal_error", "job failed", "job", "file_missing", "ENOENT"))
        self.assertEqual([e["type"] for e in found["errors"]], ["FileNotFoundError", "ValueError"])
        self.assertNotIn("Secret", self.lines[0])

    def test_an_error_a_model_or_the_user_can_cause_too_is_recorded_only_when_the_program_made_it(self):
        log = logging.getLogger("fixture")
        self.addCleanup(log.setLevel, log.level)
        log.setLevel(logging.INFO)  # as agentd's root
        for error in (ValueError("no such file"), ModelError("rate_limited"), ConnectionError(), KeyError("x"), sqlite3.OperationalError("no such table")):
            log.info("not done: %s", type(error).__name__, extra=slip(error))
        self.assertEqual([r["message"] for r in records(self.lines)], ["not done: KeyError", "not done: OperationalError"])

    def test_an_engine_the_system_or_the_user_ended_is_no_error(self):
        log = logging.getLogger("fixture")
        for code in (-15, 1073807364, 3221225786, -11, 1, None):
            log.warning("engine %s", code, extra=fault(code="engine_failed", exit=code))
        self.assertEqual([r["message"] for r in records(self.lines)], ["engine -11", "engine 1", "engine None"])

    def test_an_engine_that_could_not_start_while_windows_ends_the_session_is_no_error(self):
        now = [1000.0]
        errors = ErrorLog(self.lines.append, clock=lambda: now[0])
        ended = lambda code: errors.record("engine_failed", str(now[0]), exit=code)  # noqa: E731
        ended(3221225794)
        now[0] += 10
        ended(1073807364)
        ended(3221225794)
        ended(-11)
        now[0] += 130
        ended(3221225794)
        self.assertEqual([(r["message"], r["exit"]) for r in records(self.lines)],
                         [("1000.0", 3221225794), ("1010.0", -11), ("1140.0", 3221225794)])

    def test_the_place_is_agentds_own_file_line_and_column_from_the_inside_out(self):
        try:
            appender(None)
        except TypeError as error:
            [link] = located(error)
        self.assertRegex(link["at"][0], r"^daemon/error_record\.py:[1-9]\d*:[1-9]\d*$")

    def test_one_text_at_two_places_is_two_records(self):
        for place in ("a.py:1:0", "b.py:2:0", "a.py:1:0"):
            with patch("daemon.error_record.located", lambda _: [{"type": "ValueError", "at": [place]}]):
                self.errors.record("internal_error", "same", error=ValueError("same"))
        self.errors.flush(everything=True)
        self.assertEqual([(r["errors"][0]["at"], r["count"]) for r in records(self.lines)],
                         [(["a.py:1:0"], 1), (["b.py:2:0"], 1), (["a.py:1:0"], 1)])

    def test_two_ends_of_a_process_are_two_records(self):
        for given in ({"exit": "code 1"}, {"exit": "signal SIGSEGV"}, {"exit": "signal SIGSEGV", "cause": "gpu_lost"}, {"exit": "code 1"}):
            self.errors.record("process_exit", "the helper ended", **given)
        self.errors.flush(everything=True)
        self.assertEqual([(r["exit"], r.get("cause"), r["count"]) for r in records(self.lines)],
                         [("code 1", None, 1), ("signal SIGSEGV", None, 1), ("signal SIGSEGV", "gpu_lost", 1), ("code 1", None, 1)])


class AppenderTest(unittest.TestCase):
    def test_a_file_name_that_is_no_text_is_still_recorded(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "errors.jsonl"
            ErrorLog(appender(path)).record("file_unreadable", "cannot read a\udcff.txt")
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["message"], "cannot read a\udcff.txt")


class FailureCodeTest(unittest.TestCase):
    def test_only_a_refused_sign_in_reads_as_an_expired_login(self):
        error = lambda name, **fields: type(name, (Exception,), fields)()
        for raised, code in ((error("APIStatusError", status_code=403), "access_denied"),
                             (error("APIStatusError", status_code=401), "auth_expired"),
                             (error("AuthenticationError"), "auth_expired"), (error("AuthorNotFound"), "unknown")):
            with self.subTest(raised=type(raised).__name__, code=code):
                self.assertEqual(failure(raised)[0], code)


class RouteErrorTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        support.give_stores(self, self.server)
        self.lines = []
        self.server.errors = ErrorLog(self.lines.append)
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    request = support.request

    def test_a_repeated_error_is_written_with_its_count_after_the_window_while_agentd_runs(self):
        now = [1000.0]
        log = ErrorLog(self.lines.append, clock=lambda: now[0])
        for _ in range(3):
            log.record("fixture", "again")
        self.server.errors = log
        now[0] += WINDOW_S
        self.server._beat(time.monotonic(), {})
        self.assertEqual([r["count"] for r in records(self.lines)], [1, 2])

    def test_a_4xx_is_recorded_with_route_status_and_code_but_no_body_or_query_value(self):
        self.assertEqual(self.request("GET", "/brief/day?date=secret-day"), (400, {"error": "invalid_date"}))
        self.assertGreaterEqual(self.request("PATCH", "/memory/facts/fact-secret", {"text": "秘密的话"})[0], 400)
        self.assertEqual(self.request("GET", "/no/such/route?token=abc")[0], 404)
        self.assertEqual(self.request("GET", "/state", token=None)[0], 401)
        found = records(self.lines)
        self.assertEqual([(r["code"], r["message"], r.get("req")) for r in found][0],
                         ("invalid_date", "GET /brief/day 400", "GET /brief/day"))
        self.assertTrue(found[1]["message"].startswith("PATCH /memory/facts/"))
        self.assertEqual([(r["code"], r["message"]) for r in found[2:]],
                         [("not_found", "GET - 404"), ("unauthorized", "GET /state 401")])
        text = "".join(self.lines)
        for secret in ("secret-day", "fact-secret", "秘密", "token=abc"):
            self.assertNotIn(secret, text)

    def test_a_request_that_came_at_the_wrong_time_is_no_error_and_a_failure_is(self):
        with patch.object(self.server, "tap", lambda *_, **__: (409, {"error": "busy", "while": "speaking"})):
            self.assertEqual(self.request("POST", "/interaction/tap", {"character_id": self.server.character})[0], 409)
        with patch.object(self.server, "tap", lambda *_, **__: 1 / 0):
            self.assertEqual(self.request("POST", "/interaction/tap", {"character_id": self.server.character})[0], 500)
        self.assertEqual([r["code"] for r in records(self.lines)], ["internal_error"])


class TurnErrorTest(test_trace_server.TraceServerCase):
    def setUp(self):
        super().setUp()
        self.lines = []
        self.server.errors = ErrorLog(self.lines.append)

    def test_a_failed_turn_has_its_kernel_code_and_message_in_trace_and_record(self):
        def timed_out(text, context):
            raise TimeoutError("read timed out after the user's words")
            yield
        self.server.mouth.stream = timed_out
        said = self.line("你好")
        turn = self.only_turn()
        [settled] = self.of(self.events(turn["trace_id"], with_text=True), "turn.settled")
        self.assertEqual((settled["status"], settled["attrs"]["error_code"], settled["attrs"]["error_message"]),
                         ("failed", "timeout", "TimeoutError"))
        self.assertEqual(turn["error_code"], "timeout")
        [record] = records(self.lines)
        self.assertEqual({k: record[k] for k in ("code", "message", "turn_id", "trace_id")},
                         {"code": "timeout", "message": "text turn failed: TimeoutError",
                          "turn_id": said["line_id"], "trace_id": turn["trace_id"]})
        self.assertNotIn("你好", self.lines[0])
        self.assertNotIn("read timed out", self.lines[0])

    def test_a_failure_of_the_model_told_again_names_no_place_of_the_program(self):
        def failed(text, context):
            raise HarnessError("unknown", "overloaded", failure={"code": "unknown"})
            yield
        self.server.mouth.stream = failed
        self.line("你好")
        [record] = records(self.lines)
        self.assertEqual((record["code"], "errors" in record), ("unknown", False))
