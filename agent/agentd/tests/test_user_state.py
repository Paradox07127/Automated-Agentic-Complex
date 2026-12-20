from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.user_state import UserState, derive  # noqa: E402

T0 = 1792300000.0
CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "window_id": 2, "title": "server.py"}
NOTES = {"app": "Notes", "bundle_id": "com.example.notes", "window_id": 5, "title": "笔记"}
ERROR = "$ make\nerror: cannot find module 'foo' at /w/src/{}.py:{}\n"


def inputs(focus=CODE, counts=None, dwell=10.0, sessions=(), own=(), outcomes=(), page=None):
    presence = None if counts is None else {"id": "presence:x", "status": "active", "seconds": 60.0, "idle_s": 0.0,
                                            "inputs": [{"ts": T0, "input": counts}], "apps_60s": None}
    return {"now": T0, "focus": focus and {**focus, "id": "focus:x", "since": T0 - dwell}, "dwell_s": dwell,
            "presence": presence, "camera_active": False, "page": page, "recent_pages": [], "selection": None,
            "window_text": None, "observations": [], "sessions": list(sessions), "own_sessions": list(own),
            "events": list(outcomes)}


def scene(activity="unknown", subject=None, related=()):
    return {"activity": activity, "subject": subject, "related_session_ids": list(related), "interpreted": None}


def raw(ago, kind="value", app="Code", bundle="com.microsoft.VSCode", **extra):
    return {"id": None, "ts": T0 - ago, "kind": kind, "app": app, "bundle_id": bundle, "window": None,
            "url_host": None, "doc": None, "role": "AXTextArea", "subrole": None, "label": None, "value": None,
            "value_len": None, "shrink": 0, "edits": 1, **extra}


def term(ago, value):
    return raw(ago, app="Terminal", bundle="com.apple.Terminal", value=value)


def run(events=(), activity="unknown", subject=None, related=(), **kw):
    return derive(list(events), inputs(**kw), scene(activity, subject, related), T0)


REPEAT_TWICE = [term(400, ERROR.format("a", 12)), term(300, ERROR.format("b", 40))]


class StuckTest(unittest.TestCase):
    """One clue alone is not stuck (except one error line in three events); two clues are."""

    def stuck(self, events=(), **kw):
        result = run(events, activity="editing_code", **kw)
        return result["state"] == "stuck", result["evidence"]

    def test_repeat_error_three_times_is_stuck_alone(self):
        stuck, evidence = self.stuck([*REPEAT_TWICE, term(10, ERROR.format("c", 7))])
        self.assertTrue(stuck)
        self.assertIn("repeat_error", evidence)

    def test_browser_switches_and_similar_prompts_do_not_trigger_stuck(self):
        switches = [raw(250, "app"), raw(200, "app", "Chrome", "com.google.Chrome",
                                         window="undefined symbol bar_baz - Google 搜索"),
                    raw(150, "app"), raw(100, "app", "Chrome", "com.google.Chrome"), raw(50, "app")]
        prompts = [raw(300, "prompt", "claude", None, value="帮我看看为什么 foo 模块找不到"),
                   raw(100, "prompt", "claude", None, value="帮我看看为什么 foo 模块还是找不到")]
        self.assertFalse(self.stuck([*REPEAT_TWICE, *switches, *prompts])[0])


class InterpretedBlockerTest(unittest.TestCase):
    """The interpreter's blocked task for the focus window is the blocker the stuck line reads; rules come first."""

    def derive(self, events=(), task_state="blocked", activity="unknown"):
        task = {"task_key": "render-fix", "title": "修复渲染编译：缺少 RenderTarget 声明", "summary": "检查声明",
                "state": task_state, "observed_at": T0 - 20}
        return derive(list(events), inputs(focus=NOTES), {**scene(activity), "interpreted": task}, T0)

    def test_blocked_task_marks_the_blocker_and_keeps_the_state(self):
        result = self.derive()
        self.assertEqual(result["blocker"], "修复渲染编译：缺少 RenderTarget 声明")
        self.assertEqual(result["state"], "unknown")


class ThreadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_the_doc_of_another_app_does_not_count(self):
        repo = self.root / "repo"
        (repo / ".git").mkdir(parents=True)
        events = [raw(30, "window", "Notes", "com.example.notes", doc=str(repo / "x.md"))]
        self.assertIsNone(run(events)["thread"])


def derived(mode, state="unknown", **extra):
    return {"mode": mode, "state": state, "thread": None, "on_mind": None, "blocker": None, "evidence": [],
            **extra}


class UserStateTest(unittest.TestCase):
    def setUp(self):
        self.state = UserState()

    def update(self, at, mode, state="unknown", absence=None, **extra):
        return self.state.update(derived(mode, state, **extra), T0 + at, absence=absence)

    def test_away_and_meeting_take_effect_at_once_both_ways(self):
        self.update(0, "coding")
        self.assertEqual(self.update(1, "away")["mode"], "away")
        self.assertEqual(self.update(2, "coding")["mode"], "coding")
        self.assertEqual(self.update(3, "meeting")["mode"], "meeting")
        self.assertEqual(self.update(4, "reading")["mode"], "reading")

    def test_a_correction_takes_effect_at_once(self):
        self.update(0, "coding")
        self.assertEqual(self.state.update(derived("reading"), T0 + 5, at_once=True)["mode"], "reading")

    def test_clear_forgets_every_result(self):
        self.update(0, "coding", "stuck", blocker="error: x")
        self.assertIsNotNone(self.update(20, "away", absence={"id": "1-1", "since": T0 + 10})["before_away"])
        self.state.clear()
        result = self.update(21, "reading")
        self.assertEqual((result["mode"], result["before_away"]), ("reading", None))


if __name__ == "__main__":
    unittest.main()
