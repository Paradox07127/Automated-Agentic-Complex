import io
import subprocess
import sys
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import setup_mac  # noqa: E402
import setup_windows  # noqa: E402


class SetupMacTest(unittest.TestCase):
    """setup_mac.main in a temporary DIR, with pip, venv, the conversion and the downloads replaced."""

    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.models = self.dir / 'models'
        self.source = self.models / 'Qwen3.5-2B'
        self.python = self.dir / 'venv' / 'bin' / 'python3'
        self.steps, self.fetched = [], []
        self.pip_works = True

    def fetch_hf_repo(self, repo, revision, dest):
        self.fetched.append(dest)
        dest.mkdir(parents=True, exist_ok=True)
        (dest / 'config.json').write_text('{}', encoding='utf-8')

    def run_step(self, step, command, **kwargs):
        self.steps.append(step)
        if step == 'venv':
            self.python.parent.mkdir(parents=True, exist_ok=True)
            self.python.touch()
            self.pip_works = True
        elif step == 'translator':
            Path(command[5]).mkdir()

    def pip_version(self, command, **kwargs):
        self.assertEqual(command[1:], ['-m', 'pip', '--version'])
        return subprocess.CompletedProcess(command, 0 if self.pip_works else 1)

    def setup(self):
        out = io.StringIO()
        with mock.patch.object(sys, 'argv', ['setup_mac.py', str(self.dir)]), \
                mock.patch.object(sys, 'platform', 'darwin'), mock.patch.object(sys, 'version_info', (3, 12)), \
                mock.patch.object(setup_mac.os, 'uname', lambda: types.SimpleNamespace(machine='arm64'), create=True), \
                mock.patch.object(subprocess, 'run', self.pip_version), \
                mock.patch.object(setup_windows, 'fetch_hf_repo', self.fetch_hf_repo), \
                mock.patch.object(setup_windows, 'fetch_hf', lambda *args: None), \
                mock.patch.object(setup_windows, 'run', self.run_step), \
                redirect_stdout(out):
            setup_mac.main()
        return out.getvalue()

    def test_a_translator_folder_the_user_already_had_is_kept(self):
        self.source.mkdir(parents=True)
        (self.source / 'model.safetensors').write_bytes(b'mine')
        out = self.setup()
        self.assertEqual((self.source / 'model.safetensors').read_bytes(), b'mine')
        self.assertIn(f'kept {self.source}', out)
        self.assertTrue((self.models / 'Qwen3.5-2B-8bit').is_dir())

    def test_the_translator_download_this_setup_made_is_deleted_after_conversion_even_after_an_interruption(self):
        run_step = self.run_step

        def interrupted(step, command, **kwargs):
            if step == 'translator':
                raise SystemExit('translator failed')
            run_step(step, command, **kwargs)
        with mock.patch.object(self, 'run_step', interrupted), self.assertRaises(SystemExit):
            self.setup()
        self.assertTrue(self.source.is_dir())
        out = self.setup()
        self.assertFalse(self.source.exists())
        self.assertNotIn('kept', out)
        self.assertTrue((self.models / 'Qwen3.5-2B-8bit').is_dir())

    def test_a_venv_left_without_pip_is_made_again(self):
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        self.pip_works = False
        self.setup()
        self.assertEqual(self.steps[:2], ['venv', 'packages'])

    def test_a_working_venv_is_kept(self):
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        self.setup()
        self.assertNotIn('venv', self.steps)


if __name__ == '__main__':
    unittest.main()
