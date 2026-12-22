import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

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

    def test_symlink_is_neither_read_nor_truncated(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "other"
            target.write_text("keep me", encoding="utf-8")
            target.chmod(0o600)
            link = Path(tmp) / "hook.token"
            link_file(self, link, target)
            for action in (lambda: read_token(link), lambda: write_secret(link, "replaced")):
                with self.assertRaises((OSError, TokenError)):
                    action()
                self.assertEqual(target.read_text(encoding="utf-8"), "keep me")

    @needs_modes
    def test_foreign_owner_is_rejected_before_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "hook.token"
            write_secret(path, "keep me")
            with patch("infra.tokens.os.getuid", return_value=os.getuid() + 1):
                for action in (lambda: read_token(path), lambda: write_secret(path, "replaced")):
                    with self.assertRaises(TokenError):
                        action()
            self.assertEqual(path.read_text(encoding="utf-8"), "keep me")

    def test_non_regular_secret_and_hardlink_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "folder"
            folder.mkdir()
            target = Path(tmp) / "target"
            write_secret(target, "keep me")
            link = Path(tmp) / "link"
            os.link(target, link)
            for path in (folder, link):
                for action in (lambda: read_token(path), lambda: write_secret(path, "replaced")):
                    with self.assertRaises((OSError, TokenError)):
                        action()
            self.assertEqual(target.read_text(encoding="utf-8"), "keep me")

    @needs_modes
    def test_a_fifo_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            fifo = Path(tmp) / "fifo"
            os.mkfifo(fifo)
            for action in (lambda: read_token(fifo), lambda: write_secret(fifo, "replaced")):
                with self.assertRaises((OSError, TokenError)):
                    action()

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

    @needs_modes
    def test_a_state_directory_of_another_owner_is_refused(self):
        with tempfile.TemporaryDirectory() as state:
            with patch("infra.tokens.os.getuid", return_value=os.getuid() + 1):
                with self.assertRaises(TokenError):
                    ensure_state_dir(state)
