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
