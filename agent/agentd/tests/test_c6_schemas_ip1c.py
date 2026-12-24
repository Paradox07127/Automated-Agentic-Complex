"""The real success bodies of the writes test_c6_fixtures' random bodies get no success from fit the response schemas
route_registry names."""
import datetime
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.schema import first_problem  # noqa: E402
from route_registry import REGISTRY  # noqa: E402
import test_c6_fixtures as c6  # noqa: E402  the module: its imported class would run its tests here too
from test_route_registry import matches  # noqa: E402


class LimitTest(unittest.TestCase):
    """The limits only the request schema holds: the code behind these routes counts on them."""

    def edges(self, path, body, fits, refused):
        schema = c6.REQUEST_SCHEMAS[next(r.request for r in REGISTRY if r.path == path and r.request)]
        for change in fits:
            self.assertIsNone(first_problem(schema, {**body, **change}), (path, change))
        for change in refused:
            self.assertIsNotNone(first_problem(schema, {**body, **change}), (path, change))

    def test_the_last_value_each_limit_takes_and_the_first_it_refuses(self):
        self.edges("/avatar/looks/receipts", {"request_id": "a", "ok": True, "appearance": None, "values": {}},
                   [{"request_id": "a" * 64}, {"appearance": "a" * 64}, {"values": {"a" * 64: 1}}],
                   [{"request_id": ""}, {"request_id": "a" * 65}, {"appearance": ""}, {"values": {"": 1}},
                    {"values": {str(i): 1 for i in range(65)}}])
        self.edges("/play/blackjack/receipts", {"request_id": "0" * 16, "seq": 1, "ok": True}, [{}],
                   [{"request_id": "0" * 15}, {"request_id": "0" * 16 + "\n"}, {"seq": 0}, {"reason": "a" * 201}])
        self.edges("/motions/generate", {"request_id": "mr-" + "0" * 16, "behavior_id": "b", "kind": "turn", "seconds": 1,
                                         "geometry": {"yaw": 1}}, [{"seconds": 10}, {"behavior_id": "b" * 64}],
                   [{"seconds": 0.9}, {"seconds": 10.1}, {"behavior_id": ""}, {"behavior_id": "好" * 22}])
        self.edges("/motions/try", {"prompt": "a"}, [{"prompt": "a" * 300}],
                   [{"prompt": " "}, {"prompt": "a" * 301}, {"seconds": 0.9}, {"seconds": 10.1}])
        self.edges("/mocap/capture", {"video_path": "/a"}, [{"max_seconds": 0.5}, {"max_seconds": 30}],
                   [{"video_path": " "}, {"max_seconds": 0.4}, {"max_seconds": 30.1}])
        self.edges("/interaction/tap", {}, [{"count": 1}, {"count": 20}], [{"count": 0}, {"count": 21}])
        self.edges("/agent/web-search", {}, [{"key": ""}, {"key": "a" * 4096}], [{"key": "a" * 4097}])

    def test_each_phase_of_live_input_takes_its_own_mode_and_keys(self):
        line = {"text": "a", "bounds": {"x": 0, "y": 0, "width": 1, "height": 1}}
        self.edges("/live/input", {"session_id": "a", "mode": "auto"},
                   [{"phase": "panel"}, {"phase": "end", "request_id": "r"}, {"phase": "presence", "mode": "ask"},
                    {"phase": "aside", "mode": "act", "token": "t"}, {"phase": "confirm", "token": "t", "text": "a" * 4000},
                    {"phase": "evidence", "token": "t", "seq": 1, "lines": [line] * 800},
                    {"phase": "draft_begin", "draft_id": "d"}, {"phase": "draft_begin", "draft_id": "d", "unbound": True},
                    {"phase": "text", "text": "a" * 2000}, {"phase": "text", "text": "a", "draft_id": "d", "request_id": "r"}],
                   [{"phase": "other"}, {"phase": "panel", "token": "t"}, {"phase": "presence"}, {"phase": "confirm"},
                    {"phase": "confirm", "token": "t", "text": ""}, {"phase": "confirm", "token": "t", "text": "\ud800"},
                    {"phase": "confirm", "token": "t", "text": "好" * 1366}, {"phase": "interrupt"},
                    {"phase": "evidence", "token": "t", "seq": 1, "lines": [line] * 801},
                    {"phase": "evidence", "token": "t", "seq": 1, "lines": [{**line, "bounds": {**line["bounds"], "width": 0}}]},
                    {"phase": "draft_ready", "draft_id": "d", "mode": "act"}, {"phase": "text", "text": " "},
                    {"phase": "text", "text": "a" * 2001}, {"phase": "text", "text": "a", "draft_id": "d"},
                    {"phase": "text", "mode": "ask", "text": "a", "draft_id": "d", "request_id": "r"}])


class WriteBodiesTest(unittest.TestCase):
    def setUp(self):
        self.fixture = c6.C6SchemaTest("test_get_bodies_match_schemas")
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.fixture.seed_reads()
        self.server, self.agent = self.fixture.server, self.fixture.server.character_agent

    def call(self, method, path, body=None, token=c6.UI, status=200):
        """The body of a request that must answer status, after checking it against its route's response schema."""
        route = next(r for r in REGISTRY if r.method == method and matches(r, path.split("?")[0]))
        if body is None and method not in ("GET", "DELETE"):
            body = {}
        code, reply = self.fixture.send(method, path, token, body)
        self.assertEqual(code, status, (method, path, reply))
        self.fixture.assert_schema(route.response, reply, nonempty=())
        return reply

    def test_memory_writes(self):
        fact = self.fixture.params["fact_id"]
        for status in (201, 200):  # added, then the same fact again
            self.call("POST", "/memory/facts", {"text": "喜欢咖啡", "kind": "preference"}, status=status)
        self.call("PATCH", f"/memory/facts/{fact}", {"text": "回答先给结论再展开", "expected_version": 1})
        self.call("DELETE", f"/memory/facts/{fact}?expected_version=2")
        self.call("DELETE", "/memory?scope=history")
        [episode] = [e for e in self.server.episodes.day(datetime.date.today()) if e["run_id"] == "native-extract"]
        self.call("DELETE", f"/episodes/{episode['id']}")

    def test_context_inputs(self):
        now = time.time()
        front = {"window_id": 101, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "diagnostics.ts"}
        self.call("POST", "/user/coarse", {"ts": now, "idle_s": 0.0, "window": {"front": front, "mouse": None}})
        self.call("POST", "/context/timeline", {"records": [{"ts": now, "kind": "window", "app": "Code"}, {"kind": "key"}]})
        self.call("POST", "/context/text", {"window_id": 101, "app": "Code", "text": "export function diagnostics() {}",
                                            "source": "ax"}, status=202)
        request_id = self.server.capture._request(101, "image", "look")
        self.call("POST", "/context/image", {"request_id": request_id, "window_id": 101, "error": "permission_denied"})
        self.call("DELETE", "/observation?range=15m")

    def test_blacklist_settings(self):
        self.call("POST", "/blacklist", {"field": "app_names", "value": "Slack", "delete_existing": True})
        self.call("POST", "/blacklist", {"field": "titles", "value": "工资", "delete_existing": False})
        self.call("DELETE", "/blacklist", {"field": "app_names", "value": "Slack"})
        self.call("POST", "/blacklist/defaults")

    def test_timed_work_and_integrations(self):
        created = self.call("POST", "/timed", {"does": "work", "text": "周报", "instruction": "整理本周提交", "clock": "09:00",
                                               "days": [1, 2, 3]}, status=201)
        ident = created["entry"]["id"]
        self.call("PUT", f"/timed/{ident}", {"clock": "10:00"})
        with patch.object(type(self.agent.engine), "_pi_available", return_value=True):
            self.call("POST", f"/timed/{ident}/run", status=202)
        self.call("DELETE", f"/timed/{ident}")
        self.call("POST", "/integration/motion", {"phrase": "nods her head", "seconds": 2}, token=c6.INTEGRATION)
        self.call("POST", "/integration/reminders", {"text": "交周报", "due_at": time.time() + 3600}, token=c6.INTEGRATION,
                  status=202)
        self.server.hook_files = {"claude": Path(self.fixture.tmp.name) / "claude-settings.json"}
        self.call("POST", "/integrations/hooks/disconnect", {"target": "claude"})

    def test_sessions_and_conversations(self):
        sessions = self.server.sessions
        own = next(iter(sessions.sessions.values()))
        path = f"/sessions/{own.session_id}"
        with patch.object(sessions, "message", return_value="started"):
            self.call("POST", path + "/messages", {"text": "继续"}, status=202)
        started = SimpleNamespace(session_id="own:0123456789ab", state="starting")
        with patch.object(sessions, "create", return_value=started):
            self.call("POST", "/sessions", {"target": "codex", "cwd": self.fixture.tmp.name, "prompt": "整理周报"}, status=201)
        self.call("DELETE", path, {"expected_version": own.revision})
        created = self.call("POST", "/conversations", {"title": "新话题"}, status=201)
        path = f"/conversations/{created['id']}"
        renamed = self.call("PUT", path, {"expected_version": created["revision"], "title": "改名"})
        self.call("POST", path + "/activate", {"expected_version": renamed["revision"]})
        self.call("POST", path + "/messages", {"text": "静音"})
        self.agent.store.begin("chat-run", created["id"], self.server.character, 1)
        self.agent.store.finish("chat-run", "waiting_user")
        self.call("POST", path + "/cancel", {"run_id": "chat-run", "generation": 1}, status=202)
        spare = self.call("POST", "/conversations", {}, status=201)
        self.call("DELETE", f"/conversations/{spare['id']}", {"expected_version": spare["revision"]})

    def test_approvals_reminders_and_corrections(self):
        pending = self.fixture.get("/approvals", c6.UI)[1]["approvals"][0]
        self.call("POST", f"/approvals/{pending['request_id']}/decision",
                  {"decision": "allow", "generation": pending["generation"]})
        timed = self.server.timed
        first = next(item["id"] for item in timed.list() if item["text"] == "提醒喝水")
        self.call("POST", f"/timed/{first}/snooze", {"minutes": 10})
        timed.clock = lambda: time.time() + 700
        [due] = timed.due()[0] or timed.due()[1]
        self.call("POST", f"/timed/{first}/seen", {"revision": due["revision"]})
        self.call("POST", f"/timed/{first}/complete")
        self.server.proactive_log.shown("line-1", "thought", "comment", None, "x", None, None, time.time())
        self.call("POST", "/feedback", {"line_id": "line-1", "value": "useful"})
        [task] = self.fixture.get("/task-understanding", c6.UI)[1]["tasks"]
        self.call("POST", f"/task-understanding/{task['id']}/correct",
                  {"revision": task["revision"], "action": "correct", "text": "修复 CI 的渲染测试"})

    def test_agent_runs_and_files(self):
        root, store = self.fixture.tmp.name, self.agent.store
        conversation, character = self.fixture.params["conversation_id"], self.server.character
        store.begin("live-run", conversation, character, 1)
        store.finish("live-run", "waiting_user")
        self.call("POST", "/agent/runs/live-run/cancel", {"generation": 1}, status=202)
        scope = self.call("POST", "/agent/scopes", {"roots": [root]}, status=201)["scope_id"]
        store.begin("write-run", conversation, character, 1, scope)
        self.agent.workspace.write_artifact(scope, "write-run", "notes.md", "第一版")
        self.agent.workspace.write_artifact(scope, "write-run", "notes.md", "第二版")
        self.call("POST", "/agent/artifacts/revert", {"run_id": "write-run", "path": "notes.md"})
        self.call("POST", f"/agent/scopes/{scope}/revoke")
        [question] = self.agent.interactions.list()
        self.call("POST", f"/agent/interactions/{question['request_id']}/dismiss", {"expected_version": question["revision"]})

    def test_an_answered_approval_of_her_own_file_edit(self):
        self.agent.store.begin("edit-run", self.fixture.params["conversation_id"], self.server.character, 1)
        answers = []
        asking = threading.Thread(target=lambda: answers.append(self.agent.approvals.ask(
            "edit-run", "edit", "path: /Users/demo/work/orbit/notes.md", title="Edit notes.md", valid=lambda: True)))
        before = {card["request_id"] for card in self.server.broker.pending()}
        asking.start()
        self.addCleanup(asking.join, 5)
        self.addCleanup(self.agent.approvals.cancel)
        deadline = time.monotonic() + 5
        listed = lambda: [c for c in self.call("GET", "/approvals")["approvals"] if c["request_id"] not in before]
        while not (cards := listed()) and time.monotonic() < deadline:
            time.sleep(0.01)
        [card] = cards
        self.call("POST", f"/approvals/{card['request_id']}/decision", {"generation": card["generation"], "decision": "deny", "message": "放到草稿里"})
        asking.join(5)
        self.assertEqual(answers, [("denied", "放到草稿里")])

    def test_tasks_and_deliveries(self):
        tasks = self.server.tasks
        tasks.create("c" * 32, "character", self.fixture.tmp.name, "跑测试", "read_only")
        for state in ("approved", "running"):
            tasks.transition("c" * 32, state)
        job = self.agent.jobs.store.list()[0]  # its run holds the character task
        self.agent.store.begin(job["run_id"], job["conversation_id"], self.server.character, 0)
        self.agent.store.checkpoint(job["run_id"], "c" * 32, {})
        self.call("POST", f"/tasks/{'c' * 32}/cancel", status=202)
        deliveries = self.agent.deliveries
        delivery = deliveries.list(cursor=None, limit=50)["deliveries"][0]
        path = f"/agent/deliveries/{delivery['delivery_id']}"
        self.call("POST", path + "/opened", {"artifact_id": delivery["artifacts"][0]["artifact_id"]})


if __name__ == "__main__":
    unittest.main()
