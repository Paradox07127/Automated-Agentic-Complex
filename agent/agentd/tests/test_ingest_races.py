from pathlib import Path
import sys
import time
import types

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
import support
from support import open_timeline, typed  # noqa: E402
import test_server  # noqa: E402  (its classes by name here would run their tests in this file too)


class IngestRacesTest(test_server.FeedServerCase):
    """Events and prompts that arrive after a delete, a pause or a revocation they predate."""
    request = test_server.SayTest.request
    log = test_server.ServerTest.log

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(state / "blacklist.json"),
                                               clock=clock)
        self.addCleanup(self.server.attention.close)
        self.timeline = open_timeline(self, state / "timeline.sqlite", self.server.attention.blacklist, self.server, clock=clock)

    def post(self, *agos):
        """What was typed so many seconds ago, sent now."""
        return self.request("POST", "/context/timeline", {"records": [typed(self.now - ago) for ago in agos]}, support.UI)

    def rows(self, columns="ts"):
        return self.timeline.db.execute(f"SELECT {columns} FROM timeline ORDER BY ts, id").fetchall()

    def stamps(self):
        return [ts for ts, in self.rows()]

    def steps(self):
        """(role, text) of each kept step of a coding session."""
        return self.server.activity_db.execute("SELECT role, text FROM coding_entries ORDER BY id").fetchall()

    def revoked_meanwhile(self, kind, clear):
        """The switch of kind goes off and on again right after each look at it, its stored data with it."""
        consent, look = self.server.consent, self.server.consent.snapshot

        def snapshot():
            answer = look()
            consent.revoke({kind})
            clear()
            return answer
        consent.snapshot = snapshot
        self.addCleanup(setattr, consent, "snapshot", look)

    def test_events_from_before_delete_attention_are_not_stored(self):
        deleted = self.now
        self.assertEqual(self.request("DELETE", "/attention")[0], 200)
        self.now += 3
        self.assertEqual(self.post(4, 1), (200, {"stored": 1, "dropped": 1}))
        self.assertEqual(self.stamps(), [deleted + 2])

    def test_events_from_a_cancelled_pause_are_not_stored(self):
        start = self.now
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True})[0], 200)
        self.now += 20
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False})[0], 200)
        self.now += 5
        self.assertEqual(self.post(30, 15, 10, 1),
                         (200, {"stored": 2, "dropped": 2}))
        self.assertEqual(self.stamps(), [start - 5, start + 24])

    def test_what_was_judged_before_a_revocation_is_not_stored_after_it(self):
        self.server.share_typed_text = self.server.share_agent_sessions = True
        self.revoked_meanwhile("typed_text", self.timeline.clear_typed_text)
        self.assertEqual(self.post(1)[1]["stored"], 0)
        self.assertEqual(self.rows("kind, text, value_len"), [])
        self.revoked_meanwhile("agent_sessions", self.server.coding.clear)
        self.assertTrue(self.log("UserPromptSubmit", prompt="帮我看看"))
        self.assertEqual(self.steps(), [])

    def test_revoking_one_kind_deletes_every_record_and_step(self):
        self.server.share_agent_sessions = self.server.share_typed_text = True
        self.server.sync_privacy()
        self.post(0)
        self.log("UserPromptSubmit", prompt="帮我看看")
        self.log("PostToolUse", tool_name="Bash", tool_input={"command": "echo x"})
        self.assertEqual(self.steps(), [("prompt_submit", "帮我看看"), ("tool_end", "echo x")])
        self.server.share_agent_sessions = False
        self.server.sync_privacy()
        self.assertEqual((self.steps(), self.rows("kind, text")), ([], []))

    def test_session_rows_without_coding_session_sharing_keep_nothing(self):
        self.log("PostToolUse", tool_name="Bash", tool_input={"command": "rm secret"})
        self.log("Stop", last_assistant_message="the secret plan")
        self.log("SubagentStop", last_assistant_message="the secret plan")
        self.assertEqual(self.steps(), [])

    def test_an_event_from_a_blacklisted_bundle_keeps_no_row(self):
        self.server.share_agent_sessions = True
        self.server.attention.blacklist.add("bundle_ids", "x.Term")
        self.log("Stop", last_assistant_message="done", agentd_origin={"kind": "terminal", "bundle_id": "x.Term"})
        self.assertEqual(self.steps(), [])
        self.log("Stop", last_assistant_message="more")  # a log line names no app
        self.log("Stop", session="B", last_assistant_message="done")
        self.assertEqual(self.steps(), [("stop", "done")])

    def test_without_screen_awareness_the_context_names_the_sessions_and_cards_the_consent_pause_and_stored_lists_let(self):
        from test_registry import claude  # noqa: E402
        state = Path(self.tmp.name)
        self.server.attention, self.server.state_dir = None, state
        seen = []
        self.server.signals = types.SimpleNamespace(
            on_transition=lambda row, event, was: seen.append((event.session_id, was)),
            on_hook=lambda event, body: None)
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.registry.ingest(claude("SessionStart", time.time(), session="gardensession", cwd="/x/gardenproj"))
        self.server.broker.open("claude", "gardensession", tool_name="Write", tool_summary="/x/gardenproj/todo.md")
        self.assertTrue(self.log("UserPromptSubmit", session="gardensession", cwd="/x/gardenproj", prompt="tidy"))
        context = self.server.context()
        self.assertIn("Sessions: tidy", context)
        self.assertIn("Pending approvals (1): tidy wants Write: /x/gardenproj/todo.md", context)
        self.assertEqual(seen, [("gardensession", "idle")], "she hears of it without screen awareness too")
        path = state / "blacklist.json"
        lists = Blacklist(path)
        readable = path.read_text(encoding="utf-8")
        for case, hide, undo in (
                ("listed app", lambda: lists.add("app_names", "claude"), lambda: lists.remove("app_names", "claude")),
                ("unreadable lists", lambda: path.write_text("{", encoding="utf-8"),
                 lambda: path.write_text(readable, encoding="utf-8")),
                ("paused", lambda: self.request("PUT", "/observation/quiet", {"on": True}),
                 lambda: self.request("PUT", "/observation/quiet", {"on": False})),
                ("sharing off", lambda: setattr(self.server, "share_agent_sessions", False),
                 lambda: setattr(self.server, "share_agent_sessions", True))):
            with self.subTest(case):
                hide()
                context = self.server.context()
                for secret in ("gardenproj", "gardensession", "todo.md"):
                    self.assertNotIn(secret, context)
                undo()
                self.assertIn(" thinking", self.server.context())

    def test_a_session_that_ended_behind_another_is_first_told_as_it_comes_to_the_front(self):
        from test_registry import claude  # noqa: E402
        registry, now = self.server.registry, time.time()

        def told():
            return [(i.get("event"), i["state"], i["display_session"]) for i in registry.intents_since(0) if i.get("occurrence_id")]
        approval = claude("PermissionRequest", now, tool_name="Write")
        approval.request_id = "r1"
        self.server.ingest(approval)
        self.server.ingest(claude("UserPromptSubmit", now, session="B"))
        self.server.ingest(claude("StopFailure", now, session="B", error="api"))
        self.assertEqual(told(), [], "the renderer drops a later intent with an occurrence it had before")
        self.server.ingest(claude("SessionEnd", now))
        self.assertEqual(told(), [(None, "error", "claude:B")])
