import contextlib
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.credential import TtsCredential
from infra.platform import make_private_dir
from infra.secrets import MemorySecrets, ModelError
from support import assert_private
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
        self.path = Path(tmp.name) / "sub" / "tts-token"
        self.store = MemorySecrets()
        self.credential = TtsCredential(self.path, self.store)

    def test_ensure_creates_a_private_token_once(self):
        make_private_dir(self.path.parent)  # as agentd makes its state directory
        tts_token.ensure(self.credential)
        first = self.credential.get()
        assert_private(self, self.credential.ref)
        self.assertGreaterEqual(len(first.strip()), 40)
        tts_token.ensure(self.credential)
        self.assertEqual(self.credential.get(), first)

    def test_push_sends_the_token_on_stdin_never_in_argv_and_the_command_needs_the_host_for_it(self):
        tts_token.ensure(self.credential)
        run = FakeRun()
        tts_token.push(self.credential.get(), "ws", "/srv/tts/state/tts-token", run=run)
        [(argv, given)] = run.calls
        token = self.credential.get().strip()
        self.assertEqual(argv[:2], ["ssh", "ws"])
        self.assertNotIn(token, " ".join(argv))
        self.assertEqual(given, token + "\n")
        self.assertIn("umask 077", argv[2])
        self.assertIn("/srv/tts/state/tts-token", argv[2])
        for action in ("push", "rotate"):
            code, err, push = self.main(action, "--file", str(self.path), env={"AAC_TTS_TOKEN_REMOTE": "/r"})
            self.assertEqual((code, push.call_count), (2, 0))
            self.assertIn("needs the TTS host", err)
        code, err, push = self.main("push", "--file", str(self.path), env={"AAC_TTS_SSH_HOST": "ws",
                                                                            "AAC_TTS_TOKEN_REMOTE": "/r"})
        self.assertEqual(code, None, err)
        push.assert_called_once_with(self.credential.get(), "ws", "/r")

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

    def test_rotation_replaces_both_sides_with_one_new_token(self):
        make_private_dir(self.path.parent)  # as agentd makes its state directory
        tts_token.ensure(self.credential)
        old = self.credential.get()
        run = FakeRun()
        tts_token.rotate(self.credential, "ws", "/remote/tts-token", run=run)
        new = self.credential.get()
        self.assertNotEqual(new, old)
        self.assertEqual(run.calls[0][1], new.strip() + "\n")
        assert_private(self, self.credential.ref)

    def test_rotation_stops_before_ssh_if_the_store_cannot_save(self):
        old = tts_token.ensure(self.credential)
        run = FakeRun()
        with mock.patch.object(self.store, "put", side_effect=ModelError("secret_store_unavailable")):
            with self.assertRaisesRegex(ModelError, "secret_store_unavailable"):
                tts_token.rotate(self.credential, "ws", "/remote/tts-token", run=run)
        self.assertEqual(run.calls, [])
        self.assertEqual(self.credential.get(), old)

    def main(self, *argv, env=None):
        """tts_token.main() with argv and only env set; returns (exit code, stderr) when it exits."""
        environ = {k: v for k, v in os.environ.items() if k not in ("AAC_TTS_SSH_HOST", "AAC_TTS_TOKEN_REMOTE")}
        environ.update(env or {})
        err = io.StringIO()
        with mock.patch.dict(os.environ, environ, clear=True), mock.patch.object(sys, "argv", ["tts_token.py", *argv]), \
                mock.patch.object(tts_token, "push") as push, \
                mock.patch.object(tts_token, "system_store", return_value=self.store), contextlib.redirect_stderr(err), \
                contextlib.redirect_stdout(io.StringIO()):
            try:
                tts_token.main()
            except SystemExit as e:
                return e.code, err.getvalue(), push
        return None, err.getvalue(), push


if __name__ == "__main__":
    unittest.main()
