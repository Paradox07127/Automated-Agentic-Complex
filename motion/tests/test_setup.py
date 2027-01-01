import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import setup_windows  # noqa: E402


class CheckDriverTest(unittest.TestCase):
    def test_a_driver_without_a_gpu_is_told_what_is_missing(self):
        """nvidia-smi then exits with an error it prints where the GPUs would be."""
        failed = subprocess.CompletedProcess([], 9, "NVIDIA-SMI has failed because it couldn't communicate, and NVIDIA GPU is in WDDM mode.\n", '')
        with mock.patch.object(subprocess, 'run', return_value=failed), self.assertRaisesRegex(SystemExit, 'needs an NVIDIA GPU'):
            setup_windows.check_driver()

    def test_nothing_is_installed_before_the_gpu_is_checked(self):
        with mock.patch.object(sys, 'platform', 'win32'), mock.patch.object(sys, 'version_info', (3, 12)), \
                mock.patch.object(sys, 'argv', ['setup_windows.py', 'motion']), \
                mock.patch.object(setup_windows, 'check_driver', side_effect=SystemExit('no GPU')), \
                mock.patch.object(setup_windows, 'make_venv', side_effect=AssertionError('installed')), self.assertRaisesRegex(SystemExit, 'no GPU'):
            setup_windows.main()


if __name__ == '__main__':
    unittest.main()
