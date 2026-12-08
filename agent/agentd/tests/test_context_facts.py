"""What the Director reads from the server: situation() and spatial_situation() give the same session state, the
latter its need of the user, and the facing decision is not asked on a stage that keeps task behaviors off her body."""
import types
import unittest

import support  # noqa: F401

from daemon.context import ContextMixin  # noqa: E402

FOCUS = {"session": "codex:A", "state": "thinking", "family": "accompany", "current": "idle", "busy_since": 100.0,
         "tool_since": None, "needs_user": False}


class Server(ContextMixin):
    """A server with no attention, a character agent and a facing decision; user_now and the focus as given."""

    def __init__(self, focus, stage="normal"):
        self.attention = self.thoughts = self.speech = self.character_agent = self.privacy_config = None
        self.quiet_until, self.closing, self.resetting = None, False, False
        self.character, self.turn_generation = "aster", 1
        self._turn_trace, self._live_lines = None, []
        self.focus_view = dict(focus)
        self.registry = types.SimpleNamespace(body_focus=lambda: dict(self.focus_view))
        self.user_now = types.SimpleNamespace(snapshot=lambda: {
            "presence": "present", "absence": None, "typing": False, "doing": None, "stage": stage,
            "flags": {"music": False}})
        self.gate = types.SimpleNamespace(fullscreen=False, user_speaking=False)
        self.broker = types.SimpleNamespace(pending=lambda: [])
        self.focus = types.SimpleNamespace(running=lambda: False)
        self.consent = types.SimpleNamespace(snapshot=lambda: (None, 1))
        self.spatial = types.SimpleNamespace(running=lambda: [], facing_available=lambda: True,
                                             facing_status=lambda: {})
        self.allowed = []
        self.facing_decisions = types.SimpleNamespace(
            apply=lambda context, allowed, valid: self.allowed.append(allowed))

    def clock(self):
        return 1000.0

    def busy(self):
        return False

    def character_state(self):
        return {}


class FactsTest(unittest.TestCase):
    def test_both_snapshots_show_the_settled_session_state_and_its_need_of_the_user(self):
        for focus in (FOCUS, {**FOCUS, "state": "done", "family": "attend", "current": "awaiting_input",
                              "needs_user": True}):
            with self.subTest(current=focus["current"]):
                server = Server(focus)
                facts, s = server.situation(), server.spatial_situation()
                self.assertEqual(facts["focus_state"], s["state"])
                self.assertEqual((s["state"], s["needs_user"]), (focus["state"], focus["needs_user"]))

    def test_the_facing_decision_is_allowed_only_on_a_stage_that_lets_task_behaviors_take_her_body(self):
        for stage, allowed in (("normal", True), ("engaged", True), ("quiet", False), ("offstage", False)):
            with self.subTest(stage=stage):
                server = Server(FOCUS, stage=stage)
                server.spatial_situation()
                self.assertEqual(server.allowed, [allowed])


if __name__ == "__main__":
    unittest.main()
