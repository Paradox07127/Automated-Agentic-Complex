import json
from pathlib import Path
import sys
import threading
import time
import types
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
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
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(deny_blacklist(state / "blacklist.json")),
                                               clock=clock)
        self.addCleanup(self.server.attention.close)

    def event(self, ago=0.0, **extra):
        return {"ts": self.now - ago, "kind": "value", "app": "Code", "bundle_id": "x.Code", "pid": 1,
                "window": "server.py", "url_host": None, "doc": "/w/server.py", "role": "AXTextArea", "subrole": None,
                "label": "编辑器", "value": "写一半", "value_len": 3, "shrink": 0, "edits": 1, **extra}

    def post(self, *events):
        return self.request("POST", "/context/events", {"events": list(events)}, test_server.UI)

    def stamps(self):
        return [row[0] for row in self.server.attention.db.execute("SELECT ts FROM events_raw ORDER BY ts, id")]

    def test_events_from_before_delete_attention_are_not_stored(self):
        deleted = self.now
        self.assertEqual(self.request("DELETE", "/attention")[0], 200)
        self.now += 3
        self.assertEqual(self.post(self.event(4), self.event(1)), (200, {"stored": 1, "dropped": 1}))
        self.assertEqual(self.stamps(), [deleted + 2])

    def test_events_from_a_cancelled_pause_are_not_stored(self):
        start = self.now
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 1})[0], 200)
        self.now += 20
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0})[0], 200)
        self.now += 5
        self.assertEqual(self.post(self.event(30), self.event(15), self.event(10), self.event(1)),
                         (200, {"stored": 2, "dropped": 2}))
        self.assertEqual(self.stamps(), [start - 5, start + 24])

    def test_a_forget_during_activity_is_not_undone(self):
        recent, forgot = self.server.attention.recent_events, []

        def racing(*args, **kwargs):
            events = recent(*args, **kwargs)
            if not forgot:
                forgot.append(threading.Thread(target=self.server.forget_user_state))
                forgot[0].start()
                forgot[0].join(0.1)
            return events

        self.server.attention.recent_events = racing
        self.assertIsNotNone(self.server.activity())
        forgot[0].join(2)
        self.assertIsNone(self.server.user_state._current)

    def test_a_prompt_checked_before_a_revocation_keeps_no_text(self):
        self.server.share_agent_sessions = True
        self.server.share_typed_text = True
        snapshot = self.server.consent.snapshot

        def revoked_after(*args, **kwargs):
            answer = snapshot(*args, **kwargs)
            self.server.attention.clear_typed_text()
            return answer

        self.server.consent.snapshot = revoked_after
        self.assertTrue(self.log("UserPromptSubmit", prompt="帮我看看"))
        self.assertEqual(self.server.attention.db.execute("SELECT kind, value, value_len FROM events_raw").fetchall(),
                         [("prompt", None, 4)])

    def test_session_rows_without_coding_session_sharing_keep_nothing(self):
        self.log("PostToolUse", tool_name="Bash", tool_input={"command": "rm secret"})
        self.log("Stop", last_assistant_message="the secret plan")
        self.log("SubagentStop", last_assistant_message="the secret plan")
        self.assertEqual(self.server.attention.db.execute("SELECT * FROM events_raw").fetchall(), [])

    def test_an_event_from_a_blacklisted_bundle_keeps_no_row(self):
        self.server.share_agent_sessions = True
        self.server.attention.blacklist.add("bundle_ids", "x.Term")
        self.log("Stop", last_assistant_message="done", agentd_origin={"kind": "terminal", "bundle_id": "x.Term"})
        self.assertEqual(self.server.attention.db.execute("SELECT * FROM events_raw").fetchall(), [])
        self.log("Stop", last_assistant_message="done")
        self.assertEqual(self.server.attention.db.execute("SELECT kind, role FROM events_raw").fetchall(),
                         [("agent", "stop")])

    def test_a_title_blocked_session_reaches_no_signal(self):
        self.server.share_agent_sessions = True
        self.server.attention.blacklist.add("title_patterns", "bank")
        session = {"source": "claude", "session_id": "A", "cwd": "/w", "origin": None}
        self.assertFalse(self.server._signals_allowed({**session, "title": "my bank"}))
        self.assertTrue(self.server._signals_allowed({**session, "title": "notes"}))

    def test_without_screen_awareness_the_context_names_the_sessions_and_cards_the_consent_pause_and_stored_lists_let(self):
        from test_registry import claude  # noqa: E402
        state = Path(self.tmp.name)
        self.server.attention, self.server.state_dir = None, state
        seen = []
        self.server.signals = types.SimpleNamespace(
            on_transition=lambda was, row, event: seen.append(("signal", event.session_id)) and False,
            on_hook=lambda event, body: seen.append(("hook", event.session_id)))
        self.server.thoughts = types.SimpleNamespace(notice=lambda reason, detail: seen.append(("thought", detail)),
                                                     forget=lambda *_: None)
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.registry.ingest(claude("SessionStart", time.time(), session="gardensession", cwd="/x/gardenproj"))
        self.server.broker.open("claude", "gardensession", tool_name="Write", tool_summary="/x/gardenproj/todo.md")
        self.assertTrue(self.log("UserPromptSubmit", session="gardensession", cwd="/x/gardenproj", prompt="tidy"))
        context = self.server.context("hi")
        self.assertIn("Sessions: gardenproj", context)
        self.assertIn("Pending approvals (1): gardenproj wants Write: /x/gardenproj/todo.md", context)
        # Signals and thoughts about a session stay off without screen awareness.
        self.assertEqual(seen, [])
        path = state / "blacklist.json"
        lists = Blacklist(path)
        readable = path.read_text(encoding="utf-8")
        for case, hide, undo in (
                ("listed app", lambda: lists.add("app_names", "claude"), lambda: lists.remove("app_names", "claude")),
                ("a title rule naming the project", lambda: lists.add("title_patterns", "gardenproj"),
                 lambda: lists.remove("title_patterns", "gardenproj")),
                ("a title rule naming the folder", lambda: lists.add("title_patterns", "^/x/garden"),
                 lambda: lists.remove("title_patterns", "^/x/garden")),
                ("unreadable lists", lambda: path.write_text("{", encoding="utf-8"),
                 lambda: path.write_text(readable, encoding="utf-8")),
                ("paused", lambda: self.request("PUT", "/observation/paused", {"minutes": 5}),
                 lambda: self.request("PUT", "/observation/paused", {"minutes": 0})),
                ("sharing off", lambda: setattr(self.server, "share_agent_sessions", False),
                 lambda: setattr(self.server, "share_agent_sessions", True))):
            with self.subTest(case):
                hide()
                context = self.server.context("hi")
                for secret in ("gardenproj", "gardensession", "todo.md"):
                    self.assertNotIn(secret, context)
                undo()
                self.assertIn("Sessions: gardenproj", self.server.context("hi"))

    def test_a_logged_session_hidden_by_its_title_reaches_no_signal_or_thought(self):
        self.server.share_agent_sessions = True
        self.server.attention.blacklist.add("title_patterns", "bank")
        seen = []
        self.server.signals = types.SimpleNamespace(
            on_transition=lambda was, row, event: seen.append(("signal", event.session_id)) and False,
            on_hook=lambda event, body: None)
        self.server.thoughts = types.SimpleNamespace(notice=lambda reason, detail: seen.append(("thought", detail["session_id"])))
        self.assertTrue(self.log("UserPromptSubmit", session="A", prompt="my bank login"))
        self.assertIn("A", [s.session_id for s in self.server.registry.sessions.values()])
        self.assertEqual(seen, [])
        self.assertTrue(self.log("UserPromptSubmit", session="B", prompt="notes"))
        display = next(s.display_id for s in self.server.registry.sessions.values() if s.session_id == "B")
        self.assertEqual(seen, [("signal", "B"), ("thought", display)])

    def test_without_screen_awareness_a_logged_session_hidden_by_its_prompt_stays_out_of_the_context(self):
        from sessions.logs import SessionLogs
        state = Path(self.tmp.name)
        self.server.attention, self.server.state_dir = None, state
        self.server.session_logs = SessionLogs(lambda *_: None, hides=self.server.title_hidden)
        Blacklist(state / "blacklist.json").add("title_patterns", "bank")
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.assertTrue(self.log("UserPromptSubmit", session="gardensession", cwd="/x/gardenproj", prompt="my bank login"))
        self.assertTrue(self.log("UserPromptSubmit", session="orchardsession", cwd="/x/orchard", prompt="notes"))
        context = self.server.context("hi")
        self.assertIn("orchard", context)
        self.assertNotIn("gardenproj", context)

    def test_while_no_lists_can_be_read_a_session_is_hidden_by_its_title_and_from_the_list(self):
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.sessions = types.SimpleNamespace(native_ids=dict, sessions={}, own_id=lambda sid: sid, reap=lambda: None)
        self.server.attention, self.server.state_dir = None, None
        self.assertTrue(self.server.title_hidden("claude", "notes"))
        self.assertTrue(self.log("UserPromptSubmit", session="gardensession", cwd="/x/gardenproj", prompt="notes"))
        self.assertNotIn("garden", json.dumps(self.request("GET", "/sessions")[1]["sessions"]))
        self.server.state_dir = Path(self.tmp.name)  # its blacklist.json hides no coding session
        self.assertFalse(self.server.title_hidden("claude", "notes"))
        self.assertTrue(self.log("UserPromptSubmit", session="orchardsession", cwd="/x/orchard", prompt="notes"))
        self.assertIn("orchard", json.dumps(self.request("GET", "/sessions")[1]["sessions"]))

    def test_the_lists_hide_a_session_by_its_folder_project_kept_title_or_log_from_every_reader(self):
        from sessions.logs import SessionLogs
        from test_registry import claude  # noqa: E402
        self.server.share_agent_sessions = True
        self.server.share_typed_text = True
        self.server.sync_privacy()
        self.server.sessions = types.SimpleNamespace(native_ids=dict, sessions={}, own_id=lambda sid: sid, reap=lambda: None)
        self.server.session_logs = logs = SessionLogs(lambda *_: None, hides=self.server.title_hidden)
        lists = self.server.attention.blacklist
        for name in ("garden", "orchard"):
            self.server.registry.ingest(claude("PermissionRequest", self.now, session=name + "session", cwd=f"/x/{name}proj",
                                               tool_name="Bash"))

        def readers():
            judged = {"signal": [s for s in self.server.registry.snapshot()["sessions"] if self.server._signals_allowed(s)],
                      "/sessions": self.request("GET", "/sessions")[1]["sessions"],
                      "/state": self.request("GET", "/state")[1]["sessions"],
                      "diagnostics": self.server.diag_state()["sessions"]["sessions"]}
            text = {name: json.dumps(rows) for name, rows in judged.items()}
            text["day summary"] = json.dumps(self.server.day_session_summary(time.strftime("%Y-%m-%d")))
            text["context"] = self.server.context("hi")
            return text
        for name, text in readers().items():
            self.assertIn("orchard", text, name)
        for case, hide, undo in (
                ("a title rule naming the folder", lambda: lists.add("title_patterns", "^/x/garden"),
                 lambda: lists.remove("title_patterns", "^/x/garden")),
                ("a title rule naming the project", lambda: lists.add("title_patterns", "^gardenproj$"),
                 lambda: lists.remove("title_patterns", "^gardenproj$")),
                ("the name /rename gave it", lambda: (lists.add("title_patterns", "bank"),
                                                      logs._titles.update({("claude", "gardensession"): "bank stuff"})),
                 lambda: (lists.remove("title_patterns", "bank"), logs._titles.clear())),
                ("its kept title", lambda: (lists.add("title_patterns", "bank"),
                                            self.server.registry.set_title(("claude", "gardensession"), "my bank")),
                 lambda: lists.remove("title_patterns", "bank")),
                ("hidden by the session logs", lambda: logs.hide("claude", "gardensession"),
                 lambda: logs._hidden.clear())):
            with self.subTest(case):
                hide()
                for name, text in readers().items():
                    self.assertNotIn("garden", text, name)
                    self.assertIn("orchard", text, name)
                undo()


class SessionReactionTest(test_server.FeedServerCase):
    """A session that ends done or error without becoming the focus intent gets a one-shot session_reaction."""

    def setUp(self):
        super().setUp()
        self.t0 = time.time()
        self.seq = self.server.registry.intent_seq

    def hook(self, name, after, session, **extra):
        self.server.ingest(normalize_claude({"hook_event_name": name, "session_id": session, "cwd": "/w", **extra},
                                            now=self.t0 + after))

    def published(self):
        return self.server.registry.intents_since(self.seq)

    def reactions(self):
        return [i for i in self.published() if i.get("event") == "session_reaction"]

    def test_an_ending_on_the_quiet_stage_is_consumed_and_never_reacts(self):
        stage = ["quiet"]
        self.server.spatial.stage = lambda: stage[0]
        self.server.registry.set_quiet(True)
        self.hook("PermissionRequest", 0.0, "A", tool_name="Bash")
        self.hook("UserPromptSubmit", 0.1, "B")
        self.hook("StopFailure", 0.2, "B", error="api")
        self.assertEqual(self.reactions(), [])
        [consumed] = self.server.spatial.consumed.ids()
        stage[0] = "normal"
        self.server.registry.set_quiet(False)
        self.assertEqual(self.reactions(), [])
        self.assertEqual(self.server.spatial.consumed.ids(), [consumed])


if __name__ == "__main__":
    unittest.main()
