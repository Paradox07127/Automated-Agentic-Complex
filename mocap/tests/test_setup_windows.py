"""Windows mocap setup on a temporary installation with simulated system commands."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from mocap import setup_windows  # noqa: E402

SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'


class SetupWindowsTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.token = self.dir / 'token'
        self.python = self.dir / 'venv' / 'Scripts' / 'python.exe'
        self.permissions = []
        self.sid_error = self.acl_error = False
        self.pip_ready = self.installed = False
        self.enterContext(mock.patch.object(sys, 'platform', 'win32'))
        self.enterContext(mock.patch.object(sys, 'version_info', (3, 12)))
        self.enterContext(mock.patch.object(sys, 'argv', ['setup_windows.py', str(self.dir)]))
        self.enterContext(mock.patch.object(setup_windows, 'check_driver'))
        self.enterContext(mock.patch.object(setup_windows.subprocess, 'run', self.command))
        self.enterContext(mock.patch('builtins.print'))

    def command(self, command, **kwargs):
        program, *args = map(str, command)
        if program == 'whoami':
            return subprocess.CompletedProcess(command, int(self.sid_error), stdout=f'"desktop\\installer","{SID}"\n')
        if program == 'icacls':
            self.assertEqual(Path(args[0]), self.token)
            self.assertCountEqual(args[1:], ['/inheritance:r', '/grant:r', f'*{SID}:(R,W)'])
            self.permissions.append(self.token.read_text(encoding='utf-8'))
            return subprocess.CompletedProcess(command, int(self.acl_error))
        if args[:2] == ['-m', 'venv']:
            self.assertFalse(self.pip_ready, 'a working environment must survive a rerun')
            python = Path(args[2]) / 'Scripts' / 'python.exe'
            python.parent.mkdir(parents=True, exist_ok=True)
            python.touch()
            self.pip_ready = True
        elif args[:2] == ['-m', 'pip']:
            self.assertEqual(Path(program), self.python)
            if args[2] == '--version':
                return subprocess.CompletedProcess(command, int(not self.pip_ready))
            self.assertTrue(self.python.is_file() and self.pip_ready, 'pip must work before installing packages')
            self.installed = args[2] == 'install'
        else:
            self.fail(f'unexpected command {command}')
        return subprocess.CompletedProcess(command, 0)

    def test_a_failed_lock_leaves_no_secret_and_retry_preserves_the_new_token(self):
        self.acl_error = True
        with self.assertRaises(SystemExit):
            setup_windows.main()
        if self.token.exists():
            self.assertEqual(self.token.read_bytes(), b'')
        self.acl_error = False
        setup_windows.main()
        secret = self.token.read_text(encoding='utf-8')
        self.assertTrue(secret.strip())
        setup_windows.main()
        self.assertEqual(self.permissions, ['', '', secret])
        self.assertEqual(self.token.read_text(encoding='utf-8'), secret)

    def test_an_unknown_user_cannot_receive_a_token(self):
        self.sid_error = True
        with self.assertRaises(SystemExit):
            setup_windows.main()
        self.assertFalse(self.token.exists())
        self.assertFalse(self.permissions)

    def test_an_interrupted_environment_is_repaired_before_installing_packages(self):
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        setup_windows.main()
        self.assertTrue(self.installed)


if __name__ == '__main__':
    unittest.main()
