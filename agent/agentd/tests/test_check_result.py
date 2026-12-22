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
