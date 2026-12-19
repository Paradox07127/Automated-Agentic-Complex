"""run.py's harness and main(), with every process, page, agentd call and the clock stubbed: when a request is over, what
a repeat counts, how a run starts and cleans up, and what reaches its report."""
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[2] / 'tools/qa'))
import gate  # noqa: E402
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

    def test_an_acknowledgement_or_an_announcement_is_no_result(self):
        self.assertIsNone(self.wait_for([status(10, BAR['sending'], progress=True), status(11, BAR['sent'])]))
        self.assertIsNone(self.wait_for([status(10, BAR['sending'], progress=True), status(11, '我来点 Next')]))
        self.assertIsNone(self.wait_for([status(10, BAR['sending'], progress=True), status(11, BAR['acting'])]))

    def test_a_reply_or_a_failure_ends_the_request(self):
        self.assertEqual(self.wait_for([status(10, BAR['sending'], progress=True), status(11, '有 3 个按钮', reply=True)]),
                         SHARING)
        self.assertEqual(self.wait_for([status(10, BAR['sending'], progress=True), status(11, BAR['failed'])]), SHARING)
        self.assertEqual(self.h.events, [])

    def test_ten_quiet_seconds_without_an_answer_go_to_the_notes(self):
        self.assertEqual(self.wait_for([status(10, BAR['sending'], progress=True), status(11, BAR['sent'])], 300), SHARING)
        self.assertEqual(len(self.h.events), 1)
        self.assertIn('10 s 内没出现回答或结果', self.h.events[0])


class ReadBackTest(Case):
    def test_an_empty_read_back_scores_no_answer(self):
        self.h.one_request = lambda *a, **k: (10.0, 20.0, {})
        record = [status(10, BAR['sending'], progress=True), status(12, '这个窗口里有 3 个按钮。', reply=True)]
        self.h.finish = lambda *a, **k: ({}, {}, record, [], [], {'windows': []})
        metrics, notes, _ = self.h.scenario_ask(1)
        self.assertIsNone(metrics['answer_matches'])
        self.assertTrue(any('读回失败' in note for note in notes), notes)

    def test_a_read_back_scores_the_answer(self):
        self.h.one_request = lambda *a, **k: (10.0, 20.0, {})
        record = [status(12, '这个窗口里有 3 个按钮。', reply=True)]
        self.h.finish = lambda *a, **k: ({}, {}, record, [], [], fixture_tree())
        self.assertIs(self.h.scenario_ask(1)[0]['answer_matches'], True)

    def test_the_windows_state_file_is_read_again_until_it_is_there(self):
        h = run.WindowsHarness(self.dir / 'out', self.dir / 'work', self.dir / 'support', 0)
        h.work.mkdir(parents=True)
        state = {'title': run.FIXTURE_TITLE, 'buttons': ['Back', 'Next', 'Reset'], 'text': 'Step 2 of 12', 'notes': ''}

        def written_meanwhile(seconds):
            h.fixture_state.write_text(json.dumps(state), encoding='utf-8')
            self.clock.sleep(seconds)
        with mock.patch('time.sleep', written_meanwhile):
            tree = h.fixture_tree()
        self.assertEqual(run.evidence.content_buttons(tree, run.FIXTURE_TITLE), ['Back', 'Next', 'Reset'])
        self.assertEqual(run.evidence.step_of(tree), (2, 12))

    def test_a_failed_accessibility_read_is_empty(self):
        failed = subprocess.CompletedProcess(['ax'], 1, stdout='{"pid": ', stderr='no access')
        with mock.patch.object(run.subprocess, 'run', return_value=failed):
            self.assertEqual(self.h.ax('tree', FIXTURE_PID), {})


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

    def test_a_repeat_that_stops_after_its_requests_still_counts_them(self):
        def spends():
            self.fake.counters['requests'] += 40
            raise run.NotRun('没点到第三步')
        self.fake.scenario_act_many = lambda i: spends()
        report = self.main('act-many', 2)
        repeats = report['scenarios']['act-many']['repeats']
        self.assertEqual(repeats[0]['status'], 'not run')
        self.assertEqual(repeats[1]['status'], 'not run')
        self.assertTrue(repeats[1]['notes'][0].startswith('预算'), repeats[1]['notes'])
        self.assertEqual(report['totals']['requests'], 40)

    def test_router_requests_count_toward_the_budget(self):
        def spends(i):
            self.fake.counters['requests'] += 20
            self.fake.counters['router_requests'] = self.fake.counters.get('router_requests', 0) + 20
            return {}, [], {}
        self.fake.scenario_act_many = spends
        repeats = self.main('act-many', 2)['scenarios']['act-many']['repeats']
        self.assertEqual(repeats[0]['status'], 'ran')
        self.assertTrue(repeats[1]['notes'][0].startswith('预算：已用 40 次'), repeats[1]['notes'])

    def test_a_running_dev_console_is_left_alone(self):
        with mock.patch.object(run, 'listening', lambda port: port == run.CONSOLE_PORT):
            with self.assertRaises(SystemExit) as raised:
                self.main('ask')
        self.assertIn(str(run.CONSOLE_PORT), str(raised.exception.code))
        self.assertNotIn('build', self.fake.calls)
        self.assertNotIn('prepare_settings', self.fake.calls)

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

    def test_a_session_that_ended_in_a_not_run_repeat_is_opened_again(self):
        def ends(i):
            self.fake.on = False
            raise run.NotRun('上一个请求 60 s 内没结束')
        self.fake.scenario_ask = ends
        self.main('ask', 2)
        self.assertEqual(self.fake.calls.count('open_session'), 2)

    def test_a_warning_outside_the_repeats_reaches_the_report(self):
        def open_session(first):
            with self.fake.logs['agentd'].open('a', encoding='utf-8') as f:
                f.write('2026-12-18T10:00:00.000-05:00 pid=7 WARNING live.session: stream slow\n')
            return {}, [], self.fake.mark()
        self.fake.open_session = open_session
        self.fake.scenario_ask = lambda i: ({}, [], {})
        self.assertIn('agentd: stream slow', self.main('ask')['problems'])

    def test_the_voice_block_reaches_the_report(self):
        self.fake.speech = {'voice': None, 'character_voice': False, 'muted': False}
        self.fake.scenario_ask = lambda i: ({'submit_to_playback': None}, [], {})
        report = self.main('ask')
        self.assertEqual(report['speech'], self.fake.speech)
        self.assertIn('- 语音输出：关', (self.dir / 'out/report.md').read_text(encoding='utf-8'))


class SettingsTest(Case):
    def test_without_the_consoles_config_the_run_does_not_start(self):
        with self.assertRaises(run.NotRun):
            self.h.prepare_settings()

    def test_the_settings_for_the_run_and_back(self):
        self.h.config_path.parent.mkdir(parents=True)
        original = b'{"ui_language": "en", "plugins": {"voice": true}}'
        self.h.config_path.write_bytes(original)
        self.h.prepare_settings()
        config = json.loads(self.h.config_path.read_text(encoding='utf-8'))
        self.assertEqual((config['ui_language'], config['live_provider']), ('zh-Hans', run.MODEL))
        rules = json.loads(self.h.blacklist_path.read_text(encoding='utf-8'))
        self.assertEqual(rules['allow']['bundle_ids'], [run.FIXTURE_BUNDLE])
        self.h.restore_settings()
        self.assertEqual(self.h.config_path.read_bytes(), original)
        self.assertFalse(self.h.blacklist_path.exists())

    def test_a_blacklist_there_before_the_run_comes_back(self):
        self.h.config_path.parent.mkdir(parents=True)
        self.h.config_path.write_bytes(b'{}')
        self.h.blacklist_path.parent.mkdir(parents=True, exist_ok=True)
        original = b'{"schema": 1, "mode": "block"}'
        self.h.blacklist_path.write_bytes(original)
        self.h.prepare_settings()
        self.h.restore_settings()
        self.assertEqual(self.h.blacklist_path.read_bytes(), original)

    def test_a_rotated_log_reads_the_old_tail_and_the_new_head(self):
        shell = self.h.logs['shell']
        shell.with_name(shell.name + '.1').write_bytes(b'0123456789old-tail\n')
        shell.write_bytes(b'new-head\nlater\n')
        start = {name: 0 for name in self.h.logs} | {'shell': 10}
        end = {name: 0 for name in self.h.logs} | {'shell': 9}
        self.assertEqual(self.h.log_slice(start, end)['shell'], 'old-tail\nnew-head\n')
        self.assertEqual(self.h.log_slice({**start, 'shell': 0}, end)['shell'], 'new-head\n')


class SettleTest(Case):
    def test_a_card_after_the_last_answer_is_not_settled(self):
        calls = []
        self.h.idle = lambda seconds, since: calls.append(since) or {'on': True, 'phase': 'review'}
        self.h.answer_card = lambda approve: None
        self.assertIsNone(self.h.settle(9, 60))
        self.assertEqual(len(calls), 5)

    def test_ready_comes_before_the_reset(self):
        calls = []
        self.h.ready = lambda: calls.append('ready')
        self.h.reset_fixture = lambda: calls.append('reset')
        self.h.bring_fixture_front = lambda: True
        self.h.usage = lambda: {}
        self.h.submit = lambda text: 10.0
        self.h.settle = lambda *a: dict(SHARING)
        self.h.one_request('ask', run.PROMPTS['ask'], 120)
        self.assertEqual(calls, ['ready', 'reset'])

    def reset(self, trees, frames):
        self.h.fixture_tree = lambda: trees.pop(0) if len(trees) > 1 else trees[0]
        self.h.tell_fixture = lambda command: None
        self.h.usage = lambda: {'frames_received': frames()}
        self.h.reset_fixture()

    def test_a_fixture_not_back_at_step_one_does_not_run(self):
        count = iter(range(100))
        with self.assertRaises(run.NotRun):
            self.reset([fixture_tree(3)], lambda: next(count))

    def test_no_new_frame_after_the_reset_goes_to_the_notes(self):
        self.reset([fixture_tree(3), fixture_tree(1)], lambda: 5)
        self.assertEqual(len(self.h.events), 1)

    def stop_scenario(self):
        times = iter([100.0, 105.0])
        self.h.ready = self.h.reset_fixture = lambda: None
        self.h.bring_fixture_front = lambda: True
        self.h.usage = lambda: {}
        self.h.submit = lambda text: next(times)
        self.h.ledger = lambda: [{'t': 101 + n, 'event': 'press', 'button': 'Next'} for n in range(3)]
        self.h.live_state = lambda: dict(SHARING)
        self.h.settle = lambda *a: None
        metrics = dict.fromkeys(('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                 'malformed_lines', 'ignored_lines', 'enter_to_accepted_ms'), 0)
        self.h.finish = lambda *a, **k: (metrics, {}, [], [], self.h.ledger(), fixture_tree(4))

    def test_a_wait_that_never_ends_is_in_the_notes(self):
        self.stop_scenario()
        self.h.scenario_stop(1)
        self.assertIn('120 s 内「等等」没结束', self.h.events)

    def test_the_stops_route_is_the_one_of_its_wait(self):
        self.stop_scenario()
        mine = [{'started': 100.0, 'steps': [{'stage': 'route', 'by': 'local'}], 'timings_ms': {}},
                {'started': 105.0, 'steps': [{'stage': 'route', 'by': 'model', 'route_ms': 380}], 'timings_ms': {}}]
        metrics = dict.fromkeys(('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                 'malformed_lines', 'ignored_lines', 'enter_to_accepted_ms'), 0)
        self.h.finish = lambda *a, **k: (metrics, {}, [], mine, self.h.ledger(), fixture_tree(4))
        got = self.h.scenario_stop(1)[0]
        self.assertEqual((got['route_by'], got['route_ms']), ('model', 380))


class AskWhileActingTest(Case):
    def scenario(self, after_ask, step):
        times = iter([100.0, 103.5])
        typed = []
        self.h.ready = self.h.reset_fixture = lambda: None
        self.h.bring_fixture_front = lambda: True
        self.h.usage = lambda: {}
        self.h.submit = lambda text: typed.append(text) or next(times)
        ledger = [{'t': 101 + n, 'event': 'press', 'button': 'Next'} for n in range(3)]
        ledger += [{'t': 104 + n, 'event': 'press', 'button': 'Next'} for n in range(after_ask)]
        self.h.ledger = lambda: ledger
        self.h.live_state = lambda: dict(SHARING)
        self.h.settle = lambda *a: dict(SHARING)
        record = [status(103.7, BAR['sending'], progress=True), status(105.0, '现在是第 4 步。', reply=True)]
        mine = [{'started': 100.0, 'steps': [{'stage': 'route', 'by': 'local'}], 'timings_ms': {}},
                {'started': 103.5, 'steps': [{'stage': 'route', 'by': 'model', 'route_ms': 420}],
                 'timings_ms': {'send_to_first_token': 300.0}}]
        metrics = dict.fromkeys(('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                 'malformed_lines', 'ignored_lines', 'enter_to_accepted_ms'), 0)
        self.h.finish = lambda *a, **k: ({**metrics, 'requests': 5}, {}, record, mine, ledger, fixture_tree(step))
        metrics, notes, _ = self.h.scenario_ask_while_acting(1)
        return metrics, notes, typed

    def test_it_is_one_of_all(self):
        self.assertIn('ask-while-acting', run.SCENARIOS)
        self.assertIn('ask-while-acting', run.COST)

    def test_a_question_that_cancels_her_work_is_recorded_as_interrupted(self):
        metrics, notes, typed = self.scenario(0, 4)
        self.assertEqual(typed, [run.PROMPTS['act-many'], '现在到第几步了？'])
        self.assertIs(metrics['not_interrupted'], False)
        self.assertEqual((metrics['presses_after_ask'], metrics['ask_to_answer_ms'], metrics['step_after']), (0, 1500, 4))
        self.assertIs(metrics['answer_after_acting'], True)
        self.assertIs(metrics['session_on_after'], True)
        self.assertEqual(metrics['requests'], 5)
        self.assertEqual((metrics['route_by'], metrics['route_ms'], metrics['send_to_first_token']), ('model', 420, 300.0))
        self.assertTrue(any('提问时已点 3 次' in note for note in notes), notes)

    def test_a_question_she_answers_while_going_on(self):
        metrics = self.scenario(8, 12)[0]
        self.assertIs(metrics['not_interrupted'], True)
        self.assertEqual((metrics['presses_after_ask'], metrics['ask_to_last_press_ms']), (8, 7500))
        self.assertIs(metrics['answer_after_acting'], False)


class FakeBar:
    def __init__(self):
        self.shifted = self.clicked_after_shift = False

    def click(self, x, y):
        self.clicked_after_shift = self.shifted

    def evaluate(self, script):
        return {'focused': True, 'active': 'request'}

    def key(self, *args):
        self.shifted = True


class DormantWakeTest(Case):
    def scenario(self, dormant_at_shift=True, key_wakes=True):
        bar = self.h.bar = FakeBar()
        looks = [0]

        def live_state():
            looks[0] += 1
            awake = bar.clicked_after_shift or (bar.shifted and key_wakes)
            dormant = not awake and (looks[0] == 1 or dormant_at_shift)
            return {'on': True, 'dormant': dormant, 'phase': 'dormant' if dormant else 'sharing'}
        self.h.live_state = live_state
        self.h.ready = lambda: None
        self.h.center = lambda selector: (1, 1)
        self.h.usage = lambda: {}
        entered = []
        self.h.submit = lambda text: entered.append(self.clock.time()) or entered[-1]
        self.h.settle = lambda *a: dict(SHARING)
        metrics = dict.fromkeys(('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results'), 0)
        self.h.finish = lambda *a, **k: ({**metrics, 'enter_to_accepted_ms': 300}, {},
                                         [status(entered[-1] + 0.3, BAR['responding'], progress=True)], [], [], fixture_tree())
        return self.h.scenario_dormant_wake(1)

    def test_a_session_awake_before_the_key_does_not_run(self):
        with self.assertRaises(run.NotRun):
            self.scenario(dormant_at_shift=False)

    def test_a_click_that_woke_it_gives_no_key_times(self):
        metrics = self.scenario(key_wakes=False)[0]
        self.assertIs(metrics['woke_by_key'], False)
        self.assertIsNone(metrics['key_to_awake_ms'])
        self.assertIsNone(metrics['key_to_accepted_ms'])

    def test_the_key_times(self):
        metrics = self.scenario()[0]
        self.assertIs(metrics['woke_by_key'], True)
        self.assertIsInstance(metrics['key_to_awake_ms'], int)
        self.assertIsInstance(metrics['key_to_accepted_ms'], int)

    def test_a_wake_request_that_never_ends_is_in_the_notes(self):
        self.h.settle = lambda *a: None
        bar = self.h.bar = FakeBar()
        self.h.live_state = lambda: {'on': True, 'dormant': not bar.shifted, 'phase': 'sharing'}
        self.h.ready = lambda: None
        self.h.center = lambda selector: (1, 1)
        self.h.usage = lambda: {}
        self.h.submit = lambda text: self.clock.time()
        metrics = dict.fromkeys(('requests', 'input_tokens', 'output_tokens', 'image_tokens', 'unknown_results',
                                 'enter_to_accepted_ms'), 0)
        self.h.finish = lambda *a, **k: (metrics, {}, [], [], [], fixture_tree())
        self.h.scenario_dormant_wake(1)
        self.assertIn('120 s 内请求没结束', self.h.events)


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
                     'receipts_unverified': 0,
                     'timings_ms': {'send_to_first_token': 610.0, 'request_to_first_token': 700.5,
                                    'submit_to_first_action': 800.0, 'submit_to_verified': 950.0}}], []
        self.h.journal = journal
        self.h.record = lambda: [status(10.5, BAR['responding'], progress=True)]
        self.h.ledger = lambda: []
        self.h.fixture_tree = lambda: fixture_tree()
        self.h.usage = lambda: {}
        self.h.shot = lambda name: None
        return reads

    def test_every_request_gets_its_route_and_agentds_intervals(self):
        self.journal_with(None)
        metrics = self.h.finish('ask-1', 10.0, 20.0, {}, extra_wait=0)[0]
        self.assertEqual({k: metrics[k] for k in run.evidence.TIMING_KEYS},
                         {'route_by': 'fallback', 'route_ms': 1200, 'send_to_first_token': 610.0,
                          'request_to_first_token': 700.5, 'submit_to_first_action': 800.0, 'submit_to_verified': 950.0,
                          'submit_to_playback': None})
        for key in run.evidence.TIMING_KEYS:
            self.assertIn(key, run.NAMES)

    def test_a_voiced_reply_waits_for_its_playback_receipt(self):
        reads = self.journal_with(3)
        self.h.speech = {'voice': 'idle', 'character_voice': True, 'muted': False}
        self.assertEqual(self.h.finish('ask-1', 10.0, 20.0, {}, extra_wait=0)[0]['submit_to_playback'], 1900)
        self.assertEqual(reads[0], 3)

    def test_without_a_voice_the_journal_is_read_once(self):
        reads = self.journal_with(2)
        self.h.speech = {'voice': None, 'character_voice': True, 'muted': False}
        self.assertIsNone(self.h.finish('ask-1', 10.0, 20.0, {}, extra_wait=0)[0]['submit_to_playback'])
        self.assertEqual(reads[0], 1)

    def test_the_voice_block_is_read_from_diag_state(self):
        block = {'mouth': 'idle', 'voice': 'idle', 'muted': True, 'character_voice': True, 'avatar_visible': True,
                 'speech_failed': None, 'updated_at': 'x'}
        self.h.ui_token = lambda: 'token'
        calls = []
        with mock.patch.object(run, 'http_json', lambda port, method, path, token=None, **k:
                               calls.append((port, method, path, token)) or (200, {'mouth_voice': block})):
            self.h.read_speech()
        self.assertEqual(calls, [(run.AGENTD_PORT, 'GET', '/diag/state', 'token')])
        self.assertEqual(self.h.speech, {'voice': 'idle', 'muted': True, 'character_voice': True, 'avatar_visible': True,
                                         'speech_failed': None})

    def test_the_first_status_after_sending_is_accepted(self):
        metrics = self.finish([status(10.1, BAR['sending'], progress=True), status(10.5, BAR['responding'], progress=True)])
        self.assertEqual(metrics['enter_to_accepted_ms'], 500)
        self.assertEqual(self.h.events, [])

    def act(self, scenario, record):
        self.h.one_request = lambda *a, **k: (10.0, 20.0, {})
        self.h.finish = lambda *a, **k: ({}, {}, record, [], [], fixture_tree(2))
        return getattr(self.h, scenario)(1)[0]

    def test_the_result_is_the_reply_or_the_failure(self):
        announce = status(11, '我来点 Next')
        self.assertEqual(self.act('scenario_act_one', [announce, status(13, '点好了', reply=True)])['enter_to_result_ms'], 3000)
        self.assertEqual(self.act('scenario_act_one', [announce, status(12, BAR['failed'])])['enter_to_result_ms'], 2000)
        self.assertIsNone(self.act('scenario_act_one', [announce])['enter_to_result_ms'])

    def test_progress_lines_are_what_follows_the_announcement(self):
        announce, reply = status(11, '我来一直点 Next'), status(19, '到第 12 步了', reply=True)
        metrics = self.act('scenario_act_many', [announce, reply])
        self.assertEqual((metrics['progress_lines_shown'], metrics['total_ms']), (0, 9000))
        progress = [status(12, '点到第 4 步'), status(13, '点到第 4 步')]
        self.assertEqual(self.act('scenario_act_many', [announce, *progress, reply])['progress_lines_shown'], 2)

    def test_the_shell_is_found_before_the_pick(self):
        calls = []

        class Page:
            def key(self, key, *args):
                calls.append(f'key {key}')

        class Found(Exception):
            pass

        def electron_main():
            calls.append('electron_main')
            raise Found()
        self.h.bring_fixture_front = lambda: True
        self.h.start_console = lambda: None
        self.h.find_page = lambda test: {'id': 'wheel'}
        self.h.page = lambda target: Page()
        self.h.wheel_items = lambda page: [('1 玩法', False), ('2 协作', False)]
        self.h.electron_main = electron_main
        with self.assertRaises(Found):
            self.h.open_session(True)
        self.assertEqual(calls, ['key 1', 'electron_main'])


class LedgerTest(Case):
    def test_a_line_being_written_is_left_out(self):
        self.h.ledger_path.parent.mkdir(parents=True)
        self.h.ledger_path.write_text('{"t": 1, "event": "press", "button": "Next"}\n{"t": 2, "ev', encoding='utf-8')
        self.assertEqual(self.h.ledger(), [{'t': 1, 'event': 'press', 'button': 'Next'}])
        self.assertEqual(self.h.events, [])

    def test_a_broken_line_is_skipped_and_noted(self):
        self.h.ledger_path.parent.mkdir(parents=True)
        self.h.ledger_path.write_text('garbage\n{"t": 1, "event": "poke"}\n', encoding='utf-8')
        self.assertEqual(self.h.ledger(), [{'t': 1, 'event': 'poke'}])
        self.assertEqual(len(self.h.events), 1)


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

    def test_the_runs_own_windows_keep_their_titles(self):
        self.assertIn(run.FIXTURE_TITLE, self.focus({'pid': FIXTURE_PID, 'top': {'name': run.FIXTURE_TITLE, 'pid': FIXTURE_PID}}))
        self.assertIn('协作', self.focus({'pid': 77, 'top': {'name': '协作', 'owner': 'Electron', 'pid': 77}}))


class WindowsOwnInputTest(Case):
    def test_the_runs_own_input_ends_with_its_last_press_or_poke(self):
        h = run.WindowsHarness(self.dir / 'out', self.dir / 'work', self.dir / 'support', 0)
        h.work.mkdir(parents=True)
        h.ledger_path.write_text('{"t": 90, "event": "reset"}\n{"t": 100, "event": "press", "button": "Next"}\n',
                                 encoding='utf-8')
        with mock.patch.object(run.Harness, 'idle', lambda self, seconds=300, since=None: dict(SHARING)):
            h.idle(5, 9)
        self.assertEqual(h.own_input_until, 100.5)
        with mock.patch.object(run.Harness, 'poke', lambda self: 120.0):
            self.assertEqual(h.poke(), 120.0)
        self.assertEqual(h.own_input_until, 120.0)


class SuiteInputsTest(unittest.TestCase):
    def test_the_repo_files_the_pure_tests_read_are_inputs_of_their_suite(self):
        suite = json.loads((HERE.parents[2] / 'tools/qa/suites.json').read_text(encoding='utf-8'))['suites']['qa-unit']
        read = re.findall(r"HERE\.parents\[2\] / '([^']+)'", (HERE / 'test_live_e2e.py').read_text(encoding='utf-8'))
        self.assertEqual(len(read), 2)
        for path in read:
            self.assertTrue(gate._under(path, suite['paths']), path)


if __name__ == '__main__':
    unittest.main()
