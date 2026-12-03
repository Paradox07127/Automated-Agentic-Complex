import json
from pathlib import Path
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import notarize

DMG = Path("/nonexistent/Agentic Complex.dmg")
SUBMISSION = "2efe2717-52ef-43a5-96dc-0797e4ca1041"


class FakeRun:
    def __init__(self, submit):
        self.submit = submit
        self.calls = []

    def __call__(self, command, **kwargs):
        self.calls.append(command)
        if command[1:3] == ["notarytool", "submit"]:
            return self.submit(command)
        if command[1:3] == ["notarytool", "log"]:
            return subprocess.CompletedProcess(command, 0, '{"issues": [{"message": "not signed"}]}', "")
        return subprocess.CompletedProcess(command, 0, "", "")


def outcome(status, code=0):
    return lambda command: subprocess.CompletedProcess(command, code, json.dumps(
        {"id": SUBMISSION, "status": status, "message": "Processing complete"}), "")


class NotarizeTests(unittest.TestCase):
    def assert_profile_only(self, run):
        for command in run.calls:
            if command[1:2] == ["notarytool"]:
                self.assertEqual(command[command.index("--keychain-profile") + 1], "release-profile")
                self.assertFalse({"--password", "-p", "--apple-id", "--team-id", "--key", "--key-id", "--issuer"} & set(command),
                                 command)

    def test_the_dmg_itself_is_submitted_stapled_and_validated(self):
        run = FakeRun(outcome("Accepted"))

        result = notarize.notarize(DMG, "release-profile", run=run)

        self.assertEqual(result, {"id": SUBMISSION, "status": "Accepted", "covers": ["Agentic Complex.dmg"]})
        self.assertEqual(run.calls, [
            ["xcrun", "notarytool", "submit", str(DMG), "--keychain-profile", "release-profile", "--wait",
             "--output-format", "json"],
            ["xcrun", "stapler", "staple", str(DMG)],
            ["xcrun", "stapler", "validate", str(DMG)],
        ])
        self.assert_profile_only(run)

    def test_invalid_submission_fetches_the_log_and_fails_without_stapling(self):
        run = FakeRun(outcome("Invalid", code=1))

        with self.assertRaises(notarize.NotarizationError) as raised:
            notarize.notarize(DMG, "release-profile", run=run)

        self.assertIn(SUBMISSION, str(raised.exception))
        self.assertIn("Invalid", str(raised.exception))
        self.assertIn("not signed", str(raised.exception))
        self.assertIn(["xcrun", "notarytool", "log", SUBMISSION, "--keychain-profile", "release-profile"], run.calls)
        self.assertFalse(any(command[1:2] == ["stapler"] for command in run.calls))
        self.assert_profile_only(run)

    def test_notarytool_error_fails_with_its_output(self):
        run = FakeRun(lambda command: subprocess.CompletedProcess(
            command, 69, "", "Error: No Keychain password item found for profile: release-profile"))

        with self.assertRaises(notarize.NotarizationError) as raised:
            notarize.notarize(DMG, "release-profile", run=run)

        self.assertIn("No Keychain password item found", str(raised.exception))
        self.assertEqual([command[1:3] for command in run.calls], [["notarytool", "submit"]])
        self.assert_profile_only(run)


if __name__ == "__main__":
    unittest.main()
