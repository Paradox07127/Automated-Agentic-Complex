"""observation.now and Timeline.now(): the "now" state the timeline's records set."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import json
import time

import support
from support import open_timeline
from daemon.agentd_server import AgentdServer  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.user_state import derive  # noqa: E402
from test_registry import claude  # noqa: E402

T0 = 1_800_000_000.0


def rec(ts, kind="click", app="Code", window_id=3, title="server.py — Endfield — Code", **extra):
    target = {"role": "AXButton", "subrole": None, "title": "Run", "description": None, "identifier": None, "value": None}
    return {"ts": ts, "kind": kind, "app": app, "bundle_id": f"x.{app}", "pid": 7, "window_id": window_id,
            "window_title": title, "url_host": None, "target": target, "keys": None, "text": None, "tree": None, **extra}


def field(value):
    return {"role": "AXTextField", "subrole": None, "title": "Message", "description": None, "identifier": None,
            "value": value}


class NowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.root = Path(self.tmp.name)
        self.clock = T0
        self.blacklist = Blacklist(self.root / "blacklist.json")
        self.timeline = self.open()

    def tearDown(self):
        self.tmp.cleanup()

    def open(self):
        return open_timeline(self, self.root / "timeline.sqlite", self.blacklist, clock=lambda: self.clock)

    def test_thread_follows_the_focused_window_and_a_cleared_document(self):
        repo = self.root / "garden"
        (repo / ".git").mkdir(parents=True)
        focus = support.typed(T0, None, kind="focus", doc=str(repo / "plant.py"))
        self.timeline.ingest([focus])
        for wid, expected in ((3, "garden"), (4, "orchard")):
            with self.subTest(window=wid):
                scene = derive(self.timeline.inputs(T0), [], {**focus, "window_id": wid}, "orchard", T0)
                self.assertEqual(scene["thread"], expected)
        self.timeline.ingest([{**focus, "ts": T0 + 1, "doc": None}])
        self.assertEqual(derive(self.timeline.inputs(T0), [], focus, "orchard", T0 + 1)["thread"], "orchard")

    def test_the_same_field_of_two_windows_of_one_app_keeps_both_texts(self):
        self.timeline.ingest([rec(T0 + i, "text_input", window_id=window, target=field(value), text=value)
                              for i, (window, value) in enumerate(((3, "hel"), (3, "hello"), (4, "bye")))])
        self.assertEqual([a["text"] for a in self.timeline.now()["actions"]], ["hello", "bye"])

    def test_on_mind_keeps_the_request_after_long_background(self):
        prompt = {"at": T0, "text": "Background. " * 100 + "Please summarize the changes."}
        self.assertEqual(derive([], [prompt], None, None, T0)["on_mind"]["text"], "Please summarize the changes")


class NowContextTest(unittest.TestCase):
    """The now state as the server's activity() and the mouth's context read it."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.config = root / "config.json"
        self.save(share_screen_text=True)
        black = Blacklist(root / "blacklist.json")
        attention = AttentionStore(root / "attention.sqlite", black)
        self.addCleanup(attention.close)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"), patch.object(AgentdServer, "_tick_loop"):
            self.server = AgentdServer(("127.0.0.1", 0), "hook", "ui", attention=attention, share_screen_text=True)
        support.give_stores(self, self.server, root)
        self.addCleanup(self.server.server_close)
        self.server.privacy_config = str(self.config)
        self.server.timeline = open_timeline(self, root / "timeline.sqlite", black)
        t = time.time()
        self.server.timeline.ingest([rec(t - 5, "window", target=None), rec(t - 2),
                                     rec(t - 1, "text_input", target=field("hello"), text="hello")])

    def save(self, **settings):
        self.config.write_text(json.dumps(settings), encoding="utf-8")

    def now_line(self):
        return next((line for line in self.server._attention_context().split("\n") if line.startswith("Now: ")), None)

    def test_only_shared_visible_sessions_explain_the_editor_even_after_opening_chat(self):
        support.enable_plugins(self, "coding_sessions")
        s, now = self.server, time.time()
        s.share_agent_sessions = True
        self.save(share_screen_text=True, share_agent_sessions=True)
        for name in ("PostToolUseFailure", "PermissionRequest"):
            s.registry.ingest(claude(name, now - 2, session="private", cwd="/work/orchard", tool_name="Bash"))
        editor = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "window_id": 3, "title": "server.py"}
        s.attention.ingest({"ts": now - 1, "front": editor, "idle_s": 0}, absent=False)
        self.assertIn("working on: orchard", s.context())
        self.assertTrue(s.activity()["failed"])
        s.attention.blacklist.add("titles", "/work/orchard")
        for window in (editor, {"app": "<hidden>", "own": True}):
            with self.subTest(window=window):
                s.attention.ingest({"ts": now, "front": window, "idle_s": 0}, absent=False)
                text = s.context()
                self.assertIn("working on: server.py", text)
                self.assertNotIn("private", text)
                self.assertFalse(s.activity()["failed"])
        s.attention.blacklist.remove("titles", "/work/orchard")
        s.share_agent_sessions = False
        self.assertNotIn("orchard", s.context())

    def test_clearing_activity_during_a_scene_read_keeps_the_window_out_of_the_next_return(self):
        s, now = self.server, time.time()
        s.attention.ingest({"ts": now, "front": {"app": "Editor", "title": "Private draft"}, "idle_s": 0}, absent=False)

        def clear():
            s.attention.clear()
            s.forget_user_state()
            return []

        with patch.object(s.capture, "observations_snapshot", clear):
            s.activity()
        s.user_now.coarse({"ts": now + 1, "idle_s": 0, "edge": "lock"})
        self.assertIsNone(s.activity()["before_away"])

    def test_character_switch_leaves_prompts_drafts_actions_and_before_away_behind(self):
        support.enable_plugins(self, "coding_sessions")
        s, now = self.server, time.time()
        s.attention.clock = lambda: now
        s.share_agent_sessions = s.share_typed_text = True
        self.save(share_screen_text=True, share_agent_sessions=True, share_typed_text=True)
        s.record_agent_event(claude("UserPromptSubmit", now - 0.5), {"prompt": "old prompt"})
        text = s.context()
        self.assertIn("old prompt", text)
        self.assertIn("hello", text)
        away = {**s.user_now.snapshot(), "absence": {"id": "away", "since": now}}
        with patch.object(s.user_now, "snapshot", return_value=away):
            self.assertIsNotNone(s.activity()["before_away"])
            s.character, s.character_since = "birch", now
            self.assertEqual((s.recent_screen(), s.activity()["before_away"], self.now_line()), ("", None, None))
            self.assertNotIn("old prompt", s.context())
        s.timeline.ingest([rec(now, "text_input", target=field("new draft"), text="new draft")])
        self.assertIn("new draft", s.context())
        self.assertNotIn("click", self.now_line())

    def test_active_time_and_break_use_one_daily_afk_read(self):
        s, now = self.server, time.time()
        with patch("daemon.context.midnight", return_value=now - 3600):
            for ago, absent in ((240, False), (239, False), (180, True), (179, True), (178, False)):
                s.attention.ingest({"ts": now - ago, "front": {"app": "Code"}, "idle_s": 0}, absent=absent)
                if ago == 239:
                    self.assertIn("At the computer for 4 min today.", s.context())
            queries = []
            s.attention.db.set_trace_callback(queries.append)
            self.assertIn("since a break of", s.context())
            self.assertEqual(sum("'afk'" in query for query in queries), 1)
            s.gate.muted = {"break"}
            self.assertNotIn("At the computer", s.context())

    def test_scene_and_quote_share_one_front_window_read(self):
        s = self.server
        editor = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "window_id": 3}
        s.attention.ingest({"ts": time.time(), "front": editor, "idle_s": 0}, absent=False)
        front = {"app": "Code", "title": "build", "text": "0 window build\n\t1 text BUILD FAILED", "source": "ax"}
        for first, second in ((front, None), (None, front)):
            with self.subTest(first=first), patch.object(s.capture, "window_text", side_effect=[first, second]) as read:
                quoted = []
                text = s.context(quoted=quoted)
                self.assertEqual(("failure sign" in text, "BUILD FAILED" in "".join(quoted), read.call_count),
                                 (bool(first), bool(first), 1))

    def test_without_window_text_it_keeps_the_app_and_what_was_typed_only(self):
        self.save(share_screen_text=False)
        self.server.sync_privacy()
        line = self.now_line()
        self.assertTrue(line.startswith("Now: Code since "), line)
        self.assertNotIn(" click", line)
        for title in ("server.py", "Run", "Message"):
            self.assertNotIn(title, json.dumps(self.server.activity()["now"], ensure_ascii=False))

    def test_the_front_windows_text_its_site_and_the_selection_are_told_and_its_title_not_as_a_fact(self):
        title = "Budget — Chrome"
        t = time.time()
        self.server.timeline.ingest([rec(t, "window", app="Chrome", window_id=5, title=title, target=None),
                                     rec(t, "selection", app="Chrome", window_id=5, title=title, target=None,
                                         text="Food 300.")])
        self.server.attention.ingest({"ts": t, "idle_s": 0, "front": {
            "app": "Chrome", "bundle_id": "com.google.Chrome", "window_id": 5, "title": title, "url_host": "docs.example.com"}}, absent=False)
        self.server.capture = MagicMock(
            window_text=lambda: {"app": "Chrome", "title": title, "text": "0 window Chrome\n\t1 button Reload\n\t2 text Rent 900. Food 300.",
                                 "source": "ax"},
            view=lambda: None, observations_snapshot=lambda: [])
        text = self.server._attention_context()
        self.assertEqual((text.count("Budget"), text.count("Rent 900."), text.count("Food 300.")), (2, 1, 2), text)
        self.assertNotIn("The foreground window is", text)
        self.assertIn("docs.example.com", text)

    def test_what_the_user_selected_and_a_long_text_are_told_whole_up_to_the_front_windows_limit(self):
        chosen, long = "chosen " * 90, ("written " * 90).strip()
        for case, tree in (("under a line that is told", f"0 window Notes\n\t1 text area, Value: {long}"), ("under one that is not", "0 window Notes\n\t1 group"),
                           ("in a long window", "\n".join(f"{i} text Line {i} of the page" for i in range(400)))):
            with self.subTest(case):
                front = {"app": "Notes", "title": "Draft", "text": f"{tree}\nselected text: {chosen}", "source": "ax", "record": None}
                with patch.object(self.server.capture, "window_text", return_value=front):
                    text = self.server._attention_context()
                self.assertIn(f"selected text: {chosen}", text)
                self.assertEqual(long in text, long in tree)

    def test_paused_observation_leaves_it_out(self):
        self.assertIsNotNone(self.now_line())  # control
        self.server.quiet_until = self.server.clock() + 60
        self.assertIsNone(self.server.activity()["now"])
        self.assertIsNone(self.now_line())
