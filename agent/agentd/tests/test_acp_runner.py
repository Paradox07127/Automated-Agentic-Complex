"""acp_runner.py driven over C8 frames against the scripted fake ACP agent."""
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


AGENTD = Path(__file__).resolve().parents[1]
RUNNER = AGENTD / "character_agent/harness/acp_runner.py"
FAKE = Path(__file__).resolve().parent / "fixtures/fake_acp_agent.py"
sys.path.insert(0, str(AGENTD))

_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)

TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
SYSTEM_PROMPT = "Synthetic personal assistant."


class RunnerProcess:
    """One acp_runner process; every frame in both directions is kept in order in `lines`."""

    def __init__(self, test, script, agent_env=None, **config):
        self.dir = tempfile.TemporaryDirectory()
        test.addCleanup(self.dir.cleanup)
        self.log = os.path.join(self.dir.name, "agent.jsonl")
        self.lines, self.frames = [], queue.Queue()
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(RUNNER)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        test.addCleanup(self.stop)
        threading.Thread(target=self.read, daemon=True).start()
        self.config = {"agent_command": [sys.executable, "-I", "-B", str(FAKE)],
                       "agent_env": {"FAKE_ACP_SCRIPT": script, "FAKE_ACP_SYSTEM_PROMPT": "append",
                                     "FAKE_ACP_LOG": self.log, **(agent_env or {})},
                       "state_dir": os.path.join(self.dir.name, "state"), "model": "fake-large",
                       "session_meta": {"endfield": {"character": "test"}}, "tool_timeout": 10, **config}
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

    def query(self, run_id):
        self.send({"type": "query", "run_id": run_id, "prompt": "Read my notes", "history": None})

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

    def test_close_ends_the_agents_grandchild_before_removing_the_workspace(self):
        runner = RunnerProcess(self, "echo", agent_env={"FAKE_ACP_GRANDCHILD": "1"})
        runner.next("ready")
        workspace = Path(runner.agent_log("session_new")[0]["params"]["cwd"])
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

    def test_agent_exit_mid_turn(self):
        runner = RunnerProcess(self, "exit")
        runner.next("ready")
        runner.query("run-1")
        error, frames = runner.next("error")
        self.assertEqual((error["run_id"], error["code"]), ("run-1", "acp_agent_exited"))
        self.assertIn("partial", [f.get("text") for f in frames])
        self.assertEqual(runner.proc.wait(10), 0)
        self.assertIsNone(c8.check(runner.lines))

if __name__ == "__main__":
    unittest.main()
