"""run.py's harness and main(), with every process, page, agentd call and the clock stubbed: when a request is over, what
a repeat counts, how a run starts and cleans up, and what reaches its report."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run  # noqa: E402

BAR = run.BAR
FIXTURE_PID = 4242
SHARING = {'on': True, 'phase': 'sharing'}


def status(t, text, reply=False, progress=False):
    return {'t': t, 'text': text, 'reply': reply, 'progress': progress, 'review': False, 'manual': False,
            'interrupt': False, 'standby': False, 'resting': ''}


def fixture_tree(step=1):
    controls = [{'role': 'AXButton', 'title': title} for title in ('Back', 'Next', 'Reset')]
    return {'windows': [{'title': run.FIXTURE_TITLE, 'controls': controls + [{'role': 'AXStaticText',
                                                                             'value': f'Step {step} of {run.STEPS}'}]}]}


class Clock:
    """time.time and time.sleep of a clock that moves only when the code asks it the time or sleeps."""

    def __init__(self, now=1000.0):
        self.now = now

    def time(self):
        self.now += 0.01
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='live-e2e-run-')
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.clock = Clock()
        for patch in (mock.patch('time.time', self.clock.time), mock.patch('time.sleep', self.clock.sleep),
                      mock.patch.object(run, 'log')):
            patch.start()
            self.addCleanup(patch.stop)
        self.h = self.harness()

    def harness(self):
        h = run.Harness(self.dir / 'out', self.dir / 'work')
        h.out.mkdir(parents=True, exist_ok=True)
        files = self.dir / 'files'
        files.mkdir(exist_ok=True)
        h.logs = {name: files / f'{name}.log' for name in ('agentd', 'shell', 'electron')}
        h.config_path, h.blacklist_path = files / 'support/config.json', files / 'state/blacklist.json'
        h.fixture = mock.Mock(pid=FIXTURE_PID)
        return h


class TurnOverTest(Case):
    def wait_for(self, record, seconds=5):
        self.h.live_state = lambda: dict(SHARING)
        self.h.record = lambda: record
        return self.h.idle(seconds, 9)

    def test_only_a_reply_ends_the_turn_not_an_acknowledgement_or_an_announcement(self):
        self.assertIsNone(self.wait_for([status(10, BAR['sending'], progress=True), status(11, BAR['sent'])]))
        self.assertIsNone(self.wait_for([status(10, BAR['sending'], progress=True), status(11, '我来点 Next')]))
        self.assertIsNone(self.wait_for([status(10, BAR['sending'], progress=True), status(11, BAR['acting'])]))
        self.assertEqual(self.wait_for([status(10, BAR['sending'], progress=True), status(11, '点好了', reply=True)]),
                         SHARING)

class FakeHarness(run.Harness):
    """run.Harness with every step that builds, starts a process, opens a page or asks agentd replaced by a note of the
    call; agentd's session and its usage counters are plain attributes."""

    def __init__(self, out, work):
        super().__init__(out, work)
        self.calls = []
        self.on, self.counters = True, {'requests': 0}

    def build(self):
        self.calls.append('build')

    def prepare_settings(self):
        self.calls.append('prepare_settings')

    def start_fixture(self):
        self.calls.append('start_fixture')

    def open_session(self, first):
        self.calls.append('open_session')
        return {}, [], self.mark()

    def end_session(self):
        self.calls.append('end_session')

    def stop_console(self):
        self.calls.append('stop_console')

    def restore_settings(self):
        self.calls.append('restore_settings')

    def close_pages(self):
        pass

    def live_state(self):
        return {'on': self.on, 'phase': 'sharing', 'session_id': 's1', 'usage': dict(self.counters)}


class Terminated(Exception):
    pass


class MainTest(Case):
    def setUp(self):
        super().setUp()

        def terminated(*_):
            raise Terminated()
        self.old_handler = signal.signal(signal.SIGTERM, terminated)
        self.fake = FakeHarness(self.dir / 'out', self.dir / 'work')
        files = self.dir / 'files'
        files.mkdir(exist_ok=True)
        self.fake.logs = {name: files / f'{name}.log' for name in ('agentd', 'shell', 'electron')}
        for patch in (mock.patch.object(run, 'Harness', lambda out, work: self.fake),
                      mock.patch.object(run, 'listening', lambda port: False)):
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        signal.signal(signal.SIGTERM, self.old_handler)

    def main(self, scenario, repeats=1):
        run.main(['--scenario', scenario, '--repeats', str(repeats), '--out', str(self.dir / 'out'),
                  '--work', str(self.dir / 'work')])
        return self.report()

    def report(self):
        return json.loads((self.dir / 'out/report.json').read_text(encoding='utf-8'))

    def test_a_running_dev_console_is_left_alone(self):
        with mock.patch.object(run, 'listening', lambda port: port == run.CONSOLE_PORT):
            with self.assertRaises(SystemExit) as raised:
                self.main('ask')
        self.assertIn(str(run.CONSOLE_PORT), str(raised.exception.code))
        self.assertNotIn('build', self.fake.calls)
        self.assertNotIn('prepare_settings', self.fake.calls)

    def test_windows_refuses_the_installed_apps_support_directory(self):
        roaming = 'C:\\Users\\u\\AppData\\Roaming'
        with mock.patch.object(run.sys, 'platform', 'win32'), mock.patch.dict(os.environ, APPDATA=roaming), \
                self.assertRaises(SystemExit) as raised:
            run.main(['--scenario', 'ask', '--out', str(self.dir / 'out'), '--work', str(self.dir / 'work'),
                      '--support', roaming + '\\Agentic Complex'])
        self.assertIn('installed', str(raised.exception.code))
        self.assertEqual(self.fake.calls, [])

    def test_sigterm_restores_the_settings_and_writes_the_report(self):
        def build():
            self.fake.calls.append('build')
            os.kill(os.getpid(), signal.SIGTERM)
        self.fake.build = build
        with self.assertRaises(SystemExit) as raised:
            self.main('ask')
        self.assertEqual(raised.exception.code, 143)
        self.assertIn('restore_settings', self.fake.calls)
        self.assertIn('finished', self.report())

    def test_a_failed_cleanup_step_still_restores_the_settings(self):
        def stop_console():
            raise subprocess.TimeoutExpired('shell', 30)
        self.fake.stop_console = stop_console
        self.fake.scenario_ask = lambda i: ({}, [], {})
        self.main('ask')
        self.assertIn('restore_settings', self.fake.calls)
        self.assertIn('finished', self.report())

class SettingsTest(Case):
    def test_a_blacklist_there_before_the_run_comes_back(self):
        self.h.config_path.parent.mkdir(parents=True)
        self.h.config_path.write_bytes(b'{}')
        self.h.blacklist_path.parent.mkdir(parents=True, exist_ok=True)
        original = b'{"schema": 1, "mode": "block"}'
        self.h.blacklist_path.write_bytes(original)
        self.h.prepare_settings()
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
        with self.assertRaisesRegex(run.NotRun, str(self.h.backup)):
            self.h.prepare_settings()
        self.h.restore_settings()
        self.assertEqual(self.h.config_path.read_bytes(), b'{"newer": true}')
        self.assertEqual(self.h.blacklist_path.read_bytes(), b'{"schema": 1}')


class MetricsTest(Case):
    def finish(self, record):
        self.h.journal = lambda since: ([], [])
        self.h.record = lambda: record
        self.h.ledger = lambda: []
        self.h.fixture_tree = lambda: fixture_tree()
        self.h.usage = lambda: {}
        self.h.shot = lambda name: None
        return self.h.finish('ask-1', 10.0, 20.0, {}, extra_wait=0)[0]

    def test_a_failed_submit_is_not_accepted(self):
        metrics = self.finish([status(10.1, BAR['sending'], progress=True), status(10.5, BAR['failed'])])
        self.assertIsNone(metrics['enter_to_accepted_ms'])
        self.assertIn('提交失败', self.h.events)

    def journal_with(self, playback_after_reads):
        """A journal of one routed request whose playback receipt comes on the given read of it (None: never)."""
        reads = [0]

        def journal(since):
            reads[0] += 1
            steps = [{'stage': 'route', 'by': 'fallback', 'route_ms': 1200}]
            if playback_after_reads is not None and reads[0] >= playback_after_reads:
                steps.append({'stage': 'playback', 'status': 'ok', 'ms': 1900})
            return [{'started': 10.0, 'steps': steps, 'counts': {}, 'end': None, 'command_failures': [], 'ignored': [],
                     'timings_ms': {'send_to_first_token': 610.0, 'request_to_first_token': 700.5,
                                    'submit_to_first_action': 800.0, 'submit_to_verified': 950.0}}], []
        self.h.journal = journal
        self.h.record = lambda: [status(10.5, BAR['responding'], progress=True)]
        self.h.ledger = lambda: []
        self.h.fixture_tree = lambda: fixture_tree()
        self.h.usage = lambda: {}
        self.h.shot = lambda name: None
        return reads

    def test_a_voiced_reply_waits_for_its_playback_receipt(self):
        reads = self.journal_with(3)
        self.h.speech = {'voice': 'idle', 'character_voice': True, 'muted': False}
        self.assertEqual(self.h.finish('ask-1', 10.0, 20.0, {}, extra_wait=0)[0]['submit_to_playback'], 1900)
        self.assertEqual(reads[0], 3)


class PrivacyTest(Case):
    def focus(self, front):
        self.h.ax = lambda *args: front
        self.h.shell_pids = lambda: [77]
        return json.dumps(self.h.focus_owner(), ensure_ascii=False)

    def test_another_programs_window_stays_out_of_the_notes(self):
        seen = self.focus({'pid': 999, 'top': {'name': 'Secret', 'owner': 'Mail'}})
        self.assertNotIn('Secret', seen)
        self.assertNotIn('Mail', seen)
        seen = self.focus({'pid': FIXTURE_PID, 'top': {'name': 'Secret', 'owner': 'Mail', 'pid': 999}})
        self.assertNotIn('Secret', seen)
        h = run.WindowsHarness(self.dir / 'out', self.dir / 'work', self.dir / 'support', False)
        h.fixture = mock.Mock(pid=FIXTURE_PID)
        with mock.patch.object(run, 'foreground_window', lambda: {'pid': 999, 'class': 'Mail', 'title': 'Secret'}):
            seen = json.dumps(h.focus_owner(), ensure_ascii=False)
        self.assertNotIn('Secret', seen)

if __name__ == '__main__':
    unittest.main()
