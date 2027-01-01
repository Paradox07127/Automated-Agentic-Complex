from pathlib import Path
import sys
import threading
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.desktop_presence import snapshot  # noqa: E402
from sessions.events import normalize_claude, normalize_codex  # noqa: E402
from sessions.registry import COALESCE, SESSION_TTL, Registry, agent_state  # noqa: E402
from sessions.titles import clean  # noqa: E402

A = ("claude", "A")
B = ("codex", "B")


def claude(name, ts, session="A", **extra):
    return normalize_claude({"hook_event_name": name, "session_id": session, "cwd": "/a", **extra}, now=ts)


def codex(name, ts, session="B", **extra):
    return normalize_codex({"hook_event_name": name, "session_id": session, "cwd": "/b", **extra}, now=ts)


class ClaudeStatusTest(unittest.TestCase):
    def setUp(self):
        self.now = 1.0
        self.reg = Registry(clock=lambda: self.now)
        self.reg.ingest(claude("PreToolUse", self.now, tool_name="Bash"))
        self.changes = []
        self.reg.on_session = self.changes.append

    def observe(self, now, state):
        self.now = now
        self.reg.observe_claude(self.reg.claude_sessions({}), {"A": (state, None)} if state else {})
        return self.reg.sessions[A].to_dict()

    def test_a_long_command_stays_at_work_while_claude_names_it(self):
        self.observe(5, "busy")
        row, = self.reg.snapshot(SESSION_TTL + 2)["sessions"]
        self.assertEqual((row["effective_state"], row["tool_name"], row["since"], row["observed_at"]),
                         ("running_tool", "Bash", 1, 1))
        self.assertEqual(self.changes, [])

    def test_a_terminal_prompt_changes_focus_once_and_a_missing_row_restores_the_tool(self):
        self.observe(5, "awaiting_approval")
        row = self.observe(10, "awaiting_approval")
        self.assertEqual((row["effective_state"], row["since"], row["state"], row["observed_at"]),
                         ("awaiting_approval", 5, "running_tool", 1))
        self.assertEqual(self.reg.session_focus.view["current"], "awaiting_approval")
        self.assertEqual(self.reg.sessions[A].asked, {})
        row = self.observe(15, None)
        self.assertEqual((row["effective_state"], row["since"]), ("running_tool", 15))
        self.assertEqual([change["state"] for change in self.changes], ["awaiting_approval", "running_tool"])
        self.assertFalse(self.reg.outcomes)

    def test_a_newer_event_invalidates_only_its_sessions_answer(self):
        self.reg.ingest(claude("UserPromptSubmit", 2, session="B"))
        asked = self.reg.claude_sessions({})
        self.reg.ingest(claude("PostToolUse", 3, tool_name="Bash"))
        self.now = 4
        self.reg.observe_claude(asked, dict.fromkeys(("A", "B"), ("awaiting_input", None)))
        self.assertEqual([s.effective_state for s in self.reg.sessions.values()], ["thinking", "awaiting_input"])

    def test_a_delayed_tool_result_still_belongs_to_the_log(self):
        self.observe(5, "awaiting_input")
        self.reg.ingest(claude("PostToolUse", 1.1, tool_name="Bash"))
        row, = self.reg.snapshot(6)["sessions"]
        self.assertEqual((row["state"], row["effective_state"], row["observed_at"]), ("thinking", "thinking", 1.1))
        self.assertEqual(self.reg.sessions[A].inputs, {})

    def test_a_card_wins_and_its_answer_cannot_be_undone_by_a_poll(self):
        request = claude("PermissionRequest", 2, tool_name="Bash")
        request.request_id = "card"
        self.reg.ingest(request)
        for status in ("awaiting_input", "idle"):
            row = self.observe(5, status)
            self.assertEqual((row["effective_state"], row["pending_approvals"], row["since"]), ("awaiting_approval", ["card"], 2))
        asked = self.reg.claude_sessions({})
        self.reg.approval_resolved(A, "card", "allow", now=6)
        self.reg.observe_claude(asked, {"A": ("awaiting_approval", None)})
        self.assertEqual(self.reg.sessions[A].effective_state, "running_tool")

    def test_idle_ends_only_the_display_of_a_question_in_claude(self):
        self.reg.ingest(claude("PreToolUse", 2, tool_name="AskUserQuestion"))
        self.assertEqual(self.observe(5, "awaiting_approval")["effective_state"], "awaiting_input")
        row = self.observe(10, "idle")
        self.assertEqual((row["effective_state"], row["state"], row["since"]), ("idle", "awaiting_input", 10))
        self.assertEqual(self.observe(15, None)["effective_state"], "awaiting_input")
        self.assertFalse(self.reg.outcomes)
        self.assertNotIn("celebrate", [i["intent"] for i in self.reg.intents])

    def test_busy_can_revive_a_stale_turn_but_not_one_that_ended(self):
        self.reg.tick(182)
        row = self.observe(185, "busy")
        self.assertEqual((row["state"], row["effective_state"], row["since"]), ("stale", "thinking", 185))
        self.assertEqual(self.observe(185, "idle")["effective_state"], "idle")
        self.observe(185, "busy")
        self.now += SESSION_TTL
        self.assertEqual(self.reg.snapshot()["sessions"][0]["since"], 185)
        for end in ("Stop", "StopFailure", "Interrupt"):
            with self.subTest(end=end):
                self.reg.ingest(claude("UserPromptSubmit", self.now + 1))
                self.reg.ingest(claude(end, self.now + 2))
                self.reg.tick(self.now + 40)
                self.assertEqual(self.observe(self.now + 45, "busy")["effective_state"], "idle")


    def test_a_compaction_keeps_the_tool_waiting_to_be_shown_and_its_time(self):
        self.reg.ingest(claude("PostToolUse", 1.01, tool_name="Bash"))
        self.reg.ingest(claude("PreToolUse", 1.02, tool_name="Edit"))
        self.reg.ingest(claude("PostCompact", 1.03))
        row, = self.reg.snapshot(60)["sessions"]
        self.assertEqual((row["state"], row["tool_name"], row["since"]), ("running_tool", "Edit", 1 + COALESCE))

    def test_a_session_opened_again_is_found_in_its_new_program(self):
        for pid in (10, 20):
            self.reg.observe_claude(self.reg.claude_sessions({}), {"A": ("busy", {"kind": "terminal", "pid": pid})})
            self.assertEqual(self.reg.sessions[A].origin["pid"], pid)


class MultiSessionTest(unittest.TestCase):
    def test_interleaved_sessions_keep_separate_identity(self):
        reg = Registry()
        reg.ingest(claude("SessionStart", 0.0))
        reg.ingest(claude("UserPromptSubmit", 0.1))
        self.assertEqual(reg.snapshot(0.1)["focus"]["session"], "claude:A")

        # A second session starting must not cancel the first.
        reg.ingest(codex("SessionStart", 1.0))
        reg.ingest(codex("UserPromptSubmit", 1.1))
        self.assertEqual(reg.sessions[A].state, "thinking")
        self.assertEqual(reg.sessions[B].state, "thinking")
        self.assertEqual(reg.snapshot(1.1)["focus"]["session"], "claude:A")

        reg.ingest(codex("PreToolUse", 2.0, tool_name="Bash"))
        self.assertEqual(reg.sessions[B].state, "running_tool")
        self.assertEqual(reg.snapshot(2.0)["focus"]["session"], "claude:A")
        self.assertEqual(reg.sessions[A].state, "thinking")

        approval = claude("PermissionRequest", 3.0, tool_name="Write")
        approval.request_id = "r1"
        reg.ingest(approval)
        focus = reg.snapshot(3.0)["focus"]
        self.assertEqual((focus["session"], focus["state"]), ("claude:A", "awaiting_approval"))
        reg.approval_resolved(A, "r1", "allow", now=3.5)
        self.assertEqual(reg.sessions[A].state, "running_tool")

        reg.ingest(claude("Stop", 4.0))
        self.assertEqual(reg.sessions[A].state, "done")
        self.assertEqual(reg.sessions[B].state, "running_tool")
        self.assertEqual([o["kind"] for o in reg.outcomes], ["done"])
        self.assertEqual(reg.outcomes[-1]["display_session"], "claude:A")

        # B fails on its own; A's earlier completion stays recorded.
        reg.ingest(claude("StopFailure", 5.0, session="C", error="api"))
        reg.ingest(codex("Stop", 5.1))
        kinds = [(o["display_session"], o["kind"]) for o in reg.outcomes]
        self.assertEqual(kinds, [("claude:A", "done"), ("claude:C", "error"), ("codex:B", "done")])
        focus = reg.snapshot(5.1)["focus"]
        self.assertEqual((focus["session"], focus["state"]), ("claude:C", "error"))

    def test_her_face_and_her_body_follow_the_same_session_at_every_step(self):
        reg, asked = Registry(clock=lambda: now), []
        reg.on_intent = lambda intent, withheld: asked.append(intent)
        approval = claude("PermissionRequest", 7.0, session="B", tool_name="Write")
        approval.request_id = "r1"
        steps = ((claude("UserPromptSubmit", 0.0), "claude:A", "idle"), (None, "claude:A", "thinking"),
                 (claude("StopFailure", 4.0, error="api"), "claude:A", "error"),
                 (approval, "claude:A", "error"), (claude("SessionEnd", 10.0), "claude:B", "awaiting_approval"))
        now = 0.0
        for event, session, state in steps:
            now = event.ts if event else 2.0
            reg.ingest(event) if event else reg.tick(now)
            with self.subTest(state=state, now=now):
                face = reg.current_intent
                self.assertEqual(face, asked[-1])
                self.assertEqual((face["display_session"], face["state"]), (session, state))

    def test_an_end_she_still_shows_as_the_next_turn_begins_is_told_once(self):
        reg = Registry()
        reg.ingest(claude("Stop", 1.0))
        reg.tick(2.6)
        told = reg.current_intent
        self.assertEqual((told["state"], "occurrence_id" in told), ("done", True))
        reg.ingest(claude("UserPromptSubmit", 3.0))
        self.assertIs(reg.current_intent, told)
        reg.tick(6.0)
        self.assertEqual((reg.current_intent["state"], "occurrence_id" in reg.current_intent), ("thinking", False))

    def test_another_tool_in_the_same_state_sends_no_new_intent(self):
        reg = Registry()
        for ts, name in ((0.0, "Bash"), (2.0, "Bash"), (4.0, "Read"), (6.0, "Edit")):
            reg.ingest(claude("PreToolUse", ts, tool_name=name))
            reg.tick(ts + 0.5)
        self.assertEqual([i["state"] for i in reg.intents], ["idle", "running_tool"])
        self.assertEqual(set(reg.current_intent), {"epoch", "seq", "turn_generation", "intent", "state", "mood", "activity",
                                                   "expires_at_ms", "display_session"})

    def test_tool_calls_of_one_running_session_ask_her_body_once_until_a_quiet_ends(self):
        reg, asked = Registry(), []
        reg.on_intent = lambda intent, withheld: asked.append((intent["intent"], intent["state"], intent["display_session"]))
        reg.ingest(claude("UserPromptSubmit", 0.0))
        for n in range(3):
            reg.ingest(claude("PreToolUse", 1.0 + n, tool_name=("Bash", "Read", "Edit")[n]))
        self.assertEqual([state for _, state, _ in asked], ["idle", "thinking"])
        reg.feed_again()  # a quiet cleared her body's session
        self.assertEqual([state for _, state, _ in asked], ["idle", "thinking", "thinking"])

    def test_a_long_title_ends_before_a_character_the_cut_would_split(self):
        family, china, japan = "\U0001f468\u200d\U0001f469\u200d\U0001f467", "\U0001f1e8\U0001f1f3", "\U0001f1ef\U0001f1f5"
        for text, title in (("a" * 59 + family, "a" * 59), ("a" * 57 + china + japan, "a" * 57 + china), ("a" * 59 + "e\u0301", "a" * 59),
                            ("中" * 70, "中" * 60), ("中" * 57 + family, "中" * 57), (family + "中", family + "中"),
                            ("a" + "\u0301" * 70 + "b" * 5000, "a" + "\u0301" * 59)):
            with self.subTest(text):
                self.assertEqual(clean(text), title)

    def ask(self, reg, ts, request_id, **extra):
        event = claude("PermissionRequest", ts, tool_name="Bash", **extra)
        event.request_id = request_id
        reg.ingest(event)

    def test_delayed_subagent_stop_follows_its_own_log(self):
        reg = Registry()
        reg.ingest(claude("PreToolUse", 1.0, agent_id="helper", tool_name="Read"))
        reg.ingest(claude("PreToolUse", 3.0, tool_name="Write"))
        reg.ingest(claude("SubagentStop", 2.0, agent_id="helper"))
        reg.ingest(claude("PreToolUse", 1.5, agent_id="helper", tool_name="Bash"))
        row, = reg.snapshot(3.0)["sessions"]
        self.assertEqual((row["observed_at"], row["tool_name"]), (3.0, "Write"))
        reg.ingest(claude("Stop", 4.0))
        self.assertEqual(reg.sessions[A].effective_state, "done")

    def test_what_a_subagent_did_before_the_new_prompt_does_not_change_the_new_turn(self):
        reg = Registry()
        reg.ingest(claude("UserPromptSubmit", 10.0))
        for name, extra in (("PreToolUse", {"tool_name": "AskUserQuestion"}), ("StopFailure", {})):
            reg.ingest(claude(name, 7.0, agent_id="helper", cwd="/old", **extra))
        self.assertEqual((reg.sessions[A].state, reg.sessions[A].cwd == "/old"), ("thinking", False))

    def test_subagent_failure_reports_error_and_releases_its_wait(self):
        reg = Registry()
        reg.ingest(claude("PreToolUse", 1.0, agent_id="helper", tool_name="Bash"))
        self.ask(reg, 2.0, "r1", agent_id="helper")
        reg.ingest(claude("StopFailure", 3.0, agent_id="helper"))
        self.assertEqual((reg.sessions[A].state, reg.outcomes[-1]["kind"]), ("error", "error"))
        reg.ingest(claude("Stop", 4.0))
        row, = reg.snapshot(4.0)["sessions"]
        self.assertEqual((row["effective_state"], row["pending_approvals"]), ("done", []))

    def test_a_siblings_question_survives_the_error_notification(self):
        reg = Registry()
        reg.ingest(claude("PreToolUse", 1.0, agent_id="a", tool_name="AskUserQuestion"))
        reg.ingest(claude("PreToolUse", 2.0, agent_id="b", tool_name="AskUserQuestion"))
        reg.ingest(claude("StopFailure", 3.0, agent_id="b"))
        self.assertEqual(reg.sessions[A].state, "error")
        reg.tick(34.0)
        self.assertEqual(reg.sessions[A].state, "awaiting_input")
        reg.ingest(claude("SubagentStop", 35.0, agent_id="a"))
        self.assertEqual(reg.sessions[A].state, "thinking")

    def test_an_expired_card_still_waits_in_the_terminal(self):
        reg = Registry(clock=lambda: 56.0)
        self.ask(reg, 1.0, "r1")
        self.assertEqual(agent_state(reg.snapshot(2.0), [1.0], [], 2.0)["count"], 1)
        reg.approval_resolved(A, "r1", None, now=56.0)
        still = SimpleNamespace(doing=lambda: None, at_table=lambda: False, dancing=lambda: False, following=lambda: False)
        server = SimpleNamespace(spatial=still, usage=None, motion=None, mocap=None,
                                 registry=reg, sessions=None, _session_hidden=lambda row: False, _signals_open=lambda: True,
                                 broker=SimpleNamespace(cv=threading.Condition(), pending=lambda: []),
                                 boarded=None, pilot=None, character=None, character_agent=None, _mouth_lock=threading.Lock(), _streaming_lines=0,
                                 timed=None, focus=SimpleNamespace(presence=lambda: None), dailies={}, muted=False, attention=None,
                                 mood=SimpleNamespace(why=lambda: None))
        desktop = snapshot(server, now=56.0)
        self.assertEqual((desktop["sessions"][0]["status"], desktop["pending"]["waiting"]), ("needs_you", 1))
        self.assertEqual(desktop["agent"]["state"], "waiting_you")
        self.ask(reg, 57.0, "r2", session="B")
        self.assertEqual(agent_state(reg.snapshot(57.0), [57.0], [], 57.0),
                         {"state": "waiting_you", "since": 1.0, "count": 2})

    def test_only_the_asking_agent_can_end_its_input_wait(self):
        reg = Registry()
        for agent in ("a", "b"):
            reg.ingest(claude("PreToolUse", 1.0, agent_id=agent, tool_name="AskUserQuestion"))
        reg.ingest(claude("PostToolUse", 2.0, agent_id="a", tool_name="AskUserQuestion"))
        reg.ingest(claude("SubagentStop", 3.0, agent_id="a"))
        self.assertEqual(reg.sessions[A].state, "awaiting_input")
        reg.ingest(claude("PostToolUse", 4.0, agent_id="b", tool_name="AskUserQuestion"))
        self.assertEqual(reg.sessions[A].state, "thinking")
        reg.ingest(claude("PreToolUse", 5.0, agent_id="b", tool_name="AskUserQuestion"))
        reg.ingest(claude("SubagentStop", 6.0, agent_id="b"))
        self.assertEqual(reg.sessions[A].state, "thinking")

    def test_a_new_prompt_or_an_interrupt_leaves_no_question_of_a_subagent(self):
        for kind in ("prompt_submit", "interrupt"):
            with self.subTest(kind=kind):
                reg = Registry()
                reg.ingest(claude("PreToolUse", 1.0, agent_id="a", tool_name="AskUserQuestion"))
                event = claude("UserPromptSubmit", 2.0)
                event.kind = kind
                reg.ingest(event)
                reg.ingest(claude("PreToolUse", 3.0, tool_name="Bash"))
                self.assertEqual(reg.sessions[A].state, "running_tool")

    def test_approval_shows_the_remaining_then_allowed_tool(self):
        reg = Registry()
        for ts, agent, tool in ((1.0, "a", "Write"), (2.0, "b", "Read")):
            event = claude("PermissionRequest", ts, agent_id=agent, tool_name=tool, tool_input={"file_path": agent + ".txt"})
            event.request_id = agent
            reg.ingest(event)
        for ts, agent, decision, state in ((3.0, "b", "deny", "awaiting_approval"), (4.0, "a", "allow", "running_tool")):
            reg.approval_resolved(A, agent, decision, now=ts)
            row, = reg.snapshot(ts)["sessions"]
            with self.subTest(state=state):
                self.assertEqual((row["state"], row["tool_name"], row["tool_category"], row["tool_target"]),
                                 (state, "Write", "write", "a.txt"))

    def test_a_session_waits_for_approval_as_long_as_its_card_or_the_dialog_in_its_terminal_stands(self):
        reg = Registry()
        self.ask(reg, 0.0, "r1")
        reg.ingest(claude("Notification", 6.0, notification_type="permission_prompt"))
        reg.tick(7200.0)
        self.assertEqual((reg.sessions[A].state, list(reg.sessions[A].approvals)), ("awaiting_approval", ["r1"]))
        reg.approval_resolved(A, "r1", "allow", now=7201.0)
        self.assertEqual(reg.sessions[A].state, "running_tool")

        # The card in the app ended unanswered; the dialog in the terminal is still there.
        self.ask(reg, 7300.0, "r2")
        reg.approval_resolved(A, "r2", None, now=7355.0)
        reg.tick(9000.0)
        self.assertEqual(reg.sessions[A].state, "awaiting_approval")
        reg.ingest(claude("PostToolUse", 9001.0, tool_name="Bash"))
        self.assertEqual(reg.sessions[A].state, "thinking")

        # A terminal closed with the question in it says nothing more.
        self.ask(reg, 9100.0, "r3")
        reg.approval_resolved(A, "r3", None, now=9155.0)
        reg.tick(9100.0 + SESSION_TTL)
        self.assertNotIn(A, reg.sessions)

    def test_an_answer_in_the_terminal_to_a_sub_agent_ends_the_wait(self):
        reg = Registry()
        reg.ingest(claude("PreToolUse", 0.0, tool_name="Task"))
        self.ask(reg, 1.0, "r1", agent_id="helper")
        reg.approval_resolved(A, "r1", None, now=56.0)
        reg.ingest(claude("PostToolUse", 57.0, tool_name="Read", agent_id="other"))
        self.assertEqual(reg.sessions[A].state, "awaiting_approval")
        reg.ingest(claude("PostToolUse", 58.0, tool_name="Bash", agent_id="helper"))
        self.assertEqual(reg.sessions[A].state, "thinking")

    def test_the_wait_goes_on_while_the_question_of_another_sub_agent_stands(self):
        reg = Registry()
        for ts, helper in enumerate(("a", "b", "c")):
            self.ask(reg, ts, helper, agent_id=helper)
        reg.approval_resolved(A, "a", None, now=56.0)
        reg.approval_resolved(A, "b", None, now=57.0)
        reg.ingest(claude("PostToolUse", 58.0, tool_name="Bash", agent_id="b"))
        reg.approval_resolved(A, "c", "allow", now=59.0)
        reg.ingest(claude("PostToolUse", 60.0, tool_name="Read"))
        self.assertEqual(reg.sessions[A].state, "awaiting_approval")
        reg.ingest(claude("PostToolUse", 61.0, tool_name="Bash", agent_id="a"))
        self.assertEqual(reg.sessions[A].state, "thinking")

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
