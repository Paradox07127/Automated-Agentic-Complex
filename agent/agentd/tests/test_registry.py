from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.events import normalize_claude, normalize_codex  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from sessions.titles import clean  # noqa: E402

A = ("claude", "A")
B = ("codex", "B")


def claude(name, ts, session="A", **extra):
    return normalize_claude({"hook_event_name": name, "session_id": session, "cwd": "/a", **extra}, now=ts)


def codex(name, ts, session="B", **extra):
    return normalize_codex({"hook_event_name": name, "session_id": session, "cwd": "/b", **extra}, now=ts)


class MultiSessionTest(unittest.TestCase):
    def test_interleaved_sessions_keep_separate_identity(self):
        reg = Registry()
        reg.ingest(claude("SessionStart", 0.0))
        reg.ingest(claude("UserPromptSubmit", 0.1))
        self.assertEqual(reg.snapshot(0.1)["focus"]["display_session"], "claude:A")

        # A second session starting must not cancel the first.
        reg.ingest(codex("SessionStart", 1.0))
        reg.ingest(codex("UserPromptSubmit", 1.1))
        self.assertEqual(reg.sessions[A].state, "thinking")
        self.assertEqual(reg.sessions[B].state, "thinking")
        self.assertEqual(reg.snapshot(1.1)["focus"]["display_session"], "claude:A")

        reg.ingest(codex("PreToolUse", 2.0, tool_name="Bash"))
        focus = reg.snapshot(2.0)["focus"]
        self.assertEqual((focus["display_session"], focus["state"], focus["tool_category"]),
                         ("codex:B", "running_tool", "command"))
        self.assertEqual(reg.sessions[A].state, "thinking")

        approval = claude("PermissionRequest", 3.0, tool_name="Write")
        approval.request_id = "r1"
        reg.ingest(approval)
        self.assertEqual(reg.snapshot(3.0)["focus"]["state"], "awaiting_approval")
        self.assertEqual(reg.snapshot(3.0)["focus"]["display_session"], "claude:A")
        reg.approval_resolved(A, "r1", "allow", now=3.5)
        self.assertEqual(reg.sessions[A].state, "running_tool")

        reg.ingest(claude("Stop", 4.0))
        self.assertEqual(reg.sessions[A].state, "done")
        self.assertEqual(reg.sessions[B].state, "running_tool")
        self.assertEqual([o["kind"] for o in reg.sessions[A].outcomes], ["done"])
        self.assertEqual(reg.outcomes[-1]["display_session"], "claude:A")
        self.assertEqual(reg.snapshot(4.0)["focus"]["display_session"], "codex:B")

        # B fails on its own; A's earlier completion stays recorded.
        reg.ingest(claude("StopFailure", 5.0, session="C", error="api"))
        reg.ingest(codex("Stop", 5.1))
        kinds = [(o["display_session"], o["kind"]) for o in reg.outcomes]
        self.assertEqual(kinds, [("claude:A", "done"), ("claude:C", "error"), ("codex:B", "done")])
        self.assertEqual(reg.snapshot(5.1)["focus"]["state"], "error")

    def test_tool_calls_of_one_running_session_ask_her_body_once_until_a_quiet_ends(self):
        reg, asked = Registry(), []
        reg.on_intent = lambda intent, withheld: asked.append((intent["intent"], intent["state"], intent["display_session"]))
        reg.ingest(claude("UserPromptSubmit", 0.0))
        for n in range(3):
            reg.ingest(claude("PreToolUse", 1.0 + n, tool_name=("Bash", "Read", "Edit")[n]))
        self.assertEqual([state for _, state, _ in asked], ["idle", "thinking"])
        self.assertEqual([i["tool_category"] for i in reg.intents if i.get("state") == "running_tool"],
                         ["command", "read", "write"])
        reg.set_quiet(True)
        asked.clear()
        reg.set_quiet(False)  # the quiet cleared her body's session
        reg.feed_again()
        self.assertEqual([state for _, state, _ in asked], ["thinking"] * 2)

    def test_a_long_title_ends_before_a_character_the_cut_would_split(self):
        family, china, japan = "\U0001f468\u200d\U0001f469\u200d\U0001f467", "\U0001f1e8\U0001f1f3", "\U0001f1ef\U0001f1f5"
        for text, title in (("a" * 59 + family, "a" * 59), ("a" * 57 + china + japan, "a" * 57 + china), ("a" * 59 + "e\u0301", "a" * 59),
                            ("中" * 70, "中" * 60), ("中" * 57 + family, "中" * 57), (family + "中", family + "中"),
                            ("a" + "\u0301" * 70 + "b" * 5000, "a" + "\u0301" * 59)):
            with self.subTest(text):
                self.assertEqual(clean(text), title)

    def test_failed_commands_in_a_running_turn_are_no_stop(self):
        reg = Registry()
        reg.ingest(claude("UserPromptSubmit", 0.0))
        for ts in (4.0, 8.0, 12.0):
            reg.ingest(claude("PostToolUseFailure", ts, tool_name="Bash"))
            self.assertEqual(reg.sessions[A].state, "thinking")
        reg.ingest(claude("PreToolUse", 15.0, tool_name="Bash"))
        self.assertEqual(reg.sessions[A].state, "running_tool")
        reg.ingest(claude("StopFailure", 20.0, error="api"))
        self.assertEqual(reg.sessions[A].state, "error")


if __name__ == "__main__":
    unittest.main()
