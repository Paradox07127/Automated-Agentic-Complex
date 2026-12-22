"""acp_runner.py driven over C8 frames against the scripted fake ACP agent."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import support

AGENTD = Path(__file__).resolve().parents[1]
RUNNER = AGENTD / "character_agent/harness/acp_runner.py"
BRIDGE = AGENTD / "character_agent/harness/tool_bridge.py"
FAKE = Path(__file__).resolve().parent / "fixtures/fake_acp_agent.py"
sys.path.insert(0, str(AGENTD))

# Records the agent's arguments and OpenCode's config env, then runs the fake agent named by its first argument.
_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)

TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
SYSTEM_PROMPT = "Synthetic personal assistant."


class RunnerProcess:
    """One acp_runner process; every frame in both directions is kept in order in `lines`."""

    def __init__(self, test, script, system_prompt_mode="append", model="fake-large", agent_env=None, send_init=True, **config):
        self.dir = tempfile.TemporaryDirectory()
        test.addCleanup(self.dir.cleanup)
        self.log = os.path.join(self.dir.name, "agent.jsonl")
        self.lines, self.frames = [], queue.Queue()
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(RUNNER)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        test.addCleanup(self.stop)
        threading.Thread(target=self.read, daemon=True).start()
        self.config = {"agent_command": [sys.executable, "-I", "-B", str(FAKE)],
                       "agent_env": {"FAKE_ACP_SCRIPT": script, "FAKE_ACP_SYSTEM_PROMPT": system_prompt_mode,
                                     "FAKE_ACP_LOG": self.log, **(agent_env or {})},
                       "state_dir": os.path.join(self.dir.name, "state"), "model": model,
                       "session_meta": {"endfield": {"character": "test"}}, "tool_timeout": 10, **config}
        if send_init:
            self.send({"type": "init", "config": self.config, "system_prompt": SYSTEM_PROMPT, "tools": TOOLS})

    def read(self):
        for raw in self.proc.stdout:
            line = raw.decode()
            self.lines.append(line)
            self.frames.put(json.loads(line))
        self.frames.put(None)

    def send(self, frame):
        line = json.dumps({"v": 1, **frame}) + "\n"
        self.lines.append(line)
        self.proc.stdin.write(line.encode())
        self.proc.stdin.flush()

    def next(self, kind, timeout=15):
        seen = []
        while True:
            frame = self.frames.get(timeout=timeout)
            if frame is None:
                raise AssertionError(f"runner exited before {kind}; saw {seen}")
            seen.append(frame)
            if frame["type"] == kind:
                return frame, seen

    def query(self, run_id, prompt="Read my notes", history=None, **extra):
        self.send({"type": "query", "run_id": run_id, "prompt": prompt, "history": history, **extra})

    def agent_log(self, event):
        with open(self.log, encoding="utf-8") as f:
            return [r for r in map(json.loads, f) if r["event"] == event]

    def close(self):
        self.send({"type": "close"})
        return self.proc.wait(10)

    def stop(self):
        if self.proc.poll() is None:
            try:
                self.close()
            except (OSError, subprocess.TimeoutExpired):
                self.proc.kill()
                self.proc.wait()
        for stream in (self.proc.stdin, self.proc.stdout):
            try:
                stream.close()
            except OSError:
                pass


class AcpRunnerTest(unittest.TestCase):
    def answer(self, runner, request, result, run_id=None):
        runner.send({"type": "tool_result", "tool_call_id": request["tool_call_id"],
                     "run_id": run_id or request["run_id"], "result": result, "is_error": False})

    def test_normal_turn(self):
        runner = RunnerProcess(self, "normal")
        ready, _ = runner.next("ready")
        self.assertEqual(ready["capabilities"], {"cancel": "native", "tool_injection": "mcp_stdio",
            "builtin_tools": "unverified", "system_prompt": "native", "usage": "none", "event_scope": "session",
            "native_questions": False, "steer": "unsupported"})
        self.assertEqual(ready["tool_names"], ["fixture_read"])
        self.assertEqual(ready["agent_info"], {"name": "fake-acp", "title": "Fake ACP", "version": "0.1.0"})
        self.assertEqual(ready["auth_methods"], [{"id": "fake-login", "name": "Fake login"}])
        self.assertEqual((ready["model"], ready["model_applied"]), ("fake-large", True))
        self.assertEqual(runner.agent_log("set_config_option")[0]["params"],
                         {"sessionId": "sess_fake", "configId": "model", "value": "fake-large"})
        caps = runner.agent_log("initialize")[0]["params"]["clientCapabilities"]
        self.assertEqual(caps, {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False, "auth": {"terminal": True}})
        session = runner.agent_log("session_new")[0]["params"]
        self.assertEqual(session["_meta"], {"endfield": {"character": "test"}})
        self.assertEqual(session["systemPrompt"], {"mode": "append", "content": [{"type": "text", "text": SYSTEM_PROMPT}]})
        self.assertTrue(Path(session["cwd"]).parent == Path(runner.config["state_dir"]) / "workspace")
        server = session["mcpServers"][0]
        self.assertEqual((server["name"], Path(server["command"]).resolve(), server["args"][:5], server["env"]),
                         ("agentic_complex", Path(sys.executable).resolve(), ["-I", "-B", "-X", "utf8", str(BRIDGE)], []))
        self.assertEqual([t["name"] for t in runner.agent_log("tools")[0]["tools"]], ["fixture_read"])

        runner.query("run-1")
        request, before = runner.next("tool_request")
        self.assertEqual((request["run_id"], request["name"], request["args"]), ("run-1", "fixture_read", {"path": "notes.txt"}))
        self.assertTrue(request["tool_call_id"])
        runner.send({"type": "steer", "run_id": "run-1", "steer_id": "steer-1", "text": "change of plan"})
        answer, _ = runner.next("steer_result")
        self.assertEqual((answer["run_id"], answer["steer_id"], answer["accepted"], answer["code"]),
                         ("run-1", "steer-1", False, "unsupported"))
        deltas = [(f["run_id"], f["text"], f["item_id"]) for f in before if f["type"] == "text_delta"]
        self.assertEqual(deltas, [("run-1", "Hello ", "msg_1")])
        # The bridge's own call_1 is left to the transport's tool_request.
        self.assertEqual([(f["kind"], f["status"], f["item_id"], f.get("phase")) for f in before if f["type"] == "item"],
                         [("assistant_text", "started", "msg_1", "final")])
        self.answer(runner, request, {"content": [{"type": "text", "text": "notes body"}, {"type": "resource", "uri": "x"}]})
        result, frames = runner.next("result")
        # Without native tools the execute request is rejected without asking.
        self.assertNotIn("permission_request", [f["type"] for f in frames])
        self.assertEqual(runner.agent_log("permission")[0]["answer"]["result"],
                         {"outcome": {"outcome": "selected", "optionId": "reject-once"}})
        self.assertEqual((result["success"], result["subtype"], result["text"], result["final_text"]),
                         (True, "success", "Hello world", "Hello world"))
        reply = runner.agent_log("tool_result")[0]["reply"]["result"]
        self.assertEqual(reply, {"isError": False, "content": [{"type": "text", "text": "notes body"},
                                                                 {"type": "text", "text": '{"type": "resource", "uri": "x"}'}]})
        items = [(f["kind"], f["status"], f["item_id"], f.get("name"), f.get("summary")) for f in frames if f["type"] == "item"]
        self.assertEqual(items, [("tool_call", "started", "call_2", "execute", "rm -rf build"),
                                 ("tool_call", "completed", "call_2", "execute", "Tool failed"),
                                 ("assistant_text", "completed", "msg_1", None, None)])
        plan = next(f for f in frames if f["type"] == "plan")
        self.assertEqual((plan["source"], plan["title"], plan["steps"]), ("acp", None, [
            {"text": "Read the notes", "status": "completed"}, {"text": "Answer", "status": "in_progress"}]))
        self.assertEqual(runner.close(), 0)
        self.assertIsNone(c8.check(runner.lines))

    def permission_answers(self, runner):
        return {r["tool"]: r["answer"]["result"]["outcome"].get("optionId") for r in runner.agent_log("permission")}

    def permission_result(self, runner, request, option_id, run_id=None):
        runner.send({"type": "permission_result", "run_id": run_id or request["run_id"],
                     "request_id": request["request_id"], "option_id": option_id})

    def native_runner(self, script, **config):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        return RunnerProcess(self, script, native_tools=True, workspace_dir=workspace.name, **config), workspace.name

    def test_native_tools_ask_the_user_for_every_kind_including_execute(self):
        runner, _ = self.native_runner("permissions")
        runner.next("ready")
        runner.query("run-1")
        execute, before = runner.next("permission_request")
        self.assertEqual([f["type"] for f in before], ["permission_request"])
        self.assertEqual((execute["kind"], execute["title"]), ("execute", "ls -la"))
        self.permission_result(runner, execute, "allow-once")
        edit, _ = runner.next("permission_request")
        self.assertEqual({k: v for k, v in edit.items() if k not in ("v", "seq", "request_id")}, {
            "type": "permission_request", "run_id": "run-1", "title": "Edit notes.txt", "kind": "edit",
            "locations": ["/work/notes.txt"], "raw_input": {"path": "/work/notes.txt", "new_text": "hi"},
            "options": [{"option_id": "allow-once", "name": "Allow once", "kind": "allow_once"},
                        {"option_id": "allow-always", "name": "Always allow", "kind": "allow_always"},
                        {"option_id": "reject-once", "name": "Reject", "kind": "reject_once"},
                        {"option_id": "reject-always", "name": "Always reject", "kind": "reject_always"}]})
        self.assertTrue(edit["request_id"])
        self.permission_result(runner, edit, "allow-once", run_id="run-other")
        runner.send({"type": "permission_result", "run_id": "run-1", "request_id": "unknown", "option_id": "allow-once"})
        self.permission_result(runner, edit, "reject-always")
        self.permission_result(runner, edit, "allow-once")
        other, _ = runner.next("permission_request")
        self.assertEqual((other["kind"], other["title"], other["locations"], other["raw_input"]),
                         (None, "Do something", None, None))
        self.assertNotEqual(other["request_id"], edit["request_id"])
        self.permission_result(runner, other, "allow-always")
        result, _ = runner.next("result")
        self.assertTrue(result["success"])
        self.assertEqual(self.permission_answers(runner),
                         {"call_exec": "allow-once", "call_edit": "reject-always", "call_other": "allow-once"})
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_without_native_tools_every_kind_is_rejected_without_asking(self):
        runner = RunnerProcess(self, "permissions")
        runner.next("ready")
        runner.query("run-1")
        _, frames = runner.next("result")
        self.assertNotIn("permission_request", [f["type"] for f in frames])
        self.assertEqual(self.permission_answers(runner),
                         {"call_exec": "reject-once", "call_edit": "reject-once", "call_other": "reject-once"})
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_bridge_tool_title_with_a_native_kind_is_asked(self):
        runner, _ = self.native_runner("own_tool", agent_env={"FAKE_ACP_OWN_KIND": "execute"})
        runner.next("ready")
        runner.query("run-1")
        request, _ = runner.next("permission_request")
        self.assertEqual((request["kind"], request["title"]), ("execute", "mcp__agentic_complex__fixture_read"))
        self.permission_result(runner, request, "reject-once")
        runner.next("result")
        self.assertEqual(self.permission_answers(runner), {"call_own": "reject-once"})
        runner.close()
        restricted = RunnerProcess(self, "own_tool", agent_env={"FAKE_ACP_OWN_KIND": "execute"})
        restricted.next("ready")
        restricted.query("run-1")
        _, frames = restricted.next("result")
        self.assertNotIn("permission_request", [f["type"] for f in frames])
        self.assertEqual(self.permission_answers(restricted), {"call_own": "reject-once"})
        restricted.close()

    def test_native_tools_unknown_answers_reject(self):
        runner, _ = self.native_runner("permissions")
        runner.next("ready")
        runner.query("run-1")
        for kind, option_id in (("execute", "allow-once"), ("edit", None), (None, "no-such-option")):
            request, _ = runner.next("permission_request")
            self.assertEqual(request["kind"], kind)
            self.permission_result(runner, request, option_id)
        runner.next("result")
        self.assertEqual(self.permission_answers(runner),
                         {"call_exec": "allow-once", "call_edit": "reject-once", "call_other": "reject-once"})
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_web_access_off_rejects_a_fetch_unasked_and_keeps_local_search_on_the_card(self):
        for mode, asked in (("off", ["search"]), ("search_and_fetch", ["fetch", "search"])):
            with self.subTest(mode=mode):
                runner, _ = self.native_runner("web", web_access=mode)
                runner.next("ready")
                runner.query("run-1")
                kinds = []
                for _ in asked:
                    request, _ = runner.next("permission_request")
                    kinds.append(request["kind"])
                    self.permission_result(runner, request, "allow-once")
                runner.next("result")
                self.assertEqual(kinds, asked)
                self.assertEqual(self.permission_answers(runner)["call_fetch"],
                                 "reject-once" if mode == "off" else "allow-once")
                runner.close()
                self.assertIsNone(c8.check(runner.lines))

    def test_native_web_access_reaches_claude_agent_acp_as_disallowed_tools(self):
        for mode, blocked in (("off", ["WebSearch", "WebFetch"]), ("search", ["WebFetch"]), ("search_and_fetch", None)):
            with self.subTest(mode=mode):
                runner, _ = self.native_runner("echo", web_access=mode)
                runner.next("ready")
                meta = runner.agent_log("session_new")[0]["params"]["_meta"]
                self.assertEqual(meta.get("claudeCode", {}).get("options", {}).get("disallowedTools"), blocked)
                self.assertEqual(meta["endfield"], {"character": "test"})
                self.assertEqual(runner.close(), 0)

    def test_unanswered_permission_times_out_as_reject(self):
        runner, _ = self.native_runner("permissions", permission_timeout=0.3)
        runner.next("ready")
        runner.query("run-1")
        _, frames = runner.next("result")
        self.assertEqual([f["kind"] for f in frames if f["type"] == "permission_request"], ["execute", "edit", None])
        self.assertEqual(self.permission_answers(runner),
                         {"call_exec": "reject-once", "call_edit": "reject-once", "call_other": "reject-once"})
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_interrupt_answers_the_waiting_permission_cancelled(self):
        runner, _ = self.native_runner("permissions")
        runner.next("ready")
        runner.query("run-1")
        request, _ = runner.next("permission_request")
        runner.send({"type": "interrupt", "run_id": "run-1"})
        result, frames = runner.next("result")
        self.assertEqual(result["subtype"], "cancelled")
        self.assertNotIn("permission_request", [f["type"] for f in frames])
        self.permission_result(runner, request, "allow-once")
        self.assertEqual({r["tool"]: r["answer"]["result"] for r in runner.agent_log("permission")},
                         {call: {"outcome": {"outcome": "cancelled"}} for call in ("call_exec", "call_edit", "call_other")})
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_a_mode_that_cannot_be_applied_fails_startup(self):
        runner = RunnerProcess(self, "echo", agent_env={"FAKE_ACP_SESSION": "levels"}, mode="yolo")
        error, frames = runner.next("error")
        self.assertEqual(error["code"], "acp_mode_not_applied")
        self.assertNotIn("ready", [f["type"] for f in frames])
        self.assertEqual(runner.agent_log("set_mode"), [])
        self.assertEqual(runner.proc.wait(10), 0)

    def session_dirs(self, runner):
        session = runner.agent_log("session_new")[0]["params"]
        args = session["mcpServers"][0]["args"]
        return Path(session["cwd"]), args[args.index("--endpoint") + 1]

    def test_close_ends_the_agents_grandchild_before_removing_the_workspace(self):
        runner = RunnerProcess(self, "echo", agent_env={"FAKE_ACP_GRANDCHILD": "1"})
        runner.next("ready")
        workspace, _ = self.session_dirs(runner)
        beat = Path(runner.log + ".beat")
        deadline = time.monotonic() + 10
        while not beat.exists() and time.monotonic() < deadline:
            time.sleep(.05)
        self.assertTrue(beat.exists(), "the grandchild did not start")
        self.assertEqual(runner.close(), 0)
        size = beat.stat().st_size
        time.sleep(.5)
        self.assertFalse(workspace.exists(), "the workspace outlived the runner")
        self.assertEqual(beat.stat().st_size, size, "the grandchild outlived the runner")

    def test_late_and_duplicate_tool_results_are_ignored(self):
        runner = RunnerProcess(self, "normal", permission_timeout=0.3)
        runner.next("ready")
        runner.query("run-1")
        request, _ = runner.next("tool_request")
        self.answer(runner, request, {"content": [{"type": "text", "text": "wrong run"}]}, run_id="run-other")
        runner.send({"type": "tool_result", "tool_call_id": "unknown", "run_id": "run-1", "result": {}, "is_error": True})
        self.answer(runner, request, {"content": [{"type": "text", "text": "first"}]})
        self.answer(runner, request, {"content": [{"type": "text", "text": "second"}]})
        result, _ = runner.next("result")
        self.assertTrue(result["success"])
        reply = runner.agent_log("tool_result")[0]["reply"]["result"]
        self.assertEqual(reply["content"], [{"type": "text", "text": "first"}])
        runner.query("run-2")
        request2, _ = runner.next("tool_request")
        self.assertNotEqual(request2["tool_call_id"], request["tool_call_id"])
        runner.close()

    def test_bridge_rejects_wrong_token(self):
        runner = RunnerProcess(self, "echo")
        runner.next("ready")
        args = runner.agent_log("session_new")[0]["params"]["mcpServers"][0]["args"]
        endpoint = args[args.index("--endpoint") + 1]
        mcp = b"".join(json.dumps(m).encode() + b"\n" for m in (
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        bad = subprocess.run([sys.executable, "-I", "-B", str(BRIDGE), "--endpoint", endpoint, "--token", "wrong"],
                             input=mcp, capture_output=True, timeout=10)
        self.assertEqual((bad.returncode, bad.stdout), (1, b""))
        good = subprocess.run([sys.executable, "-I", "-B", str(BRIDGE), "--endpoint", endpoint,
                               "--token", args[args.index("--token") + 1]], input=mcp, capture_output=True, timeout=10)
        self.assertEqual(json.loads(good.stdout.splitlines()[1])["result"]["tools"][0]["name"], "fixture_read")

    def test_agent_exit_mid_turn(self):
        runner = RunnerProcess(self, "exit")
        runner.next("ready")
        runner.query("run-1")
        error, frames = runner.next("error")
        self.assertEqual((error["run_id"], error["code"]), ("run-1", "acp_agent_exited"))
        self.assertIn("partial", [f.get("text") for f in frames])
        self.assertEqual(runner.proc.wait(10), 0)
        self.assertIsNone(c8.check(runner.lines))

    def test_fs_and_terminal_requests_are_not_found(self):
        runner = RunnerProcess(self, "fs")
        runner.next("ready")
        runner.query("run-1")
        result, _ = runner.next("result")
        self.assertTrue(result["success"])
        self.assertEqual(runner.agent_log("fs_reply")[0]["reply"]["error"]["code"], -32601)
        self.assertEqual(runner.agent_log("terminal_reply")[0]["reply"]["error"]["code"], -32601)

    def test_bad_frame_ends_runner_with_error(self):
        runner = RunnerProcess(self, "echo")
        runner.next("ready")
        runner.proc.stdin.write(b'{"v": 2, "type": "close"}\n')
        runner.proc.stdin.flush()
        error, _ = runner.next("error")
        self.assertEqual(error["code"], "invalid_protocol")
        self.assertNotIn("run_id", error)
        self.assertEqual(runner.proc.wait(10), 0)


# Ignores SIGTERM, as the child it starts does, and writes the child's pid to argv[1].
STUBBORN_AGENT = """
import signal, subprocess, sys
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(30)"])
with open(sys.argv[1], "w", encoding="utf-8") as f: f.write(str(child.pid))
child.wait()
"""


class AcpAgentDisconnectTest(unittest.IsolatedAsyncioTestCase):
    async def test_disconnect_ends_a_descendant_that_holds_stdout(self):
        from character_agent.harness.acp_runner import AcpAgent
        with tempfile.TemporaryDirectory() as directory:
            pid_file = Path(directory) / "sleep.pid"
            # Only SIGKILL ends the agent, after wait() is already pending; its child keeps stdout open.
            agent = AcpAgent([sys.executable, "-I", "-c", STUBBORN_AGENT, str(pid_file)],
                             dict(os.environ), directory, None, None, lambda code: None)
            await agent.start()
            while not pid_file.exists() or not pid_file.read_text(encoding="utf-8").strip():
                await asyncio.sleep(.05)
            pid = int(pid_file.read_text(encoding="utf-8"))
            self.addCleanup(support.kill, pid)
            self.assertTrue(support.exists(pid))
            await asyncio.wait_for(agent.disconnect(), 5)
            support.until(self, lambda: not support.exists(pid), 2, "the agent's child outlived it")


if __name__ == "__main__":
    unittest.main()
