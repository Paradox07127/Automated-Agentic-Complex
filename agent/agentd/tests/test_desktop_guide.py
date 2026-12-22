"""Leading the user through a task (design 2026-12-15-guide, 带): desktop_show, desktop_wait_user, which desktop tools a
turn is offered, and desktop_task's guide mode. Fake clients and clocks; no model, shell or desktop input."""
from pathlib import Path
import queue
import random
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

    def call(self, method, params, *, timeout=None, internal=False):
        assert (method, params, internal) == ("desktop_observe", {"target": {"pid": 7, "window_id": 42}, "include_text": True,
                                                                  "watch_input": True}, True)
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
        # Its structure still counts: the control, or another, gone before the first read.
        gone = "0 window Budget\n\t1 menu bar\n\t2 button File\n\t3 text field Name\n\t4 button Save"
        result = self.wait((gone, "full"), timeout_s=3, text=False)
        self.assertEqual((result["outcome"], result["element_id"], self.window.reads_at), ("target", None, [0.7]))
        other = "0 window Budget\n\t1 button File\n\t2 button Export\n\t3 text field Name\n\t4 button Save"
        result = self.wait((other, "full"), timeout_s=3, text=False)
        self.assertEqual((result["outcome"], result["element_id"]), ("elsewhere", "2"))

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

    def call(self, method, params, *, timeout=None, seen=None, internal=False):
        self.reads += 1
        return observed(f"r{self.reads}", "", "diff")


class Logged(Leased):
    """Leased, each method sent to the shell in the shared log."""

    log = []

    def call(self, method, params, *, timeout=None, seen=None, internal=False):
        Logged.log.append(method)
        return super().call(method, params, timeout=timeout)


class Inline:
    """threading.Thread that runs its target at start(): each revoke reaches the shell before the call that made it
    returns."""

    def __init__(self, target, args=(), daemon=None):
        self.target, self.args = target, args

    def start(self):
        self.target(*self.args)


class Desk(Leased):
    """Every session's socket into one shell: what each was sent; the sessions a Stop in the shell refuses until agentd
    releases them; during: what comes while the next request is out (the shell answered it when late)."""

    sent, refusing, during = [], set(), None

    def call(self, method, params, *, timeout=None, seen=None, internal=False):
        Desk.sent.append((self.session_id, method))
        if method == "desktop_release":
            Desk.refusing.discard(self.session_id)
        if method in ("desktop_release", "desktop_cancel"):
            return {}
        if self.session_id in Desk.refusing:
            raise ComputerUseError("stopped", "no")
        during, Desk.during = Desk.during, None
        mark = len(Desk.sent)
        if during and not during[1]:
            during[0](self.session_id)
        if ("desktop_cancel" in (m for s, m in Desk.sent[mark:] if s == self.session_id)
                or self.session_id in Desk.refusing):
            raise ComputerUseError("stopped", "no")  # a cancel aborts the session's request in flight
        if method == "desktop_act":
            result = {"user_acted": True} if during and during[1] == "own" else {"effect": "changed"}
        else:
            self.reads += 1
            # the user's step, unless a stop is about to come: an empty diff, the wait goes on
            result = observed(f"r{self.reads}", "" if during else "~\t3 button Export, Expanded", "diff")
        if during and during[1] == "late":
            during[0](self.session_id)
        return result


class StopPropertyTest(unittest.TestCase):
    """Any sequence of a character run's desktop calls, with the user's stop, line, own input or a Stop in the shell
    coming before, between or while a call is out, and runs ending: a stopped run is refused every call after and sends
    nothing more, its act is never sent twice, and its run_end releases its lease so the next run is not refused."""

    SEEDS, STEPS = range(200), 40
    CALLS = ("desktop_observe", "desktop_act", "desktop_wait_user", "desktop_show")
    ARGS = {"desktop_observe": {"target": {"pid": 7, "window_id": 42}},
            "desktop_act": {"snapshot_id": "s0", "action": "press", "element_id": "3"},
            "desktop_wait_user": {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60},
            "desktop_show": {"snapshot_id": "s0", "element_id": "3", "text": "点这里"}}

    def setUp(self):
        for patcher in (patch("tool_gateway.desktop.ComputerControlClient", side_effect=Desk),
                        patch("tool_gateway.desktop.threading", SimpleNamespace(Thread=Inline, Lock=threading.Lock,
                                                                                Event=threading.Event)),
                        patch("tool_gateway.computer_use.POLL", 0)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def play(self, seed):
        rng, steps = random.Random(seed), []
        Desk.sent, Desk.refusing, Desk.during = [], set(), None
        timers, now, framed = [], [0.0], []

        def timer(seconds, fn):
            made = SimpleNamespace(fn=fn, daemon=False, live=True, start=lambda: None)
            made.cancel = lambda: setattr(made, "live", False)
            timers.append(made)
            return made

        def wait(event, seconds):
            now[0] += seconds
            return False
        guide = Guide(lambda event, data: None, timer=timer, clock=lambda: now[0], wait=wait)
        after_act = guide.after_act
        guide.after_act = lambda ran=True: framed.append(ran) or after_act(ran)
        leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None, timer=timer)
        held, idle = {}, set()  # lease -> whether a client of it is open; leases left to their idle timer
        runs = iter(range(1, 10 ** 6))
        run = {}

        def begin():
            n = next(runs)
            key = SessionKey("character", f"run-{n}", rng.choice(("conv-1", None)))
            run.clear()
            run.update(key=key, halted=False, knew=False, cut=False, task=False, current=True)
            if key.conversation_id is None:
                for lease in [lease for lease in idle if held.get(lease)]:
                    held[lease] = False
                idle.clear()
            else:
                idle.discard(key.conversation_id)
            leases.enter(key)

        def lease():
            return run["key"].conversation_id or run["key"].run_id

        def session():
            return run["key"].native_session

        def stop(_=None):
            leases.stop("stop_keep")
            run["halted"] = True

        def spoke(direct):
            def hook(_=None):
                leases.end_tasks("user_spoke")
                leases.end_direct("user_spoke")
                run["halted"] = run["halted"] or direct
            return hook

        def shell_stop(at):
            Desk.refusing.add(at)
            raise ComputerUseError("stopped", "no")

        def supersede(_=None):
            run["current"] = False

        def check(condition, message):
            self.assertTrue(condition, f"seed {seed}: {message}\n" + "\n".join(map(str, steps)))

        def revokes(since, method):
            return [m for s, m in Desk.sent[since:] if s == session() and m == method]

        def taken(mark, was):
            """The run's lease was taken off it for a cancel, held (was) or not, since Desk.sent[mark]: the shell shows the
            task cancelled, unless its own Stop refuses the session, which only a release lifts."""
            # a stop of the run's own (cut) is answered as the shell's would be, so either may revoke it
            methods = ["desktop_release"] if run["knew"] else ["desktop_cancel"] + ["desktop_release"] * run["cut"]
            if was:
                check(any(revokes(mark, m) for m in methods), f"a lease taken off its run was not sent {methods}")
            if run["knew"]:
                check(session() not in Desk.refusing, "the shell refuses a session taken off a run it stopped")
            held[lease()], run["knew"], run["cut"] = False, False, False

        def end(reason, gap=False):
            mark, was = len(Desk.sent), held.get(lease())
            if reason == "turn_cancelled":
                leases.release(run["key"].run_id, reason)
                lifted = run["knew"]
                run["halted"] = run["halted"] or lifted  # lifting the shell's Stop leaves the run stopped
                taken(mark, was)
                if lifted and rng.random() < 0.5:  # the cancelled run's calls still out may come before its run_end
                    return
                mark = len(Desk.sent)
            stopped = run["halted"] or run["knew"]
            leases.release(run["key"].run_id, "run_end")
            if held.get(lease()) and (stopped or run["task"] or run["key"].conversation_id is None):
                check(revokes(mark, "desktop_release"), "the lease outlived the end of a stopped run")
                held[lease()] = False
            elif held.get(lease()):
                idle.add(lease())
            if run["knew"]:
                check(session() not in Desk.refusing, "the shell refuses the next run of a session stopped in it")
            if gap:  # a stop while no run is open halts none of the next
                leases.stop("stop_keep")
            begin()

        begin()
        for _ in range(self.STEPS):
            op = rng.choice(("call",) * 6 + ("stop", "spoke", "shell_stop", "run_end", "turn_cancelled", "idle", "gap",
                                             "release_all"))
            steps.append((op,))
            if op == "release_all":
                reason = rng.choice(("turn_cancelled", "context_changed"))
                steps[-1] += (reason,)
                mark, was = len(Desk.sent), held.get(lease())
                leases.release_all(reason)
                run["task"] = False  # its desktop_task calls so far no longer hold the lease to its end
                if reason != "turn_cancelled" or lease() not in idle:
                    run["halted"] = run["halted"] or run["knew"]  # lifting the shell's Stop leaves the run stopped
                    taken(mark, was)
                    idle.discard(lease())
            elif op == "stop":
                mark = len(Desk.sent)
                stop()
                check(not held.get(lease()) or revokes(mark, "desktop_cancel"), "a stop did not cancel the act at hand")
            elif op == "spoke":
                spoke(False)()
            elif op == "shell_stop":
                if held.get(lease()):  # the shell's Stop refuses only the sessions that used it
                    Desk.refusing.add(session())
            elif op in ("run_end", "turn_cancelled"):
                end(op)
            elif op == "idle":
                for made in [made for made in timers if made.live]:
                    made.live = False
                    made.fn()
                for at in [at for at in idle if held.get(at)]:
                    held[at] = False
                idle.clear()
            elif op == "gap":
                end("run_end", gap=True)
            else:
                name = rng.choice(self.CALLS)
                task = rng.random() < 0.3
                direct = not task and name in ("desktop_act", "desktop_wait_user")
                kinds = [None, "supersede"] if name == "desktop_show" else [None, "stop", "late", "spoke", "shell"]
                if name == "desktop_act":
                    kinds += ["own", "point_stop", "point_spoke", "point_supersede"]
                kind = rng.choice(kinds)
                steps[-1] = ("call", name, "task" if task else "own", kind)
                hooks = {"stop": (stop, None), "late": (stop, "late"), "spoke": (spoke(direct or task), None),
                         "shell": (shell_stop, None), "own": (lambda at: None, "own")}
                Desk.during = hooks.get(kind)
                pointing = {"point_stop": stop, "point_spoke": spoke(direct or task), "point_supersede": supersede}.get(kind)
                before_act, show, shown = guide.before_act, guide.show, []
                guide.before_act = lambda *a, **k: (pointing and pointing()) or before_act(*a, **k)
                guide.show = lambda *a, **k: shown.append(a) or show(*a, **k)
                halted, refused = run["halted"], session() in Desk.refusing
                mark, frames = len(Desk.sent), len(framed)
                options = {"guide": guide, "is_current": lambda: run["current"]}
                if kind == "supersede":
                    supersede()
                try:
                    if task:
                        run["task"] = True
                        with leases.task(run["key"].run_id):
                            result = leases.computer_call(run["key"], name, self.ARGS[name], timeout=30, **options)
                    else:
                        result = leases.call(run["key"], name, self.ARGS[name], **options)
                finally:
                    guide.before_act, guide.show, Desk.during = before_act, show, None
                code = result.get("error", {}).get("code") or result.get("outcome")
                acts = [m for s, m in Desk.sent[mark:] if m == "desktop_act"]
                check(len(acts) <= 1, f"an act went to the shell {len(acts)} times")
                if halted:
                    check(code == "stopped", f"a call after the stop gave {result}")
                    check(Desk.sent[mark:] == [], f"a stopped run sent {Desk.sent[mark:]}")
                    continue
                held[lease()] = True
                if kind in ("point_supersede", "supersede"):
                    check((code, acts) == ("run_cancelled", []), f"a call of an ended turn gave {result}, sent {acts}")
                    check(shown == [], f"a box of an ended turn was shown: {shown}")
                    if name == "desktop_act" and kind == "point_supersede":
                        check(framed[frames:] == [False], f"the place of an act of an ended turn was left up: {framed[frames:]}")
                    end("run_end")
                    continue
                # showing a box, or an act stopped while she went to its place, asks the shell nothing
                if (refused and name != "desktop_show" and pointing is None) or kind == "shell":
                    check(code == "stopped", f"the shell's refusal came back as {result}")
                    run["knew"] = run["knew"] or not run["halted"]
                elif run["halted"] and kind != "late":
                    check(code == "stopped", f"a call stopped while out gave {result}")
                    run["cut"] = run["cut"] or (name != "desktop_wait_user" and pointing is None)
                    if kind in ("point_stop", "point_spoke"):
                        check(acts == [], "an act stopped while she went to its place was sent")
                    elif name == "desktop_act":
                        check(result == {"error": {"code": "stopped", "retryable": False,
                                                   "effect_may_have_completed": True}}, f"a cut act said {result}")
                elif name == "desktop_wait_user" and kind == "late":
                    check(code == "stopped", f"a wait whose run was stopped gave {result}")
                else:
                    check(code not in ("stopped", "run_cancelled"), f"a call nothing stopped gave {result}")
                if name == "desktop_act":
                    ran = acts != [] and code is None and kind != "own"
                    check(framed[frames:] == [ran], f"the act's place ended {framed[frames:]}, ran {ran}")
            steps[-1] += (Desk.sent[-3:],)

    def test_a_stopped_run_is_refused_sends_nothing_more_and_frees_its_lease_at_its_end(self):
        for seed in self.SEEDS:
            self.play(seed)


class Acting(Leased):
    """The lease's client for desktop_act: each call goes in the shared log; refuse: the code the shell answers with."""

    log, refuse, answer = [], None, {"effect": "changed"}

    def call(self, method, params, *, timeout=None):
        Acting.log.append(("shell", method, params))
        if Acting.refuse:
            raise ComputerUseError(Acting.refuse, "no")
        return dict(Acting.answer)


class ActLeaseTest(unittest.TestCase):
    """desktop_act through a guide: framed and waited for first, its place taken down after the shell answered."""

    def setUp(self):
        Acting.log, Acting.refuse = [], None
        self.leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=Acting)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.key = SessionKey("character", "run-1", None)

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
