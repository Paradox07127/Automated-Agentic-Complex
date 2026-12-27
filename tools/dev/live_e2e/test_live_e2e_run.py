"""run.py puts the user's settings back and keeps other programs' windows out of its notes."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run  # noqa: E402

FIXTURE_PID = 4242


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='live-e2e-run-')
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.enterContext(mock.patch.object(run, 'log'))
        h = self.h = run.Harness(self.dir / 'out', self.dir / 'work')
        h.out.mkdir(parents=True, exist_ok=True)
        files = self.dir / 'files'
        files.mkdir(exist_ok=True)
        h.logs = {name: files / f'{name}.log' for name in ('agentd', 'shell', 'electron')}
        h.config_path, h.blacklist_path = files / 'support/config.json', files / 'state/blacklist.json'
        h.fixture = mock.Mock(pid=FIXTURE_PID)


class MainTest(Case):
    def test_a_crash_after_open_fails_the_run_and_keeps_the_report(self):
        h = run.WindowsHarness(self.dir / 'out', self.dir / 'work', self.dir / 'support', False)

        def opened(first):
            h.console = mock.Mock(pid=1234, returncode=7)
            h.console_log = h.logs['electron'].open('ab')
            h.console_log.write(b'[1234:FATAL:window.cc] failure\n')
            return {}, []

        with mock.patch.object(run.sys, 'platform', 'win32'), mock.patch.object(run, 'WindowsHarness', return_value=h), \
                mock.patch.object(run, 'listening', return_value=False), mock.patch.object(run.time, 'sleep'), \
                mock.patch.multiple(h, build=mock.DEFAULT, prepare_settings=mock.DEFAULT, start_fixture=mock.DEFAULT,
                                    open_session=opened, usage=dict), self.assertRaises(SystemExit) as raised:
            run.main(['--scenario', 'open', '--out', str(h.out), '--work', str(self.dir / 'work'), '--support', str(h.support)])
        self.assertIn('1234', str(raised.exception))
        report = json.loads((h.out / 'report.json').read_bytes())
        self.assertTrue(any('FATAL' in line for line in report['problems']))

    def test_windows_refuses_the_installed_apps_support_directory(self):
        roaming = 'C:\\Users\\u\\AppData\\Roaming'
        with mock.patch.object(run.sys, 'platform', 'win32'), mock.patch.object(os, 'environ', dict(os.environ, APPDATA=roaming)), \
                self.assertRaises(SystemExit) as raised:
            run.main(['--scenario', 'ask', '--out', str(self.dir / 'out'), '--work', str(self.dir / 'work'),
                      '--support', roaming + '\\Agentic Complex'])
        self.assertIn('installed', str(raised.exception.code))
        self.assertFalse((self.dir / 'work').exists())


class SettingsTest(Case):
    def test_a_blacklist_there_before_the_run_comes_back(self):
        self.h.config_path.parent.mkdir(parents=True)
        self.h.config_path.write_bytes(b'{}')
        self.h.blacklist_path.parent.mkdir(parents=True, exist_ok=True)
        original = b'{"bundle_ids": ["existing.app"]}'
        self.h.blacklist_path.write_bytes(original)
        with mock.patch.object(self.h, 'other_apps', return_value={'example.editor'}):
            self.h.prepare_settings()
        self.assertEqual(json.loads(self.h.blacklist_path.read_bytes())['bundle_ids'], ['example.editor', 'existing.app'])
        self.h.restore_settings()
        self.assertEqual(self.h.blacklist_path.read_bytes(), original)

    def test_a_backup_left_by_an_interrupted_run_is_never_restored(self):
        self.h.config_path.parent.mkdir(parents=True)
        self.h.config_path.write_bytes(b'{"newer": true}')
        self.h.backup.mkdir(parents=True)
        (self.h.backup / 'config.json').write_bytes(b'{"older": true}')
        (self.h.backup / 'blacklist.json.absent').touch()
        self.h.blacklist_path.parent.mkdir(parents=True)
        self.h.blacklist_path.write_bytes(b'{"schema": 1}')
        self.h.restore_settings()
        with self.assertRaises(run.NotRun) as blocked:
            self.h.prepare_settings()
        self.assertIn(str(self.h.backup), str(blocked.exception))
        self.h.restore_settings()
        self.assertEqual(self.h.config_path.read_bytes(), b'{"newer": true}')
        self.assertEqual(self.h.blacklist_path.read_bytes(), b'{"schema": 1}')


class PrivacyTest(Case):
    def focus(self, front):
        self.h.ax = lambda *args: front
        self.h.shell_pids = lambda: [77]
        return json.dumps(self.h.focus_owner(), ensure_ascii=False)

    def test_another_programs_window_stays_out_of_the_notes(self):
        seen = self.focus({'pid': 999, 'bundle': 'com.apple.mail', 'top': {'name': 'Secret', 'owner': 'Mail'}})
        self.assertNotIn('com.apple.mail', seen)
        self.assertNotIn('Secret', seen)
        self.assertNotIn('Mail', seen)
        seen = self.focus({'pid': FIXTURE_PID, 'top': {'name': 'Secret', 'owner': 'Mail', 'pid': 999}})
        self.assertNotIn('Secret', seen)
        h = run.WindowsHarness(self.dir / 'out', self.dir / 'work', self.dir / 'support', False)
        h.fixture = mock.Mock(pid=FIXTURE_PID)
        with mock.patch.object(run, 'foreground_window', lambda: {'pid': 999, 'class': 'Mail', 'title': 'Secret'}):
            seen = json.dumps(h.focus_owner(), ensure_ascii=False)
        self.assertNotIn('Secret', seen)
        self.assertNotIn('Mail', seen)


if __name__ == '__main__':
    unittest.main()
