"""Who controls the computer, from agentd's side: a stopped run never acts again, the user's next line starts free of that
Stop, an act whose reply was lost is never repeated, an act needs a working input watch, and every kind of step yields to
the user's own input. app/electron/test/control-rules.test.ts holds the shell to the same five."""
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from live import provider
from live.commands import Command
import test_live_commands as fixtures
from test_live_session import ACT
from tool_gateway import desktop
from tool_gateway.computer_use import ComputerControlClient, ComputerUseError

REVOKE = desktop.revoke_session
WINDOW = dict(pid=88, window_id=123, bounds=dict(x=-800, y=45, width=800, height=520))
VIEW = dict(target=WINDOW, tree="1 button Save", mode="full", elements=[], expires_in_s=60, user_inputs=0)
SAVE = {"action": "press", "element_id": "1"}


class Shell:
    """The computer control host as a run meets it. How the two processes word it is in this class alone."""

    def __init__(self, test):
        self.known, self.stopped, self.acts, self.live = set(), set(), [], None
        self.watched, self.lose = True, False
        self.watching, self.still = threading.Event(), threading.Event()
        self.watching.set()
        self.still.set()
        self.taken, self.cancelled = False, set()
        self.over = self.again = False  # the user works while the next act is out; while she reads afresh after an aside
        self.read = lambda method, params: {**VIEW, "snapshot_id": f"s{len(self.acts)}"}

        def exchange(client, method, params, timeout):
            result = self.answer(client.session_id, method, lambda: self.read(method, params))
            if method == "desktop_watch" and params.get("aside") and self.live:
                self.live.frame(self.live.provider.frames[-1] + 1)
            return result
        mock = patch.object(ComputerControlClient, "_exchange", exchange)
        mock.start()
        test.addCleanup(mock.stop)

    def answer(self, session, method, read):
        if method in ("desktop_release", "desktop_cancel"):
            self.cancelled.add(session)
            if method == "desktop_release":
                self.known.discard(session)
                self.stopped.discard(session)
            return {}
        self.known.add(session)
        if session in self.stopped:
            raise ComputerUseError("stopped", "synthetic")
        if method == "desktop_watch":
            self.watching.wait(5)
            if not self.watched:
                raise ComputerUseError("input_monitor_unavailable", "synthetic")
            while not self.still.wait(.01):
                if self.taken or session in self.stopped | self.cancelled:
                    raise ComputerUseError("user_paused" if self.taken else "stopped", "synthetic")
            return {}
        if self.again and self.acts and method == "desktop_observe":
            self.again = False
            self.touch()
        if self.live and not self.still.is_set():
            raise ComputerUseError("user_paused", "synthetic", dispatched=False if method == "desktop_act" else None)
        if method == "desktop_act":
            self.acts.append(session)
            if self.over:
                self.over = False
                self.touch()
                return {"action_id": "over", "effect": "unverifiable", "verified": False, "user_acted": True}
            if self.lose:
                raise ComputerUseError("bridge_timeout", "synthetic")
        return read()

    def stop(self):
        """The user presses Stop."""
        self.stopped |= self.known

    def collaborate(self, test):
        """A collaboration on this shell."""
        s = self.live = fixtures.DesktopStream()
        test.addCleanup(s.doCleanups)
        s.setUp()
        plain = s.client.call
        self.read = lambda method, params: {**plain(method, params), "expires_in_s": 60}
        for mock in (patch("tool_gateway.desktop.ComputerControlClient", ComputerControlClient),
                     patch("tool_gateway.desktop.revoke_session", REVOKE)):
            mock.start()
            test.addCleanup(mock.stop)
        return s

    def touch(self):
        """The user clicks in another app."""
        self.still.clear()
        self.live.live.input(dict(session_id=self.live.session, mode="act", phase="aside",
                                  token="character:" + self.live.live._live.turn.run_id))

    def rest(self):
        """The user has let go of the mouse and the keyboard for long enough."""
        self.still.set()

    def keep_on(self):
        """The user's own input goes on past the limit after which the work is theirs."""
        self.taken = True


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
        self.shell = Shell(self)
        self.s = self.shell.collaborate(self)
        self.results = self.s.results()

    def ended(self):
        """What the request that runs ends with."""
        before = len(self.results)
        self.assertTrue(support.wait_for(lambda: len(self.results) > before or self.s.live._live.turn is None))
        return self.results[-1]

    def begin(self, text="点击保存草稿，然后点击审核"):
        self.s.request(text)
        self.s.revision = self.s.provider.revision
        self.assertTrue(support.wait_for(lambda: self.s.live._live.turn is None or self.s.live._live.turn.yields))

    def click(self, title):
        self.s.provider.emit(Command("click", (title,), self.s.provider.frames[-1], self.s.provider.revision))

    def went(self, count):
        self.assertTrue(support.wait_for(lambda: len(self.shell.acts) == count), self.shell.acts)

    def test_a_stopped_request_never_acts_again_and_the_next_line_does(self):
        self.begin()
        self.click("保存草稿")
        self.went(1)
        self.shell.stop()
        self.click("审核")
        self.assertEqual(self.ended(), "stopped")
        self.click("审核")
        self.assertEqual(len(self.shell.acts), 1)
        self.begin("点击审核")
        self.click("审核")
        self.went(2)

    def test_an_act_whose_reply_was_lost_is_not_repeated(self):
        self.shell.lose = True
        self.begin()
        self.click("保存草稿")
        self.click("保存草稿")
        self.ended()
        self.assertEqual(len(self.shell.acts), 1)
        self.assertIsNone(self.s.provider.receipts[-1]["sent"])

    def test_without_a_working_input_watch_she_neither_clicks_nor_opens_anything(self):
        self.shell.watched = False
        with patch("live.turn.launch") as launch:
            for text in ("点击审核", "打开 https://example.org/"):
                self.s.request(text, "auto")
                self.click("审核")
                self.assertTrue(support.wait_for(lambda: self.s.live._live.turn is None))
                self.assertEqual(self.results[-1], "input_monitor_unavailable", text)
        launch.assert_not_called()
        self.assertEqual(self.shell.acts, [])

    def test_she_steps_aside_for_the_users_input_and_goes_on_after_it(self):
        self.begin()
        self.click("保存草稿")
        self.went(1)
        self.shell.touch()
        self.s.notice("yielding")
        self.click("审核")
        self.assertEqual(len(self.shell.acts), 1)
        self.shell.rest()
        self.assertTrue(support.wait_for(lambda: self.s.provider.receipts[-1].get("skipped") == "user_input", timeout=8))
        self.s.provider.emit(Command("click", ("旧控件",), 1, self.s.provider.revision))
        self.click("审核")
        self.went(2)

    def test_input_while_an_act_is_out_keeps_what_the_act_came_to_and_she_goes_on(self):
        self.shell.over = True
        self.begin()
        self.click("保存草稿")
        self.s.notice("yielding")
        self.shell.rest()
        self.assertTrue(support.wait_for(lambda: self.s.provider.receipts[-1].get("skipped") == "user_input", timeout=8))
        self.assertIs(self.s.provider.receipts[0]["sent"], True)
        self.click("审核")
        self.went(2)

    def test_a_second_touch_while_she_reads_afresh_is_one_more_aside(self):
        self.begin()
        self.click("保存草稿")
        self.went(1)
        self.assertTrue(support.wait_for(lambda: self.s.provider.receipts[-1]["reason"] == "dispatched"))
        self.shell.again = True
        self.shell.touch()
        self.shell.rest()
        self.assertTrue(support.wait_for(lambda: not self.shell.again, timeout=8))
        self.assertFalse(support.wait_for(lambda: self.results, timeout=.3))
        self.shell.rest()
        self.assertTrue(support.wait_for(lambda: self.s.provider.receipts[-1].get("skipped") == "user_input", timeout=8))
        self.click("审核")
        self.went(2)

    def wait_behind(self):
        """The user says one more request while she works: it waits for the first."""
        self.s.router.always = dict(ACT, when="after")
        self.assertEqual(self.s.live.input(dict(phase="text", mode="auto", session_id=self.s.session, text="点击审核",
                                                request_id="later"))[0], 200)
        self.assertTrue(support.wait_for(lambda: self.s.live._live.queued))

    def test_a_request_that_waited_when_stop_was_pressed_never_starts(self):
        self.begin("点击保存草稿")
        self.wait_behind()
        self.shell.stop()
        self.click("保存草稿")
        self.assertEqual(self.ended(), "stopped")
        support.settle(self, "live-commands")
        self.assertNotIn("点击审核", self.s.provider.texts)
        self.assertEqual(self.shell.acts, [])

    def test_a_request_that_waited_began_when_it_was_said_so_a_later_stop_holds_it(self):
        self.begin("点击保存草稿")
        self.s.router.always = dict(ACT, when="after")
        self.s.router.go.clear()
        self.addCleanup(self.s.router.go.set)
        self.s.live.input(dict(phase="text", mode="auto", session_id=self.s.session, text="点击审核"))
        self.assertTrue(support.wait_for(lambda: self.s.router.calls))
        stopped = time.time() * 1000
        self.assertTrue(support.wait_for(lambda: time.time() * 1000 > stopped))
        self.s.router.go.set()
        self.assertTrue(support.wait_for(lambda: self.s.live._live.queued))
        enter = self.s.controller.tools.desktop.enter
        with patch.object(self.s.controller.tools.desktop, "enter", wraps=enter) as entered:
            self.s.provider.emit(provider.ReplyEnd(1, self.s.provider.revision))
            self.assertTrue(support.wait_for(lambda: entered.called))
        self.assertLessEqual(entered.call_args.args[1], stopped)

    def test_a_stop_while_she_is_aside_ends_the_request(self):
        self.begin()
        self.shell.touch()
        self.assertFalse(support.wait_for(lambda: self.results, timeout=.1))
        self.shell.stop()
        self.shell.rest()
        self.assertTrue(support.wait_for(lambda: self.results or getattr(self.s.provider, "receipts", None), timeout=8))
        self.click("审核")
        self.assertEqual((self.ended(), self.shell.acts), ("stopped", []))

    def test_input_that_goes_on_hands_the_request_to_the_user(self):
        self.begin()
        session = self.s.provider
        self.assertTrue(session.asked.wait(5))
        words = session.words
        self.shell.touch()
        self.shell.keep_on()
        self.assertTrue(support.wait_for(lambda: self.s.live._live.turn is None))
        # The old reply arrives after handoff, without a new question.
        session.emit(Command("click", ("审核",), session.frames[-1], session.revision, words=words))
        self.assertEqual(self.shell.acts, [])

    def test_opening_something_yields_to_the_users_input(self):
        self.shell.watching.clear()
        with patch("live.turn.launch") as launch:
            self.s.request("打开 https://example.org/", "auto")
            self.shell.touch()
            self.shell.watching.set()
            support.settle(self, "live-commands")
        launch.assert_not_called()
        self.assertIsNone(self.s.live._live.turn)
