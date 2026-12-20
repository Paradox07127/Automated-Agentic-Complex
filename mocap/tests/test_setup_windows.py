"""Unit tests for the Windows mocap setup (mocap/setup_windows.py), with every command it runs faked."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap import setup_windows  # noqa: E402

SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'


class SetupWindowsTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.token = self.dir / 'token'
        self.python = self.dir / 'venv' / 'Scripts' / 'python.exe'
        self.calls = []
        self.fail_step = None
        self.whoami_code = 0
        self.pip_code = 0
        for patcher in (mock.patch.object(sys, 'platform', 'win32'),
                        mock.patch.object(sys, 'version_info', (3, 12, 4, 'final', 0)),
                        mock.patch.object(sys, 'argv', ['setup_windows.py', str(self.dir)]),
                        mock.patch.dict('os.environ', {'USERNAME': 'installer'}),
                        mock.patch.object(setup_windows, 'check_driver'),
                        mock.patch.object(setup_windows, 'run', self.fake_run),
                        mock.patch.object(setup_windows.subprocess, 'run', self.fake_subprocess_run),
                        mock.patch('builtins.print')):
            patcher.start()
            self.addCleanup(patcher.stop)

    def fake_run(self, step, command, **kwargs):
        text = self.token.read_text(encoding='utf-8') if self.token.exists() else None
        self.calls.append((step, [str(c) for c in command], text))
        if step == 'venv':
            self.python.parent.mkdir(parents=True, exist_ok=True)
            self.python.touch()
        if step == self.fail_step:
            raise SystemExit(f'{step} failed')

    def fake_subprocess_run(self, command, **kwargs):
        command = [str(c) for c in command]
        if command[0] == 'whoami':
            return subprocess.CompletedProcess(command, self.whoami_code,
                                               stdout=f'"desktop-1\\installer","{SID}"\n' if self.whoami_code == 0 else '',
                                               stderr='')
        if command[1:] == ['-m', 'pip', '--version']:
            return subprocess.CompletedProcess(command, self.pip_code, stdout='', stderr='')
        raise AssertionError(f'unexpected command {command}')

    def steps(self):
        return [step for step, _, _ in self.calls]

    def icacls_calls(self):
        return [(command, text) for step, command, text in self.calls if step == 'token']

    def test_first_run_locks_the_empty_token_before_writing_the_secret(self):
        setup_windows.main()
        [(command, text)] = self.icacls_calls()
        self.assertEqual(command[0], 'icacls')
        self.assertEqual(text, '')
        self.assertGreater(len(self.token.read_text(encoding='utf-8').strip()), 20)

    def test_rerun_with_a_token_locks_it_again_and_keeps_the_secret(self):
        setup_windows.main()
        secret = self.token.read_text(encoding='utf-8')
        self.calls.clear()
        setup_windows.main()
        [(command, text)] = self.icacls_calls()
        self.assertEqual(command[0], 'icacls')
        self.assertEqual(text, secret)
        self.assertEqual(self.token.read_text(encoding='utf-8'), secret)

    def test_failed_icacls_leaves_no_secret_in_the_token(self):
        self.fail_step = 'token'
        with self.assertRaises(SystemExit):
            setup_windows.main()
        self.assertEqual(self.token.read_text(encoding='utf-8') if self.token.exists() else '', '')

    def test_rerun_after_failed_icacls_writes_the_secret_once_locked(self):
        self.fail_step = 'token'
        with self.assertRaises(SystemExit):
            setup_windows.main()
        self.fail_step = None
        setup_windows.main()
        self.assertGreater(len(self.token.read_text(encoding='utf-8').strip()), 20)

    def test_token_is_granted_to_the_installing_users_sid(self):
        setup_windows.main()
        [(command, _)] = self.icacls_calls()
        self.assertEqual(command[1:], [str(self.token), '/inheritance:r', '/grant:r', f'*{SID}:(R,W)'])

    def test_unreadable_user_sid_stops_setup_before_the_token_is_written(self):
        self.whoami_code = 1
        with self.assertRaises(SystemExit):
            setup_windows.main()
        self.assertFalse(self.token.exists())
        self.assertNotIn('token', self.steps())

    def test_venv_without_working_pip_is_made_again_before_the_install(self):
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        self.pip_code = 1
        setup_windows.main()
        self.assertEqual(self.steps()[:2], ['venv', 'packages'])

    def test_working_venv_is_kept(self):
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        setup_windows.main()
        self.assertNotIn('venv', self.steps())
        self.assertEqual(self.steps()[0], 'packages')

    def test_missing_venv_is_made_before_the_install(self):
        setup_windows.main()
        self.assertEqual(self.steps()[:2], ['venv', 'packages'])


if __name__ == '__main__':
    unittest.main()
