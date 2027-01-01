import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.tokens import TokenError, ensure_state_dir, read_token, write_secret
from support import assert_private, link_dir, link_file, needs_modes


class SecretPathTests(unittest.TestCase):
    def test_secret_is_written_private(self):
        with tempfile.TemporaryDirectory() as tmp:
            ensure_state_dir(tmp)
            path = Path(tmp) / "hook.token"
            write_secret(path, "t\n")
            assert_private(self, path)
            self.assertEqual(read_token(path), "t")

    @needs_modes
    def test_a_readable_secret_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "hook.token"
            write_secret(path, "t\n")
            path.chmod(0o644)
            with self.assertRaises(TokenError):
                read_token(path)

    @needs_modes
    def test_a_folder_that_cannot_be_made_is_not_called_somebody_elses(self):
        with tempfile.TemporaryDirectory() as tmp:
            closed = Path(tmp) / "closed"
            closed.mkdir(0o500)
            with self.assertRaisesRegex(TokenError, "Permission denied"):
                ensure_state_dir(closed / "state")

    def refused(self, path):
        for action in (lambda: read_token(path), lambda: write_secret(path, "replaced")):
            with self.assertRaises((OSError, TokenError)):
                action()

    def linked(self, link):
        """A link made by link(target, path) to a secret is refused, and the secret stays."""
        with tempfile.TemporaryDirectory() as tmp:
            target, path = Path(tmp) / "other", Path(tmp) / "hook.token"
            write_secret(target, "keep me")
            link(target, path)
            self.refused(path)
            self.assertEqual(target.read_text(encoding="utf-8"), "keep me")

    def test_a_hardlink_or_folder_is_neither_read_nor_written(self):
        self.linked(os.link)
        with tempfile.TemporaryDirectory() as tmp:
            self.refused(tmp)

    def test_a_symlink_is_neither_read_nor_written(self):
        self.linked(lambda target, path: link_file(self, path, target))

    @needs_modes
    def test_a_fifo_is_neither_read_nor_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.mkfifo(Path(tmp) / "fifo")
            self.refused(Path(tmp) / "fifo")

    def test_state_directory_is_private_and_not_a_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state"
            ensure_state_dir(state)
            assert_private(self, state)
            state.chmod(0o755)
            ensure_state_dir(state)
            assert_private(self, state)
            link = Path(tmp) / "state-link"
            link_dir(link, state)
            with self.assertRaises((OSError, TokenError)):
                ensure_state_dir(link)
