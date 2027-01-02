"""The ACP link against the scripted fake agent."""
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

from runner_fixture import Link
from character_agent.harness.acp_runner import AcpRunner
from character_agent.harness.tool_bridge import BridgeServer


class AcpModelTest(unittest.IsolatedAsyncioTestCase):
    async def test_an_unavailable_model_reports_the_model_that_answered(self):
        runner = AcpRunner({"model": "removed"}, {})
        runner.init_reply = {}
        runner.client = AsyncMock(cwd=".")
        runner.client.request.side_effect = [
            {"sessionId": "s", "configOptions": [{"id": "model", "type": "select", "category": "model",
                "currentValue": "small", "options": [{"value": "small", "name": "Small"}]}]},
            {"stopReason": "end_turn"}]
        events = []
        runner.emit = events.append
        with patch.object(BridgeServer, "start"):
            await runner.initialize({"tools": [], "system_prompt": ""})
        runner.active = {"id": "run", "cancelled": False}
        await runner.run({"prompt": "Hello"})
        ready, result = events
        self.assertTrue(result["success"])
        self.assertFalse(ready["model_applied"])
        self.assertEqual((ready["model"], result["model"]), ("Small", "Small"))

    async def test_a_run_costs_what_it_adds_to_the_cost_of_the_session(self):
        runner, events = AcpRunner({}, {}), []
        runner.session_id, runner.emit, runner.client = "s", events.append, AsyncMock()
        def spent(used, amount, currency="USD"):
            runner.agent_notification("session/update", {"sessionId": "s", "update": {
                "sessionUpdate": "usage_update", "used": used, "size": 100, "cost": {"amount": amount, "currency": currency}}})
        for told in (((10, 0.25),), ((20, 1.0), (30, 9.0, "credits")), ()):
            async def answer(*_, told=told, **__):
                for notice in told:
                    spent(*notice)
                return {"stopReason": "end_turn"}
            runner.client.request.side_effect = answer
            runner.active = {"id": "run", "cancelled": False}
            await runner.run({"prompt": "Hello"})
            runner.active = None
        spent(40, 1.5)
        self.assertEqual([(e["context_tokens"], e["cost_usd"]) for e in events], [(10, 0.25), (30, 0.75), (30, None)])
        self.assertEqual(runner.cost_usd, 1.5)


class AcpRunnerTest(unittest.TestCase):
    def permission_answers(self, runner):
        return {r["tool"]: r["answer"]["result"]["outcome"].get("optionId") for r in runner.logged("permission")}

    def asked(self, script, **config):
        """A runner whose agent works on run-1."""
        runner = Link(self, "acp", script, **config)
        runner.next("ready")
        runner.query()
        return runner

    def native_runner(self, script, **config):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        return self.asked(script, native_tools=True, workspace_dir=workspace.name, **config)

    def test_native_tools_ask_the_user_for_every_kind_including_execute(self):
        runner = self.native_runner("permissions")
        execute, before = runner.next("permission_request")
        self.assertEqual([f["type"] for f in before], ["permission_request"])
        self.assertEqual((execute["kind"], execute["title"]), ("execute", "ls -la"))
        runner.permit(execute, "allow-once")
        edit, _ = runner.next("permission_request")
        self.assertEqual({k: v for k, v in edit.items() if k != "request_id"}, {
            "type": "permission_request", "run_id": "run-1", "title": "Edit notes.txt", "kind": "edit",
            "locations": ["/work/notes.txt"], "raw_input": {"path": "/work/notes.txt", "new_text": "hi"},
            "options": [{"option_id": "allow-once", "name": "Allow once", "kind": "allow_once"},
                        {"option_id": "allow-always", "name": "Always allow", "kind": "allow_always"},
                        {"option_id": "reject-once", "name": "Reject", "kind": "reject_once"},
                        {"option_id": "reject-always", "name": "Always reject", "kind": "reject_always"}]})
        self.assertTrue(edit["request_id"])
        runner.permit(edit, "allow-once", run_id="run-other")
        runner.permit({"request_id": "unknown"}, "allow-once")
        runner.permit(edit, "reject-always")
        runner.permit(edit, "allow-once")
        other, _ = runner.next("permission_request")
        self.assertEqual((other["kind"], other["title"], other["locations"], other["raw_input"]),
                         (None, "Do something", None, None))
        self.assertNotEqual(other["request_id"], edit["request_id"])
        runner.permit(other, "allow-always")
        result, _ = runner.next("result")
        self.assertTrue(result["success"])
        self.assertEqual(self.permission_answers(runner),
                         {"call_exec": "allow-once", "call_edit": "reject-always", "call_other": "allow-always"})

    def test_without_native_tools_every_kind_is_rejected_without_asking(self):
        runner = self.asked("permissions")
        _, frames = runner.next("result")
        self.assertNotIn("permission_request", [f["type"] for f in frames])
        self.assertEqual(self.permission_answers(runner),
                         {"call_exec": "reject-once", "call_edit": "reject-once", "call_other": "reject-once"})

    def test_it_tells_the_files_whose_change_the_agent_showed_and_finished(self):
        _, frames = self.native_runner("writes").next("result")
        self.assertEqual([sorted(Path(file).name for file in f["files"]) for f in frames if f["type"] == "files"], [["a.md", "b.md"]])

    def test_bridge_tool_title_with_a_native_kind_is_asked(self):
        runner = self.native_runner("own_tool")
        request, _ = runner.next("permission_request")
        self.assertEqual((request["kind"], request["title"]), ("execute", "mcp__agentic_complex__fixture_read"))
        runner.permit(request, "reject-once")
        runner.next("result")
        self.assertEqual(self.permission_answers(runner), {"call_own": "reject-once"})

    def test_web_access_off_rejects_a_fetch_unasked_and_keeps_local_search_on_the_card(self):
        runner = self.native_runner("web", web_access="off")
        request, _ = runner.next("permission_request")
        self.assertEqual(request["kind"], "search")
        runner.permit(request, "allow-once")
        runner.next("result")
        self.assertEqual(self.permission_answers(runner)["call_fetch"], "reject-once")

    def test_interrupt_answers_the_waiting_permission_cancelled(self):
        runner = self.native_runner("permissions")
        request, _ = runner.next("permission_request")
        runner.runner.stop_run("run-1")
        result, frames = runner.next("result")
        self.assertEqual(result["subtype"], "cancelled")
        self.assertNotIn("permission_request", [f["type"] for f in frames])
        runner.permit(request, "allow-once")
        self.assertEqual({r["tool"]: r["answer"]["result"] for r in runner.logged("permission")},
                         {call: {"outcome": {"outcome": "cancelled"}} for call in ("call_exec", "call_edit", "call_other")})

    def test_close_ends_the_agents_grandchild_before_removing_the_workspace(self):
        runner = Link(self, "acp", "echo", agent_env={"FAKE_ACP_GRANDCHILD": "1"})
        runner.next("ready")
        workspace = Path(runner.logged("session_new")[0]["params"]["cwd"])
        beat = Path(runner.log + ".beat")
        deadline = time.monotonic() + 10
        while not beat.exists() and time.monotonic() < deadline:
            time.sleep(.05)
        self.assertTrue(beat.exists(), "the grandchild did not start")
        runner.runner.close()
        size = beat.stat().st_size
        time.sleep(.5)
        self.assertFalse(workspace.exists(), "the workspace outlived the runner")
        self.assertEqual(beat.stat().st_size, size, "the grandchild outlived the runner")

    def test_agent_exit_mid_turn(self):
        runner = self.asked("exit")
        error, frames = runner.next("error")
        self.assertEqual((error["run_id"], error["code"]), ("run-1", "acp_agent_exited"))
        self.assertIn("partial", [f.get("text") for f in frames])
