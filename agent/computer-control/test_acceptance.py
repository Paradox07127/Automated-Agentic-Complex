"""acceptance.py against a fake shell: it reads only the fixture's own window."""
import contextlib
import io
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import acceptance
from tool_gateway.computer_use import validate


class FakeClient:
    """Answers desktop_status with windows; records every call after the real client's argument check."""
    def __init__(self, windows):
        self.windows, self.calls = windows, []

    def call(self, method, params, *, internal=False):
        validate(method, params, internal=internal)
        self.calls.append((method, params))
        if method == "desktop_status":
            return {"enabled": True, "ax_trusted": True, "windows": self.windows}
        raise AssertionError(method)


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


if __name__ == "__main__":
    unittest.main()
