"""What the mocap setup asks and advises, with its system commands and downloads replaced."""
from pathlib import Path
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from mocap import setup_mac, setup_windows  # noqa: E402


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(sys, 'version_info', (3, 12)))
        self.enterContext(mock.patch.object(setup_windows, 'check_driver'))
        self.effects = [self.enterContext(mock.patch.object(owner, name)) for owner, name in (
            (setup_windows.subprocess, 'run'), (setup_windows, 'fetch'), (setup_windows, 'fetch_hf'))]
        self.enterContext(mock.patch('builtins.print'))

    def test_nothing_is_downloaded_or_made_until_the_user_agrees(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(sys, 'platform', 'darwin'), \
                mock.patch.object(os, 'uname', lambda: types.SimpleNamespace(machine='arm64'), create=True), \
                mock.patch.object(sys, 'argv', ['setup', folder]):
            for answer in ('', 'n', EOFError):
                with self.subTest(answer), mock.patch('builtins.input', side_effect=[answer]), self.assertRaises(SystemExit):
                    setup_mac.main()
            self.assertEqual(([call for effect in self.effects for call in effect.mock_calls], list(Path(folder).iterdir())), ([], []))

    def test_removal_advice_never_deletes_a_folder_that_already_held_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for setup_dir, deletes_folder in ((root / 'new', True), (root, True), (root, False)):
                if not deletes_folder:
                    (root / 'thesis.docx').touch()
                with self.subTest(deletes_folder=deletes_folder), mock.patch('builtins.print') as shown:
                    setup_windows.confirm('1 GB', 'a GPU', setup_dir, True)
                    text = shown.call_args.args[0]
                    self.assertEqual('delete that folder' in text, deletes_folder)
                    if not deletes_folder:
                        self.assertIn('venv, InstantHMR and weights', text)


if __name__ == '__main__':
    unittest.main()
