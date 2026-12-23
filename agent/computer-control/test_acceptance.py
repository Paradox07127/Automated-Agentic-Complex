"""acceptance.py against a fake shell: it reads and writes only the fixture's own window."""
import contextlib
import io
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import acceptance
from tool_gateway.computer_use import validate

FIXTURE = "local.agenticcomplex.controlfixture"


class FakeClient:
    """Answers desktop_status with windows; records every call after the real client's argument check."""
    def __init__(self, windows):
        self.windows, self.calls = windows, []

    def call(self, method, params, *, internal=False):
        validate(method, params, internal=internal)
        self.calls.append((method, params))
        if method == "desktop_status":
            return {"enabled": True, "ax_trusted": True, "windows": self.windows}
        return {"snapshot_id": "s1", "target": {"bundle_id": FIXTURE, "pid": 41, "window_id": 7}, "lines": 3,
                "tree": "1 text field"}


def run(windows):
    client = FakeClient(windows)
    with mock.patch.object(acceptance, "ComputerControlClient", return_value=client), \
            mock.patch.object(sys, "argv", ["acceptance.py", "--support-dir", "/nonexistent"]), \
            contextlib.redirect_stdout(io.StringIO()):
        try:
            return acceptance.main(), client.calls
        except RuntimeError as error:
            return str(error), client.calls


class Acceptance(unittest.TestCase):
    def test_an_app_the_shell_matched_by_name_is_not_read(self):
        # The shell also matches an exe or shown name, case aside, when no app has the id itself.
        result, calls = run([{"window_id": 9, "pid": 90, "bundle_id": "com.example.other"}])
        self.assertEqual(result, "Fixture window was missing or ambiguous; no action taken")
        self.assertEqual([method for method, _ in calls], ["desktop_status"])

    def test_the_fixture_window_is_read_by_its_pid_and_window(self):
        result, calls = run([{"window_id": 7, "pid": 41, "bundle_id": FIXTURE}])
        self.assertEqual(result, 0)
        self.assertEqual(calls[1], ("desktop_observe", {"target": {"pid": 41, "window_id": 7}, "include_text": True,
                                                        "fresh": True}))


if __name__ == "__main__":
    unittest.main()
