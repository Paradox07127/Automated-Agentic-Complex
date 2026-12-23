"""A run's hold on the desktop ends when it is cancelled, stopped or left idle."""
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import until  # noqa: E402
from tool_gateway.computer_use import ComputerUseError  # noqa: E402
from tool_gateway import desktop  # noqa: E402
from tool_gateway.gateway import SessionKey  # noqa: E402


def fake_bridge(test, *, refuse=()):
    """Patch the only client constructor; returns the (session_id, method) of every finished native call.
    refuse: {method: error code}."""
    calls = []
    def make(config, session_id, **kwargs):
        client = SimpleNamespace(config=config, session_id=session_id, kwargs=kwargs)
        def call(name, args, **options):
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
        self.config = object()
        self.leases = desktop.DesktopLeases(lambda: self.config, lambda: None, lambda *args: None)

    def test_busy_desktop_never_cancels_other_session(self):
        calls = fake_bridge(self, refuse={'desktop_status': 'desktop_busy'})
        a, b = SessionKey('character', 'run-a', None), SessionKey('character', 'run-b', None)
        self.assertEqual(self.leases.call(a, 'desktop_observe', {'target': {'pid': 1}}), {'ready': True})
        self.assertEqual(self.leases.call(b, 'desktop_status', {})['error']['code'], 'desktop_busy')
        self.assertEqual(calls, [('character:run-a', 'desktop_observe'), ('character:run-b', 'desktop_status')])
        self.leases.release('run-b', 'user_cancelled_task')
        until(self, lambda: len(calls) == 3, timeout=3)
        self.assertEqual(calls[2], ('character:run-b', 'desktop_cancel'))
        desktop.release_session(self.config, 'own-1', 'own_interrupt')
        until(self, lambda: len(calls) == 4, timeout=3)
        self.assertEqual(calls[3], ('own-1', 'desktop_cancel'))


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
        self.timers = FakeTimers()
        self.leases = desktop.DesktopLeases(lambda: object(), lambda: None, lambda *args: None, timer=self.timers)
        self.leases.enter(SessionKey('character', 'run-a', 'conv-1'))

    def test_idle_conversation_lease_is_released_after_the_grant_window(self):
        calls = fake_bridge(self)
        self.leases.call(SessionKey('character', 'run-a', None), 'desktop_status', {})
        self.leases.release('run-a', 'run_end')
        self.assertEqual(self.timers.made[0].interval, 120.0)
        self.timers.fire()
        until(self, lambda: len(calls) == 2, timeout=3)
        self.assertEqual(calls[1], ('character:conv-1', 'desktop_release'))

    def test_cancel_still_cancels_the_conversation_lease_at_once(self):
        calls = fake_bridge(self)
        self.leases.call(SessionKey('character', 'run-a', None), 'desktop_status', {})
        self.assertTrue(self.leases.release('run-a', 'turn_cancelled'))
        until(self, lambda: len(calls) == 2, timeout=3)
        self.assertEqual(calls[1], ('character:conv-1', 'desktop_cancel'))
        self.assertFalse(self.leases.release('run-a', 'run_end'))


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

    def start(self, run_id):
        self.leases.enter(SessionKey('character', run_id, 'conv-1'))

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


if __name__ == '__main__':
    unittest.main()
