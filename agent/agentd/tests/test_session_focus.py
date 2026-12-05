from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation import session_focus  # noqa: E402
from observation.session_focus import SessionFocus  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.registry import PRIORITY, Registry  # noqa: E402


def hook(name, ts, session, **extra):
    return normalize_claude({"hook_event_name": name, "session_id": session, "cwd": "/a", **extra}, now=ts)


class SessionFocusTest(unittest.TestCase):
    """The session her body follows, as the chooser's intents carry it: the registry's hooks on a fake clock."""

    def setUp(self):
        self.registry = Registry(epoch=1)
        self.fed = []  # (display_session, state) of each intent the chooser gets
        self.registry.on_intent = lambda intent, withheld: self.fed.append((intent["display_session"], intent["state"]))

    def at(self, ts, *events):
        for event in events:
            self.registry.ingest(event)
        self.registry.tick(ts)

    def sessions(self):
        return [session for session, _ in self.fed if session is not None]

    def test_two_sessions_alternating_tool_and_thinking_do_not_flip_the_focus(self):
        self.at(0.0, hook("UserPromptSubmit", 0.0, "A"))
        self.at(2.0)
        self.at(2.5, hook("UserPromptSubmit", 2.5, "B"))
        for i in range(20):
            t = 3.0 + i
            self.at(t, hook("PreToolUse" if i % 2 == 0 else "PostToolUse", t, "A", tool_name="Bash"))
            self.at(t + 0.5, hook("PostToolUse" if i % 2 == 0 else "PreToolUse", t + 0.5, "B", tool_name="Bash"))
        self.assertEqual(set(self.sessions()), {"claude:A"})
        self.assertEqual({state for _, state in self.fed[1:]}, {"thinking"})  # her pose of its family holds
        self.assertEqual(self.registry.body_focus(23.0)["busy_since"], 0.0)

    def test_a_new_session_that_needs_the_user_takes_the_focus_at_once(self):
        self.at(0.0, hook("UserPromptSubmit", 0.0, "A"))
        self.at(2.0)
        self.at(3.0, hook("PermissionRequest", 3.0, "B", tool_name="Bash"))
        self.assertEqual(self.sessions()[-1], "claude:B")
        body = self.registry.body_focus(3.0)
        self.assertEqual((body["session"], body["current"], body["needs_user"]), ("claude:B", "awaiting_approval", True))

    def test_a_new_busy_session_takes_the_focus_after_thirty_seconds_not_before(self):
        self.at(0.0, hook("UserPromptSubmit", 0.0, "A"))
        self.at(2.0, hook("Stop", 2.0, "A"))
        self.at(10.0, hook("UserPromptSubmit", 10.0, "B"))
        for t in range(11, 40):
            self.at(float(t))
        self.assertNotIn("claude:B", self.sessions())
        self.at(40.0)
        self.assertEqual(self.sessions()[-1], "claude:B")

    def test_a_focus_that_goes_idle_passes_to_the_longest_busy_session(self):
        self.at(0.0, hook("UserPromptSubmit", 0.0, "A"))
        self.at(1.0, hook("UserPromptSubmit", 1.0, "B"))
        self.at(5.0, hook("UserPromptSubmit", 5.0, "C"))
        self.at(40.0, hook("Stop", 40.0, "A"))
        self.assertEqual(self.sessions()[-1], "claude:B")


class HeldStateTest(unittest.TestCase):
    """The state her body shows of the session she follows: hook chatter does not restart it."""

    def setUp(self):
        self.focus = SessionFocus()

    def show(self, now, role=None, **states):
        rows = {name: (state, PRIORITY[state], now) for name, state in states.items()}
        return self.focus.update(rows, role, now)["state"]

    def test_rapid_flapping_shows_only_the_final_state(self):
        for now, state in ((0.1, "thinking"), (0.4, "error"), (0.7, "running_tool"), (1.0, "awaiting_approval")):
            self.assertEqual(self.show(now, A=state), "idle")
        self.assertEqual(self.show(1.0 + session_focus.SETTLE, A="awaiting_approval"), "awaiting_approval")

    def test_tool_chatter_keeps_the_state_its_family_began_with(self):
        self.show(0.1, A="thinking")
        self.assertEqual(self.show(1.6, A="thinking"), "thinking")
        for i, state in enumerate(("running_tool", "compacting", "subagent", "thinking")):
            self.assertEqual(self.show(1.8 + .2 * i, A=state), "thinking")
        self.assertEqual(self.focus.view["current"], "thinking")
        self.show(3.0, A="error")
        self.assertEqual(self.show(6.1, A="error"), "error")
        self.assertEqual(self.show(6.2, A="done"), "error")  # error and done are one attend family

    def test_a_shown_family_holds_its_minimum_but_idle_ends_it_at_once(self):
        self.show(0.1, A="thinking")
        self.assertEqual(self.show(1.6, A="thinking"), "thinking")
        self.show(1.7, A="error")
        self.assertEqual(self.show(3.2, A="error"), "thinking", "settled, but the shown family holds its minimum")
        self.assertEqual(self.show(4.7, A="error"), "error")
        self.assertEqual(self.show(4.8, A="idle"), "idle")

    def test_another_session_drops_the_shown_state_and_waits_its_own_settle(self):
        self.show(0.1, A="thinking")
        self.show(1.6, A="thinking")
        self.assertEqual(self.show(1.7, B="thinking"), "idle")
        self.assertEqual(self.show(3.1, B="thinking"), "idle")
        self.assertEqual(self.show(3.2, B="thinking"), "thinking")
        self.assertEqual(self.focus.view["session"], "B")

    def test_her_own_run_shows_at_once(self):
        role = {"display_session": "role:r1", "state": "running_tool"}
        self.assertEqual(self.show(0.0, role=role, A="thinking"), "running_tool")
        self.assertEqual((self.focus.view["session"], self.focus.view["tool_since"]), ("role:r1", 0.0))


if __name__ == "__main__":
    unittest.main()
