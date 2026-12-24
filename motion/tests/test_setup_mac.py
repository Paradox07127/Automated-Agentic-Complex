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


class CheckDriverTest(unittest.TestCase):
    def test_a_driver_without_a_gpu_is_told_what_is_missing(self):
        """nvidia-smi then exits with an error it prints where the GPUs would be."""
        failed = subprocess.CompletedProcess([], 9, "NVIDIA-SMI has failed because it couldn't communicate, and NVIDIA GPU is in WDDM mode.\n", '')
        with mock.patch.object(subprocess, 'run', return_value=failed), self.assertRaisesRegex(SystemExit, 'needs an NVIDIA GPU'):
            setup_windows.check_driver()


class SetupMacTest(unittest.TestCase):
    """setup_mac.main in a temporary DIR, with pip, venv, the conversion and the downloads replaced."""

    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.models = self.dir / 'models'
        self.source = self.models / 'Qwen3.5-2B'

    def fetch_hf_repo(self, repo, revision, dest):
        dest.mkdir(parents=True, exist_ok=True)
        (dest / 'config.json').write_text('{}', encoding='utf-8')

    def run_step(self, step, command, **kwargs):
        if step == 'translator':
            Path(command[5]).mkdir()

    def setup(self):
        out = io.StringIO()
        with mock.patch.object(sys, 'argv', ['setup_mac.py', str(self.dir)]), \
                mock.patch.object(sys, 'platform', 'darwin'), mock.patch.object(sys, 'version_info', (3, 12)), \
                mock.patch.object(setup_mac.os, 'uname', lambda: types.SimpleNamespace(machine='arm64'), create=True), \
                mock.patch.object(subprocess, 'run', lambda command, **kwargs: subprocess.CompletedProcess(command, 0)), \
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


if __name__ == '__main__':
    unittest.main()
