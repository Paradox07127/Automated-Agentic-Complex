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
import time
import unittest

import support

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
    return support.program(directory, "claude", FAKE, FAKE_CLAUDE_SCRIPT=script, FAKE_CLAUDE_LOG=log, **env), log


def cli_log(log, event):
    with open(log, encoding="utf-8") as f:
        return [r for r in map(json.loads, f) if r["event"] == event]


def control_requests(log):
    return [r["message"]["request"] for r in cli_log(log, "stdin") if r["message"]["type"] == "control_request"]


class RunnerProcess:
    """One claude_runner process; every frame in both directions is kept in order in `lines`."""

    def __init__(self, test, script="normal", model="", extra_tools="", init_fields="", **config):
        self.dir = tempfile.TemporaryDirectory()
        test.addCleanup(self.dir.cleanup)
        cli, self.log = fake_cli(self.dir.name, script, FAKE_CLAUDE_EXTRA_TOOLS=extra_tools,
                                 FAKE_CLAUDE_INIT_FIELDS=init_fields)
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
        # --setting-sources does not reach a plugin the environment loads; safe mode keeps its hooks, skills and commands off.
        for flag in ("--strict-mcp-config", "--safe-mode", "--disable-slash-commands"):
            self.assertIn(flag, argv)
        self.assertNotIn("--permission-prompt-tool", argv)

    def test_native_claude_asks_through_the_question_card_not_its_own_question_tools(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import cli_argv
        # An approval card cannot carry Claude's own question or its answer; ask_user can.
        for web, expected in (("off", {"AskUserQuestion", "ExitPlanMode", "WebSearch", "WebFetch"}),
                              ("search_and_fetch", {"AskUserQuestion", "ExitPlanMode"})):
            argv = cli_argv("/fixture/claude", {"native_tools": True, "web_access": web})
            self.assertEqual(argv.count("--disallowedTools"), 1)
            self.assertEqual(set(argv[argv.index("--disallowedTools") + 1].split(",")), expected, web)
            # The user's own Claude setup stays on with native tools.
            self.assertNotIn("--safe-mode", argv)
        self.assertNotIn("--disallowedTools", cli_argv("/fixture/claude", {"native_tools": False}))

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
        for flag in ("-p", "--strict-mcp-config", "--include-partial-messages", "--verbose", "--no-session-persistence",
                     "--safe-mode"):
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


class ClaudePrewarmTest(unittest.TestCase):
    def test_a_prewarmed_cli_that_exits_before_the_first_init_is_started_again(self):
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.cli_transports import ClaudeConfig, ManagedClaudeCodeSession
        from character_agent.harness.transport import join_reapers
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(join_reapers)  # a runner still open holds the directory it works in
        cli, log = fake_cli(directory.name)
        session = ManagedClaudeCodeSession(ClaudeConfig(Path(directory.name) / "state", "", cli_path=cli,
                                                        workspace_dir=directory.name, native_tools=False), TOOLS)
        self.addCleanup(session.close)
        session.prewarm()
        deadline = time.monotonic() + 10
        while not (os.path.exists(log) and cli_log(log, "argv")) and time.monotonic() < deadline:
            time.sleep(.02)
        [cli_start] = cli_log(log, "argv")
        support.kill(cli_start["pid"])
        deadline = time.monotonic() + 10
        while session._proc.poll() is None and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertIsNotNone(session._proc.poll(), "the runner ends with its CLI")
        ready = session._ensure(SYSTEM_PROMPT)
        self.assertEqual(ready["tool_names"], ["fixture_read"])
        self.assertEqual(len(cli_log(log, "argv")), 2)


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
        self.assertEqual([(f["run_id"], f["subtype"], f.get("final_text")) for f in frames if f["type"] == "result"],
                         [("run-1", "cancelled", None), ("run-2", "success", "New answer")])
        self.assertEqual(tool, {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]})
        self.assertFalse([f for f in frames if f["type"] == "tool_request"])

    def restricted_runner(self):
        """A restricted ClaudeRunner over a CLI that takes every write, answers no control request and ends at once."""
        sys.path.insert(0, str(AGENTD))
        from character_agent.harness.claude_runner import ClaudeCli, ClaudeRunner
        from character_agent.harness.codex_runner import RunnerFailure

        class Cli(ClaudeCli):
            async def write(self, message):
                if self.closed:
                    raise RunnerFailure(self.closed)

            async def control(self, request, timeout=30):
                raise RunnerFailure("claude_control_timeout")

            def end_tree(self, force=False):
                pass
        runner = ClaudeRunner()
        runner.client = Cli([], {}, "", runner.cli_message, runner.cli_exited)
        runner.allowed_names, runner.config = {"fixture_read"}, {"tool_timeout": 0.5}
        frames = []
        runner.emit = frames.append
        return runner, frames

    async def test_a_bridge_call_before_the_query_s_run_starts_is_refused(self):
        runner, frames = self.restricted_runner()
        # The query has made run-1 the active run and its task has not started; the previous turn sent this call late.
        runner.active = {"id": "run-1", "cancelled": False}
        late = await runner.mcp_call("fixture_read", {"path": "notes.txt"})
        self.assertEqual(late, {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]})
        self.assertEqual(frames, [])

    async def test_a_cancelled_turn_s_late_init_does_not_vouch_for_the_next_run(self):
        runner, frames = self.restricted_runner()
        init = {"type": "system", "subtype": "init", "tools": ["mcp__agentic_complex__fixture_read"]}
        runner.active = {"id": "run-1", "cancelled": False}
        first = runner.run_task = asyncio.create_task(runner.run({"prompt": "Hi"}))
        await asyncio.sleep(0)
        await runner.interrupt("run-1")
        await asyncio.wait({first}, timeout=2)
        runner.active = {"id": "run-2", "cancelled": False}
        second = asyncio.create_task(runner.run({"prompt": "Hello"}))
        await asyncio.sleep(0)
        # The cancelled turn's init comes late, then its result; run-2's output comes with no init of its own.
        runner.client.dispatch(init)
        runner.client.dispatch({"type": "result", "subtype": "success", "is_error": False, "result": "Old"})
        runner.client.dispatch({"type": "stream_event", "parent_tool_use_id": None,
                                "event": {"type": "message_start", "message": {"id": "msg_2"}}})
        runner.client.dispatch({"type": "result", "subtype": "success", "is_error": False, "result": "New"})
        await asyncio.wait({second}, timeout=2)
        self.assertEqual([(f["type"], f["run_id"], f.get("code")) for f in frames if f.get("run_id") == "run-2"],
                         [("error", "run-2", "tool_inventory_unreported")])


class RestrictedToolInventoryTest(unittest.IsolatedAsyncioTestCase):
    GIVEN = ("fixture_read", "remember", "say")
    # What an init may list: the CLI's name of a given tool, another case of it, the bare name, the same name under
    # another MCP server, and a built-in.
    LISTED = ("mcp__agentic_complex__fixture_read", "mcp__agentic_complex__remember",
              "mcp__agentic_complex__Fixture_read", "fixture_read", "mcp__other__remember", "Bash")
    EXTRAS = ({}, {"slash_commands": ["reflect"]}, {"skills": ["review"]},
              {"slash_commands": ["reflect"], "skills": ["review"]})
    # The turn's init comes before its output, after its first text, never (a tool call comes first), or without a
    # tools list.
    ORDERS = ("first", "late", "absent", "unlisted")

    async def test_a_restricted_turn_goes_on_only_when_its_init_lists_given_tools_before_any_output(self):
        sys.path.insert(0, str(AGENTD))
        from itertools import chain, combinations, product
        from character_agent.harness.claude_runner import TOOL_PREFIX, ClaudeCli, ClaudeRunner
        from character_agent.harness.codex_runner import RunnerFailure

        class Cli(ClaudeCli):
            async def write(self, message):
                if self.closed:
                    raise RunnerFailure(self.closed)

            def end_tree(self, force=False):
                self.ended = True

        def subsets(names):
            return list(chain.from_iterable(combinations(names, k) for k in range(len(names) + 1)))

        def stream(*events):
            return [{"type": "stream_event", "parent_tool_use_id": None, "event": event} for event in events]
        text = stream({"type": "message_start", "message": {"id": "msg_1"}},
                      {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello"}},
                      {"type": "message_stop"})

        async def turn(given, listed, extra, order):
            runner = ClaudeRunner()
            runner.client = Cli([], {}, "", runner.cli_message, runner.cli_exited)
            runner.client.ended = False
            runner.allowed_names, runner.config = set(given), {"tool_timeout": 2}
            frames = []
            runner.emit = frames.append
            runner.active = {"id": "run-1", "cancelled": False}
            task = asyncio.create_task(runner.run({"prompt": "Read my notes"}))
            await asyncio.sleep(0)
            init = {"type": "system", "subtype": "init", "session_id": "s", "slash_commands": [], "skills": [],
                    **({} if order == "unlisted" else {"tools": list(listed)}), **extra}

            async def call_tool():
                if not given:
                    return None
                name = sorted(given)[0]
                # The bridge's call comes over its own channel and can reach the runner before the CLI's message of it.
                if order != "absent":
                    runner.client.dispatch({"type": "assistant", "parent_tool_use_id": None, "message": {"id": "msg_1",
                        "content": [{"type": "tool_use", "id": "toolu_1", "name": TOOL_PREFIX + name,
                                     "input": {"path": "notes.txt"}}]}})
                call = asyncio.create_task(runner.mcp_call(name, {"path": "notes.txt"}))
                while not call.done() and not runner.pending:
                    await asyncio.sleep(0)
                for _, future in list(runner.pending.values()):
                    future.set_result({"result": {"text": "fixture"}, "is_error": False})
                return await call
            tool = await call_tool() if order == "absent" else None
            for message in {"late": [*text, init], "absent": text}.get(order, [init, *text]):
                runner.client.dispatch(message)
            if order != "absent":
                tool = await call_tool()
            runner.client.dispatch({"type": "result", "subtype": "success", "is_error": False, "result": "Hello"})
            await asyncio.wait_for(task, 2)
            return frames, runner.client.ended, tool

        states = list(product(subsets(self.GIVEN), subsets(self.LISTED), self.EXTRAS, self.ORDERS))
        for given, listed, extra, order in states:
            frames, ended, tool = await turn(given, listed, extra, order)
            state = f"given={given} listed={listed} extra={extra} order={order} (one of {len(states)} states)"
            if order == "first" and set(listed) <= {TOOL_PREFIX + name for name in given} and not extra:
                self.assertFalse(ended, state)
                self.assertEqual([f.get("text") for f in frames if f["type"] == "text_delta"], ["Hello"], state)
                self.assertEqual([f["name"] for f in frames if f["type"] == "tool_request"], sorted(given)[:1], state)
                self.assertEqual((frames[-1]["type"], frames[-1]["success"]), ("result", True), state)
            else:
                code = "tool_inventory_mismatch" if order == "first" else "tool_inventory_unreported"
                self.assertEqual([(f["type"], f.get("run_id"), f.get("code")) for f in frames],
                                 [("error", "run-1", code)], state)
                self.assertTrue(ended, "the CLI ends with the turn; " + state)
                self.assertTrue(tool is None or tool["isError"], state)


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
                        await runner.start_client(config)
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
        from character_agent.harness import claude_runner, codex_runner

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
        with mock.patch.object(codex_runner, "new_group_options", return_value={"start_new_session": True}), \
                mock.patch.object(codex_runner, "track_group", side_effect=tracked.append), \
                mock.patch.object(codex_runner, "signal_group", side_effect=lambda p, force=False: signaled.append((p, force))), \
                mock.patch.object(codex_runner, "release_group", side_effect=released.append), \
                mock.patch.object(codex_runner, "end_child", side_effect=fake_end_child), \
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
