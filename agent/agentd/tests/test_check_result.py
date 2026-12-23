from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.check_result import parse  # noqa: E402

SWIFT = {"error": "Exit code 1\nTest Case '-[CompanionCoreTests.HostSeatTests testA]' failed\n"
                  "Executed 12 tests, with 3 failures (0 unexpected)"}


class CheckResultTest(unittest.TestCase):
    def test_claude_failure_body(self):
        result = parse("Bash", {"command": "swift test"}, SWIFT)
        self.assertEqual(result, {"label": "swift test", "exit": 1, "failed": 3, "total": 12,
                                  "names": ["CompanionCoreTests.HostSeatTests.testA"], "suites": ["HostSeatTests"]})

    def test_codex_pytest_stdout_stderr(self):
        result = parse("shell", {"command": ["python", "-m", "pytest"]},
                       {"tool_response": {"stdout": "FAILED a.py::C::test_a - boom\nFAILED b.py::D::test_b\n"
                                                    "2 failed, 5 passed", "stderr": "", "exit_code": 1}})
        self.assertEqual(result["names"], ["a.py::C::test_a", "b.py::D::test_b"])
        self.assertEqual((result["failed"], result["total"], result["suites"]), (2, 7, ["C", "D"]))

    def test_piped_pytest_with_only_errors_counts_them(self):
        result = parse("Bash", {"command": "pytest 2>&1 | tail -20"},
                       {"tool_response": {"stdout": "ERROR a.py - ImportError\n=== 2 errors in 0.3s ===", "stderr": ""}})
        self.assertEqual((result["exit"], result["failed"], result["total"]), (None, 2, 2))
        clean = parse("Bash", {"command": "pytest 2>&1 | tail -20"},
                      {"tool_response": {"stdout": "=== 5 passed in 0.3s ===", "stderr": ""}})
        self.assertEqual((clean["exit"], clean["failed"], clean["total"]), (None, 0, 5))

    def test_a_later_line_with_no_failures_does_not_clear_an_earlier_failure(self):
        result = parse("Bash", {"command": "pytest"},
                       {"tool_response": "FAILED tests/test_a.py::test_x - assert 0\n"
                                         "===== 1 failed, 3 passed in 0.5s =====\ncoverage: 0 errors\n"})
        self.assertEqual((result["exit"], result["failed"], result["total"]), (None, 1, 4))
        unnamed = parse("Bash", {"command": "pytest"},
                        {"tool_response": "===== 1 failed, 3 passed in 0.5s =====\ncoverage: 0 errors\n"})
        self.assertEqual((unnamed["exit"], unnamed["failed"], unnamed["total"]), (None, 1, 4))
        clean = parse("Bash", {"command": "pytest"},
                      {"tool_response": "===== 4 passed in 0.5s =====\ncoverage: 0 errors\n"})
        self.assertEqual((clean["exit"], clean["failed"], clean["total"]), (None, 0, 4))

    def test_a_long_run_s_an_old_pytest_s_and_a_coloured_summary_line_keep_their_counts(self):
        for output in ("==== 1 failed, 2 passed in 75.34s (0:01:15) ====", "==== 1 failed, 2 passed in 0.12 seconds ====",
                       "\x1b[31m==== \x1b[31m\x1b[1m1 failed\x1b[0m, \x1b[32m2 passed\x1b[0m\x1b[31m in 0.40s\x1b[0m\x1b[31m ====\x1b[0m"):
            with self.subTest(output):
                result = parse("Bash", {"command": "pytest 2>&1 | tail -20"}, {"tool_response": {"stdout": output, "stderr": ""}})
                self.assertEqual((result["failed"], result["total"]), (1, 3))

    def test_only_a_runner_s_summary_line_is_counted(self):
        for output in ("5 errors while parsing fixtures/bad.json (expected)\n===== 2 passed in 0.1s =====",
                       "log: 3 failed logins for user x\n2 passed in 0.1s"):
            with self.subTest(output):
                result = parse("Bash", {"command": "pytest"}, {"tool_response": output})
                self.assertEqual((result["failed"], result["total"]), (0, 2))
        # controls: the summary lines of pytest, Jest, Vitest and cargo keep their counts
        for output, counts in (("==== 1 failed, 2 passed, 1 warning, 1 error in 0.40s ====", (2, 4)),
                               ("Tests:       1 failed, 3 passed, 4 total", (1, 4)),
                               ("      Tests  1 failed | 3 passed (4)", (1, 4)),
                               ("test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; "
                                "finished in 0.00s", (1, 4))):
            with self.subTest(output):
                result = parse("Bash", {"command": "pytest"}, {"tool_response": output})
                self.assertEqual((result["failed"], result["total"]), counts)
