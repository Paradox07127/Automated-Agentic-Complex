"""Leading the user through a task (design 2026-12-15-guide, 带): desktop_show, desktop_wait_user, which desktop tools a
turn is offered, and desktop_task's guide mode. Fake clients and clocks; no model, shell or desktop input."""
from pathlib import Path
import queue
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401

from character.guide import Guide  # noqa: E402
from infra import plugins  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
from test_desktop_task import CONFIG, Session  # noqa: E402
from tool_gateway import computer_toolset  # noqa: E402
from tool_gateway.computer_use import ComputerUseError, snapshot_elements, wait_user  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from tool_gateway.desktop import DesktopLeases, recent_input  # noqa: E402
from tool_gateway.gateway import SessionKey  # noqa: E402

TARGET = {"bundle_id": "com.example.sheet", "pid": 7, "window_id": 42}
TREE = "0 window Budget\n\t1 menu bar\n\t2 button File\n\t3 button Export\n\t4 text field Name\n\t5 button Save"


def observed(snapshot_id, tree=TREE, mode="full"):
    """The shell's desktop_observe result of the window, a control per line each 30 points below the last."""
    return {"snapshot_id": snapshot_id, "target": {**TARGET, "bounds": {"x": 0, "y": 0, "width": 800, "height": 600}},
            "tree": tree, "mode": mode, "lines": 6, "truncated": False, "focused": None, "pointer": None,
            "selected_text": None, "elements": [{"element_id": str(n), "role": "AXButton", "enabled": True, "actions": [],
                                                 "bounds": {"x": 10, "y": 30 * n, "width": 80, "height": 24}}
                                                for n in range(6)]}


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now

    def since(self, start=100.0):
        return round(self.now - start, 2)


class Presses:
    """queue.Queue.get on the fake clock: a press the guide relays at a time comes once the clock reaches it."""

    def __init__(self, clock, *scheduled):
        self.clock, self.scheduled = clock, sorted(scheduled, key=lambda s: s[0])

    def get(self, timeout):
        if self.scheduled and self.scheduled[0][0] <= self.clock.now + timeout:
            at, press = self.scheduled.pop(0)
            self.clock.now = max(self.clock.now, at)
            return press
        self.clock.now += timeout
        raise queue.Empty


class Window:
    """A ComputerControlClient over the window: s0 is the model's snapshot; each read returns the next scripted
    (tree, mode), or raises it, and an empty diff once the script is done. inputs: the shell's user_inputs with s0 and
    with each read in turn, its last one once they are done; without them the shell gives none."""

    def __init__(self, clock, *reads, inputs=()):
        self.clock, self.reads, self.reads_at, self.inputs = clock, list(reads), [], list(inputs)
        self.snapshots = {"s0": {"target": observed("s0")["target"], "elements": snapshot_elements(observed("s0")["elements"]),
                                 "user_inputs": self.count(0), "tree": TREE}}

    def count(self, n):
        return self.inputs[min(n, len(self.inputs) - 1)] if self.inputs else None

    def snapshot(self, snapshot_id):
        return self.snapshots.get(snapshot_id)

    def call(self, method, params, *, timeout=None):
        assert (method, params) == ("desktop_observe", {"target": {"pid": 7, "window_id": 42}, "include_text": True,
                                                        "watch_input": True})
        self.reads_at.append(self.clock.since())
        read = self.reads.pop(0) if self.reads else ("", "diff")
        if isinstance(read, Exception):
            raise read
        result = {**observed(f"s{len(self.reads_at)}", *read), "user_inputs": self.count(len(self.reads_at))}
        self.snapshots[result["snapshot_id"]] = {"target": result["target"], "elements": snapshot_elements(result["elements"]),
                                                 "user_inputs": result["user_inputs"]}
        return result


def press(element_id, snapshot_id="s0", window_id=42):
    return {"window_id": window_id, "snapshot_id": snapshot_id, "element_id": element_id}


class WaitUserTest(unittest.TestCase):
    def wait(self, *reads, presses=(), current=lambda: True, active=lambda: None, inputs=(), **params):
        self.clock = Clock()
        self.window = Window(self.clock, *reads, inputs=inputs)
        return wait_user(self.window, {"snapshot_id": "s0", "element_id": "3", **params},
                         Presses(self.clock, *presses), is_current=current, clock=self.clock, active=active)

    def test_a_press_inside_the_target_is_target_with_the_window_read_after_it_settles(self):
        result = self.wait(presses=[(101.0, press("3"))])
        self.assertEqual((result["outcome"], result["element_id"], result["snapshot_id"]), ("target", "3", "s2"))
        self.assertEqual(self.window.reads_at, [0.7, 1.4])  # a poll, then 0.4 s after the press

    def test_the_target_lines_value_changing_is_target(self):
        result = self.wait(("", "diff"), ("~\t4 text field Name, Value: Ann", "diff"), **{"element_id": "4"})
        self.assertEqual((result["outcome"], result["element_id"], result["mode"]), ("target", "4", "diff"))
        self.assertEqual(result["tree"], "~\t4 text field Name, Value: Ann")
        self.assertEqual(self.window.reads_at, [0.7, 1.4])

    def test_the_target_going_while_the_window_stays_is_target(self):
        result = self.wait(("-\t3 button Export\n+\t3 sheet Export as PDF", "diff"))
        self.assertEqual((result["outcome"], result["element_id"]), ("target", None))

    def test_another_line_changing_is_elsewhere_and_the_target_keeps_its_line_through_the_shift(self):
        result = self.wait(("+\t1 sheet Print\n~\t6 button Save, Description: unsaved", "diff"))
        self.assertEqual((result["outcome"], result["element_id"]), ("elsewhere", "4"))
        result = self.wait(presses=[(101.0, press("5"))])
        self.assertEqual((result["outcome"], result["element_id"]), ("elsewhere", "3"))

    def test_a_change_the_window_makes_itself_while_no_one_uses_the_keyboard_or_mouse_is_not_a_step(self):
        title = ("~\t0 window Untitled 2", "diff")
        result = self.wait(title, timeout_s=3, active=lambda: False)
        self.assertEqual((result["outcome"], result["tree"], result["element_id"]), ("timeout", title[0], "3"))
        self.assertEqual(self.window.reads_at, [3.0], "the window is read once, when the wait ends")
        result = self.wait(title, active=lambda: self.clock.since() >= 2.0)
        self.assertEqual((result["outcome"], self.window.reads_at), ("elsewhere", [2.0]))
        result = self.wait(title, presses=[(101.0, press("3"))], active=lambda: False)
        self.assertEqual((result["outcome"], result["tree"]), ("target", title[0]))
        result = self.wait(("~\t3 button Export, Expanded", "diff"), active=lambda: True)
        self.assertEqual(result["outcome"], "target")

    def test_with_the_shells_count_of_the_users_inputs_a_change_the_window_makes_itself_is_not_a_step(self):
        title = ("~\t0 window Untitled 2", "diff")
        result = self.wait(title, timeout_s=2, inputs=[5], active=lambda: True)  # the mouse only moves
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("timeout", "3", [0.7, 1.4]))
        result = self.wait(("-\t3 button Export\n+\t3 sheet Export as PDF", "diff"), inputs=[5])
        self.assertEqual((result["outcome"], result["element_id"]), ("elsewhere", None),
                         "a line gone leaves nothing to wait on, but the user did no step")

    def test_a_count_that_grew_reads_the_window_settle_after_not_at_the_next_poll(self):
        result = self.wait(("", "diff"), ("~\t3 button Export, Expanded", "diff"), inputs=[5, 6], active=lambda: False)
        self.assertEqual((result["outcome"], result["element_id"], result["snapshot_id"]), ("target", "3", "s2"))
        self.assertEqual(self.window.reads_at, [0.7, 1.1])
        result = self.wait(("+\t1 sheet Print", "diff"), inputs=[5, 6])
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("elsewhere", "4", [0.7, 1.1]))
        result = self.wait(("-\t3 button Export", "diff"), inputs=[5, 6])
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("target", None, [0.7, 1.1]))
        result = self.wait(timeout_s=2, inputs=[5, 6])
        self.assertEqual((result["outcome"], self.window.reads_at), ("timeout", [0.7, 1.1, 1.8]), "an input that changed nothing")

    def test_without_the_shells_count_the_wait_goes_by_active(self):
        title = ("~\t0 window Untitled 2", "diff")
        result = self.wait(title, timeout_s=3, inputs=[None], active=lambda: False)
        self.assertEqual((result["outcome"], self.window.reads_at), ("timeout", [3.0]))
        result = self.wait(title, inputs=[None], active=lambda: True)
        self.assertEqual((result["outcome"], self.window.reads_at), ("elsewhere", [0.7]))
        result = self.wait(title, inputs=[None, 5], active=lambda: True)
        self.assertEqual((result["outcome"], self.window.reads_at), ("elsewhere", [0.7]), "no count yet to compare with")

    def test_a_press_on_her_box_on_another_window_is_not_this_step(self):
        result = self.wait(presses=[(100.5, press("3", window_id=9))], timeout_s=1)
        self.assertEqual(result["outcome"], "timeout")

    def test_nothing_changing_is_timeout_with_the_last_read(self):
        result = self.wait(timeout_s=2)
        self.assertEqual((result["outcome"], result["snapshot_id"], result["element_id"]), ("timeout", "s2", "3"))
        self.assertEqual((self.window.reads_at, self.clock.since()), ([0.7, 1.4], 2.0))
        result = self.wait()
        self.assertEqual((result["outcome"], self.clock.since(), len(self.window.reads_at)), ("timeout", 30.0, 42))

    def test_a_cancelled_turn_is_stopped_at_once(self):
        result = self.wait(current=lambda: self.clock.since() < 1.0)
        self.assertEqual(result, {"outcome": "stopped"})
        self.assertLessEqual(self.clock.since(), 1.1)

    def test_the_users_stop_is_stopped_and_a_gone_window_window_gone(self):
        self.assertEqual(self.wait(ComputerUseError("stopped", "x")), {"outcome": "stopped"})
        for code in ("target_ambiguous", "target_changed"):
            self.assertEqual(self.wait(ComputerUseError(code, "x")), {"outcome": "window_gone"})
        with self.assertRaises(ComputerUseError) as raised:
            self.wait(ComputerUseError("bridge_timeout", "x"))
        self.assertEqual(raised.exception.code, "bridge_timeout")

    def test_whole_trees_of_a_window_the_shell_does_not_diff_are_compared_line_by_line(self):
        changed = TREE.replace("4 text field Name", "4 text field Name, Value: Ann")
        result = self.wait((TREE, "full"), (TREE, "full"), (changed, "full"), **{"element_id": "4"})
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("target", "4", [0.7, 1.4, 2.1]))
        shifted = TREE.replace("\t1 menu bar", "\t1 sheet Print\n\t2 menu bar").replace("\t2 button File", "\t3 button File") \
            .replace("\t3 button Export", "\t4 button Export").replace("\t4 text", "\t5 text").replace("\t5 button", "\t6 button")
        result = self.wait((TREE, "full"), (shifted, "full"))
        self.assertEqual((result["outcome"], result["element_id"]), ("elsewhere", "4"))

    def test_the_first_whole_tree_is_compared_with_the_snapshot_waited_on(self):
        changed = TREE.replace("4 text field Name", "4 text field Name, Value: Ann")
        result = self.wait((changed, "full"), (changed, "full"), **{"element_id": "4"})
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("target", "4", [0.7]))
        shifted = TREE.replace("\t1 menu bar", "\t1 sheet Print\n\t2 menu bar").replace("\t2 button File", "\t3 button File") \
            .replace("\t3 button Export", "\t4 button Export").replace("\t4 text", "\t5 text").replace("\t5 button", "\t6 button")
        result = self.wait((shifted, "full"), (shifted, "full"))
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("elsewhere", "4", [0.7]))

    def test_the_tree_it_returns_holds_every_change_its_reads_saw_since_the_snapshot(self):
        result = self.wait(("+\t1 sheet Print", "diff"), inputs=[5, 6])
        self.assertEqual((result["outcome"], result["element_id"], result["snapshot_id"], result["mode"], result["tree"]),
                         ("elsewhere", "4", "s2", "diff", "+\t1 sheet Print"), "the settling read found nothing new")
        result = self.wait(("~\t0 window Untitled 2", "diff"), ("~\t3 button Export, Expanded", "diff"), inputs=[5, 5, 6])
        self.assertEqual((result["outcome"], result["snapshot_id"], result["tree"]),
                         ("target", "s3", "~\t0 window Untitled 2\nthen\n~\t3 button Export, Expanded"))
        result = self.wait(("+\t1 sheet Print", "diff"), (TREE, "full"), ("~\t3 button Export, Expanded", "diff"), timeout_s=3,
                           inputs=[5])
        self.assertEqual((result["outcome"], result["mode"], result["tree"]), ("timeout", "full", TREE + "\nthen\n~\t3 button Export, Expanded"))

    def test_a_press_that_comes_after_its_line_went_is_still_the_step(self):
        result = self.wait(("-\t3 button Export", "diff"), presses=[(100.8, press("3"))], inputs=[5, 6])
        self.assertEqual((result["outcome"], result["element_id"]), ("target", None))

    def test_a_clock_past_the_settle_end_between_two_looks_does_not_break_the_wait(self):
        class Stepping(Clock):
            def __call__(self):
                self.now += 0.25
                return self.now
        clock, presses = Stepping(), queue.Queue()
        presses.put(press("3"))
        result = wait_user(Window(clock), {"snapshot_id": "s0", "element_id": "3"}, presses, is_current=lambda: True, clock=clock)
        self.assertEqual(result["outcome"], "target")

    def test_a_gone_snapshot_or_line_and_bad_bounds_are_refused(self):
        for params, code in (({"snapshot_id": "gone"}, "stale_snapshot"), ({"element_id": "99"}, "stale_snapshot"),
                             ({"timeout_s": 0}, "invalid_arguments"), ({"timeout_s": 121}, "invalid_arguments"),
                             ({"timeout_s": 2.5}, "invalid_arguments")):
            with self.subTest(params), self.assertRaises(ComputerUseError) as raised:
                self.wait(**params)
            self.assertEqual(raised.exception.code, code)


class Leased:
    """The lease's ComputerControlClient: the s0 snapshot, then empty diffs."""

    def __init__(self, config, session_id, **kwargs):
        self.config, self.session_id, self.timeout = config, session_id, 195
        self.snapshots = {"s0": {"target": observed("s0")["target"], "elements": snapshot_elements(observed("s0")["elements"])}}
        self.reads = 0

    def element_rect(self, snapshot_id, element_id):
        snapshot = self.snapshots.get(snapshot_id)
        place = snapshot["elements"].get(element_id, {}).get("bounds") if snapshot else None
        return (dict(place), snapshot["target"]) if place else None

    def snapshot(self, snapshot_id):
        return self.snapshots.get(snapshot_id)

    def call(self, method, params, *, timeout=None, seen=None):
        self.reads += 1
        return observed(f"r{self.reads}", "", "diff")


class LeaseTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.guide = Guide(lambda event, data: self.events.append(data["annotations"]))
        self.leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=Leased)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.key = SessionKey("character", "run-1", None)

    def test_desktop_show_frames_the_line_through_the_guide_with_its_text_cut_to_40(self):
        text = "点这里打开文件菜单，" * 6
        self.assertEqual(self.leases.call(self.key, "desktop_show", {"snapshot_id": "s0", "element_id": "2", "text": text},
                                          guide=self.guide), {"shown": True})
        box = self.events[-1][0]
        self.assertEqual((box["kind"], box["rect"], box["window_id"], box["text"]),
                         ("box", {"x": 10, "y": 60, "width": 80, "height": 24}, 42, text[:40]))
        for args in ({"snapshot_id": "gone", "element_id": "2", "text": "x"}, {"snapshot_id": "s0", "element_id": "9", "text": "x"}):
            self.assertEqual(self.leases.call(self.key, "desktop_show", args, guide=self.guide)["error"]["code"], "stale_snapshot")
        self.assertEqual(self.leases.call(self.key, "desktop_show", {"snapshot_id": "s0", "element_id": "2"},
                                          guide=self.guide)["error"]["code"], "invalid_arguments")

    def test_desktop_show_of_a_turn_that_ended_or_was_stopped_while_it_waited_for_its_lease_shows_nothing(self):
        args = {"snapshot_id": "s0", "element_id": "2", "text": "点这里"}
        self.assertEqual(self.leases.call(self.key, "desktop_show", args, guide=self.guide, is_current=lambda: False)
                         .get("error", {}).get("code"), "run_cancelled")
        key = SessionKey("character", "run-2", None)
        self.leases.enter(key)
        released = threading.Event()
        self.leases._releasing.add(released)  # a release still in flight: the call waits for it

        def stop():
            support.until(self, lambda: "run-2" in self.leases.held(), timeout=3)
            self.leases.stop("user_stop")
            released.set()
        stopper = threading.Thread(target=stop)
        stopper.start()
        self.assertEqual(self.leases.call(key, "desktop_show", args, guide=self.guide).get("error", {}).get("code"), "stopped")
        stopper.join(3)
        self.assertEqual(self.events, [])

    def test_desktop_wait_user_hears_the_shells_press_on_the_box_it_waits_for(self):
        self.leases.call(self.key, "desktop_show", {"snapshot_id": "s0", "element_id": "3", "text": "点导出"}, guide=self.guide)
        box = self.events[-1][0]["id"]
        self.assertFalse(self.guide.pressed(box), "no one waits yet")
        done = []
        waiting = threading.Thread(target=lambda: done.append(self.leases.call(
            self.key, "desktop_wait_user", {"snapshot_id": "s0", "element_id": "3", "timeout_s": 5}, guide=self.guide)))
        waiting.start()
        support.until(self, lambda: self.guide._pressed, timeout=3)
        self.assertTrue(self.guide.pressed(box))
        waiting.join(5)
        self.assertEqual((done[0]["outcome"], done[0]["element_id"], done[0]["mode"]), ("target", "3", "diff"))
        self.assertNotIn("elements", done[0])
        self.assertFalse(self.guide.pressed(box), "the wait stopped listening")

    def test_desktop_wait_user_reads_the_window_once_the_user_used_the_keyboard_or_mouse(self):
        class Titled(Leased):
            def call(self, method, params, *, timeout=None):
                self.reads += 1
                return observed(f"r{self.reads}", "~\t0 window Untitled 2", "diff")
        args = {"snapshot_id": "s0", "element_id": "3", "timeout_s": 1}
        for used, outcome in ((False, "timeout"), (True, "elsewhere")):
            with self.subTest(used=used), patch("tool_gateway.desktop.ComputerControlClient", side_effect=Titled):
                leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None, user_input=lambda: used)
                self.assertEqual(leases.call(self.key, "desktop_wait_user", args, guide=self.guide)["outcome"], outcome)

    def test_the_user_s_input_is_user_now_s_hid_idle_of_the_last_two_seconds(self):
        now = [1000.0]
        user = UserNow(clock=lambda: now[0])
        self.assertIsNone(recent_input(user.snapshot()), "no beat yet")
        user.coarse({"ts": now[0], "idle_s": 0.5})
        self.assertTrue(recent_input(user.snapshot()))
        now[0] += 2
        user.coarse({"ts": now[0], "idle_s": 2.5})
        self.assertFalse(recent_input(user.snapshot()))
        user.pause(now[0] + 60)
        self.assertIsNone(recent_input(user.snapshot()), "paused, it holds an old value")


class Logged(Leased):
    """Leased, each method sent to the shell in the shared log."""

    log = []

    def call(self, method, params, *, timeout=None, seen=None):
        Logged.log.append(method)
        return super().call(method, params, timeout=timeout)


class StopTest(unittest.TestCase):
    """A stop of the turn while her run goes on (DesktopLeases.stop), as Companion's stop key leaves a session."""

    def setUp(self):
        Logged.log = []
        self.guide = Guide(lambda event, data: None)
        self.leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=Logged)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.key = SessionKey("character", "run-1", "conv-1")
        self.leases.enter(self.key)

    def test_a_stop_ends_the_wait_at_once_cancels_the_shells_act_and_refuses_every_later_call_until_the_run_ends(self):
        done = []
        waiting = threading.Thread(target=lambda: done.append(self.leases.call(
            self.key, "desktop_wait_user", {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60}, guide=self.guide)))
        waiting.start()
        support.until(self, lambda: self.guide._pressed, timeout=3)
        self.leases.stop("stop_keep")
        waiting.join(1)
        self.assertEqual(done, [{"outcome": "stopped"}])
        support.until(self, lambda: "desktop_cancel" in Logged.log, timeout=3)
        Logged.log = []
        for name, args in (("desktop_act", {"snapshot_id": "s0", "action": "press", "element_id": "3"}),
                           ("desktop_show", {"snapshot_id": "s0", "element_id": "3", "text": "点这里"}),
                           ("desktop_observe", {"target": {"pid": 7}})):
            with self.subTest(name):
                self.assertEqual(self.leases.call(self.key, name, args, guide=self.guide)["error"]["code"], "stopped")
        self.assertEqual(Logged.log, [])
        self.assertTrue(self.leases.release("run-1", "run_end"))
        support.until(self, lambda: "desktop_release" in Logged.log, timeout=3)
        following = SessionKey("character", "run-2", "conv-1")
        self.leases.enter(following)
        self.assertNotIn("error", self.leases.call(following, "desktop_observe", {"target": {"pid": 7}}))

    def test_ending_tasks_stops_only_a_run_in_a_desktop_task_now(self):
        observe = ("desktop_observe", {"target": {"pid": 7}})
        with self.leases.task("run-1"):
            pass
        self.leases.end_tasks("user_spoke")
        self.assertNotIn("error", self.leases.call(self.key, *observe), "its desktop_task had ended")
        other = SessionKey("character", "run-2", None)
        self.leases.enter(other)
        with self.leases.task("run-1"):
            self.leases.end_tasks("user_spoke")
            self.assertEqual(self.leases.computer_call(self.key, *observe, timeout=5)["error"]["code"], "stopped")
        self.assertNotIn("error", self.leases.call(other, *observe))
        support.until(self, lambda: "desktop_cancel" in Logged.log, timeout=3)

    def test_ending_direct_calls_stops_only_a_run_waiting_or_acting_outside_a_desktop_task_now(self):
        observe = ("desktop_observe", {"target": {"pid": 7}})
        self.leases.call(self.key, "desktop_wait_user", {"snapshot_id": "s0", "element_id": "3", "timeout_s": 1},
                         guide=self.guide)
        self.leases.end_direct("user_spoke")
        self.assertNotIn("error", self.leases.call(self.key, *observe), "its wait had ended")
        done = []
        waiting = threading.Thread(target=lambda: done.append(self.leases.call(
            self.key, "desktop_wait_user", {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60}, guide=self.guide)))
        waiting.start()
        support.until(self, lambda: self.guide._pressed, timeout=3)
        self.leases.end_tasks("user_spoke")
        waiting.join(0.3)
        self.assertEqual(done, [], "no desktop_task goes on")
        self.leases.end_direct("user_spoke")
        waiting.join(1)
        self.assertEqual(done, [{"outcome": "stopped"}])
        support.until(self, lambda: "desktop_cancel" in Logged.log, timeout=3)


class Acting(Leased):
    """The lease's client for desktop_act: each call goes in the shared log; refuse: the code the shell answers with."""

    log, refuse, answer = [], None, {"effect": "changed"}

    def call(self, method, params, *, timeout=None):
        Acting.log.append(("shell", method, params))
        if Acting.refuse:
            raise ComputerUseError(Acting.refuse, "no")
        return dict(Acting.answer)


class Pointing:
    """Guide.before_act and after_act into the shared log; current: what is_current reads once before_act ran."""

    def __init__(self, current=True):
        self.current, self.on = [True], current

    def before_act(self, snapshot_id, element_id=None, client=None, point=None, is_current=lambda: True):
        Acting.log.append(("before_act", snapshot_id, element_id, point, isinstance(client, Acting)))
        self.current[0] = self.on
        return True

    def after_act(self, ran=True):
        Acting.log.append(("after_act", ran))


class ActLeaseTest(unittest.TestCase):
    """desktop_act through a guide: framed and waited for first, its place taken down after the shell answered."""

    def setUp(self):
        Acting.log, Acting.refuse = [], None
        self.leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=Acting)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.key = SessionKey("character", "run-1", None)

    def act(self, args, guide, task=False):
        if task:
            return self.leases.computer_call(self.key, "desktop_act", args, timeout=30, guide=guide,
                                             is_current=lambda: guide.current[0])
        return self.leases.call(self.key, "desktop_act", args, guide=guide,
                                is_current=lambda: guide.current[0] if guide else True)

    def test_an_act_on_a_control_or_a_spot_is_framed_then_sent_then_taken_down(self):
        for task in (False, True):
            with self.subTest(task=task):
                Acting.log = []
                press = {"snapshot_id": "s0", "action": "press", "element_id": "3"}
                click = {"snapshot_id": "s0", "action": "click", "x": 50, "y": 60}
                self.assertEqual(self.act(press, Pointing(), task), {"effect": "changed"})
                self.act(click, Pointing(), task)
                self.assertEqual(Acting.log, [("before_act", "s0", "3", None, True), ("shell", "desktop_act", press),
                                              ("after_act", True), ("before_act", "s0", None, (50, 60), True),
                                              ("shell", "desktop_act", click), ("after_act", True)])

    def test_her_own_act_that_returns_the_window_keeps_its_effect_beside_the_text(self):
        settled = {"effect": "confirmed", "snapshot_id": "s1", "target": {"pid": 4, "window_id": 42}, "tree": "1 window",
                   "mode": "diff", "lines": 1, "truncated": False, "elements": []}
        with patch.object(Acting, "answer", settled):
            result = self.act({"snapshot_id": "s0", "action": "press", "element_id": "3"}, None)
        self.assertEqual(result["effect"], "confirmed")
        self.assertIn("1 window", result["content"][0]["text"])

    def test_a_refused_act_still_takes_its_place_down(self):
        Acting.refuse = "user_paused"
        result = self.act({"snapshot_id": "s0", "action": "press", "element_id": "3"}, Pointing())
        self.assertEqual(result["error"]["code"], "user_paused")
        self.assertEqual([entry[0] for entry in Acting.log], ["before_act", "shell", "after_act"])
        self.assertEqual(Acting.log[-1], ("after_act", False), "an act that did not run")

    def test_an_act_the_users_own_input_cut_short_did_not_run(self):
        with patch.object(Acting, "answer", {"user_acted": True}):
            self.act({"snapshot_id": "s0", "action": "press", "element_id": "3"}, Pointing())
        self.assertEqual(Acting.log[-1], ("after_act", False))

    def test_a_turn_that_ended_while_she_went_sends_no_act(self):
        result = self.act({"snapshot_id": "s0", "action": "press", "element_id": "3"}, Pointing(current=False))
        self.assertEqual(result["error"]["code"], "run_cancelled")
        self.assertEqual(Acting.log, [("before_act", "s0", "3", None, True), ("after_act", False)])

    def test_a_stop_while_she_goes_to_the_place_sends_no_act(self):
        leases = self.leases
        leases.enter(self.key)

        class Stopping(Pointing):
            def before_act(self, *args, **kwargs):
                leases.stop("stop_keep")
                return super().before_act(*args, **kwargs)
        result = self.act({"snapshot_id": "s0", "action": "press", "element_id": "3"}, Stopping())
        self.assertEqual(result["error"]["code"], "stopped")
        self.assertEqual([entry[0] for entry in Acting.log if entry[:2] != ("shell", "desktop_cancel")], ["before_act", "after_act"])
        self.assertEqual(Acting.log[-1], ("after_act", False))

    def test_an_act_the_shell_cut_short_for_a_stop_says_it_may_have_run(self):
        leases = self.leases
        leases.enter(self.key)

        def cut(client, method, params, *, timeout=None):
            if method != "desktop_act":
                return {}
            leases.stop("stop_keep")
            raise ComputerUseError("stopped", "no")
        with patch.object(Acting, "call", cut):
            result = self.act({"snapshot_id": "s0", "action": "press", "element_id": "3"}, Pointing())
        self.assertEqual(result, {"error": {"code": "stopped", "retryable": False, "effect_may_have_completed": True}})

    def test_without_a_guide_the_act_goes_as_before(self):
        args = {"snapshot_id": "s0", "action": "press", "element_id": "3"}
        self.assertEqual(self.act(args, None), {"effect": "changed"})
        self.assertEqual(Acting.log, [("shell", "desktop_act", args)])

    def test_an_act_with_no_place_on_screen_is_not_framed(self):
        for args in ({"snapshot_id": "s0", "action": "key", "key": "s", "modifiers": ["cmd"]},
                     {"snapshot_id": "s0", "action": "insert_text", "text": "bread"}):
            with self.subTest(action=args["action"]):
                Acting.log = []
                self.act(args, Pointing())
                self.assertEqual(Acting.log, [("shell", "desktop_act", args)])

    def test_right_and_double_clicks_a_drag_s_start_a_select_and_keys_or_text_into_a_control_are_framed(self):
        for args, element, point in (({"action": "right_click", "element_id": "3"}, "3", None),
                                     ({"action": "double_click", "x": 50, "y": 60}, None, (50, 60)),
                                     ({"action": "drag", "x": 5, "y": 6, "to_x": 300, "to_y": 200}, None, (5, 6)),
                                     ({"action": "drag", "element_id": "3", "to_x": 300, "to_y": 200}, "3", None),
                                     ({"action": "select", "element_id": "3", "text": "milk"}, "3", None),
                                     ({"action": "key", "key": "return", "element_id": "3"}, "3", None),
                                     ({"action": "insert_text", "text": "bread", "element_id": "3"}, "3", None)):
            with self.subTest(args=args):
                Acting.log = []
                args = {"snapshot_id": "s0", **args}
                self.act(args, Pointing())
                self.assertEqual(Acting.log, [("before_act", "s0", element, point, True), ("shell", "desktop_act", args),
                                              ("after_act", True)])

    def test_with_the_real_guide_the_control_is_framed_and_goes_after_the_act(self):
        timers, now = [], [0.0]

        def timer(seconds, fn):
            made = SimpleNamespace(seconds=seconds, fn=fn, daemon=False, start=lambda: None, cancel=lambda: None)
            timers.append(made)
            return made

        def wait(event, seconds):
            now[0] += seconds
            return False

        events = []
        guide = Guide(lambda event, data: events.append(data["annotations"]), timer=timer, clock=lambda: now[0], wait=wait)
        self.leases.call(self.key, "desktop_act", {"snapshot_id": "s0", "action": "press", "element_id": "2"}, guide=guide)
        rect = {"x": 10, "y": 60, "width": 80, "height": 24}
        self.assertEqual([(a["kind"], a["rect"]) for a in events[-1]], [("box", rect), ("pointer", rect)])
        self.assertAlmostEqual(now[0], 0.35)
        timers[-1].fn()
        self.assertEqual(events[-1], [])


class InjectionTest(integration.IntegrationFixture):
    """What a typed turn is offered by the plug-ins: main gives her a bridge with either on (computer_control)."""

    def offered(self, reading, acting):
        self.server.computer_control = object() if reading or acting else None
        status = {"enabled": acting, "reading": reading or acting}
        with patch.dict(plugins.resolved, screen_reading=reading, computer_use=acting), \
                patch("tool_gateway.desktop.status", return_value=status):
            self.line("看看这个窗口")
        tools = {d["name"]: d for d in self.definitions[-1]}
        task = tools.get("desktop_task")
        return {n for n in tools if n.startswith("desktop_")}, task and task["input_schema"]["properties"]["mode"]["enum"]

    def test_reading_offers_the_reading_and_showing_tools_and_acting_adds_the_acting_ones(self):
        reading = {"desktop_status", "desktop_observe", "desktop_show", "desktop_wait_user", "desktop_cancel", "desktop_task"}
        self.assertEqual(self.offered(True, False), (reading, ["guide"]))
        both = reading | {"desktop_act", "desktop_verify"}
        self.assertEqual(self.offered(False, True), (both, ["act", "guide"]))
        self.assertEqual(self.offered(True, True), (both, ["act", "guide"]))
        self.assertEqual(self.offered(False, False), (set(), None))

    def test_her_rules_send_teach_me_to_guide_and_do_it_for_me_to_act(self):
        rule = "use desktop_task with mode guide"
        only = "only mode guide is available"
        for reading, acting, says in ((True, False, (rule, only)), (False, True, (rule,)), (False, False, ())):
            with self.subTest(reading=reading, acting=acting):
                self.offered(reading, acting)
                system = self.sessions[-1].calls[-1]["system_prompt"]
                self.assertEqual(tuple(s for s in (rule, only) if s in system), says)

    def test_her_waits_hear_the_keyboard_and_mouse_through_user_now(self):
        user_input = self.controller.tools.desktop.user_input
        self.assertIsNone(user_input())
        self.server.user_now.coarse({"ts": self.server.clock(), "idle_s": 0.5})
        self.assertTrue(user_input())

    def test_a_guide_only_desktop_task_must_name_its_mode(self):
        self.offered(True, False)
        schema = next(d for d in self.definitions[-1] if d["name"] == "desktop_task")["input_schema"]
        self.assertEqual(schema["required"], ["target", "goal", "mode"])


class GuideBridge:
    """The lease as the sub-run sees it: a window of TREE, desktop_show framing, desktop_wait_user's outcomes in turn."""

    def __init__(self, *outcomes):
        self.outcomes, self.calls = list(outcomes), []

    def __call__(self, name, args, **options):
        self.calls.append((name, args, options))
        if name == "desktop_observe":
            return observed("o1")
        if name == "desktop_show":
            return {"shown": True}
        if name == "desktop_wait_user":
            outcome, element = self.outcomes.pop(0)
            return {"outcome": outcome, "element_id": element, **observed(f"w{len(self.calls)}", "", "diff")}
        return {"effect": "unverifiable"}


class GuideRunTest(unittest.TestCase):
    def run_guide(self, *script, bridge):
        self.bridge, self.session, self.cleared = bridge, Session(script), []
        self.made = []
        return computer_toolset.run_desktop_task(bridge, {"target": {"pid": 7, "window_id": 42}, "goal": "教我把这个表导出成 PDF",
                                                          "mode": "guide"},
            config=CONFIG, session_factory=lambda definitions, config: self.made.append(definitions) or self.session,
            is_current=lambda: True, clear=lambda: self.cleared.append(True))

    def test_observe_show_wait_next_step_done_without_ever_acting(self):
        result = self.run_guide(("desktop_observe", {}), ("desktop_show", {"element_id": "2", "text": "先点「文件」"}),
                                ("desktop_wait_user", {"element_id": "2"}),
                                ("desktop_show", {"element_id": "3", "text": "再点「导出」"}),
                                ("click", {"element_id": "3"}), ("press", {"element_id": "3"}),
                                ("desktop_wait_user", {"element_id": "3", "timeout_s": 60}),
                                ("done", {"result": "导出对话框已经打开。"}),
                                bridge=GuideBridge(("target", "2"), ("target", "3")))
        self.assertEqual(result, {"code": "completed", "actions": 7, "effect": "not_executed", "result": "导出对话框已经打开。"})
        self.assertEqual([d["name"] for d in self.made[0]], ["desktop_observe", "desktop_show", "desktop_wait_user", "done"])
        self.assertEqual(self.session.system, computer_toolset.GUIDE_SYSTEM)
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ["desktop_observe", "desktop_observe", "desktop_show", "desktop_wait_user", "desktop_show", "desktop_wait_user"])
        first, observe, show, _, show_next, wait = (c[1] for c in self.bridge.calls)
        self.assertEqual(first, {**observe, "fresh": True}, "the run's first read is the whole tree")
        self.assertEqual(observe, {"target": {"pid": 7, "window_id": 42}, "include_text": True, "watch_input": True})
        self.assertEqual(show, {"snapshot_id": "o1", "element_id": "2", "text": "先点「文件」"})
        self.assertEqual(show_next["snapshot_id"], "w4", "the wait's new snapshot is the latest")
        self.assertEqual(wait, {"snapshot_id": "w4", "element_id": "3", "timeout_s": 60})
        self.assertEqual([r[1].get("error", {}).get("code") for r in self.session.results[4:6]], ["invalid_action"] * 2)
        self.assertTrue(self.session.results[2][1]["content"][0]["text"].startswith("outcome target | element_id 2\napp "))
        self.assertEqual(self.cleared, [True])

    def test_the_run_starts_with_the_window_read_so_its_first_call_frames_a_control(self):
        result = self.run_guide(("desktop_show", {"element_id": "2", "text": "先点「文件」"}), ("desktop_wait_user", {"element_id": "2"}),
                                ("desktop_show", {"element_id": "3", "text": "再点「导出」"}), ("desktop_wait_user", {"element_id": "3"}),
                                ("done", {"result": "导出对话框已经打开。"}), bridge=GuideBridge(("target", "2"), ("target", "3")))
        self.assertEqual((result["code"], result["actions"]), ("completed", 4))
        self.assertEqual([r[1].get("error") for r in self.session.results], [None] * 5, "no call is spent on observe_required")
        self.assertEqual([c[0] for c in self.bridge.calls],
                         ["desktop_observe", "desktop_show", "desktop_wait_user", "desktop_show", "desktop_wait_user"])
        self.assertEqual(self.bridge.calls[1][1]["snapshot_id"], "o1")
        self.assertTrue(self.session.prompt.startswith("教我把这个表导出成 PDF\n\n<window>\napp com.example.sheet | window 42 | "
                                                       "snapshot o1 |"))
        self.assertTrue(self.session.prompt.endswith(TREE + "\n</window>"))

    def test_a_bad_wait_is_recoverable(self):
        result = self.run_guide(("desktop_wait_user", {"element_id": "2", "timeout_s": 500}), ("done", {"result": "停在第一步。"}),
                                bridge=GuideBridge())
        self.assertEqual(result["code"], "completed")
        self.assertEqual(self.session.results[0][1]["error"]["code"], "invalid_action")
        self.assertEqual(self.cleared, [True])

    def test_a_wait_the_user_stopped_ends_the_run_at_once_and_takes_her_boxes_down(self):
        class Stopped(GuideBridge):
            def __call__(self, name, args, **options):
                if name != "desktop_wait_user":
                    return super().__call__(name, args, **options)
                self.calls.append((name, args, options))
                return {"outcome": "stopped"}
        result = self.run_guide(("desktop_observe", {}), ("desktop_show", {"element_id": "2", "text": "先点「文件」"}),
                                ("desktop_wait_user", {"element_id": "2"}), ("desktop_show", {"element_id": "2", "text": "再点一次"}),
                                ("done", {"result": "停了。"}), bridge=Stopped())
        self.assertEqual((result["code"], result["actions"]), ("stopped", 3))
        self.assertEqual([c[0] for c in self.bridge.calls], ["desktop_observe", "desktop_observe", "desktop_show", "desktop_wait_user"])
        self.assertTrue(self.session.cancelled_seen)
        self.assertEqual(self.cleared, [True])

    def test_guide_needs_reading_only_and_act_a_kernel_that_sees_images_and_computer_use(self):
        acp = {"backend": "acp", "auth_source": "existing_login"}
        for config, on, modes in (({"backend": "codex"}, {"enabled": True, "reading": True}, ("act", "guide")),
                                  (acp, {"enabled": True, "reading": True}, ("guide",)),
                                  ({"backend": "codex"}, {"enabled": False, "reading": True}, ("guide",)),
                                  ({"backend": "codex"}, {"enabled": False, "reading": False}, ())):
            with self.subTest(config=config, on=on), patch("tool_gateway.desktop.status", return_value=on):
                self.assertEqual(computer_toolset.available(config, object()), modes)
        self.assertEqual(computer_toolset.available({"backend": "codex"}, None), ())


if __name__ == "__main__":
    unittest.main()
