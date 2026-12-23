"""desktop_task's guide mode, which leads the user through a task and never acts; no model, shell or desktop input."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401

from test_desktop_task import CONFIG, Session  # noqa: E402
from tool_gateway import computer_toolset  # noqa: E402
from tool_gateway.computer_use import snapshot_elements  # noqa: E402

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
        self.snapshots = {"s0": {"target": observed("s0")["target"], "elements": snapshot_elements(observed("s0")["elements"])}}
        self.reads = 0

    def snapshot(self, snapshot_id):
        return self.snapshots.get(snapshot_id)

    def call(self, method, params, *, timeout=None, seen=None, internal=False):
        Logged.log.append(method)
        self.reads += 1
        return observed(f"r{self.reads}", "", "diff")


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
        return computer_toolset.run_desktop_task(bridge, {"target": {"pid": 7, "window_id": 42}, "goal": "教我把这个表导出成 PDF",
                                                          "mode": "guide"},
            config=CONFIG, session_factory=lambda definitions, config: self.session,
            is_current=lambda: True, clear=lambda: self.cleared.append(True))

    def test_observe_show_wait_next_step_done_without_ever_acting(self):
        result = self.run_guide(("desktop_observe", {}), ("desktop_show", {"element_id": "2", "text": "先点「文件」"}),
                                ("desktop_wait_user", {"element_id": "2"}),
                                ("desktop_show", {"element_id": "3", "text": "再点「导出」"}),
                                ("click", {"element_id": "3"}), ("press", {"element_id": "3"}),
                                ("desktop_wait_user", {"element_id": "3", "timeout_s": 60}),
                                ("done", {"result": "导出对话框已经打开。"}),
                                bridge=GuideBridge(("target", "2"), ("target", "3")))
        self.assertEqual((result["code"], result["result"]), ("completed", "导出对话框已经打开。"))
        self.assertNotIn("desktop_act", [c[0] for c in self.bridge.calls])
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
