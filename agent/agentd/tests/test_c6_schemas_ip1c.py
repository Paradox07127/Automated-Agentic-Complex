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

from route_registry import REGISTRY  # noqa: E402
import test_c6_fixtures as c6  # noqa: E402  the module: its imported class would run its tests here too
from test_route_registry import matches  # noqa: E402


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
        route = next(r for r in REGISTRY if r.method == method and matches(r.path, path.split("?")[0]))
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
        other = self.server.memory.add("周报周五交", "inferred_hypothesis", state="candidate")
        self.call("POST", f"/memory/facts/{other}/reject", {"expected_version": 1})
        self.call("PATCH", f"/memory/facts/{fact}", {"text": "回答先给结论再展开", "expected_version": 1})
        cascade = ",".join(self.fixture.get(f"/memory/facts/{fact}/cascade", c6.UI)[1]["fact_ids"])
        self.call("DELETE", f"/memory/facts/{fact}?expected_version=2&cascade={cascade}")
        self.call("DELETE", "/memory?scope=history")
        [episode] = [e for e in self.server.episodes.day(datetime.date.today()) if e["run_id"] == "native-extract"]
        self.call("DELETE", f"/episodes/{episode['id']}")

    def test_context_inputs(self):
        now = time.time()
        front = {"window_id": 101, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "diagnostics.ts"}
        self.call("POST", "/user/coarse", {"ts": now, "idle_s": 0.0, "window": {"front": front, "mouse": None}})
        self.call("POST", "/context/events", {"events": [{"ts": now, "kind": "focus", "app": "Code"}, {"kind": "key"}]})
        self.call("POST", "/context/timeline", {"records": [{"ts": now, "kind": "window", "app": "Code"}]})
        self.call("POST", "/context/browser", {"type": "heartbeat", "ts": now, "url_host": "github.com",
                                               "title": "CI results"}, token=c6.HOOK)
        self.call("POST", "/context/text", {"window_id": 101, "app": "Code", "text": "export function diagnostics() {}",
                                            "source": "ax"}, status=202)
        request_id = self.server.capture._request(101, "image", "look")
        self.call("POST", "/context/image", {"request_id": request_id, "window_id": 101, "error": "permission_denied"})
        self.call("DELETE", "/observation?range=15m")

    def test_blacklist_settings(self):
        self.call("POST", "/blacklist", {"field": "app_names", "value": "Slack", "delete_existing": True})
        self.call("POST", "/blacklist", {"list": "allow", "field": "domains", "value": "github.com"})
        self.call("DELETE", "/blacklist", {"field": "app_names", "value": "Slack"})
        self.call("POST", "/blacklist/defaults")
        self.call("POST", "/blacklist/mode", {"mode": "deny"})

    def test_schedules_and_integrations(self):
        created = self.call("POST", "/schedules", {"title": "周报", "instruction": "整理本周提交",
                                                   "trigger": {"kind": "daily", "at": "09:00", "weekdays": [1, 2, 3]}},
                            status=201)
        ident = created["schedule"]["schedule_id"]
        self.call("PUT", f"/schedules/{ident}", {"enabled": True})
        self.call("POST", f"/schedules/{ident}/run", status=202)
        self.call("DELETE", f"/schedules/{ident}")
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
        commitments = self.server.commitments
        [first] = commitments.list()
        self.call("POST", f"/commitments/{first['id']}/snooze", {"minutes": 10})
        due = commitments.add("交周报", time.time() - 1)["id"]
        triggered = commitments._move(due, "triggered", time.time())
        self.call("POST", f"/commitments/{due}/seen", {"revision": triggered["revision"]})
        self.call("POST", f"/commitments/{first['id']}/cancel")
        self.server._proactive_lines.append("line-1")
        self.call("POST", "/feedback", {"line_id": "line-1", "value": "useful"})
        hypothesis = next(h for h in self.fixture.get("/task-understanding", c6.UI)[1]["hypotheses"] if h.get("state") != "rejected")
        self.call("POST", f"/task-understanding/{hypothesis['id']}/correct",
                  {"revision": hypothesis.get("revision", 1), "action": "correct", "text": "修复 CI 的渲染测试"})

    def test_agent_runs_and_files(self):
        root, store = self.fixture.tmp.name, self.agent.store
        conversation, character = self.fixture.params["conversation_id"], self.server.character
        store.begin("live-run", conversation, character, 1)
        store.finish("live-run", "waiting_user")
        self.call("POST", "/agent/runs/live-run/cancel", {"generation": 1}, status=202)
        scope = self.call("POST", "/agent/scopes", {"roots": [root]}, status=201)["scope_id"]
        store.begin("write-run", conversation, character, 1, scope)
        self.agent.workspace.write_artifact(scope, "write-run", "notes.md", "第一版")
        self.agent.workspace.write_artifact(scope, "write-run", "notes.md", "第二版", expected_version=1)
        self.call("POST", "/agent/artifacts/revert", {"run_id": "write-run", "path": "notes.md", "expected_version": 2})
        self.call("POST", f"/agent/scopes/{scope}/revoke")
        [question] = self.agent.interactions.list()
        self.call("POST", f"/agent/interactions/{question['request_id']}/dismiss", {"expected_version": question["revision"]})

    def test_an_answered_approval_of_a_file_edit(self):
        store, interactions = self.agent.store, self.agent.interactions
        store.begin("edit-run", self.fixture.params["conversation_id"], self.server.character, 1)
        preview = {"source": "agentd", "title": "Edit notes.md", "kind": "edit",
                   "raw_input": {"path": "/Users/demo/work/orbit/notes.md", "lines": [1, 2]}}
        allowed = []
        asking = threading.Thread(target=lambda: allowed.append(interactions.approve(
            "edit-run", preview, valid=lambda: True, character_id=self.server.character)))
        asking.start()
        self.addCleanup(asking.join, 5)
        self.addCleanup(interactions.close)
        deadline = time.monotonic() + 5
        while not (cards := [r for r in interactions.list() if r["kind"] == "approval"]) and time.monotonic() < deadline:
            time.sleep(0.01)
        [card] = cards
        self.assertIn(card["request_id"], [r["request_id"] for r in self.call("GET", "/agent/interactions")["requests"]])
        self.call("POST", f"/agent/interactions/{card['request_id']}/answer",
                  {"expected_version": card["revision"], "answers": {"decision": ["allow"]}})
        asking.join(5)
        self.assertEqual(allowed, [None])  # a refusal raises

    def test_tasks_and_deliveries(self):
        tasks = self.server.tasks
        for ident, target, states in (("b" * 32, "claude", ("approved", "running", "returned", "verifying", "needs_review")),
                                      ("c" * 32, "character", ("approved", "running"))):
            tasks.create(ident, target, self.fixture.tmp.name, "跑测试", "read_only")
            for state in states:
                tasks.transition(ident, state)
        self.call("POST", f"/tasks/{'b' * 32}/accept")
        job = self.agent.jobs.store.list()[0]  # its run holds the character task
        self.agent.store.begin(job["run_id"], job["conversation_id"], self.server.character, 0)
        self.agent.store.checkpoint(job["run_id"], "c" * 32, {})
        self.call("POST", f"/tasks/{'c' * 32}/cancel", status=202)
        deliveries = self.agent.deliveries
        delivery = deliveries.list(cursor=None, limit=50)["deliveries"][0]
        path = f"/agent/deliveries/{delivery['delivery_id']}"
        self.call("POST", path + "/opened", {"artifact_id": delivery["artifacts"][0]["artifact_id"]})
        delivery = deliveries.get(delivery["delivery_id"])
        self.call("POST", f"/agent/tasks/{delivery['canonical_task_id']}/accept",
                  {"expected_revision": delivery["revision"], "generation": delivery["generation"],
                   "delivery_id": delivery["delivery_id"]})


if __name__ == "__main__":
    unittest.main()
