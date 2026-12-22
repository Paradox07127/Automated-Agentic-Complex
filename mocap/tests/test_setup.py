"""The mocap setup of both systems on a temporary installation, with simulated system commands and downloads."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from mocap import setup_mac, setup_windows  # noqa: E402

WEIGHTS = {'instanthmr-medium-fit1.onnx', 'mhr-body.onnx', 'yolox_tiny.onnx', 'face_landmarker.task'}


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.pip_ready, self.steps, self.downloads = False, [], []
        self.enterContext(mock.patch.object(sys, 'version_info', (3, 12)))
        self.enterContext(mock.patch.object(setup_windows, 'check_driver'))
        self.enterContext(mock.patch.object(setup_windows.subprocess, 'run', self.command))
        self.enterContext(mock.patch.object(setup_windows, 'fetch', self.fetch))
        self.enterContext(mock.patch.object(setup_windows, 'fetch_hf', lambda repo, revision, name, dest: self.fetch(name, dest)))
        self.enterContext(mock.patch('builtins.print'))

    def fetch(self, url, dest):
        if dest.exists():
            return
        self.downloads.append(dest.name)
        dest.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(dest, 'w') as z:
            z.writestr('InstantHMR-6b187ea/instanthmr/__init__.py', '')

    def command(self, command, **kwargs):
        program, *args = map(str, command)
        if args[:2] == ['-m', 'venv']:
            self.assertFalse(self.pip_ready, 'a working environment must survive a rerun')
            python = Path(args[2]) / self.python
            python.parent.mkdir(parents=True, exist_ok=True)
            python.touch()
            self.pip_ready = True
        elif args[:3] == ['-m', 'pip', '--version']:
            return subprocess.CompletedProcess(command, int(not self.pip_ready))
        else:
            self.assertTrue(Path(program) == self.root / self.python and self.pip_ready)
            self.steps.append('packages' if args[:3] == ['-m', 'pip', 'install'] else 'models')
            if self.steps[-1] == 'models':
                weights, code = map(Path, args[-2:])
                self.assertEqual({p.name for p in weights.iterdir()}, WEIGHTS)
                self.assertTrue((code / 'instanthmr' / '__init__.py').is_file())
        return subprocess.CompletedProcess(command, 0)

    def test_an_interrupted_setup_is_repaired_and_a_rerun_downloads_nothing_again(self):
        for setup, system, self.python in ((setup_mac, 'darwin', 'venv/bin/python3'), (setup_windows, 'win32', 'venv/Scripts/python.exe')):
            with self.subTest(system), tempfile.TemporaryDirectory() as folder, mock.patch.object(sys, 'platform', system), \
                    mock.patch.object(os, 'uname', lambda: types.SimpleNamespace(machine='arm64'), create=True), \
                    mock.patch.object(sys, 'argv', ['setup', folder, '--yes']):
                self.root = Path(folder).resolve()
                self.pip_ready, self.steps, self.downloads = False, [], []
                (self.root / self.python).parent.mkdir(parents=True)
                (self.root / self.python).touch()
                (self.root / 'InstantHMR.part' / 'half').mkdir(parents=True)
                setup.main()
                self.assertEqual(self.steps, ['packages', 'models'])
                self.assertEqual(set(self.downloads), WEIGHTS | {'InstantHMR.zip'})
                self.assertEqual({p.name for p in self.root.iterdir()}, {'venv', 'weights', 'InstantHMR'})
                self.downloads.clear()
                setup.main()
                self.assertEqual(self.downloads, [])


    def test_nothing_is_downloaded_or_made_until_the_user_agrees(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(sys, 'platform', 'darwin'), \
                mock.patch.object(os, 'uname', lambda: types.SimpleNamespace(machine='arm64'), create=True), \
                mock.patch.object(sys, 'argv', ['setup', folder]):
            for answer in ('', 'n', EOFError):
                with self.subTest(answer), mock.patch('builtins.input', side_effect=[answer]), self.assertRaises(SystemExit):
                    setup_mac.main()
            self.assertEqual((self.downloads, self.steps, list(Path(folder).iterdir())), ([], [], []))

    def test_an_incomplete_instanthmr_folder_is_named_instead_of_failing_later(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'InstantHMR').mkdir()
            with self.assertRaises(SystemExit) as stop:
                setup_windows.fetch_instant(root)
            self.assertIn(str(root / 'InstantHMR'), str(stop.exception.code))
            self.assertIn('rename or delete', str(stop.exception.code))
            self.assertEqual(self.downloads, [])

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
