from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.check_result import parse  # noqa: E402


class CheckResultTest(unittest.TestCase):
    def test_a_run_failed_by_its_exit_code_or_its_words_and_another_command_is_no_check(self):
        for command, body, result in (
                ("swift test", {"error": "Exit code 1\nExecuted 12 tests"}, ("swift test", True)),
                ("python -m pytest", {"tool_response": {"stdout": "", "stderr": "", "exit_code": 2}}, ("pytest", True)),
                ("cargo test", {"tool_response": "test result: FAILED. 3 passed; 1 failed"}, ("cargo test", True)),
                ("npm test | tail -5", {"tool_response": " Tests  2 failed | 10 passed (12)"}, ("npm test", True)),
                ("pytest -q | tail -1", {"tool_response": "2 failed in 1.2s"}, ("pytest", True)),
                ("pytest -q | tail -1", {"tool_response": "1 error in 0.1s"}, ("pytest", True)),
                ("pytest | tail -3", {"tool_response": "\x1b[31mFAILED\x1b[0m tests/a.py::t"}, ("pytest", True)),
                ("swift test | tail -3", {"tool_response": "Executed 12 tests, with 3 failures (0 unexpected)"}, ("swift test", True)),
                ("swift test | tail -3", {"tool_response": "Executed 12 tests, with 0 failures"}, ("swift test", False)),
                ("pytest", {"tool_response": "log: 3 failed logins\n5 errors in the fixture\n2 passed, 0 failed in 0.1s"}, ("pytest", False)),
                ("pytest", {}, None),
                ("ls", {"error": "Exit code 1"}, None)):
            with self.subTest(command, body=body):
                self.assertEqual(parse("Bash", {"command": command}, body), result)


if __name__ == "__main__":
    unittest.main()
