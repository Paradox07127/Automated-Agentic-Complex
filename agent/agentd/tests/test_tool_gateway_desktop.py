"""A run's hold on the desktop ends when it is cancelled, stopped or over."""
import json
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from support import until
from character.guide import Guide  # noqa: E402
from tool_gateway.computer_use import ComputerControlClient, ComputerUseError, snapshot_elements
from tool_gateway import computer_use, desktop
from tool_gateway.gateway import ToolGateway
from tool_gateway.registry import tool_error


TARGET = {"bundle_id": "com.example.sheet", "pid": 7, "window_id": 42}
TREE = "0 window Budget\n\t1 menu bar\n\t2 button File\n\t3 button Export\n\t4 text field Name\n\t5 button Save"


def observed(snapshot_id, tree=TREE, mode="full"):
    """The shell's desktop_observe result of the window, a control per line each 30 points below the last."""
    return {"snapshot_id": snapshot_id, "target": {**TARGET, "bounds": {"x": 0, "y": 0, "width": 800, "height": 600}},
            "tree": tree, "mode": mode, "lines": 6, "truncated": False, "focused": None, "pointer": None,
            "selected_text": None, "elements": [{"element_id": str(n), "role": "AXButton", "enabled": True, "actions": [],
                                                 "bounds": {"x": 10, "y": 30 * n, "width": 80, "height": 24}}
                                                for n in range(6)]}


class Logged:
    """The lease's ComputerControlClient: the s0 snapshot, then empty diffs, each method sent to the shell in the shared
    log."""
    log = []

    def __init__(self, config, session_id, **kwargs):
        self.config, self.session_id, self.timeout = config, session_id, 195
        self.snapshots = {"s0": {"target": observed("s0")["target"], "elements": snapshot_elements(observed("s0")["elements"]),
                                  "names": [], "tree": TREE, "tagged": TREE, "at": 0, "image": None, "focused": None, "flags": {}}}
        self.reads = 0

    def stop(self):
        pass

    def snapshot(self, snapshot_id):
        return self.snapshots.get(snapshot_id)

    def call(self, method, params, *, timeout=None, seen=None, internal=False):
        Logged.log.append(method)
        self.reads += 1
        return observed(f"r{self.reads}", "", "diff")


def fake_bridge(test, *, refuse=None):
    calls, starts = [], {}
    def make(config, session_id, **kwargs):
        if "started_at" in kwargs:
            starts[session_id] = kwargs["started_at"]
        def call(name, args, **options):
            calls.append((session_id, name))
            if refuse and name in refuse:
                raise ComputerUseError(refuse[name], 'synthetic')
            return {'ready': True}
        return SimpleNamespace(config=config, session_id=session_id, call=call, stop=lambda: None)
    test.enterContext(patch('tool_gateway.desktop.ComputerControlClient', side_effect=make))
    return calls, starts


class LeaseTests(unittest.TestCase):
    def setUp(self):
        self.config = object()
        self.leases = desktop.DesktopLeases(lambda: self.config, lambda: None, lambda *args: None)

    def test_show_and_wait_follow_the_window_read_for_the_message(self):
        guide = Guide(Mock(), timer=Mock())
        guide.client = ComputerControlClient(self.config, 'guide')
        guide.client._exchange = Mock(side_effect=[dict(observed('initial'), expires_in_s=60),
                                                  dict(observed('next', '~\t4 text field Name = Lee', 'diff'), expires_in_s=60)])
        (snapshot, _), _ = guide.observe({'pid': 7})
        self.leases.enter('read')
        step = {'snapshot_id': snapshot, 'element_id': '4'}
        with self.subTest('show'):
            self.assertEqual(self.leases.call('read', 'desktop_show', dict(step, text='Name'), guide=guide), {'shown': True})
        waited = self.leases.call('read', 'desktop_wait_user', dict(step, timeout_s=2), guide=guide)
        self.assertEqual(waited.get('outcome'), 'target', waited)
        again = dict(step, snapshot_id=waited['snapshot_id'], text='Check name')
        self.assertEqual(self.leases.call('read', 'desktop_show', again, guide=guide), {'shown': True})

    def test_a_stop_holds_back_what_is_still_connecting(self):
        class Connection:
            def __init__(self, sent):
                self.sent = sent

            def send(self, data):
                self.request = json.loads(data)
                self.sent.append(self.request["method"])

            def recv(self, size):
                return json.dumps({"id": self.request["id"], "result": {}}).encode() + b"\n"

            def close(self):
                pass
        self.config = SimpleNamespace(socket_path="in-memory")
        for name, stop in (("release", lambda: self.leases.release("run", "user_spoke")), ("stop", lambda: self.leases.stop("stop_keep")),
                           ("release_all", lambda: self.leases.release_all("daemon_shutdown"))):
            with self.subTest(name):
                sent = []

                def connect(address, deadline):
                    if not sent:
                        sent.append("connecting")
                        stop()
                    return Connection(sent)
                self.leases.enter("run")
                with patch.object(computer_use, "private_ipc_endpoint", return_value=True), \
                        patch.object(computer_use, "connect_ipc_until", connect):
                    result = self.leases.call("run", "desktop_watch", {}, timeout=5)
                    until(self, lambda: "desktop_cancel" in sent)
                self.assertEqual(result.get("error", {}).get("code"), "stopped")
                self.assertNotIn("desktop_watch", sent)
                self.leases.release("run", "run_end")

    def test_a_run_cancelled_while_it_goes_on_is_still_released_at_its_end(self):
        calls, _ = fake_bridge(self)
        self.leases.enter("run")
        self.leases.call("run", "desktop_observe", {"target": {"pid": 1}})
        self.leases.release_all("runtime_changed")
        until(self, lambda: len(calls) == 2, timeout=3)
        self.leases.release("run", "run_end")
        until(self, lambda: len(calls) == 3, timeout=3)
        self.assertEqual([name for _, name in calls], ["desktop_observe", "desktop_cancel", "desktop_release"])
        self.leases.enter("next")
        self.leases.call("next", "desktop_observe", {"target": {"pid": 1}})
        self.leases.release_all("runtime_changed")
        until(self, lambda: len(calls) == 5, timeout=3)
        self.leases.release_all("shutdown")
        until(self, lambda: calls[-1] == ("character:next", "desktop_release"), timeout=3)

    def test_busy_desktop_never_cancels_other_session(self):
        calls, _ = fake_bridge(self, refuse={'desktop_status': 'desktop_busy'})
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

    def test_a_run_tells_the_shell_when_it_began_and_the_shell_keeps_it_from_a_cancel_to_its_end(self):
        calls, starts = fake_bridge(self)
        tools = ToolGateway(Mock(), computer_control=object)
        for run, said in (('chat', 5.0), ('task', None)):
            session = 'character:' + run
            before = time.time() * 1000
            with tools.session(run, said):
                entered = time.time() * 1000
                tools.desktop.call(run, 'desktop_status', {})
                if said is None:
                    self.assertTrue(before <= starts[session] <= entered)
                else:
                    self.assertEqual(starts[session], said)
                tools.desktop.release(run, 'turn_cancelled')
                until(self, lambda: calls[-1] == (session, 'desktop_cancel'), timeout=3)
                self.assertEqual(tools.desktop.call(run, 'desktop_status', {}), tool_error('stopped'))
            until(self, lambda: calls[-1] == (session, 'desktop_release'), timeout=3)
            self.assertEqual(tools.desktop.call(run, 'desktop_status', {}), tool_error('stopped'))


class UserAtWork(unittest.TestCase):
    def test_an_act_the_user_s_own_input_came_into_three_times_in_a_row_ends_her_work_on_the_desktop(self):
        acts, busy = [], [True, True, False, True, True, True, False]

        class Client(Logged):
            def call(self, method, params, **options):
                if method == "desktop_act":
                    acts.append(params)
                    return {**observed("s0", "", "diff"), **({"user_acted": True} if busy.pop(0) else {"effect": "confirmed"})}
                return super().call(method, params, **options)
        with patch("tool_gateway.desktop.ComputerControlClient", side_effect=Client):
            leases = desktop.DesktopLeases(object, lambda: None, lambda *args: None, SimpleNamespace(noted=lambda _: []))
            leases.enter("run")
            act = lambda: leases.call("run", "desktop_act", {"snapshot_id": "s0", "action": "press", "consequence": "none", "element_id": "3"})  # noqa: E731
            told = [act() for _ in range(7)]
        self.assertEqual([entry.get("error", {}).get("code") for entry in told], [None] * 5 + ["stopped"] * 2)
        self.assertIn("window is theirs", told[5]["error"]["message"])
        self.assertEqual(len(acts), 6)
