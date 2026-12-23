"""Every reader of the coding sessions against the lists: a new user with no list file, a list that hides another app, and a
rule that hides one session by its folder."""
import json
from pathlib import Path
import sqlite3
import sys
import threading
import time
import types

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from sessions.logs import SessionLogs  # noqa: E402
import test_server  # noqa: E402
from test_registry import claude  # noqa: E402


class HiddenSessionReaders(test_server.FeedServerCase):
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        self.state = Path(self.tmp.name)
        self.now = time.time()
        self.server.clock = lambda: self.now
        self.server.sessions = types.SimpleNamespace(native_ids=dict, sessions={}, own_id=lambda sid: sid, reap=lambda: None)
        self.server.share_agent_sessions = True
        self.server.share_typed_text = True
        self.server.sync_privacy()
        for name in ("orchard", "garden"):
            folder = self.state / "x" / (name + "proj")
            folder.mkdir(parents=True)
            self.server.registry.ingest(claude("PermissionRequest", self.now, session=name + "session", cwd=str(folder), tool_name="Bash"))

    def watched(self):
        self.server.attention = AttentionStore(self.state / "attention.sqlite", Blacklist(self.state / "blacklist.json"), clock=lambda: self.now)
        self.addCleanup(self.server.attention.close)
        return self.server.attention.blacklist

    def readers(self):
        from character_agent.services.dispatch_tool import DispatchTurn
        from observation.desktop_presence import _session_rows
        text = {"signal": json.dumps([s for s in self.server.registry.snapshot()["sessions"] if self.server._signals_allowed(s)]),
                "day summary": json.dumps(self.server.day_session_summary(time.strftime("%Y-%m-%d"))),
                "/sessions": json.dumps(self.request("GET", "/sessions")[1]["sessions"]),
                "diagnostics": json.dumps(self.server.diag_state()["sessions"]["sessions"]),
                "context": self.server.context("hi"),
                "desktop presence": json.dumps(_session_rows(self.server, "en")[0])}
        db = sqlite3.connect(":memory:"); self.addCleanup(db.close)
        db.execute("CREATE TABLE own_sessions(cwd)"); db.execute("CREATE TABLE tasks(cwd)")
        ledger, self.server.tasks = self.server.tasks, types.SimpleNamespace(lock=threading.Lock(), db=db)
        controller = types.SimpleNamespace(server=self.server, settings=types.SimpleNamespace(workspace=lambda: self.state))
        turn = DispatchTurn(controller, "x", "run", "aster")
        text["dispatch by project"] = json.dumps(turn._resolve_cwd({"project": "gardenproj"}).get("cwd"))
        text["dispatch by focus"] = json.dumps(turn._resolve_cwd({}).get("cwd"))
        self.server.tasks = ledger
        return text

    def shown(self):
        return {name for name, text in self.readers().items() if "garden" in text}

    def test_a_list_that_hides_another_app_leaves_the_sessions_and_one_that_hides_theirs_takes_them_all(self):
        self.server.attention, self.server.state_dir = None, self.state
        lists = Blacklist(self.state / "blacklist.json"); lists.add("app_names", "Slack"); lists.add("title_patterns", "^payroll")
        self.assertGreaterEqual(self.shown(), {"/sessions", "diagnostics", "context", "desktop presence",
                                               "dispatch by project"})
        lists.add("app_names", "claude")
        for name, text in self.readers().items():
            self.assertNotIn("garden", text, name); self.assertNotIn("orchard", text, name)

    def test_a_rule_that_names_one_session_s_folder_hides_it_from_every_reader_and_leaves_the_other(self):
        lists, titles = self.watched(), self.server.registry
        self.server.session_logs = logs = SessionLogs(lambda *_: None, hides=self.server.title_hidden)
        garden = ("claude", "gardensession")
        for case, rule, hide, undo in (
                ("its folder", "/x/garden", lambda: None, lambda: None),
                ("its project", "^gardenproj$", lambda: None, lambda: None),
                ("the name /rename gave it", "bank", lambda: logs._titles.update({garden: "bank stuff"}), logs._titles.clear),
                ("its kept title", "bank", lambda: titles.set_title(garden, "my bank"), lambda: None),
                ("hidden by the session logs", None, lambda: logs.hide(*garden), logs._hidden.clear)):
            with self.subTest(case):
                hide()
                if rule: lists.add("title_patterns", rule)
                for name, text in self.readers().items():
                    self.assertNotIn("garden", text, name)
                    self.assertIn("orchard", text, name)
                if rule: lists.remove("title_patterns", rule)
                undo()

    def test_a_hidden_session_that_has_the_focus_or_has_ended_is_named_by_no_reader(self):
        self.watched().add("title_patterns", "gardenproj")
        self.server.registry.ingest(claude("Stop", self.now + 1, session="orchardsession", cwd=str(self.state / "x" / "orchardproj")))
        self.server.registry.ingest(claude("PreToolUse", self.now + 2, session="gardensession", cwd=str(self.state / "x" / "gardenproj"), tool_name="Bash"))
        self.assertEqual(self.shown(), set())
        self.server.registry.ingest(claude("Stop", self.now + 3, session="gardensession", cwd=str(self.state / "x" / "gardenproj")))
        self.assertEqual(self.shown(), set())
