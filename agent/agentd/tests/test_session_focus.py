from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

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


class HeldStateTest(unittest.TestCase):
    """The state her body shows of the session she follows: hook chatter does not restart it."""

    def setUp(self):
        self.focus = SessionFocus()

    def show(self, now, role=None, **states):
        rows = {name: (state, PRIORITY[state], now) for name, state in states.items()}
        return self.focus.update(rows, role, now)["state"]

    def test_a_state_that_needs_the_user_shows_at_once_over_a_shown_done(self):
        self.show(0.0, A="done")
        self.assertEqual(self.show(1.6, A="done"), "done")
        self.assertEqual(self.show(2.0, A="awaiting_approval"), "awaiting_approval")
        self.assertEqual(self.show(2.1, A="awaiting_input"), "awaiting_input")
        self.assertEqual(self.show(2.2, A="done"), "awaiting_input", "done waits its settle and the shown minimum")
        self.assertEqual(self.show(5.2, A="done"), "done")


if __name__ == "__main__":
    unittest.main()
