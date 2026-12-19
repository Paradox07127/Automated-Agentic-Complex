"""claude_runner.py driven over C8 frames against the scripted fake Claude Code CLI."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import queue
import subprocess
import signal
import sys
import tempfile
import threading
import time
import unittest

AGENTD = Path(__file__).resolve().parents[1]
RUNNER = AGENTD / "character_agent/harness/claude_runner.py"
BRIDGE = AGENTD / "character_agent/harness/tool_bridge.py"
FAKE = Path(__file__).resolve().parent / "fixtures/fake_claude_cli.py"

_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)

TOOLS = [{"name": "fixture_read", "description": "Read a fixture",
          "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
SYSTEM_PROMPT = "-Synthetic personal assistant."


def fake_cli(directory, script="normal", **env):
    """An executable `claude` in `directory` that runs the fake with its script; the runner passes no test env on."""
    log = os.path.join(directory, "cli.jsonl")
    exports = "".join(f"export {k}='{v}'\n" for k, v in
                      {"FAKE_CLAUDE_SCRIPT": script, "FAKE_CLAUDE_LOG": log, **env}.items())
    path = Path(directory) / "claude"
    path.write_text(f"#!/bin/sh\n{exports}exec {sys.executable} -I -B {FAKE} \"$@\"\n", encoding="utf-8")
    path.chmod(0o755)
    return str(path), log


def cli_log(log, event):
    with open(log, encoding="utf-8") as f:
        return [r for r in map(json.loads, f) if r["event"] == event]


def control_requests(log):
    return [r["message"]["request"] for r in cli_log(log, "stdin") if r["message"]["type"] == "control_request"]


class RunnerProcess:
    """One claude_runner process; every frame in both directions is kept in order in `lines`."""

    def __init__(self, test, script="normal", model="", extra_tools="", **config):
        self.dir = tempfile.TemporaryDirectory()
        test.addCleanup(self.dir.cleanup)
        cli, self.log = fake_cli(self.dir.name, script, FAKE_CLAUDE_EXTRA_TOOLS=extra_tools)
        self.lines, self.frames = [], queue.Queue()
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(RUNNER)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        test.addCleanup(self.stop)
        threading.Thread(target=self.read, daemon=True).start()
        self.config = {"cli_path": cli, "state_dir": os.path.join(self.dir.name, "state"), "model": model,
                       "tool_timeout": 10, **config}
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

    def next(self, kind, timeout=20):
        seen = []
        while True:
            frame = self.frames.get(timeout=timeout)
            if frame is None:
                raise AssertionError(f"runner exited before {kind}; saw {seen}")
            seen.append(frame)
            if frame["type"] == kind:
                return frame, seen

    def query(self, run_id, prompt="Read my notes"):
        self.send({"type": "query", "run_id": run_id, "prompt": prompt, "history": None})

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
        self.assertIn("--strict-mcp-config", argv)
        self.assertNotIn("--permission-prompt-tool", argv)

    def test_cli_argv_with_native_tools_loads_the_users_config_and_asks_endfield(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import PERMISSION_TOOL, cli_argv
        argv = cli_argv("/fixture/claude", {"native_tools": True})
        for flag in ("--tools", "--strict-mcp-config", "--allowedTools", "--disable-slash-commands",
                     "--permission-mode", "--permission-prompts", "--mcp-config"):
            self.assertNotIn(flag, argv)
        # User settings only: project/local CLAUDE.md and settings must not override the character persona.
        self.assertEqual(argv[argv.index("--setting-sources") + 1], "user")
        self.assertEqual(argv[argv.index("--permission-prompt-tool") + 1], "mcp__agentic_complex__" + PERMISSION_TOOL)
        self.assertFalse([a for a in argv if "system-prompt" in a])

    def test_native_claude_asks_through_the_question_card_not_its_own_question_tools(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import cli_argv
        # An approval card cannot carry Claude's own question or its answer; ask_user can.
        for web, expected in (("off", {"AskUserQuestion", "ExitPlanMode", "WebSearch", "WebFetch"}),
                              ("search_and_fetch", {"AskUserQuestion", "ExitPlanMode"})):
            argv = cli_argv("/fixture/claude", {"native_tools": True, "web_access": web})
            self.assertEqual(argv.count("--disallowedTools"), 1)
            self.assertEqual(set(argv[argv.index("--disallowedTools") + 1].split(",")), expected, web)
        self.assertNotIn("--disallowedTools", cli_argv("/fixture/claude", {"native_tools": False}))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_turn_streams_text_calls_an_endfield_tool_and_validates_as_c8(self):
        runner = RunnerProcess(self)
        ready, _ = runner.next("ready")
        self.assertEqual(ready["capabilities"], {"cancel": "native", "tool_injection": "mcp_stdio",
            "builtin_tools": "unverified", "system_prompt": "native", "usage": "usd", "event_scope": "session",
            "native_questions": False, "steer": "native"})
        self.assertEqual((ready["tool_names"], ready["tool_inventory_verified"]), (["fixture_read"], True))
        self.assertEqual((ready["protocol"], ready["cli_version"]), ("claude-stream-json", "2.1.327-fake"))
        argv = cli_log(runner.log, "argv")[0]["argv"]
        initialize, servers = control_requests(runner.log)
        self.assertEqual((initialize["subtype"], initialize["systemPrompt"]), ("initialize", SYSTEM_PROMPT))
        self.assertEqual((servers["subtype"], list(servers["servers"])), ("mcp_set_servers", ["agentic_complex"]))
        mcp = servers["servers"]["agentic_complex"]
        self.assertEqual((Path(mcp["command"]).resolve(), mcp["args"][:5]),
                         (Path(sys.executable).resolve(), ["-I", "-B", "-X", "utf8", str(BRIDGE)]))
        for flag, value in (("--tools", ""), ("--setting-sources", ""), ("--allowedTools", "mcp__agentic_complex"),
                            ("--permission-mode", "dontAsk"), ("--permission-prompts", "none"),
                            ("--input-format", "stream-json"), ("--output-format", "stream-json")):
            self.assertEqual(argv[argv.index(flag) + 1], value, flag)
        for flag in ("-p", "--strict-mcp-config", "--include-partial-messages", "--verbose", "--no-session-persistence"):
            self.assertIn(flag, argv)
        self.assertFalse([a for a in argv if a.startswith(("--model", "--effort", "--system-prompt"))])

        runner.query("run-1")
        request, before = runner.next("tool_request")
        self.assertEqual((request["run_id"], request["name"], request["args"]), ("run-1", "fixture_read", {"path": "notes.txt"}))
        # The tool_use id names the call, so the transport's tool events line up with the model's own block.
        self.assertEqual((request["tool_call_id"], request["item_id"], request["kind"]), ("toolu_1", "toolu_1", "tool_call"))
        self.assertEqual([(f["text"], f["item_id"], f["phase"]) for f in before if f["type"] == "text_delta"],
                         [("Hello ", "msg_1", "final")])
        runner.send({"type": "tool_result", "tool_call_id": "toolu_1", "run_id": "run-1",
                     "result": {"text": "fixture"}, "is_error": False})
        result, after = runner.next("result")
        frames = before + after
        self.assertEqual([(f["item_id"], f["status"]) for f in frames if f["type"] == "item"],
                         [("msg_1", "started"), ("msg_1", "completed"), ("msg_2", "started"), ("msg_2", "completed")])
        self.assertEqual({f["kind"] for f in frames if f["type"] in ("item", "text_delta")}, {"assistant_text"})
        self.assertEqual(json.loads(cli_log(runner.log, "tool_result")[0]["reply"]["result"]["content"][0]["text"]),
                         {"text": "fixture"})
        self.assertEqual((result["success"], result["subtype"], result["final_text"], result["model"]),
                         (True, "success", "Hello world", "claude-fake-1"))
        self.assertEqual(result["usage"], {"input_tokens": 12, "output_tokens": 8, "cache_read_input_tokens": 7,
                                           "cache_creation_input_tokens": 3})
        self.assertAlmostEqual(result["cost_usd"], 0.002)
        self.assertEqual(result["session_id"], "11111111-2222-3333-4444-555555555555")
        prompt = [r["message"] for r in cli_log(runner.log, "stdin") if r["message"]["type"] == "user"]
        self.assertEqual(prompt[0]["message"], {"role": "user", "content": "Read my notes"})

        # total_cost_usd counts the whole CLI session; each result carries its own turn's share.
        runner.query("run-2")
        request, _ = runner.next("tool_request")
        runner.send({"type": "tool_result", "tool_call_id": request["tool_call_id"], "run_id": "run-2",
                     "result": {"text": "fixture"}, "is_error": False})
        second, _ = runner.next("result")
        self.assertAlmostEqual(second["cost_usd"], 0.002)
        self.assertEqual(runner.close(), 0)
        self.assertIsNone(c8.check(runner.lines))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_ready_carries_the_model_from_init(self):
        runner = RunnerProcess(self)
        ready, _ = runner.next("ready")
        self.assertEqual(ready["model"], "claude-fake-1")
        self.assertNotIn("effort_applied", ready)

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_configured_model_and_effort_reach_the_cli(self):
        runner = RunnerProcess(self, model="sonnet", effort="low")
        ready, _ = runner.next("ready")
        argv = cli_log(runner.log, "argv")[0]["argv"]
        self.assertIn("--model=sonnet", argv)
        self.assertEqual(argv[argv.index("--effort") + 1], "low")
        self.assertEqual((ready["effort"], ready["effort_applied"]), ("low", True))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_auth_and_rate_limit_failures_are_classified(self):
        for script, code, retryable in (("auth", "auth_expired", False), ("rate", "rate_limited", True)):
            with self.subTest(script=script):
                runner = RunnerProcess(self, script)
                runner.next("ready")
                runner.query("run-1")
                result, before = runner.next("result")
                self.assertEqual((result["success"], result["subtype"]), (False, "failed"))
                self.assertEqual((result["failure"]["code"], result["failure"]["retryable"]), (code, retryable))
                # The CLI's error notice is not the character's answer.
                self.assertFalse([f for f in before if f["type"] in ("text_delta", "item")])
                self.assertEqual(result["final_text"], "")
                runner.close()
                self.assertIsNone(c8.check(runner.lines))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_a_builtin_tool_in_init_warns_without_failing(self):
        runner = RunnerProcess(self, extra_tools="Bash")
        ready, seen = runner.next("ready")
        self.assertEqual([f["type"] for f in seen], ["ready"])
        self.assertEqual((ready["tool_names"], ready["tool_inventory_verified"]), (["fixture_read"], False))
        self.assertEqual(runner.close(), 0)
        self.assertIsNone(c8.check(runner.lines))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_native_tools_run_in_the_workspace_with_builtin_tools(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = RunnerProcess(self, extra_tools="Bash,Read", native_tools=True, workspace_dir=workspace.name)
        ready, seen = runner.next("ready")
        self.assertEqual([f["type"] for f in seen], ["ready"])
        self.assertEqual((ready["tool_names"], ready["tool_inventory_verified"], ready["native_tools"]),
                         (["fixture_read"], False, True))
        self.assertEqual(ready["capabilities"]["builtin_tools"], "unverified")
        self.assertEqual(cli_log(runner.log, "argv")[0]["cwd"], os.path.realpath(workspace.name))
        initialize = control_requests(runner.log)[0]
        self.assertEqual(initialize["systemPrompt"], SYSTEM_PROMPT)
        self.assertNotIn("appendSystemPrompt", initialize)
        self.assertEqual(runner.close(), 0)
        self.assertTrue(os.path.isdir(workspace.name))
        self.assertFalse(os.path.exists(os.path.join(runner.config["state_dir"], "workspace")))
        self.assertIsNone(c8.check(runner.lines))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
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
                self.assertEqual(result["final_text"], behavior)
                reply = cli_log(runner.log, "permission_reply")[0]["reply"]["result"]
                self.assertNotIn("structuredContent", reply)
                self.assertEqual(json.loads(reply["content"][0]["text"])["behavior"], behavior)
                self.assertEqual(runner.close(), 0)
                self.assertIsNone(c8.check(runner.lines))

    def user_messages(self, runner):
        return [r["message"] for r in cli_log(runner.log, "stdin") if r["message"]["type"] == "user"]

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_a_steer_while_an_endfield_tool_runs_is_a_second_user_message(self):
        runner = RunnerProcess(self)
        runner.next("ready")
        runner.query("run-1")
        runner.next("tool_request")
        runner.send({"type": "steer", "run_id": "run-1", "steer_id": "steer-1", "text": "change of plan"})
        answer, _ = runner.next("steer_result")
        self.assertEqual((answer["run_id"], answer["steer_id"], answer["accepted"], answer["code"]),
                         ("run-1", "steer-1", True, None))
        deadline = time.monotonic() + 5
        while len(self.user_messages(runner)) < 2 and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(self.user_messages(runner)[1], {"type": "user", "message": {"role": "user", "content": "change of plan"},
                         "parent_tool_use_id": None, "session_id": "11111111-2222-3333-4444-555555555555"})
        self.assertIsNone(c8.check(runner.lines))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_a_steer_while_a_native_tool_is_in_flight_reaches_the_cli(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = RunnerProcess(self, "permission", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query("run-1")
        runner.next("permission_request")
        runner.send({"type": "steer", "run_id": "run-1", "steer_id": "steer-1", "text": "change of plan"})
        answer, _ = runner.next("steer_result")
        self.assertEqual((answer["accepted"], answer["code"]), (True, None))
        deadline = time.monotonic() + 5
        while len(self.user_messages(runner)) < 2 and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(self.user_messages(runner)[1], {"type": "user", "message": {"role": "user", "content": "change of plan"},
                         "parent_tool_use_id": None, "session_id": "11111111-2222-3333-4444-555555555555"})
        self.assertIsNone(c8.check(runner.lines))

    @unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
    def test_a_steer_after_result_is_refused_and_never_reaches_the_cli(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = RunnerProcess(self, "permission", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query("run-1")
        request, _ = runner.next("permission_request")
        runner.send({"type": "permission_result", "run_id": "run-1", "request_id": request["request_id"],
                     "option_id": "allow_once"})
        runner.next("result")
        runner.send({"type": "steer", "run_id": "run-1", "steer_id": "steer-2", "text": "change of plan"})
        answer, _ = runner.next("steer_result")
        self.assertEqual((answer["accepted"], answer["code"]), (False, "no_active_run"))
        self.assertEqual(runner.close(), 0)
        self.assertEqual(len(self.user_messages(runner)), 1)
        self.assertIsNone(c8.check(runner.lines))


@unittest.skipIf(sys.platform == "win32", "the fake Claude CLI is a /bin/sh script")
class ClaudePrewarmTest(unittest.TestCase):
    def test_prewarm_starts_the_runner_and_the_cli_the_first_init_uses(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.cli_transports import ClaudeConfig, ManagedClaudeCodeSession
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        cli, log = fake_cli(directory.name)
        session = ManagedClaudeCodeSession(ClaudeConfig(Path(directory.name) / "state", "", cli_path=cli,
                                                        workspace_dir=directory.name, native_tools=False), TOOLS)
        self.addCleanup(session.close)
        written, write = [], session._write
        session._write = lambda message, proc=None: (written.append(message), write(message, proc))[1]
        session.prewarm()
        spare = session.pid
        self.assertIsNotNone(spare)
        deadline = time.monotonic() + 10
        while not (os.path.exists(log) and cli_log(log, "argv")) and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(len(cli_log(log, "argv")), 1)
        # Started, but no request has reached the CLI: no prompt, no tools, no model call.
        self.assertEqual(cli_log(log, "stdin"), [])
        session.prewarm()
        self.assertEqual(session.pid, spare)
        ready = session.probe(SYSTEM_PROMPT)
        self.assertEqual((session.pid, len(cli_log(log, "argv"))), (spare, 1))
        self.assertEqual(ready["tool_names"], ["fixture_read"])
        self.assertEqual([message["type"] for message in written], ["prewarm", "init"])
        self.assertEqual([r["subtype"] for r in control_requests(log)], ["initialize", "mcp_set_servers"])
        self.assertEqual(control_requests(log)[0]["systemPrompt"], SYSTEM_PROMPT)
        self.assertFalse([r for r in cli_log(log, "stdin") if r["message"]["type"] == "user"])
        self.assertIsNone(c8.check([json.dumps({"v": 1, **message}) + "\n" for message in written]))


    def test_a_prewarmed_cli_that_exits_before_the_first_init_is_started_again(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.cli_transports import ClaudeConfig, ManagedClaudeCodeSession
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        cli, log = fake_cli(directory.name)
        session = ManagedClaudeCodeSession(ClaudeConfig(Path(directory.name) / "state", "", cli_path=cli,
                                                        workspace_dir=directory.name, native_tools=False), TOOLS)
        self.addCleanup(session.close)
        session.prewarm()
        deadline = time.monotonic() + 10
        while not (os.path.exists(log) and cli_log(log, "argv")) and time.monotonic() < deadline:
            time.sleep(.02)
        children = subprocess.run(["pgrep", "-P", str(session.pid)], capture_output=True, encoding="utf-8").stdout.split()
        self.assertEqual(len(children), 1)
        os.kill(int(children[0]), signal.SIGKILL)
        deadline = time.monotonic() + 10
        while session._proc.poll() is None and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertIsNotNone(session._proc.poll(), "the runner ends with its CLI")
        ready = session.probe(SYSTEM_PROMPT)
        self.assertEqual(ready["tool_names"], ["fixture_read"])
        self.assertEqual(len(cli_log(log, "argv")), 2)

class PermissionPreviewTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_large_tool_input_reaches_the_card_cut_with_its_path_whole(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import ClaudeRunner
        runner = ClaudeRunner()
        runner.active = {"id": "run-1", "cancelled": False, "done": None}
        frames = []
        runner.emit = frames.append
        raw = {"content": "中" * 50000, "file_path": "/work/a.txt"}
        task = asyncio.create_task(runner.permission({"tool_name": "Write", "input": raw}))
        await asyncio.sleep(0)
        [frame] = frames
        preview = frame["raw_input"]
        self.assertLessEqual(len(json.dumps(preview, ensure_ascii=False)), 30000)
        self.assertEqual((preview["truncated"], preview["file_path"]), (True, "/work/a.txt"))
        self.assertTrue(preview["content"].startswith("中"))
        runner._accept({"type": "permission_result", "run_id": "run-1", "request_id": frame["request_id"],
                        "option_id": "allow_once"})
        self.assertEqual(await task, (True, None))
        self.assertEqual(len(raw["content"]), 50000)

    async def test_a_long_command_keeps_the_card_title_short(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import ClaudeRunner
        runner = ClaudeRunner()
        runner.active = {"id": "run-1", "cancelled": False, "done": None}
        frames = []
        runner.emit = frames.append
        task = asyncio.create_task(runner.permission({"tool_name": "Bash", "input": {"command": "echo " + "x" * 50000}}))
        await asyncio.sleep(0)
        [frame] = frames
        self.assertEqual(len(frame["title"]), 500)
        self.assertTrue(frame["title"].startswith("Bash: echo x"))
        runner._accept({"type": "permission_result", "run_id": "run-1", "request_id": frame["request_id"],
                        "option_id": "allow_once"})
        self.assertEqual(await task, (True, None))

    async def test_agentds_deny_reason_reaches_the_model_and_any_other_deny_keeps_the_fixed_text(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import PERMISSION_TOOL, ClaudeRunner
        runner = ClaudeRunner()
        runner.native, runner.active = True, {"id": "run-1", "cancelled": False, "done": None}
        frames = []
        runner.emit = frames.append
        reason = "Not a dropped file. The dropped files are: /Users/me/Downloads/HYTu01.jpeg"
        for answer, expected in (({"message": reason}, reason), ({}, "The user did not allow this")):
            task = asyncio.create_task(runner.mcp_call(PERMISSION_TOOL, {
                "tool_name": "Read", "input": {"file_path": "/Users/me/Downloads/HYTUO1.jpeg"}}))
            await asyncio.sleep(0)
            runner._accept({"type": "permission_result", "run_id": "run-1", "request_id": frames[-1]["request_id"],
                            "option_id": None, **answer})
            result = await task
            self.assertEqual(json.loads(result["content"][0]["text"]), {"behavior": "deny", "message": expected})


class ContextTokensTest(unittest.IsolatedAsyncioTestCase):
    async def test_result_reports_the_last_message_starts_input_tokens(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import ClaudeRunner
        from types import SimpleNamespace

        async def write(_):
            pass
        runner = ClaudeRunner()
        runner.client = SimpleNamespace(write=write)
        runner.active = {"id": "run-1", "cancelled": False}
        frames = []
        runner.emit = frames.append
        task = asyncio.create_task(runner.run({"prompt": "Hi"}))
        await asyncio.sleep(0)
        run = runner.active
        for usage in ({"input_tokens": 5, "cache_creation_input_tokens": 100, "cache_read_input_tokens": 1000},
                      {"input_tokens": 7, "cache_creation_input_tokens": 20, "cache_read_input_tokens": "x"}):
            runner.stream_event(run, {"type": "message_start", "message": {"id": "m", "usage": usage}})
        run["done"].set_result({"type": "result", "subtype": "success", "is_error": False})
        await task
        result = [f for f in frames if f["type"] == "result"][-1]
        self.assertEqual(result["context_tokens"], 27)


class SteerTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_steer_with_no_tool_call_running_is_refused(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import ClaudeRunner
        from types import SimpleNamespace
        written = []

        async def write(message):
            written.append(message)
        runner = ClaudeRunner()
        runner.client = SimpleNamespace(write=write)
        runner.active = {"id": "run-1", "cancelled": False, "done": asyncio.get_running_loop().create_future()}
        frames = []
        runner.emit = frames.append
        await runner.steer({"run_id": "run-1", "steer_id": "steer-1", "text": "change of plan"})
        self.assertEqual((frames[-1]["accepted"], frames[-1]["code"]), (False, "not_steerable_now"))
        self.assertEqual(written, [])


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
        first = await start("run-1")
        say("msg_1", "Old ")
        await runner.interrupt("run-1")
        await asyncio.wait({first}, timeout=2)
        second = await start("run-2")
        say("msg_2", "answer")
        tool = await asyncio.wait_for(runner.mcp_call("fixture_read", {"path": "notes.txt"}), 2)
        result("Old answer")
        say("msg_3", "New answer")
        result("New answer")
        await asyncio.wait({second}, timeout=2)
        self.assertEqual([f["text"] for f in frames if f["type"] == "text_delta" and f["run_id"] == "run-2"],
                         ["New answer"])
        self.assertEqual([(f["run_id"], f["subtype"], f.get("final_text")) for f in frames if f["type"] == "result"],
                         [("run-1", "cancelled", None), ("run-2", "success", "New answer")])
        self.assertEqual(tool, {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]})
        self.assertFalse([f for f in frames if f["type"] == "tool_request"])


class ClaudeIsolationAndProcessGroupTest(unittest.IsolatedAsyncioTestCase):
    async def test_auto_memory_is_disabled_in_both_native_and_restricted_sessions(self):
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
                        await runner.start_cli(config)
                    _, env, _ = captured[0]
                    self.assertEqual(env.get("CLAUDE_CODE_SKIP_PROMPT_HISTORY"), "1")
                    self.assertEqual(env.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY"), "1")
                    if native:
                        self.assertNotIn("ENABLE_TOOL_SEARCH", env)
                    else:
                        self.assertEqual(env.get("ENABLE_TOOL_SEARCH"), "false")

    async def test_cli_spawns_in_its_own_group_and_disconnect_ends_the_tree(self):
        sys.path.insert(0, str(AGENTD))
        from types import SimpleNamespace
        from unittest import mock
        from character_agent.harness import claude_runner

        spawned = {}
        tracked, signaled, released = [], [], []

        class FakeStdout:
            async def readline(self):
                return b""

        class FakeProc:
            pid = 42424
            returncode = None
            stdin = SimpleNamespace(close=lambda: None)
            stdout = FakeStdout()
            _transport = SimpleNamespace(close=lambda: None)

        proc = FakeProc()

        async def fake_exec(*argv, **kwargs):
            spawned["argv"], spawned["kwargs"] = argv, kwargs
            return proc

        async def fake_end_child(child, stop):
            stop(False)
            child.returncode = 0

        client = claude_runner.ClaudeCli(["/fixture/claude"], {}, "/tmp", lambda _m: None, lambda _f: None)
        with mock.patch.object(claude_runner, "new_group_options", return_value={"start_new_session": True}), \
                mock.patch.object(claude_runner, "track_group", side_effect=tracked.append), \
                mock.patch.object(claude_runner, "signal_group", side_effect=lambda p, force=False: signaled.append((p, force))), \
                mock.patch.object(claude_runner, "release_group", side_effect=released.append), \
                mock.patch.object(claude_runner, "end_child", side_effect=fake_end_child), \
                mock.patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec):
            await client.start()
            self.assertEqual(spawned["kwargs"].get("start_new_session"), True)
            self.assertEqual(tracked, [proc])
            await client.disconnect()
        self.assertEqual(signaled, [(proc, False), (proc, True)])
        self.assertEqual(released, [proc])

    async def test_close_before_ready_ends_the_cli_process_tree(self):
        sys.path.insert(0, str(AGENTD))
        from types import SimpleNamespace
        from character_agent.harness.claude_runner import ClaudeRunner

        ended = []
        runner = ClaudeRunner()
        runner.client = SimpleNamespace(proc=object(), end_tree=lambda force=False: ended.append(force))
        runner._accept({"type": "close"})
        self.assertEqual(ended, [False])


if __name__ == "__main__":
    unittest.main()
