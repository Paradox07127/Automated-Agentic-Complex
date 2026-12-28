"""Who controls the computer, from agentd's side: a stopped run never acts again, the user's next line starts free of that
Stop, an act whose reply was lost is never repeated, an act needs a working input watch, and every kind of step yields to
the user's own input. app/electron/test/control-rules.test.ts holds the shell to the same five."""
import threading
import unittest
from unittest.mock import patch

from live_support import Collaboration, until
import support
from live.turn import message
from tool_gateway import desktop
from tool_gateway.computer_use import ComputerControlClient, ComputerUseError

WINDOW = dict(pid=88, window_id=123, bounds=dict(x=-800, y=45, width=800, height=520))
VIEW = dict(target=WINDOW, tree="1 button Save", mode="full", elements=[], expires_in_s=60, user_inputs=0)
SAVE = {"action": "press", "element_id": "1"}
DONE = '["done","好了"]\n'


class Shell:
    """The computer control host as a run meets it. How the two processes word it is in this class alone."""

    def __init__(self, test):
        self.known, self.stopped, self.acts = set(), set(), []
        self.watched, self.lose = True, False
        self.still = threading.Event()  # the user's hands are off the mouse and the keyboard
        self.still.set()
        self.waited = 0  # the watches that began
        self.on_act = lambda: None  # what the user does while an act is out
        mock = patch.object(ComputerControlClient, "_exchange", lambda client, method, params, timeout: self.answer(client.session_id, method))
        mock.start()
        test.addCleanup(mock.stop)

    def answer(self, session, method):
        if method in ("desktop_release", "desktop_cancel"):
            if method == "desktop_release":
                self.known.discard(session)
                self.stopped.discard(session)
            return {}
        self.known.add(session)
        if method == "desktop_watch":
            self.waited += 1
            if not self.watched:
                raise ComputerUseError("input_monitor_unavailable", "synthetic")
            until(lambda: self.still.is_set() or session in self.stopped)
        if session in self.stopped:
            raise ComputerUseError("stopped", "synthetic")
        if method == "desktop_watch":
            return {}
        if method in ("desktop_act", "desktop_input"):
            self.acts.append(session)
            self.on_act()
            if self.lose:
                raise ComputerUseError("bridge_timeout", "synthetic")
            if method == "desktop_input":
                return {} if self.still.is_set() else {"user_acted": True}
        return {**VIEW, "snapshot_id": f"s{len(self.acts)}"}

    def stop(self):
        """The user presses Stop."""
        self.stopped |= self.known


class ChatRules(unittest.TestCase):
    def setUp(self):
        self.shell = Shell(self)
        self.leases = desktop.DesktopLeases(lambda: support.SimpleNamespace(socket_path="none"), lambda: None, lambda *args: None)

    def act(self, run):
        """The code an act of run is refused with, None when it went out. It looks first."""
        seen = self.leases.call(run, "desktop_observe", {"target": {"pid": 88}}, timeout=5)
        if "error" in seen:
            return seen["error"]["code"]
        return self.leases.call(run, "desktop_act", {"snapshot_id": seen["snapshot_id"], **SAVE},
                                timeout=5).get("error", {}).get("code")

    def test_a_stopped_run_never_acts_again_and_the_next_line_does(self):
        for n, ends in enumerate((lambda run, side: None, lambda run, side: self.leases.release(run, "turn_cancelled"),
                                  lambda run, side: self.leases.release_all("turn_cancelled"),
                                  lambda run, side: self.leases.release(side, "run_end"))):
            with self.subTest(n):
                run, side, later = f"run-{n}", f"side-{n}", f"next-{n}"
                for one in (run, side):
                    self.leases.enter(one)
                    self.assertIsNone(self.act(one))
                before = len(self.shell.acts)
                self.shell.stop()
                self.assertEqual(self.act(run), "stopped")
                ends(run, side)
                self.assertEqual(self.act(run), "stopped")
                self.assertEqual(len(self.shell.acts), before)
                for one in (run, side):
                    self.leases.release(one, "run_end")
                self.leases.enter(later)
                self.assertIsNone(self.act(later))
                self.leases.release(later, "run_end")

    def test_an_act_whose_reply_was_lost_is_not_repeated(self):
        key = "run"
        self.leases.enter(key)
        seen = self.leases.call(key, "desktop_observe", {"target": {"pid": 88}}, timeout=5)
        act = {"snapshot_id": seen["snapshot_id"], **SAVE}
        self.shell.lose = True
        self.assertEqual(self.leases.call(key, "desktop_act", act, timeout=5)["error"]["code"], "bridge_timeout")
        self.shell.lose = False
        self.assertEqual(self.leases.call(key, "desktop_act", act, timeout=5)["error"]["code"], "unknown_snapshot")
        self.assertEqual(len(self.shell.acts), 1)


class CollaborationRules(unittest.TestCase):
    def setUp(self):
        for name, seconds in (("QUIET", .01), ("SETTLE", .03), ("FRESH_WAIT", .1), ("OPEN_WAIT", .1)):
            fast = patch("live.turn." + name, seconds)
            fast.start()
            self.addCleanup(fast.stop)
        self.shell, self.c = Shell(self), Collaboration(self)
        self.c.controller.tools.desktop = desktop.DesktopLeases(lambda: support.SimpleNamespace(socket_path="none"), lambda: None, lambda *_: None)

    def touch(self, token=None):
        """The user clicks in another app."""
        self.shell.still.clear()
        return self.c.input("aside", token=token or "character:" + self.c.turn.run_id)[0]

    def waiting(self, *lines):
        """A reply that writes lines and is then cut."""
        def answer(text, cancelled):
            yield from lines
            until(cancelled)
        return answer

    def went(self, count):
        until(lambda: len(self.shell.acts) == count and (not self.c.turn or len(self.c.turn._steps)))

    def test_a_stopped_request_never_acts_again_and_the_next_line_does(self):
        self.shell.on_act = self.shell.stop
        self.c.say("保存再审核", '["click",10,10]\n["click",20,20]\n')
        self.c.over()
        self.assertEqual((len(self.shell.acts), self.c.lines), (1, [message("stopped", "zh")]))
        self.shell.on_act = lambda: None
        self.c.say("点审核", '["click",20,20]\n', DONE)
        self.c.over()
        self.assertEqual(len(self.shell.acts), 2)

    def test_an_act_whose_reply_was_lost_is_not_repeated(self):
        self.shell.lose = True
        self.c.say("保存", '["click",10,10]\n["click",10,10]\n', '["click",10,10]\n')
        self.c.over()
        self.assertEqual((len(self.shell.acts), self.c.lines), (1, [message("bridge_timeout", "zh")]))

    def test_without_a_working_input_watch_she_neither_clicks_nor_opens_anything(self):
        self.shell.watched = False
        with patch("live.turn.launch") as launch:
            for line in ('["click",10,10]\n', '["open","https://example.org/"]\n'):
                self.c.lines.clear()
                self.c.say("做", line)
                self.c.over()
                self.assertEqual(self.c.lines, [message("input_monitor_unavailable", "zh")], line)
        launch.assert_not_called()
        self.assertEqual(self.shell.acts, [])

    def test_she_steps_aside_for_the_users_input_and_goes_on_after_it(self):
        self.c.say("保存再审核", self.waiting('["click",10,10,"保存"]\n'), '["click",20,20,"审核"]\n', DONE)
        self.went(1)
        self.assertEqual(self.touch("character:another"), 409)
        self.assertEqual(self.touch(), 200)
        until(lambda: self.shell.waited == 2)
        self.assertEqual((self.c.notices()[-1], len(self.c.talk.asked)), ("yielding", 1))
        self.assertEqual(self.touch(), 200)  # once more, as the wait ends
        self.shell.still.set()
        self.c.over()
        self.assertEqual(self.shell.waited, 3)
        self.assertEqual(len(self.shell.acts), 2)
        self.assertIn('only this was carried out: click "保存"', self.c.talk.asked[1])

    def test_input_while_an_act_is_out_keeps_the_act_as_done(self):
        self.shell.on_act = lambda: self.shell.still.clear()
        self.c.say("保存再审核", '["click",10,10,"保存"]\n["click",20,20,"审核"]\n', DONE)
        until(lambda: self.shell.waited == 2)
        self.shell.still.set()
        self.c.over()
        self.assertEqual(len(self.shell.acts), 1)
        self.assertIn('only this was carried out: click "保存"', self.c.talk.asked[1])

    def test_a_stop_while_she_is_aside_ends_the_request(self):
        self.c.say("保存再审核", self.waiting('["click",10,10]\n'), '["click",20,20]\n')
        self.went(1)
        self.touch()
        until(lambda: self.shell.waited == 2)
        self.shell.stop()
        self.c.over()
        self.assertEqual((len(self.shell.acts), self.c.lines), (1, [message("stopped", "zh")]))

    def test_the_stop_of_the_bar_ends_the_request_it_was_shown_for_and_no_other(self):
        self.c.say("保存再审核", self.waiting('["click",10,10]\n'))
        self.went(1)
        self.assertEqual(self.c.input("interrupt", token="another")[0], 409)
        self.assertEqual(self.c.input("interrupt", token=self.c.turn.input_id)[0], 200)
        self.assertEqual((self.c.turn, self.c.notices()[-1], self.c.live.state()["on"]), (None, "interrupted", True))

    def test_opening_something_yields_to_the_users_input(self):
        self.shell.still.clear()
        with patch("live.turn.launch") as launch:
            self.c.say("打开示例网站", '["open","https://example.org/"]\n', '["done","你先忙。"]\n')
            until(lambda: self.shell.waited)
            self.touch()
            self.shell.still.set()
            self.c.over()
        launch.assert_not_called()
        self.assertIn("used the mouse or the keyboard themselves", self.c.talk.asked[1])


if __name__ == "__main__":
    unittest.main()
