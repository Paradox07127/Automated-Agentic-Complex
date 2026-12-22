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
from test_desktop_task import CONFIG, Session  # noqa: E402
from tool_gateway import computer_toolset  # noqa: E402
from tool_gateway.computer_use import ComputerUseError, snapshot_elements, wait_user  # noqa: E402
from tool_gateway.desktop import DesktopLeases  # noqa: E402
from tool_gateway.gateway import SessionKey  # noqa: E402

TARGET = {"bundle_id": "com.example.sheet", "pid": 7, "window_id": 42}
TREE = "0 window Budget\n\t1 menu bar\n\t2 button File\n\t3 button Export\n\t4 text field Name\n\t5 button Save"
BARE = "0 window\n\t1 menu bar\n\t2 button\n\t3 button\n\t4 text field\n\t5 button"  # TREE read without text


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
    with each read in turn, its last one once they are done; without them the shell gives none. text: whether s0 was read
    with text."""

    def __init__(self, clock, *reads, inputs=(), text=True):
        self.clock, self.reads, self.reads_at, self.inputs = clock, list(reads), [], list(inputs)
        self.snapshots = {"s0": {"target": observed("s0")["target"], "elements": snapshot_elements(observed("s0")["elements"]),
                                 "flags": {"include_text": text}, "user_inputs": self.count(0),
                                 "tree": TREE if text else BARE}}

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
    def wait(self, *reads, presses=(), current=lambda: True, active=lambda: None, inputs=(), text=True, **params):
        self.clock = Clock()
        self.window = Window(self.clock, *reads, inputs=inputs, text=text)
        return wait_user(self.window, {"snapshot_id": "s0", "element_id": "3", **params},
                         Presses(self.clock, *presses), is_current=current, clock=self.clock, active=active)

    def test_a_press_inside_the_target_is_target_with_the_window_read_after_it_settles(self):
        result = self.wait(presses=[(101.0, press("3"))])
        self.assertEqual((result["outcome"], result["element_id"], result["snapshot_id"]), ("target", "3", "s2"))
        self.assertEqual(self.window.reads_at, [0.7, 1.4])  # a poll, then 0.4 s after the press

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

    def test_the_first_whole_tree_after_a_snapshot_without_text_is_no_step(self):
        # The shell diffs a read with text only against one with text, so the first read is the whole tree with titles.
        result = self.wait((TREE, "full"), timeout_s=3, text=False)
        self.assertEqual(result["outcome"], "timeout")
        result = self.wait((TREE, "full"), ("~\t3 button Export, Expanded", "diff"), text=False)
        self.assertEqual((result["outcome"], self.window.reads_at), ("target", [0.7, 1.4]))
        result = self.wait((TREE.replace("Export", "Export, Expanded"), "full"))
        self.assertEqual((result["outcome"], self.window.reads_at), ("target", [0.7]))

    def test_a_press_on_her_box_on_another_window_is_not_this_step(self):
        result = self.wait(presses=[(100.5, press("3", window_id=9))], timeout_s=1)
        self.assertEqual(result["outcome"], "timeout")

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

    def test_a_wait_the_shell_stopped_releases_the_lease_when_the_run_ends(self):
        class ShellStopped(Logged):
            def call(self, method, params, *, timeout=None, seen=None):
                if method == "desktop_observe":
                    Logged.log.append(method)
                    raise ComputerUseError("stopped", "no")
                return super().call(method, params, timeout=timeout)

        with patch("tool_gateway.desktop.ComputerControlClient", side_effect=ShellStopped):
            result = self.leases.call(self.key, "desktop_wait_user",
                                      {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60}, guide=self.guide)
            self.assertEqual(result, {"outcome": "stopped"})
            self.assertTrue(self.leases.release("run-1", "run_end"))
            # the shell refuses the session until it is released, so the next turn would be refused
            support.until(self, lambda: "desktop_release" in Logged.log, timeout=3)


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
