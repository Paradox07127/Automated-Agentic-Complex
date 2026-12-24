"""A run's hold on the desktop ends when it is cancelled, stopped or over."""
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import until
from tool_gateway.computer_use import ComputerUseError
from tool_gateway import desktop
from tool_gateway.gateway import ToolGateway
from tool_gateway.registry import tool_error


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
        self.leases.enter('run-a'); self.leases.enter('run-b')
        self.assertEqual(self.leases.call('run-a', 'desktop_observe', {'target': {'pid': 1}}), {'ready': True})
        self.assertEqual(self.leases.call('run-b', 'desktop_status', {})['error']['code'], 'desktop_busy')
        self.assertEqual(calls, [('character:run-a', 'desktop_observe'), ('character:run-b', 'desktop_status')])
        self.leases.release('run-b', 'user_cancelled_task')
        until(self, lambda: len(calls) == 3, timeout=3)
        self.assertEqual(calls[2], ('character:run-b', 'desktop_cancel'))
        desktop.release_session(self.config, 'own-1', 'own_interrupt')
        until(self, lambda: len(calls) == 4, timeout=3)
        self.assertEqual(calls[3], ('own-1', 'desktop_cancel'))

    def test_a_chat_run_began_when_its_line_was_said(self):
        tools = ToolGateway(Mock())
        with tools.session('run-a', 5.0):
            self.assertEqual(tools.desktop._runs['run-a'].started_at, 5.0)

    def test_a_run_tells_the_shell_when_it_began_and_the_shell_keeps_it_from_a_cancel_to_its_end(self):
        made, calls = [], []
        def make(config, session_id, **kwargs):
            made.append(kwargs)
            return SimpleNamespace(config=config, session_id=session_id,
                                   call=lambda name, args, **options: calls.append((session_id, name)) or {})
        with patch('tool_gateway.desktop.ComputerControlClient', side_effect=make):
            before = time.time() * 1000
            self.leases.enter('run-a')
            entered = time.time() * 1000
            self.leases.call('run-a', 'desktop_status', {})
            self.assertTrue(before <= made[0]['started_at'] <= entered)
            for reason, method in (('turn_cancelled', 'desktop_cancel'), ('run_end', 'desktop_release')):
                self.leases.release('run-a', reason)
                until(self, lambda: calls[-1] == ('character:run-a', method), timeout=3)
                self.assertEqual(self.leases.call('run-a', 'desktop_status', {}), tool_error('stopped'))
        self.assertEqual(len(calls), 3)


if __name__ == '__main__':
    unittest.main()
