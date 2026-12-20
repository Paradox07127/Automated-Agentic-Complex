"""The real reply of each agent, session, conversation, approval, task, trace, turn and say route with a response
schema fits it, as an in-process agentd on test_c6_fixtures' seed answers."""
import datetime
import io
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_c6_fixtures as c6  # noqa: E402  (as a module, so its tests are not collected again here)
from api.handler import Handler  # noqa: E402
from brain.codex_sync import CodexSync  # noqa: E402

TRACE = "5b0f3c1e-8a2d-4f6b-9c7e-1d2a3b4c5d6e"  # the trace test_c6_fixtures seeds
BUNDLE = {"version": "2026.12.1", "updated_at": "2026-12-01",
          "notices": [{"id": "n1", "title": "新版图鉴", "body": "补了三篇条目。", "level": "info"}],
          "entries": [{"id": "voice-setup", "title": "语音设置", "body": "打开设置。"}],
          "guides": [{"id": "first-run", "title": "第一次使用", "body": "跟着向导走。"}]}


class IP1bSchemaTest(unittest.TestCase):
    setUp, tearDown = c6.C6SchemaTest.setUp, c6.C6SchemaTest.tearDown
    seed, seed_day, seed_observation = c6.C6SchemaTest.seed, c6.C6SchemaTest.seed_day, c6.C6SchemaTest.seed_observation
    assert_schema = c6.C6SchemaTest.assert_schema
    seeded_arrays = {}

    def call(self, method, path, body=None, token=c6.UI):
        payload = b"" if body is None else json.dumps(body).encode()
        raw = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\nAuthorization: Bearer {token}\r\n"
               f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n").encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response) if response else None

    def answer(self, name, method, path, body=None, *, status=200, token=c6.UI, nonempty=()):
        """The reply to one request, after checking its status and that it fits schema name."""
        code, real = self.call(method, path, body, token)
        self.assertEqual((code, method, path), (status, method, path), real)
        with self.subTest(route=f"{method} {path}"):
            self.assert_schema(name, real, nonempty=nonempty)
        return real

    @property
    def agent(self):
        return self.server.character_agent

    def test_session_routes(self):
        sessions = self.server.sessions
        own = next(iter(sessions.sessions.values()))
        sessions.add_line(own, "assistant", "分组已核对")
        self.answer("sessions.json", "GET", "/sessions", nonempty=("sessions",))
        self.answer("session-lines.json", "GET", f"/sessions/{own.session_id}/lines", nonempty=("lines",))
        self.answer("session-lines.json", "GET", "/sessions/claude:s1/lines")  # an external session keeps no lines
        self.answer("session.json", "PUT", f"/sessions/{own.session_id}",
                    {"expected_version": own.revision, "title": "周报", "pinned": True})
        with patch.object(sessions, "message", return_value="started"):
            self.answer("session-command.json", "POST", f"/sessions/{own.session_id}/messages", {"text": "继续"},
                        status=202)
        started = SimpleNamespace(session_id="own:0123456789ab", state="starting")
        with patch.object(sessions, "create", return_value=started):
            self.answer("session-started.json", "POST", "/sessions",
                        {"target": "codex", "cwd": self.tmp.name, "prompt": "整理周报"}, status=201)
        self.answer("deleted.json", "DELETE", f"/sessions/{own.session_id}", {"expected_version": own.revision})

    def test_conversation_routes(self):
        created = self.answer("conversation.json", "POST", "/conversations", {"title": "新话题"}, status=201)
        ident = created["id"]
        renamed = self.answer("conversation.json", "PUT", f"/conversations/{ident}",
                              {"expected_version": created["revision"], "title": "改名"})
        self.answer("conversation-action.json", "POST", f"/conversations/{ident}/activate",
                    {"expected_version": renamed["revision"]})
        self.answer("conversation-action.json", "POST", f"/conversations/{ident}/messages", {"text": "静音"})
        self.agent.store.begin("chat-run", ident, self.server.character, 1)
        self.agent.store.finish("chat-run", "waiting_user")
        self.answer("conversation-action.json", "POST", f"/conversations/{ident}/cancel",
                    {"run_id": "chat-run", "generation": 1}, status=202)
        spare = self.answer("conversation.json", "POST", "/conversations", {}, status=201)
        self.answer("deleted.json", "DELETE", f"/conversations/{spare['id']}", {"expected_version": spare["revision"]})

    def test_say_command_and_accepted_line(self):
        self.answer("say.json", "POST", "/say", {"text": "静音"})
        ready = {"routes": {"chat": {"ready": True, "error": None, "backend": "codex"}}}
        with patch.object(self.agent, "public", return_value=ready), \
                patch.object(self.server, "_run_character_line"):
            self.answer("say.json", "POST", "/say", {"text": "帮我看看周报", "no_memory": True}, status=202)

    def test_approval_and_hook_routes(self):
        [pending] = self.answer("approvals.json", "GET", "/approvals", nonempty=("approvals",))["approvals"]
        self.answer("approval-decision.json", "POST", f"/approvals/{pending['request_id']}/decision",
                    {"decision": "allow", "generation": pending["generation"]})
        prompt = {"hook_event_name": "UserPromptSubmit", "session_id": "s1", "cwd": "/Users/demo/work/orbit"}
        self.answer("hook-claude.json", "POST", "/hook/claude", prompt, token=c6.HOOK)
        ask = {"hook_event_name": "PermissionRequest", "session_id": "s2", "cwd": "/Users/demo/work/orbit",
               "tool_name": "Bash", "tool_input": {"command": "git status"}}
        broker = self.server.broker

        def decide():
            for _ in range(200):
                waiting = [r for r in broker.pending() if r["session_id"] == "s2"]
                if waiting:
                    broker.decide(waiting[0]["request_id"], waiting[0]["generation"], "deny", None, "先别动")
                    return
                time.sleep(0.01)
        deciding = threading.Thread(target=decide)
        deciding.start()
        with patch.object(Handler, "_peer_closed", return_value=False):
            real = self.answer("hook-claude.json", "POST", "/hook/claude", ask, token=c6.HOOK)
        deciding.join(2)
        self.assertEqual(real["hookSpecificOutput"]["decision"]["behavior"], "deny")

    def test_task_commitment_focus_and_feedback_routes(self):
        self.server.tasks.create("b" * 32, "claude", self.tmp.name, "跑测试", "read_only")
        for state in ("approved", "running", "returned", "verifying", "needs_review"):
            self.server.tasks.transition("b" * 32, state)
        self.answer("task-review.json", "POST", f"/tasks/{'b' * 32}/accept")
        commitments = self.server.commitments
        [first] = commitments.list()
        self.answer("commitment.json", "POST", f"/commitments/{first['id']}/snooze", {"minutes": 10})
        due = commitments.add("交周报", time.time() - 1)["id"]
        triggered = commitments._move(due, "triggered", time.time())
        self.answer("commitment.json", "POST", f"/commitments/{due}/seen", {"revision": triggered["revision"]})
        self.answer("commitment.json", "POST", f"/commitments/{first['id']}/cancel")
        self.answer("focus.json", "POST", "/focus", {"minutes": 25})
        self.answer("focus.json", "DELETE", "/focus")
        self.server._proactive_lines.append("line-1")
        self.answer("feedback.json", "POST", "/feedback", {"line_id": "line-1", "value": "useful"})

    def test_interaction_turn_trace_and_annotation_routes(self):
        self.answer("gift.json", "POST", "/interaction/gift", {"action_id": "flower"}, status=202)
        with patch.object(self.server.spatial, "dancing", return_value=True):
            self.answer("tap.json", "POST", "/interaction/tap", {"count": 2})
        self.answer("turn-cancel.json", "POST", "/turn/cancel", {"reason": "client_cancel"}, status=202)
        self.answer("trace-events-received.json", "POST", "/trace/events", {"events": [{"kind": "nope"}]},
                    nonempty=("rejected",))
        self.answer("annotation-gone.json", "POST", "/annotations/gone", {"id": "note-1", "reason": "user"})
        self.answer("annotation-pressed.json", "POST", "/annotations/pressed", {"id": "note-1"})

    def test_codex_routes(self):
        fetched = {"manifest.json": {"version": BUNDLE["version"]}, "codex-bundle.json": BUNDLE}
        self.server.codex_sync = CodexSync(Path(self.tmp.name), "https://docs.invalid",
                                           fetcher=lambda url, size, timeout: json.dumps(fetched[url.rsplit("/", 1)[1]]).encode())
        self.answer("codex-updates.json", "GET", "/codex/updates")
        self.answer("codex-sync.json", "POST", "/codex/sync", {"force": True})
        self.answer("codex-sync.json", "POST", "/codex/sync")  # within the cooldown
        self.answer("codex-updates.json", "GET", "/codex/updates")

    def test_trace_routes(self):
        self.server.trace.emit("gate.decided", TRACE, turn_id="tr1", turn_generation=1, attrs={"decision": "speak"})
        self.answer("trace-events-page.json", "GET", "/trace/decisions", nonempty=("events",))
        self.answer("trace-events-page.json", "GET", "/trace/export", nonempty=("events",))
        self.answer("trace-turn.json", "GET", f"/trace/turns/{TRACE}", nonempty=("events",))

    def test_episode_routes(self):
        [episode] = [e for e in self.server.episodes.day(datetime.date.today()) if e["run_id"] == "native-extract"]
        self.answer("episode-evidence.json", "GET", f"/episodes/{episode['id']}/evidence")
        self.answer("episode-deleted.json", "DELETE", f"/episodes/{episode['id']}")

    def test_agent_run_routes(self):
        store = self.agent.store
        store.item({"run_id": "run-1", "item_id": "item-1", "seq": 1, "kind": "assistant_text", "status": "completed",
                    "text": "周报已整理"})
        self.answer("agent-runs.json", "GET", "/agent/runs", nonempty=("runs",))
        self.answer("agent-run-items.json", "GET", "/agent/runs/run-1/items", nonempty=("items",))
        store.begin("live-run", self.params["conversation_id"], self.server.character, 1)
        store.finish("live-run", "waiting_user")
        self.answer("agent-run-cancel.json", "POST", "/agent/runs/live-run/cancel", {"generation": 1}, status=202)

    def test_agent_scope_and_artifact_routes(self):
        scope = self.answer("agent-scope.json", "POST", "/agent/scopes", {"roots": [self.tmp.name]}, status=201)
        workspace = self.agent.workspace
        store = self.agent.store
        store.begin("write-run", self.params["conversation_id"], self.server.character, 1, scope["scope_id"])
        workspace.write_artifact(scope["scope_id"], "write-run", "notes.md", "第一版")
        workspace.write_artifact(scope["scope_id"], "write-run", "notes.md", "第二版", expected_version=1)
        self.answer("agent-artifact.json", "POST", "/agent/artifacts/revert",
                    {"run_id": "write-run", "path": "notes.md", "expected_version": 2})
        self.answer("agent-scopes.json", "GET", "/agent/scopes", nonempty=("scopes",))
        self.answer("agent-scope-revoked.json", "POST", f"/agent/scopes/{scope['scope_id']}/revoke", {})

    def test_agent_task_and_delivery_routes(self):
        deliveries = self.agent.deliveries
        delivery = deliveries.list(cursor=None, limit=50)["deliveries"][0]
        # The delivered task, not the first row: the seeded job and task may share a created_at clock tick.
        task = delivery["canonical_task_id"]
        self.answer("agent-task.json", "GET", f"/agent/tasks/{task}")
        self.answer("agent-task.json", "GET", f"/agent/tasks/{task}/steps")
        self.answer("agent-task-files.json", "GET", f"/agent/tasks/{task}/files")
        self.answer("agent-deliveries.json", "GET", "/agent/deliveries", nonempty=("deliveries",))
        self.answer("agent-delivery.json", "POST", f"/agent/deliveries/{delivery['delivery_id']}/opened",
                    {"artifact_id": delivery["artifacts"][0]["artifact_id"]})
        self.answer("agent-delivery.json", "POST", f"/agent/deliveries/{delivery['delivery_id']}/presented",
                    {"expected_revision": delivery["revision"], "generation": delivery["generation"]})
        delivery = deliveries.get(delivery["delivery_id"])
        self.answer("agent-task-decision.json", "POST", f"/agent/tasks/{task}/accept",
                    {"expected_revision": delivery["revision"], "generation": delivery["generation"],
                     "delivery_id": delivery["delivery_id"]})

    def test_agent_goal_job_and_interaction_routes(self):
        goal = self.answer("agent-goal.json", "POST", "/agent/goals", {"title": "月报", "objective": "每月整理"},
                           status=201)
        self.answer("agent-goal.json", "POST", f"/agent/goals/{goal['goal_id']}",
                    {"expected_version": goal["revision"], "state": "paused"})
        job = self.agent.jobs.store.list()[0]
        self.answer("agent-job.json", "GET", f"/agent/jobs/{job['job_id']}")
        # Its run holds a character task, so cancelling the task cancels the job.
        self.agent.store.begin(job["run_id"], job["conversation_id"], self.server.character, 0)
        self.agent.store.checkpoint(job["run_id"], "c" * 32, {})
        self.server.tasks.create("c" * 32, "character", self.tmp.name, "整理提交", "workspace_write")
        for state in ("approved", "running"):
            self.server.tasks.transition("c" * 32, state)
        self.answer("character-task.json", "POST", f"/tasks/{'c' * 32}/cancel", {}, status=202)
        self.answer("agent-job-action.json", "POST", f"/agent/jobs/{job['job_id']}/cancel", {}, status=202)
        ready = {"routes": {"background": {"ready": True, "error": None, "backend": "codex"}}}
        with patch.object(self.agent, "_auto_select"), patch.object(self.agent, "public", return_value=ready), \
                patch.object(self.agent.jobs, "start"):
            self.answer("agent-job.json", "POST", "/agent/jobs", {"title": "整理周报", "text": "整理本周提交"}, status=202)
        [question] = self.agent.interactions.list()
        self.answer("agent-interaction-action.json", "POST",
                    f"/agent/interactions/{question['request_id']}/dismiss", {"expected_version": question["revision"]})

    def test_task_understanding_and_web_search_routes(self):
        status, context = self.call("GET", "/task-understanding")
        self.assertEqual(status, 200)
        hypothesis = next(h for h in context["hypotheses"] if h.get("state") != "rejected")
        self.answer("task-understanding-correction.json", "POST", f"/task-understanding/{hypothesis['id']}/correct",
                    {"revision": hypothesis.get("revision", 1), "action": "correct", "text": "修复 CI 的渲染测试"})
        self.answer("agent-web-search.json", "PUT", "/agent/web-search",
                    {"provider": "searxng", "url": "http://127.0.0.1:8888"})


if __name__ == "__main__":
    unittest.main()
