from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.check_result import parse  # noqa: E402


class CheckResultTest(unittest.TestCase):
    def test_only_a_finished_check_has_a_result(self):
        for command, body, result in (
                ("swift test", {"hook_event_name": "PostToolUseFailure", "error": "compilation error"}, ("swift test", True)),
                ("go test ./...", {"tool_response": "Process exited with code 1\nFAIL"}, ("go test", True)),
                ("npm test", {"tool_response": "Exit code: 1"}, ("npm test", True)),
                ("pytest", {"tool_response": "Process running with session ID 12\ncollecting ..."}, None),
                ("pytest", {"tool_response": "collecting ..."}, None),
                ("pytest", {"tool_response": "Process exited with code 0"}, ("pytest", False)),
                ("python -m unittest", {"tool_response": "Ran 2 tests in 0.1s\n\nOK"}, ("unittest", False))):
            with self.subTest(command, body=body):
                self.assertEqual(parse("exec_command", {"cmd": command}, body), result)

    def test_runner_names_count_only_where_a_command_runs(self):
        for command, label in (
                ("rg pytest tests/", None), ("git grep 'swift test'", None),
                ("cat tools/test_gate.sh", None), ("python -c 'import unittest'", None),
                ("cd tests && PYTHONPATH=.. .venv/bin/python3.12 -m unittest | tail", "unittest"),
                (["/bin/zsh", "-lc", "env MODE=ci uv run pytest -q | tail"], "pytest"),
                ("printf x | npm run test", "npm run test"), ("bash tools/test_gate.sh", "_gate.sh"),
                ("python3 -I -X dev -W error::EncodingWarning -m unittest discover", "unittest"),
                ("python3 -Werror::UserWarning -m pytest", "pytest"),
                ("py -m pytest -q", "pytest"), (r".\.venv\Scripts\pytest.exe -q", "pytest"), ("npm run test:unit", "npm run test")):
            with self.subTest(command):
                self.assertEqual(parse("Bash", {"command": command}, {"exit_code": 1}), (label, True) if label else None)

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
