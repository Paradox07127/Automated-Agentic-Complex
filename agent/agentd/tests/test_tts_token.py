from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.credential import TtsCredential
from infra.secrets import MemorySecrets, ModelError
from tools import tts_token  # noqa: E402


class FakeRun:
    def __init__(self, code=0):
        self.code, self.calls = code, []

    def __call__(self, argv, input=None, **kwargs):
        self.calls.append((argv, input))
        return type("Done", (), {"returncode": self.code})()


class TtsTokenTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = MemorySecrets()
        self.credential = TtsCredential(Path(tmp.name) / "sub" / "tts-token", self.store)

    def test_push_sends_the_token_on_stdin_never_in_argv(self):
        tts_token.ensure(self.credential)
        run = FakeRun()
        tts_token.push(self.credential.get(), "ws", "/srv/tts/state/tts-token", run=run)
        [(argv, given)] = run.calls
        token = self.credential.get().strip()
        self.assertNotIn(token, " ".join(argv))
        self.assertEqual(given, token + "\n")

    def test_failed_rotation_keeps_the_old_token(self):
        tts_token.ensure(self.credential)
        old = self.credential.get()
        with self.assertRaises(SystemExit):
            tts_token.rotate(self.credential, "ws", "/remote/tts-token", run=FakeRun(code=255))
        self.assertEqual(self.credential.get(), old)
        self.assertEqual(list(self.store._values.values()), [old.encode()])

    def test_a_failed_switch_to_the_new_reference_keeps_the_old_token(self):
        self.credential.put("old")
        replace = Path.replace

        def failing(path, target):
            if Path(target) == self.credential.ref:
                raise OSError("disk gone")
            return replace(path, target)
        with mock.patch.object(Path, "replace", failing), self.assertRaises(ModelError):
            self.credential.put("new")
        self.assertEqual(self.credential.get(), "old")
        self.assertEqual(list(self.store._values.values()), [b"old"])


if __name__ == "__main__":
    unittest.main()
