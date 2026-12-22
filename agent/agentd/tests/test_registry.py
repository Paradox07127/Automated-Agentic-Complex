from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.events import normalize_claude, normalize_codex  # noqa: E402
from sessions.registry import Registry, own_app_wait  # noqa: E402
from observation.spatial import Consumed  # noqa: E402

A = ("claude", "A")
B = ("codex", "B")


def claude(name, ts, session="A", **extra):
    return normalize_claude({"hook_event_name": name, "session_id": session, "cwd": "/a", **extra}, now=ts)


def codex(name, ts, session="B", **extra):
    return normalize_codex({"hook_event_name": name, "session_id": session, "cwd": "/b", **extra}, now=ts)


class MultiSessionTest(unittest.TestCase):
    def test_interleaved_sessions_keep_separate_identity(self):
        reg = Registry(epoch=1)
        reg.ingest(claude("SessionStart", 0.0))
        reg.ingest(claude("UserPromptSubmit", 0.1))
        self.assertEqual(reg.focus(0.1)["display_session"], "claude:A")

        # A second session starting must not cancel the first.
        reg.ingest(codex("SessionStart", 1.0))
        reg.ingest(codex("UserPromptSubmit", 1.1))
        self.assertEqual(reg.sessions[A].state, "thinking")
        self.assertEqual(reg.sessions[B].state, "thinking")
        self.assertEqual(reg.focus(1.1)["display_session"], "claude:A")

        reg.ingest(codex("PreToolUse", 2.0, tool_name="Bash"))
        focus = reg.focus(2.0)
        self.assertEqual((focus["display_session"], focus["state"], focus["tool_category"]),
                         ("codex:B", "running_tool", "command"))
        self.assertEqual(reg.sessions[A].state, "thinking")

        approval = claude("PermissionRequest", 3.0, tool_name="Write")
        approval.request_id = "r1"
        reg.ingest(approval)
        self.assertEqual(reg.focus(3.0)["state"], "awaiting_approval")
        self.assertEqual(reg.focus(3.0)["display_session"], "claude:A")
        reg.approval_resolved(A, "r1", "allow", now=3.5)
        self.assertEqual(reg.sessions[A].state, "running_tool")

        reg.ingest(claude("Stop", 4.0))
        self.assertEqual(reg.sessions[A].state, "done")
        self.assertEqual(reg.sessions[B].state, "running_tool")
        self.assertEqual([o["kind"] for o in reg.sessions[A].outcomes], ["done"])
        self.assertEqual(reg.outcomes[-1]["display_session"], "claude:A")
        self.assertEqual(reg.focus(4.0)["display_session"], "codex:B")

        trail = [(i["display_session"], i["state"]) for i in reg.intents]
        self.assertEqual(trail, [("claude:A", "idle"), ("claude:A", "thinking"),
                                 ("codex:B", "running_tool"), ("claude:A", "awaiting_approval"),
                                 ("claude:A", "running_tool"), ("codex:B", "running_tool")])
        self.assertEqual(reg.intents[-1]["intent"], "explain")
        self.assertEqual(reg.intents[-1]["epoch"], 1)

        # B fails on its own; A's earlier completion stays recorded.
        reg.ingest(claude("StopFailure", 5.0, session="C", error="api"))
        reg.ingest(codex("Stop", 5.1))
        kinds = [(o["display_session"], o["kind"]) for o in reg.outcomes]
        self.assertEqual(kinds, [("claude:A", "done"), ("claude:C", "error"), ("codex:B", "done")])
        self.assertEqual(reg.focus(5.1)["state"], "error")

    def test_external_sessions_can_only_be_observed_and_navigated(self):
        # Hooks give no way to resume, fork or drive an external session.
        registry = Registry()
        registry.ingest(claude("SessionStart", 1.0, session="A"))
        registry.ingest(claude("SessionStart", 1.0, session="T", agentd_origin={"kind": "terminal",
                                                                                   "tty": "/dev/ttys003"}))
        registry.ingest(claude("SessionStart", 1.0, session="U", agentd_origin={"kind": "unknown"}))
        caps = {s["session_id"]: s["capabilities"] for s in registry.snapshot(now=2.0)["sessions"]}
        self.assertEqual(caps, {"A": ["observe"], "T": ["observe", "navigate"], "U": ["observe"]})

    def test_subagent_marker_does_not_take_main_state(self):
        reg = Registry()
        reg.ingest(claude("UserPromptSubmit", 0.0))
        reg.ingest(claude("PreToolUse", 0.2, agent_id="x", tool_name="Grep"))
        session = reg.sessions[A]
        self.assertEqual(session.state, "thinking")
        self.assertEqual(session.subagents["x"]["state"], "running_tool")
        reg.ingest(claude("Stop", 1.0))
        self.assertEqual(reg.focus(1.0)["state"], "subagent")
        reg.ingest(claude("SubagentStop", 2.0, agent_id="x"))
        self.assertEqual(session.subagents, {})
        self.assertEqual(session.outcomes[-1]["kind"], "subagent_done")


class TtlTest(unittest.TestCase):
    def test_states_expire_and_idle_sessions_are_removed(self):
        reg = Registry(ttl={"running_tool": 10.0}, session_ttl=60.0)
        reg.ingest(claude("Stop", 0.0))
        reg.tick(3.9)
        self.assertEqual(reg.sessions[A].state, "done")
        reg.tick(4.0)
        self.assertEqual(reg.sessions[A].state, "idle")

        reg.ingest(codex("PreToolUse", 0.0, tool_name="Bash"))
        reg.tick(9.9)
        self.assertEqual(reg.sessions[B].state, "running_tool")
        reg.tick(10.0)
        self.assertEqual(reg.sessions[B].state, "stale")

        reg.tick(60.0)
        self.assertEqual(reg.sessions, {})
        self.assertEqual([o["kind"] for o in reg.outcomes], ["done", "expired", "expired"])
        self.assertIsNone(reg.focus(60.0)["display_session"])

    def test_a_notification_keeps_an_approval_wait_without_changing_it(self):
        # Claude Code repeats its Notification hook while its own permission dialog stays open.
        reg = Registry()
        reg.ingest(claude("PermissionRequest", 0.0, tool_name="Bash", tool_input={"command": "make"}))
        reg.ingest(claude("Notification", 100.0, notification_type="permission_prompt"))
        reg.tick(200.0)
        [session] = reg.snapshot(200.0)["sessions"]
        self.assertEqual((session["state"], session["since"], session["tool_name"], session["expires_at"]),
                         ("awaiting_approval", 0.0, "Bash", 220.0))
        reg.tick(220.0)
        self.assertEqual(reg.sessions[A].state, "stale")

    def test_a_compaction_from_the_session_log_keeps_the_work_state(self):
        # The logs report only the end of a compaction, often in the middle of a turn.
        reg = Registry()
        reg.ingest(claude("PreToolUse", 0.0, tool_name="Bash", tool_input={"command": "make"}))
        reg.ingest(claude("PostCompact", 100.0))
        [session] = reg.snapshot(100.0)["sessions"]
        self.assertEqual((session["state"], session["since"], session["tool_name"], session["expires_at"]),
                         ("running_tool", 0.0, "Bash", 280.0))
        reg.ingest(codex("PostCompact", 100.0))
        self.assertEqual(reg.sessions[B].state, "idle")


class LateAndReplayTest(unittest.TestCase):
    def test_tool_end_after_stop_of_same_turn_keeps_done(self):
        reg = Registry()
        reg.ingest(claude("UserPromptSubmit", 0.0, prompt_id="T"))
        reg.ingest(claude("PreToolUse", 0.5, tool_name="Bash", prompt_id="T"))
        reg.ingest(claude("Stop", 1.0, prompt_id="T"))
        reg.ingest(claude("PostToolUse", 2.0, tool_name="Bash", prompt_id="T"))
        session = reg.sessions[A]
        self.assertEqual(session.state, "done")
        self.assertEqual(session.last_event, 2.0)
        reg.tick(5.0)
        self.assertEqual(session.state, "idle")

    def test_replayed_stop_is_dropped(self):
        reg = Registry()
        stop = codex("Stop", 1.0, turn_id="T")
        self.assertFalse(reg.is_replay(stop))
        reg.ingest(stop)
        self.assertTrue(reg.is_replay(codex("Stop", 2.0, turn_id="T")))
        self.assertEqual(reg.outcomes[-1], {"display_session": "codex:B", "source": "codex",
                                            "session_id": "B", "kind": "replay_dropped", "ts": 2.0})
        self.assertFalse(reg.is_replay(codex("PostToolUse", 3.0, tool_name="Bash", turn_id="T")))
        self.assertFalse(reg.is_replay(codex("PostToolUse", 3.0, tool_name="Bash", turn_id="T")))

    def test_identical_permission_requests_are_replays_only_after_turn_ends(self):
        reg = Registry()
        ask = dict(tool_name="Bash", tool_input={"command": "ls"}, turn_id="T")
        self.assertFalse(reg.is_replay(codex("PermissionRequest", 1.0, **ask)))
        self.assertFalse(reg.is_replay(codex("PermissionRequest", 1.1, **ask)))
        reg.ingest(codex("Stop", 2.0, turn_id="T"))
        self.assertTrue(reg.is_replay(codex("PermissionRequest", 3.0, **ask)))
        self.assertEqual(reg.outcomes[-1]["kind"], "replay_dropped")


class ConsumedTest(unittest.TestCase):
    """A terminal that arrives while the stage is offstage or quiet is consumed: it never carries its body cue."""

    def setUp(self):
        self.now, self.stage = 100.0, "quiet"
        self.reg = Registry(epoch=1, clock=lambda: self.now)
        self.consumed = Consumed(lambda: self.stage)
        self.reg.consumed = self.consumed
        self.reg.set_quiet(True)

    def leave_quiet(self):
        self.stage = "normal"
        self.reg.set_quiet(False)

    def test_a_done_on_the_quiet_stage_is_consumed_and_not_shown_when_quiet_ends(self):
        self.reg.ingest(claude("UserPromptSubmit", 100.0))
        self.reg.ingest(claude("Stop", 101.0))
        done = self.reg.intents[-1]
        self.assertEqual(done["state"], "done")
        self.assertEqual(self.consumed.ids(), [done["occurrence_id"]])
        self.now = 102.0
        self.leave_quiet()  # within the 4 s it is valid
        again = self.reg.intents[-1]
        self.assertEqual((again["state"], again["quiet"], again["occurrence_id"]),
                         ("done", False, done["occurrence_id"]))
        self.reg.tick(105.0)  # done held 4 s
        self.assertEqual(self.reg.intents[-1]["state"], "idle")
        self.assertEqual(self.consumed.ids(), [done["occurrence_id"]])


class OwnAppWaitTest(unittest.TestCase):
    def test_an_observed_permission_request_waits_in_its_own_app(self):
        reg = Registry(epoch=1)
        reg.ingest(claude("PermissionRequest", 1.0, tool_name="Bash"))
        reg.ingest(codex("PermissionRequest", 1.0, tool_name="Bash"))
        held = claude("PermissionRequest", 1.0, session="C", tool_name="Bash")
        held.request_id = "r1"  # a card Endfield holds the hook for
        reg.ingest(held)
        words = {row["display_session"]: own_app_wait(row) for row in reg.snapshot(1.0)["sessions"]}
        self.assertEqual(words, {"claude:A": "waiting for confirmation in Claude Code",
                                 "codex:B": "waiting for confirmation in Codex", "claude:C": None})


if __name__ == "__main__":
    unittest.main()
