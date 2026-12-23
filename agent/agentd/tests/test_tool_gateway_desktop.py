"""Desktop leases are owned by the gateway and bound to one run; release comes before the next acquire."""
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import until, HANG, dev_character  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from brain.provider import Mouth  # noqa: E402
from character_agent.integration import CharacterAgentController  # noqa: E402
from tool_gateway.computer_use import ComputerUseError, validate  # noqa: E402
from personal.history import History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
import test_server  # noqa: E402
from test_character_agent_runtime import FakeSession, chat  # noqa: E402
from tool_gateway import desktop  # noqa: E402
from tool_gateway.gateway import SessionKey  # noqa: E402



def fake_bridge(test, *, block=None, refuse=()):
    """Patch the only client constructor; returns the (session_id, method) of every finished native call.
    block: an Event a release/cancel waits on before it is recorded. refuse: {method: error code}."""
    calls = []
    def make(config, session_id, **kwargs):
        client = SimpleNamespace(config=config, session_id=session_id, kwargs=kwargs)
        def call(name, args, **options):
            if block is not None and name in ('desktop_release', 'desktop_cancel'):
                block.wait(5)
            calls.append((session_id, name))
            if name in dict(refuse):
                raise ComputerUseError(dict(refuse)[name], 'synthetic')
            return {'ready': True}
        client.call = call
        return client
    patcher = patch('tool_gateway.desktop.ComputerControlClient', side_effect=make)
    patcher.start(); test.addCleanup(patcher.stop)
    return calls



class LeaseTests(unittest.TestCase):
    def setUp(self):
        self.reports = []
        self.config = object()
        self.leases = desktop.DesktopLeases(lambda: self.config, lambda: None,
                                            lambda kind, attrs, key: self.reports.append((kind, attrs, key)))

    def test_busy_desktop_never_cancels_other_session(self):
        calls = fake_bridge(self, refuse={'desktop_status': 'desktop_busy'})
        a, b = SessionKey('character', 'run-a', None), SessionKey('character', 'run-b', None)
        self.assertEqual(self.leases.call(a, 'desktop_observe', {'target': {'pid': 1}}), {'ready': True})
        self.assertEqual(self.leases.call(b, 'desktop_status', {})['error']['code'], 'desktop_busy')
        self.assertEqual(calls, [('character:run-a', 'desktop_observe'), ('character:run-b', 'desktop_status')])
        self.assertEqual(set(self.leases._held), {'run-a', 'run-b'})
        self.leases.release('run-b', 'user_cancelled_task')
        until(self, lambda: len(calls) == 3, timeout=3)
        self.assertEqual(calls[2], ('character:run-b', 'desktop_cancel'))
        desktop.release_session(self.config, 'own-1', 'own_interrupt')
        until(self, lambda: len(calls) == 4, timeout=3)
        self.assertEqual(calls[3], ('own-1', 'desktop_cancel'))
        self.assertEqual(set(self.leases._held), {'run-a'})

    def test_she_is_told_which_app_or_window_was_not_found(self):
        fake_bridge(self, refuse={'desktop_status': 'target_ambiguous', 'desktop_observe': 'target_ambiguous'})
        for name in ('desktop_status', 'desktop_observe'):
            error = self.leases.call(SessionKey('character', 'run-a', None), name, {'target': {'bundle_id': 'pages.exe'}})['error']
            self.assertEqual((error['code'], error['message']), ('target_ambiguous', 'synthetic'))

    def test_without_accessibility_she_is_told_it_is_that_permission_and_where_to_allow_it(self):
        # The shell's text names Accessibility for every grant the helper lacks; the helper's words follow it.
        shell = '辅助功能权限未授予：请在系统设置的「隐私与安全性 › 辅助功能」中允许本应用'
        for helper, told in (('the helper lacks the Accessibility grant', True),
                             ('the helper lacks the Screen Recording grant', False), (None, False)):
            message = shell if helper is None else f'{shell}（helper: {helper}）'
            def make(config, session_id, **kwargs):
                def call(name, args, **options):
                    raise ComputerUseError('ax_permission_required', message)
                return SimpleNamespace(config=config, session_id=session_id, timeout=195, call=call)
            for name, args in (('desktop_observe', {'target': {'pid': 1}}),
                               ('desktop_act', {'snapshot_id': 's1', 'action': 'press', 'element_id': 'e0'})):
                with self.subTest(helper=helper, name=name), \
                        patch('tool_gateway.desktop.ComputerControlClient', side_effect=make):
                    error = self.leases.call(SessionKey('character', f'run-{name}-{helper}', None), name, args)['error']
                    self.assertEqual((error['code'], error.get('message')), ('permission_denied', message if told else None))

    def test_her_turn_cannot_pass_agentd_s_own_observe_flags_but_a_desktop_task_s_reads_can(self):
        def make(config, session_id, **kwargs):
            def call(name, args, internal=False, **options):
                validate(name, args, internal=internal)
                return {'ready': True}
            return SimpleNamespace(config=config, session_id=session_id, timeout=195, call=call)
        patcher = patch('tool_gateway.desktop.ComputerControlClient', side_effect=make)
        patcher.start(); self.addCleanup(patcher.stop)
        key, args = SessionKey('character', 'run-a', None), {'target': {'pid': 1}, 'streaming': True}
        error = self.leases.call(key, 'desktop_observe', args)['error']
        self.assertEqual((error['code'], error['message']), ('invalid_arguments', 'desktop_observe takes no streaming'))
        self.assertEqual(self.leases.computer_call(key, 'desktop_observe', args, timeout=5), {'ready': True})


class FakeTimers:
    """Stands in for threading.Timer; fire() runs every timer not cancelled."""

    def __init__(self):
        self.made = []

    def __call__(self, interval, function):
        timer = SimpleNamespace(interval=interval, function=function, cancelled=False, start=lambda: None)
        timer.cancel = lambda: setattr(timer, 'cancelled', True)
        self.made.append(timer)
        return timer

    def fire(self):
        for timer in self.made:
            if not timer.cancelled:
                timer.function()


class ConversationLeaseTests(unittest.TestCase):
    def setUp(self):
        self.reports, self.timers = [], FakeTimers()
        self.leases = desktop.DesktopLeases(lambda: object(), lambda: None,
                                            lambda kind, attrs, key: self.reports.append((kind, attrs, key)),
                                            timer=self.timers)

    def run_once(self, run_id, conversation_id, reason='run_end'):
        self.leases.enter(SessionKey('character', run_id, conversation_id))
        result = self.leases.call(SessionKey('character', run_id, None), 'desktop_status', {})
        self.leases.release(run_id, reason)
        return result

    def released(self):
        return [(attrs['run_id'], attrs['session_id'], attrs['reason'])
                for kind, attrs, _ in self.reports if kind == 'desktop.lease_released']

    def test_idle_conversation_lease_is_released_after_the_grant_window(self):
        calls = fake_bridge(self)
        self.run_once('run-a', 'conv-1')
        self.assertEqual(self.timers.made[0].interval, 120.0)
        self.timers.fire()
        until(self, lambda: len(calls) == 2, timeout=3)
        self.assertEqual(calls[1], ('character:conv-1', 'desktop_release'))
        self.assertEqual(self.released(), [('run-a', 'character:conv-1', 'conversation_idle')])
        self.assertEqual(self.leases._held, {})

    def test_run_in_another_conversation_releases_the_old_lease_first(self):
        gate = threading.Event(); self.addCleanup(gate.set)
        calls = fake_bridge(self, block=gate)
        self.run_once('run-a', 'conv-1')
        threading.Timer(.2, gate.set).start()
        self.run_once('run-b', 'conv-2')
        self.assertEqual(calls[:3], [('character:conv-1', 'desktop_status'), ('character:conv-1', 'desktop_release'),
                                     ('character:conv-2', 'desktop_status')])
        self.assertEqual(self.released(), [('run-b', 'character:conv-1', 'conversation_switch')])
        self.assertEqual({k: c.session_id for k, c in self.leases._held.items()}, {'conv-2': 'character:conv-2'})
        self.assertTrue(self.timers.made[0].cancelled)

    def test_cancel_still_cancels_the_conversation_lease_at_once(self):
        calls = fake_bridge(self)
        self.leases.enter(SessionKey('character', 'run-a', 'conv-1'))
        self.leases.call(SessionKey('character', 'run-a', None), 'desktop_status', {})
        self.assertTrue(self.leases.release('run-a', 'turn_cancelled'))
        until(self, lambda: len(calls) == 2, timeout=3)
        self.assertEqual(calls[1], ('character:conv-1', 'desktop_cancel'))
        self.assertFalse(self.leases.release('run-a', 'run_end'))
        self.assertEqual((self.leases._held, self.timers.made), ({}, []))

    def test_a_cancelled_turn_keeps_the_grant_of_a_run_that_already_ended(self):
        calls = fake_bridge(self)
        self.run_once('run-a', 'conv-1')
        self.leases.release_all('turn_cancelled')
        self.assertEqual({k: c.session_id for k, c in self.leases._held.items()}, {'conv-1': 'character:conv-1'})
        self.leases.enter(SessionKey('character', 'run-b', 'conv-1'))
        self.leases.release_all('turn_cancelled')
        until(self, lambda: len(calls) == 2, timeout=3)
        self.assertEqual((calls[1], {k: c.session_id for k, c in self.leases._held.items()}), (('character:conv-1', 'desktop_cancel'), {}))

    def test_run_without_conversation_preserves_busy_conversation(self):
        calls = fake_bridge(self, refuse={'desktop_status':'desktop_busy'})
        a = SessionKey('character', 'run-a', 'conv-1')
        self.leases.enter(a)
        self.leases.call(a, 'desktop_observe', {})
        b = SessionKey('character', 'run-b', None)
        self.leases.enter(b)
        self.assertEqual(self.leases.call(b, 'desktop_status', {})['error']['code'], 'desktop_busy')
        self.assertEqual(calls, [('character:conv-1', 'desktop_observe'), ('character:run-b', 'desktop_status')])
        self.leases.release_all('shutdown')


class Inline:
    """threading.Thread whose target runs at start(): a revoke reaches the shell before the call that made it returns."""

    def __init__(self, target, args=(), daemon=None):
        self.target, self.args = target, args

    def start(self):
        self.target(*self.args)


class SharedStopTests(unittest.TestCase):
    """The shell's Stop refuses every session at work until agentd releases it. It holds every run of the conversation
    open when the user pressed it, whichever of them ends or is cancelled first; a run the user starts after is not
    held."""

    def setUp(self):
        self.refusing, self.timers = set(), FakeTimers()

        def make(config, session_id, **kwargs):
            def call(name, args, **options):
                if name == 'desktop_release':
                    self.refusing.discard(session_id)
                elif name != 'desktop_cancel' and session_id in self.refusing:
                    raise ComputerUseError('stopped', 'synthetic')
                return {'ready': True}
            return SimpleNamespace(config=config, session_id=session_id, call=call)
        for patcher in (patch('tool_gateway.desktop.ComputerControlClient', side_effect=make),
                        patch('tool_gateway.desktop.threading', SimpleNamespace(Thread=Inline, Lock=threading.Lock,
                                                                                Event=threading.Event))):
            patcher.start(); self.addCleanup(patcher.stop)
        self.leases = desktop.DesktopLeases(lambda: object(), lambda: None, lambda *args: None, timer=self.timers)

    def start(self, run_id, conversation_id='conv-1'):
        self.leases.enter(SessionKey('character', run_id, conversation_id))

    def use(self, run_id):
        result = self.leases.call(SessionKey('character', run_id, None), 'desktop_status', {})
        return result.get('error', {}).get('code', 'ready')

    def stopped_in_shell(self, *run_ids):
        """The user presses Stop while the runs are at work; the first of them learns it."""
        for run_id in run_ids:
            self.assertEqual(self.use(run_id), 'ready')
        self.refusing.add('character:conv-1')
        self.assertEqual(self.use(run_ids[0]), 'stopped')

    def test_cancelling_or_ending_one_run_leaves_the_others_stopped(self):
        for end in ('turn_cancelled', 'run_end', 'user_cancelled_task'):
            with self.subTest(end):
                self.refusing.clear()
                self.start(f'f-{end}'); self.start(f's-{end}')
                self.stopped_in_shell(f'f-{end}', f's-{end}')
                self.leases.release(f's-{end}', end)
                self.assertEqual(self.use(f'f-{end}'), 'stopped')
                if end != 'run_end':
                    self.assertEqual(self.use(f's-{end}'), 'stopped')
                    self.leases.release(f's-{end}', 'run_end')
                self.assertEqual(self.use(f'f-{end}'), 'stopped')
                self.leases.release(f'f-{end}', 'run_end')
                self.start(f'g-{end}')
                self.assertEqual(self.use(f'g-{end}'), 'ready', 'the next run is not refused')
                self.leases.release(f'g-{end}', 'run_end'); self.timers.fire()

    def test_of_three_runs_the_last_ones_end_lifts_the_stop(self):
        for run_id in ('f', 's', 't'):
            self.start(run_id)
        self.stopped_in_shell('f', 's', 't')
        self.leases.release('s', 'turn_cancelled')
        self.assertEqual([self.use(r) for r in ('f', 's', 't')], ['stopped'] * 3)
        self.leases.release('t', 'turn_cancelled')
        self.leases.release('s', 'run_end')
        self.assertEqual([self.use(r) for r in ('f', 't')], ['stopped'] * 2)
        self.leases.release('t', 'run_end')
        self.assertEqual(self.use('f'), 'stopped')
        self.leases.release('f', 'turn_cancelled')
        self.assertEqual((self.use('f'), self.refusing), ('stopped', set()))
        self.leases.release('f', 'run_end')
        self.start('g')
        self.assertEqual(self.use('g'), 'ready')

    def test_cancelling_every_turn_leaves_each_open_run_stopped(self):
        for reason in ('turn_cancelled', 'context_changed'):
            with self.subTest(reason):
                self.refusing.clear()
                self.start(f'f-{reason}'); self.start(f's-{reason}')
                self.stopped_in_shell(f'f-{reason}', f's-{reason}')
                self.leases.release_all(reason)
                self.assertEqual((self.use(f'f-{reason}'), self.use(f's-{reason}')), ('stopped', 'stopped'))
                self.start(f'g-{reason}')
                self.assertEqual(self.use(f'g-{reason}'), 'ready')
                for run_id in (f'f-{reason}', f's-{reason}', f'g-{reason}'):
                    self.leases.release(run_id, 'run_end')
                self.timers.fire()

    def test_another_conversation_leaves_the_stopped_ones_runs_stopped(self):
        self.start('f')
        self.stopped_in_shell('f')
        self.start('g', 'conv-2')
        self.assertEqual((self.use('f'), self.use('g')), ('stopped', 'ready'))

    def test_a_run_the_user_starts_after_the_stop_goes_on_when_the_stopped_one_is_cancelled(self):
        self.start('f')
        self.stopped_in_shell('f')
        self.refusing.discard('character:conv-1')  # her next line lifts the Stop in the shell
        self.start('g')
        self.leases.release('f', 'turn_cancelled')
        self.assertEqual((self.use('f'), self.use('g')), ('stopped', 'ready'))
        self.leases.release('f', 'run_end')
        self.assertEqual(self.use('g'), 'ready')

    def test_a_stopped_call_that_comes_back_after_her_next_line_does_not_stop_the_run_that_line_started(self):
        self.start('f'); self.start('s')
        self.assertEqual(self.use('f'), 'ready')
        client, out, back, seen = self.leases._held['conv-1'], threading.Event(), threading.Event(), []
        shell = client.call

        def held(name, args, **options):  # s's call is out at the shell when the user presses Stop there
            out.set(); back.wait(2)
            raise ComputerUseError('stopped', 'synthetic')
        client.call = held
        thread = threading.Thread(target=lambda: seen.append(self.use('s'))); thread.start()
        self.assertTrue(out.wait(2))
        client.call = shell
        self.refusing.add('character:conv-1')
        self.assertEqual(self.use('f'), 'stopped')
        self.leases.release_all('turn_cancelled')  # her next line cuts the turn; the shell lifts its Stop
        back.set(); thread.join(2)
        self.assertEqual(seen, ['stopped'])
        self.start('g')
        self.assertEqual(self.use('g'), 'ready')
        self.start('b', 'conv-2')  # another conversation's run takes the desktop
        self.assertEqual([self.use(r) for r in ('g', 'f', 's')], ['ready', 'stopped', 'stopped'])

    def test_a_stop_heard_only_by_a_run_agentd_took_off_the_desktop_still_stops_the_other_open_run(self):
        self.start('f'); self.start('s')
        self.assertEqual(self.use('f'), 'ready'); self.assertEqual(self.use('s'), 'ready')
        client, out, back, seen = self.leases._held['conv-1'], threading.Event(), threading.Event(), []
        shell = client.call

        def held(name, args, **options):  # s's call is out at the shell
            out.set(); back.wait(2)
            raise ComputerUseError('stopped', 'synthetic')
        client.call = held
        thread = threading.Thread(target=lambda: seen.append(self.use('s'))); thread.start()
        self.assertTrue(out.wait(2))
        client.call = shell
        self.leases._stop_runs(['s'], 'user_spoke')  # agentd takes s off the desktop
        self.refusing.add('character:conv-1')  # and the user presses Stop in the shell while f is open
        back.set(); thread.join(2)
        self.assertEqual(seen, ['stopped'])
        self.leases.release('s', 'run_end')
        self.assertEqual(self.use('f'), 'stopped')


class CharacterDesktopTests(test_server.FeedServerCase):
    request = test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.root = Path(self.tmp.name) / 'personal'; self.root.mkdir()
        self.db = open_store(self.root / 'domain.sqlite')
        s = self.server
        domain_lock = threading.RLock()
        s.history, s.memory, s.tasks = History(self.db, lock=domain_lock, character_id=s.character), Memory(self.db, lock=domain_lock), TaskLedger(self.db, lock=domain_lock)
        s.egress = EgressPolicy()
        s.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []
        self.controller = s.character_agent = CharacterAgentController(s, self.root, session_factory=self.factory)
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.server.computer_control = object()
        self.server.sessions = Mock(sessions={}, store=None)
        # desktop_task's readiness probe uses its own session, not a run's lease.
        patcher = patch('tool_gateway.computer_toolset.available', return_value=())
        patcher.start(); self.addCleanup(patcher.stop)

    def tearDown(self):
        super().tearDown()
        if self.controller.jobs: self.controller.jobs.close()
        self.controller.store.close(); self.controller.workspace.close(); self.db.close()

    def factory(self, definitions):
        result = FakeSession(self.script); self.sessions.append(result); return result

    def test_side_and_background_runs_hold_no_lease(self):
        calls = fake_bridge(self)
        hold = threading.Event(); self.addCleanup(hold.set)
        results = []
        def script(session, prompt, options):
            if 'background_assignment' in prompt or '顺便' in prompt:
                results.append((yield from session.use(options, 'desktop_status', {})))
            else:
                yield from session.use(options, 'background_start', {'title': '核查', 'instruction': '只读核查'})
                while not hold.wait(.01) and not options['cancelled'](): pass
            yield from chat(session, prompt, options)
        self.script = script
        status, body = self.request('POST', '/say', {'text': '在后台查一下资料'})
        self.assertEqual(status, 202, body)
        until(self, lambda: self.controller.busy() and len(results) == 1, timeout=3)
        self.assertEqual(self.request('POST', '/say', {'text': '顺便看看窗口'})[0], 202)
        until(self, lambda: len(results) == 2, timeout=3)
        hold.set()
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        self.assertEqual([r['error']['code'] for r in results], ['tool_not_available'] * 2)
        self.assertEqual(calls, [])
        self.assertEqual(self.controller.tools.desktop._held, {})



if __name__ == '__main__':
    unittest.main()
