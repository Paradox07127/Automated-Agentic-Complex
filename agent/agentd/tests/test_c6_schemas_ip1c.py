"""The real success bodies of the context, observation, memory, settings and integration writes fit the response schemas
route_registry names; the GET routes are checked in test_c6_fixtures."""
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from route_registry import REGISTRY, reads_no_body  # noqa: E402
import test_c6_fixtures as c6  # noqa: E402  the module: its imported class would run its tests here too
from test_route_registry import matches  # noqa: E402


class WriteBodiesTest(unittest.TestCase):
    def setUp(self):
        self.fixture = c6.C6SchemaTest("test_get_bodies_match_schemas")
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.fixture.seed_reads()
        self.server = self.fixture.server

    def call(self, method, path, body=None, token=c6.UI, status=200):
        """The body of a request that must answer status, after checking it against its route's response schema."""
        route = next(r for r in REGISTRY if r.method == method and matches(r.path, path.split("?")[0]))
        if body is None and method != "DELETE" and not reads_no_body(route, path.split("?")[0]):
            body = {}
        code, reply = self.fixture.send(method, path, token, body)
        self.assertEqual(code, status, (method, path, reply))
        self.fixture.assert_schema(route.response, reply, nonempty=())
        return reply

    def test_memory_writes(self):
        fact = self.fixture.params["fact_id"]
        added = self.call("POST", "/memory/facts", {"text": "喜欢咖啡", "kind": "preference"}, status=201)
        self.assertEqual(self.call("POST", "/memory/facts", {"text": "喜欢咖啡", "kind": "preference"}),
                         {"fact_id": added["fact_id"], "reinforced": True})
        candidate = self.server.memory.candidates()[0]
        self.call("POST", f"/memory/facts/{candidate['fact_id']}/confirm", {"expected_version": candidate["version"]})
        other = self.server.memory.add("周报周五交", "inferred_hypothesis", state="candidate")
        self.call("POST", f"/memory/facts/{other}/reject", {"expected_version": 1})
        self.call("PUT", f"/memory/facts/{fact}/locked", {"locked": True})
        self.call("PUT", f"/memory/facts/{fact}/quiet", {"quiet": True})
        self.call("PATCH", f"/memory/facts/{fact}", {"text": "回答先给结论再展开", "expected_version": 1})
        self.call("PUT", "/memory/paused", {"paused": False})
        task = self.fixture.get("/memory/tasks/task-hostlink", c6.UI)[1]["task"]
        self.call("PATCH", "/memory/tasks/task-hostlink", {"expected_revision": task["revision"], "status": "done"})
        cascade = ",".join(self.fixture.get(f"/memory/facts/{fact}/cascade", c6.UI)[1]["fact_ids"])
        self.call("DELETE", f"/memory/facts/{fact}?expected_version=2&cascade={cascade}")
        self.call("DELETE", "/memory?scope=history")

    def test_context_inputs(self):
        now = time.time()
        front = {"window_id": 101, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "diagnostics.ts"}
        self.call("POST", "/user/coarse", {"ts": now, "idle_s": 1, "input": {"keys_10s": 3}})
        self.call("POST", "/context/attention", {"ts": now, "idle_s": 0.0, "front": front, "mouse": None})
        self.call("POST", "/context/events", {"events": [{"ts": now, "kind": "focus", "app": "Code"}, {"kind": "key"}]})
        self.call("POST", "/context/timeline", {"records": [{"ts": now, "kind": "window", "app": "Code"}]})
        self.call("POST", "/context/browser", {"type": "heartbeat", "ts": now, "url_host": "github.com",
                                               "title": "CI results"}, token=c6.HOOK)
        self.call("POST", "/context/text", {"window_id": 101, "app": "Code", "text": "export function diagnostics() {}",
                                            "source": "ax"}, status=202)
        request_id = self.server.capture._request(101, "image", "look")
        self.call("POST", "/context/image", {"request_id": request_id, "window_id": 101, "error": "permission_denied"})
        self.call("PUT", "/context/activity", {"activity": "editing_code", "minutes": 30})
        self.call("PUT", "/context/activity", {"activity": None})
        self.call("DELETE", "/context/items/view")
        self.call("POST", "/context/privacy/sync", {"revoke": ["page_text"], "dry_run": True})
        self.call("POST", "/context/privacy/sync", {})
        self.call("POST", "/desktop/sessions/seen", {"session_id": "s1"})
        self.call("DELETE", "/observation?range=15m")
        self.call("DELETE", "/attention")

    def test_observation_and_blacklist_settings(self):
        brief = self.fixture.params["brief_id"]
        self.call("POST", "/observation/briefs/settings", {"minute": 600})
        self.call("POST", "/observation/briefs", {"period": "daily"}, status=202)
        self.call("DELETE", f"/observation/briefs/{brief}")
        self.call("PUT", "/observation/paused", {"minutes": 5})
        self.call("PUT", "/observation/paused", {"minutes": 0})
        self.call("PUT", "/observation/quiet", {"until": self.server.clock() + 600})
        self.call("PUT", "/observation/quiet", {"until": None})
        self.call("PUT", "/observation/meeting", {"on": True})
        self.call("PUT", "/proactive/settings", {"quiet_enabled": True, "quiet_ranges": [[1320, 420]]})
        self.call("POST", "/blacklist", {"field": "app_names", "value": "Slack", "delete_existing": True})
        self.call("POST", "/blacklist", {"list": "allow", "field": "domains", "value": "github.com"})
        self.call("DELETE", "/blacklist", {"field": "app_names", "value": "Slack"})
        self.call("POST", "/blacklist/defaults")
        self.call("POST", "/blacklist/mode", {"mode": "deny"})

    def test_schedules(self):
        created = self.call("POST", "/schedules", {"title": "周报", "instruction": "整理本周提交",
                                                   "trigger": {"kind": "daily", "at": "09:00", "weekdays": [1, 2, 3]}},
                            status=201)
        ident = created["schedule"]["schedule_id"]
        self.call("PUT", f"/schedules/{ident}", {"enabled": True})
        self.call("POST", f"/schedules/{ident}/run", status=202)
        self.call("DELETE", f"/schedules/{ident}")

    def test_integration_writes(self):
        due = time.time() + 3600
        self.call("POST", "/integration/notify", {"text": "构建完成", "source": "codex"}, token=c6.INTEGRATION)
        self.call("POST", "/integration/say", {"text": "部署好了"}, token=c6.INTEGRATION)
        self.call("POST", "/integration/motion", {"phrase": "nods her head", "seconds": 2}, token=c6.INTEGRATION)
        self.call("POST", "/integration/reminders", {"text": "交周报", "due_at": due}, token=c6.INTEGRATION, status=202)
        self.call("POST", "/integration/memory", {"text": "用户偏好深色主题", "kind": "preference"}, token=c6.INTEGRATION,
                  status=201)
        self.server.hook_files = {"claude": Path(self.fixture.tmp.name) / "claude-settings.json"}
        self.call("POST", "/integrations/hooks/disconnect", {"target": "claude"})

    def test_model_writes(self):
        self.call("POST", "/model/settings", {"provider": "anthropic", "model": "claude-haiku-5-5"})
        self.call("POST", "/model/chatgpt/cancel")
        profile = self.server.models.auth.state()["profiles"][0]["id"]
        self.call("POST", "/model/chatgpt/select", {"profile_id": profile})
        self.call("POST", "/model/chatgpt/logout", {"profile_id": profile})

    def test_settings_changed_and_reset(self):
        self.call("POST", "/settings/changed", {"ui_language": "zh-Hans"})
        self.call("POST", "/reset", {"confirm": "delete all local data"})


if __name__ == "__main__":
    unittest.main()
