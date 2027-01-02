"""Every reader of the coding sessions against the lists: a new user with no list file, a list that hides another app, and a
rule that hides one session by its folder."""
import json
from pathlib import Path
import sqlite3
import sys
import threading
import time
import types
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.context import ContextMixin  # noqa: E402
from daemon.named_sessions import session_judge  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.logs import SessionLogs  # noqa: E402
from sessions.own import OwnSession  # noqa: E402
from sessions.registry import Registry  # noqa: E402
import test_server  # noqa: E402
from test_registry import claude  # noqa: E402


class RecentApprovalTest(unittest.TestCase):
    def test_deleting_a_hidden_session_does_not_reveal_its_command_in_another_folder(self):
        session = OwnSession("codex", "/x/gardenproj", "garden")
        server = ContextMixin()
        server.registry, server.broker = Registry(), ApprovalBroker()
        server._signals_open = lambda: True
        server._session_rules = lambda: lambda row: row["cwd"] == session.cwd
        server.sessions = types.SimpleNamespace(sessions={session.session_id: session})
        request = server.broker.open("codex", session.session_id, "command", display=session.session_id,
                                     cwd="/tmp", tool_summary="make garden")
        server.broker.decide(request.request_id, request.generation, "deny")
        for deleted in (False, True):
            if deleted:
                server.sessions.sessions.pop(session.session_id)
            snapshot, shown = session_judge(server)
            self.assertNotIn("make garden", server._approvals_context(snapshot, {}, shown))


class HiddenSessionReaders(test_server.FeedServerCase):
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        self.state = Path(self.tmp.name)
        self.now = time.time()
        self.server.clock = lambda: self.now
        self.server.sessions = types.SimpleNamespace(native_ids=dict, sessions={}, own_id=lambda sid: sid, reap=lambda: None,
                                                    close=lambda timeout: None)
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
        from character_agent.services.work import WorkTurn, latest_step
        from observation.desktop_presence import _session_rows
        text = {"signal": json.dumps([s for s in self.server.registry.snapshot()["sessions"] if self.server._signals_allowed(s)]),
                "/sessions": json.dumps(self.request("GET", "/sessions")[1]["sessions"]),
                "diagnostics": json.dumps(self.server.diag_state()["sessions"]["sessions"]),
                "context": self.server.context(),
                "desktop presence": json.dumps(_session_rows(self.server))}
        db = sqlite3.connect(":memory:"); self.addCleanup(db.close)
        db.execute("CREATE TABLE own_sessions(cwd)"); db.execute("CREATE TABLE personal_jobs(payload)")
        folders = {name: str(self.state / "x" / name) for name in ("orchardproj", "gardenproj")}
        store = types.SimpleNamespace(get=lambda ident, private: {
            "result": {"reply": "did " + ident}, "run_id": "bg-" + ident, "payload": {"mode": "read_only"}})
        memory, self.server.memory = self.server.memory, types.SimpleNamespace(lock=threading.Lock(), db=db)
        controller = types.SimpleNamespace(server=self.server, settings=types.SimpleNamespace(workspace=lambda: self.state),
                                           workspace=types.SimpleNamespace(folders=list, written=lambda run_ids: {}),
                                           jobs=types.SimpleNamespace(store=store))
        turn = WorkTurn(controller, "x", {}, "aster", None, "run")
        text["work by folder name"] = json.dumps(turn._folder("gardenproj"))
        text["work by focus"] = json.dumps(turn._folder(None))
        manager = self.server.sessions
        self.server.sessions = types.SimpleNamespace(
            sessions={name: types.SimpleNamespace(session_id=name, native_id=name.replace("proj", "session"), cwd=cwd, last_line="in " + name)
                      for name, cwd in folders.items()},
            last_text=lambda ident: "does " + ident)
        works = [dict(id=name, kind="job", title="x", state=state, engine="claude", session_id=name, cwd=cwd, card=None, question=None, runs=["bg-" + name])
                 for name, cwd in folders.items() for state in ("running", "done")]
        text["her running work"] = json.dumps([latest_step(controller, work) for work in works])
        text["her work read back"] = json.dumps([{**turn._read(work), "work_id": None} for work in works])
        self.server.memory, self.server.sessions = memory, manager
        return text

    def shown(self):
        return {name for name, text in self.readers().items() if "garden" in text}

    def test_a_list_that_hides_another_app_leaves_the_sessions_and_one_that_hides_theirs_takes_them_all(self):
        self.server.attention, self.server.state_dir = None, self.state
        lists = Blacklist(self.state / "blacklist.json"); lists.add("app_names", "Slack"); lists.add("titles", "^payroll")
        self.assertGreaterEqual(self.shown(), {"/sessions", "diagnostics", "context", "desktop presence",
                                               "work by folder name", "her running work", "her work read back"})
        lists.add("app_names", "claude")
        for name, text in self.readers().items():
            self.assertNotIn("garden", text, name); self.assertNotIn("orchard", text, name)

    def test_a_rule_that_names_one_session_s_folder_hides_it_from_every_reader_and_leaves_the_other(self):
        lists, titles = self.watched(), self.server.registry
        self.server.session_logs = logs = SessionLogs(lambda *_: None)
        garden = ("claude", "gardensession")
        for case, rule, hide, undo in (
                ("its folder", "/x/garden", lambda: None, lambda: None),
                ("its project", "GardenProj", lambda: None, lambda: None),
                ("the name /rename gave it", "bank", lambda: logs._titles.update({garden: "bank stuff"}), logs._titles.clear),
                ("its kept title", "bank", lambda: titles.set_title(garden, "my bank"), lambda: None),
                ("hidden by the session logs", None, lambda: logs.hide(*garden), logs._hidden.clear)):
            with self.subTest(case):
                hide()
                if rule: lists.add("titles", rule)
                for name, text in self.readers().items():
                    self.assertNotIn("garden", text, name)
                    self.assertIn("orchard", text, name)
                if rule: lists.remove("titles", rule)
                undo()

    def test_each_session_is_judged_once_and_a_card_also_by_its_own_folder_and_title(self):
        self.watched().add("titles", "gardenproj")
        registry = self.server.registry
        for step in range(3):
            for name in ("orchard", "garden", "gone"):
                registry.ingest(claude("PostToolUseFailure", self.now + step + 1, session=name + "session", tool_name="Bash",
                                       cwd=str(self.state / "x" / (name + "proj"))))
        registry.forget_session("claude", "gonesession")
        rules, judged = self.server._session_rules, []
        def counted():
            hides = rules()
            return lambda row: judged.append(row["session_id"]) or hides(row)
        self.server._session_rules = counted
        self.now += 4
        snapshot, shown = session_judge(self.server)
        self.assertEqual(sorted(judged), ["gardensession", "gonesession", "orchardsession"])
        self.assertEqual({o["session_id"] for o in snapshot["outcomes"]}, {"orchardsession", "gonesession"})
        card = lambda name, **own: {"display_session": f"claude:{name}session", "source": "claude", "session_id": name + "session", **own}  # noqa: E731
        for row, seen in ((card("orchard", cwd="/x/orchardproj", title=None), True), (card("orchard", cwd="/x/gardenproj", title=None), False),
                          (card("orchard", cwd=None, title="rm gardenproj"), False), (card("garden", cwd="/x/orchardproj", title=None), False),
                          (card("late", cwd="/x/gardenproj", title=None), False), (card("late", cwd="/x/lateproj", title=None), True)):
            with self.subTest(row): self.assertEqual(shown(row), seen)
        # A command of a session that agentd started may run in another folder than the session's.
        self.server.sessions.sessions = {f"own:{name}": types.SimpleNamespace(cwd=f"/x/{name}proj") for name in ("orchard", "garden")}
        for name, seen in (("orchard", True), ("garden", False)):
            with self.subTest(name):
                self.assertEqual(shown({"display_session": "own:" + name, "source": "codex", "session_id": "own:" + name, "cwd": "/tmp", "title": None}), seen)

    def test_a_session_whose_first_words_the_lists_hide_stays_hidden_and_one_in_a_hidden_folder_until_the_rule_goes(self):
        lists = self.watched(); lists.add("titles", "payroll")
        self.server.session_logs = SessionLogs(lambda *_: None)
        def said(name, prompt, title=None):
            if title: self.server.registry.set_title(("claude", name), title)
            return self.server._log_hidden(claude("UserPromptSubmit", self.now, session=name, cwd="/x/" + name, prompt=prompt), prompt)
        self.assertEqual([said("words", "fix payroll"), said("words", "and now this"), said("payrollfolder", "hi"), said("orchardsession", "payroll", "tests")],
                         [True, True, True, False])
        lists.remove("titles", "payroll")
        self.assertEqual([said("words", "and now this"), said("payrollfolder", "hi")], [True, False])

    def test_a_hidden_session_that_has_the_focus_or_has_ended_is_named_by_no_reader(self):
        self.watched().add("titles", "gardenproj")
        self.server.registry.ingest(claude("Stop", self.now + 1, session="orchardsession", cwd=str(self.state / "x" / "orchardproj")))
        self.server.registry.ingest(claude("PreToolUse", self.now + 2, session="gardensession", cwd=str(self.state / "x" / "gardenproj"), tool_name="Bash"))
        self.assertEqual(self.shown(), set())
        self.server.registry.ingest(claude("Stop", self.now + 3, session="gardensession", cwd=str(self.state / "x" / "gardenproj")))
        self.assertEqual(self.shown(), set())
