"""claude_runner.py driven over C8 frames against the scripted fake Claude Code CLI."""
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
import unittest

import support

AGENTD = Path(__file__).resolve().parents[1]
RUNNER = AGENTD / "character_agent/harness/claude_runner.py"
FAKE = Path(__file__).resolve().parent / "fixtures/fake_claude_cli.py"

_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)

TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
SYSTEM_PROMPT = "-Synthetic personal assistant."


def fake_cli(directory, script="normal"):
    """An executable `claude` in `directory` that runs the fake with its script; the runner passes no test env on."""
    log = os.path.join(directory, "cli.jsonl")
    return support.program(directory, "claude", FAKE, FAKE_CLAUDE_SCRIPT=script, FAKE_CLAUDE_LOG=log), log


def cli_log(log, event):
    with open(log, encoding="utf-8") as f:
        return [r for r in map(json.loads, f) if r["event"] == event]


class RunnerProcess:
    """One claude_runner process; every frame in both directions is kept in order in `lines`."""

    def __init__(self, test, script, tools=TOOLS, **config):
        self.dir = tempfile.TemporaryDirectory()
        test.addCleanup(self.dir.cleanup)
        cli, self.log = fake_cli(self.dir.name, script)
        self.lines, self.frames = [], queue.Queue()
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(RUNNER)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        test.addCleanup(self.stop)
        threading.Thread(target=self.read, daemon=True).start()
        self.config = {"cli_path": cli, "state_dir": os.path.join(self.dir.name, "state"), "model": "",
                       **config}
        self.send({"type": "init", "config": self.config, "system_prompt": SYSTEM_PROMPT, "tools": tools})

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

    def next(self, kind, timeout=20):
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


class ClaudeRunnerTest(unittest.TestCase):
    def test_cli_argv_for_background_tasks_keeps_only_endfield_tools(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import cli_argv
        argv = cli_argv("/fixture/claude", {"native_tools": False})
        self.assertEqual(argv[0], "/fixture/claude")
        # No built-in tools, no user settings, only Endfield's MCP server, and nothing that asks for permission.
        for flag, value in (("--tools", ""), ("--setting-sources", ""), ("--allowedTools", "mcp__agentic_complex"),
                            ("--permission-mode", "dontAsk")):
            self.assertEqual(argv[argv.index(flag) + 1], value, flag)
        # --setting-sources does not reach a plugin the environment loads; safe mode keeps its hooks, skills and commands off.
        for flag in ("--strict-mcp-config", "--safe-mode", "--disable-slash-commands"):
            self.assertIn(flag, argv)
        self.assertNotIn("--permission-prompt-tool", argv)

    def test_a_native_permission_prompt_goes_to_the_approval_card(self):
        for option_id, behavior in (("allow_once", "allow"), ("reject_once", "deny")):
            with self.subTest(option_id=option_id):
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = RunnerProcess(self, "permission", native_tools=True, workspace_dir=workspace.name)
                runner.next("ready")
                runner.query("run-1")
                request, _ = runner.next("permission_request")
                self.assertEqual((request["run_id"], request["title"], request["raw_input"]),
                                 ("run-1", "Bash: ls", {"command": "ls"}))
                self.assertEqual([(o["option_id"], o["kind"]) for o in request["options"]],
                                 [("allow_once", "allow_once"), ("reject_once", "reject_once")])
                runner.send({"type": "permission_result", "run_id": "run-1", "request_id": request["request_id"],
                             "option_id": option_id})
                result, _ = runner.next("result")
                self.assertEqual(result["text"], behavior)
                reply = cli_log(runner.log, "permission_reply")[0]["reply"]["result"]
                self.assertNotIn("structuredContent", reply)
                self.assertEqual(json.loads(reply["content"][0]["text"])["behavior"], behavior)
                self.assertEqual(runner.close(), 0)
                self.assertIsNone(c8.check(runner.lines))

    def test_a_tool_the_session_starts_with_is_never_left_to_claude_codes_tool_search(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = RunnerProcess(self, "normal", [*TOOLS, {**TOOLS[0], "name": "fixture_rare", "deferred": True}],
                               native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        always = cli_log(runner.log, "tools")[0]["always"]
        self.assertEqual((always["fixture_read"], always["fixture_rare"]), (True, False))
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_claude_codes_own_tools_show_as_steps_while_they_run(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = RunnerProcess(self, "own_tools", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query("run-1")
        result, frames = runner.next("result")
        self.assertEqual((result["success"], result["text"]), (True, "Done"))
        self.assertEqual([(f["item_id"], f["name"], f["status"], f["summary"], f.get("ok"))
                          for f in frames if f.get("kind") == "tool_call"],
                         [("toolu_1", "Bash", "started", "sleep 300", None),
                          ("toolu_1", "Bash", "completed", "Tool completed", True),
                          ("toolu_2", "Read", "started", "/missing", None),
                          ("toolu_2", "Read", "completed", "Tool failed", False)])
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_an_answer_held_to_a_schema_is_the_object_alone(self):
        schema = {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"], "additionalProperties": False}
        runner = RunnerProcess(self, "structured", output_schema=schema)
        runner.next("ready")
        runner.query("run-1")
        result, before = runner.next("result")
        self.assertEqual((result["success"], json.loads(result["text"])), (True, {"title": "x"}))
        self.assertFalse([f for f in before if f["type"] == "extra_tools"])
        runner.close()
        self.assertIsNone(c8.check(runner.lines))

    def test_a_turn_without_a_network_says_so_once_and_goes_on_when_it_is_back(self):
        for script, network in (("offline", [False, True]), ("busy", [])):
            with self.subTest(script=script):
                runner = RunnerProcess(self, script)
                runner.next("ready")
                runner.query("run-1")
                frame, before = runner.next("result")
                self.assertEqual((frame["success"], frame["text"]), (True, "Hello"))
                self.assertEqual([f["ok"] for f in before if f["type"] == "network"], network)
                runner.close()
                self.assertIsNone(c8.check(runner.lines))


class UnansweredInterruptTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_turn_the_cli_goes_on_with_after_a_cancel_stays_out_of_the_next_run(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import ClaudeRunner
        from character_agent.harness.codex_runner import RunnerFailure
        from types import SimpleNamespace

        async def write(_):
            pass

        async def control(request, timeout=30):
            raise RunnerFailure("claude_control_timeout")
        runner = ClaudeRunner()
        runner.client = SimpleNamespace(write=write, control=control, closed=None)
        runner.allowed_names = {"fixture_read"}
        frames = []
        runner.emit = frames.append

        async def start(run_id):
            runner.active = {"id": run_id, "cancelled": False}
            runner.run_task = asyncio.create_task(runner.run({"prompt": "Hi"}))
            await asyncio.sleep(0)
            return runner.run_task

        def say(message_id, text):
            for event in ({"type": "message_start", "message": {"id": message_id}},
                          {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}},
                          {"type": "message_stop"}):
                runner.cli_message({"type": "stream_event", "event": event, "parent_tool_use_id": None})

        def result(text):
            runner.cli_message({"type": "result", "subtype": "success", "is_error": False, "result": text})

        def init():
            runner.cli_message({"type": "system", "subtype": "init", "tools": ["mcp__agentic_complex__fixture_read"]})
        first = await start("run-1")
        init()
        say("msg_1", "Old ")
        await runner.interrupt("run-1")
        await asyncio.wait({first}, timeout=2)
        second = await start("run-2")
        say("msg_2", "answer")
        tool = await asyncio.wait_for(runner.mcp_call("fixture_read", {"path": "notes.txt"}), 2)
        result("Old answer")
        init()
        say("msg_3", "New answer")
        result("New answer")
        await asyncio.wait({second}, timeout=2)
        self.assertEqual([f["text"] for f in frames if f["type"] == "text_delta" and f["run_id"] == "run-2"],
                         ["New answer"])
        self.assertEqual([(f["run_id"], f["subtype"], f.get("text")) for f in frames if f["type"] == "result"],
                         [("run-1", "cancelled", None), ("run-2", "success", "New answer")])
        self.assertEqual(tool, {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]})
        self.assertFalse([f for f in frames if f["type"] == "tool_request"])

class RestrictedToolInventoryTest(unittest.IsolatedAsyncioTestCase):
    # (what the init lists beside the given tool, the error code or None)
    CASES = {
        "a harmless extra": ({"tools": ["TodoWrite"], "slash_commands": ["reflect"], "skills": ["review"]}, None),
        "a tool that runs commands": ({"tools": ["Bash"]}, "tool_inventory_mismatch"),
        "the shell on Windows": ({"tools": ["PowerShell"]}, "tool_inventory_mismatch"),
        "a subagent": ({"tools": ["Agent"]}, "tool_inventory_mismatch"),
        "no tools list": (None, "tool_inventory_unreported"),
    }

    async def test_a_restricted_turn_stops_only_for_a_tool_that_can_act_or_a_missing_list(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import TOOL_PREFIX, ClaudeCli, ClaudeRunner
        from character_agent.harness.codex_runner import RunnerFailure

        class Cli(ClaudeCli):
            async def write(self, message):
                if self.closed:
                    raise RunnerFailure(self.closed)

            def end_tree(self, force=False):
                self.ended = True

        def stream(*events):
            return [{"type": "stream_event", "parent_tool_use_id": None, "event": event} for event in events]
        text = stream({"type": "message_start", "message": {"id": "msg_1"}},
                      {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello"}},
                      {"type": "message_stop"})

        async def turn(extra):
            runner = ClaudeRunner()
            runner.client = Cli([], {}, "", runner.cli_message, runner.cli_exited)
            runner.client.ended = False
            runner.allowed_names, runner.config = {"fixture_read"}, {}
            frames = []
            runner.emit = frames.append
            runner.active = {"id": "run-1", "cancelled": False}
            task = asyncio.create_task(runner.run({"prompt": "Read my notes"}))
            await asyncio.sleep(0)
            init = {"type": "system", "subtype": "init", "session_id": "s"}
            if extra is not None:
                init.update(extra, tools=[TOOL_PREFIX + "fixture_read", *extra["tools"]])
            for message in (init, *text, {"type": "result", "subtype": "success", "is_error": False, "result": "Hello"}):
                runner.client.dispatch(message)
            await asyncio.wait_for(task, 2)
            return frames, runner.client.ended

        for name, (extra, code) in self.CASES.items():
            with self.subTest(name):
                frames, ended = await turn(extra)
                if code is None:
                    self.assertFalse(ended)
                    self.assertEqual([f["names"] for f in frames if f["type"] == "extra_tools"], [["TodoWrite", "reflect", "review"]])
                    self.assertEqual((frames[-1]["success"], frames[-1]["text"]), (True, "Hello"))
                else:
                    self.assertEqual([(f["type"], f["run_id"], f["code"]) for f in frames], [("error", "run-1", code)])
                    self.assertTrue(ended, "the CLI ends with the turn")


class ClaudeIsolationAndProcessGroupTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_and_restricted_sessions_keep_no_memory_and_let_a_tool_run_on(self):
        sys.path.insert(0, str(AGENTD))
        from unittest import mock
        from character_agent.harness import claude_runner
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            workspace = Path(directory) / "work"
            workspace.mkdir()
            for native in (True, False):
                with self.subTest(native=native):
                    captured = []

                    class DummyCli:
                        def __init__(self, argv, env, cwd, on_message, on_exit):
                            captured.append((argv, env, cwd))

                        async def start(self):
                            pass

                    runner = claude_runner.ClaudeRunner()
                    config = {"cli_path": str(Path(directory) / "claude"), "state_dir": str(state),
                              "native_tools": native, "workspace_dir": str(workspace)}
                    with mock.patch.object(claude_runner, "ClaudeCli", DummyCli):
                        await runner.start_client(config)
                    _, env, _ = captured[0]
                    self.assertEqual(env.get("CLAUDE_CODE_SKIP_PROMPT_HISTORY"), "1")
                    self.assertEqual(env.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY"), "1")
                    self.assertEqual(env.get("CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"), "0", "a long computer task is not cut off")
                    if native:
                        self.assertNotIn("ENABLE_TOOL_SEARCH", env)
                    else:
                        self.assertEqual(env.get("ENABLE_TOOL_SEARCH"), "false")

if __name__ == "__main__":
    unittest.main()
