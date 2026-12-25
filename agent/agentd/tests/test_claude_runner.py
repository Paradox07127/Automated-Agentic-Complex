"""The Claude Code link against the scripted fake CLI."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from runner_fixture import TOOLS, Link
from character_agent.harness import claude_runner
from character_agent.harness.claude_runner import TOOL_PREFIX, ClaudeCli, ClaudeRunner, cli_argv
from character_agent.harness.stdio import RunnerFailure


class ClaudeRunnerTest(unittest.TestCase):
    def test_cli_argv_for_background_tasks_keeps_only_endfield_tools(self):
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
                runner = Link(self, "claude", "permission", native_tools=True, workspace_dir=workspace.name)
                runner.next("ready")
                runner.query()
                request, _ = runner.next("permission_request")
                self.assertEqual((request["run_id"], request["title"], request["raw_input"]),
                                 ("run-1", "Bash: ls", {"command": "ls"}))
                self.assertEqual([(o["option_id"], o["kind"]) for o in request["options"]],
                                 [("allow_once", "allow_once"), ("reject_once", "reject_once")])
                runner.permit(request, option_id)
                result, _ = runner.next("result")
                self.assertEqual(result["text"], behavior)
                reply = runner.logged("permission_reply")[0]["reply"]
                self.assertEqual((reply["behavior"], reply.get("updatedInput")),
                                 (behavior, {"command": "ls"} if behavior == "allow" else None))

    def test_a_plan_ends_on_the_users_card_in_ask_and_on_its_own_in_the_other_modes(self):
        plan = "1. Write it"
        for script, shown, mode, option_id, behavior in (
                ("plan", plan, "ask", "allow_once", "allow"), ("plan", plan, "ask", "reject_once", "deny"), ("plan", plan, "auto", None, "allow"),
                ("plan", plan, "all", None, "allow"), ("plan-unwritten", None, "ask", "allow_once", "allow")):
            with self.subTest(script=script, mode=mode, option_id=option_id):
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = Link(self, "claude", script, native_tools=True, workspace_dir=workspace.name, approval_mode=mode)
                runner.next("ready")
                runner.query()
                if option_id:
                    request, _ = runner.next("permission_request")
                    self.assertEqual((request["kind"], request["raw_input"]), ("switch_mode", shown))
                    runner.permit(request, option_id)
                result, before = runner.next("result")
                self.assertEqual((result["text"], [e for e in before if e["type"] == "permission_request"]), (behavior, []))

    def test_a_servers_page_opens_on_the_users_yes_and_a_form_with_fields_is_declined_and_told(self):
        page = {"action": "accept"}
        for script, option_id, opens, opened, reply in (("page", "allow_once", True, 1, page), ("page", "allow_once", False, 1, {"action": "decline"}),
                                                        ("page", "reject_once", True, 0, {"action": "decline"}),
                                                        ("question", "allow_once", True, 0, {"action": "accept", "content": {}}),
                                                        ("form", None, True, 0, {"action": "decline"})):
            with self.subTest((script, option_id, opens)), mock.patch("webbrowser.open", return_value=opens) as browser:
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = Link(self, "claude", script, native_tools=True, workspace_dir=workspace.name)
                runner.next("ready")
                runner.query()
                if option_id:
                    request, _ = runner.next("permission_request")
                    self.assertEqual(request["title"], "notes: Which one?" + (": https://example.com/x" if script == "page" else ""))
                    runner.permit(request, option_id)
                result, before = runner.next("result")
                self.assertEqual((json.loads(result["text"]), [e for e in before if e["type"] == "permission_request"]), (reply, []))
                self.assertEqual([call.args for call in browser.call_args_list], [("https://example.com/x",)] * opened)
                told = [entry["said"] for entry in runner.logged("told")] if script == "form" else []
                self.assertEqual(["notes" in said and "Which one?" in said for said in told], [True] * (script == "form"))

    def test_a_form_declined_while_no_call_of_the_turn_runs_is_told_with_the_next_message(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = Link(self, "claude", "agent-form", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query()
        self.assertEqual(runner.next("result")[0]["text"], "Started")
        for run_id, told in (("run-2", True), ("run-3", False)):
            runner.query(run_id)
            text = runner.next("result")[0]["text"]
            self.assertEqual((text.endswith("Read my notes"), "Which one?" in text), (True, told))

    def test_the_approval_setting_picks_the_mode_and_a_cli_that_runs_in_another_says_so(self):
        for mode, flag in (("auto", "auto"), ("ask", "default"), ("all", "bypassPermissions")):
            with self.subTest(mode=mode):
                argv = cli_argv("/fixture/claude", {"native_tools": True, "approval_mode": mode})
                # Without the allow rule the CLI's own check judges the app's tools too, and may refuse them.
                self.assertEqual([argv[argv.index(name) + 1] for name in ("--permission-mode", "--allowedTools")], [flag, "mcp__agentic_complex"])
        runner = ClaudeRunner({"native_tools": True}, {})
        emitted = []
        runner.emit = emitted.append
        for told in ("auto", "auto", "default", "acceptEdits"):
            runner.cli_message({"type": "system", "subtype": "init", "permissionMode": told})
        self.assertEqual([(e["type"], e["mode"]) for e in emitted], [("approval_mode", mode) for mode in ("auto", "ask", "ask")])

    def test_a_new_approval_mode_reaches_the_turn_under_way_and_a_cli_that_cannot_let_all_through_asks_the_app(self):
        for started, changes in (("ask", (("auto", "auto"), ("all", "default"), ("ask", "default"))), ("all", (("ask", "default"), ("all", "bypassPermissions")))):
            with self.subTest(started):
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = Link(self, "claude", "works", native_tools=True, workspace_dir=workspace.name, approval_mode=started)
                runner.next("ready")
                runner.query()
                for mode, _ in changes:
                    runner.runner.send({"type": "approval_mode", "mode": mode})
                    while runner.next("approval_mode")[0]["mode"] != mode:  # the turn's own start tells the mode too
                        pass
                self.assertEqual([told["request"]["mode"] for told in runner.logged("control") if told["request"]["subtype"] == "set_permission_mode"],
                                 [flag for _, flag in changes])
                self.assertEqual(runner.runner.active["cancelled"], False)

    def test_what_the_clis_own_check_refused_is_asked_once_and_runs_on_the_users_yes(self):
        for option_id, said, turns in (("allow_once", "refuseddone", 2), ("reject_once", "refused", 1)):
            with self.subTest(option_id):
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = Link(self, "claude", "refused", native_tools=True, workspace_dir=workspace.name)
                runner.next("ready")
                runner.query()
                request, _ = runner.next("permission_request")
                self.assertEqual((request["title"], request["raw_input"], request["refused"]), ("Bash: touch a", {"command": "touch a"}, True))
                runner.permit(request, option_id)
                result, before = runner.next("result")
                self.assertEqual((result["success"], result["text"], result["usage"]["output_tokens"]), (True, said, 8 * turns))
                self.assertFalse([e for e in before if e["type"] == "permission_request"])
                self.assertEqual(len(runner.logged("turn")), turns)

    def test_where_the_clis_own_check_does_not_run_the_user_is_asked_once_and_the_yes_counts(self):
        for option_id, behavior in (("allow_once", "allow"), ("reject_once", "deny")):
            with self.subTest(option_id):
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = Link(self, "claude", "unchecked", native_tools=True, workspace_dir=workspace.name)
                runner.next("ready")
                runner.query()
                request, before = runner.next("permission_request")
                self.assertEqual([e["mode"] for e in before if e["type"] == "approval_mode"], ["ask"])
                runner.permit(request, option_id)
                result, after = runner.next("result")
                self.assertEqual((result["success"], result["text"], [e for e in after if e["type"] == "permission_request"]),
                                 (True, "refused " + behavior, []))

    def test_a_stop_while_a_refused_call_waits_for_the_user_ends_the_run(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = Link(self, "claude", "refused", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query()
        runner.next("permission_request")
        runner.runner.send({"type": "interrupt", "run_id": "run-1"})
        result, _ = runner.next("result")
        self.assertEqual((result["success"], result["subtype"], len(runner.logged("turn"))), (False, "cancelled", 1))
        runner.query("run-2")
        self.assertEqual(runner.next("permission_request")[0]["run_id"], "run-2")

    def test_a_stop_takes_with_it_the_words_said_meanwhile_and_the_commands_that_run_on(self):
        for script in ("shell", "shell-old"):
            with self.subTest(script):
                workspace = tempfile.TemporaryDirectory()
                self.addCleanup(workspace.cleanup)
                runner = Link(self, "claude", script, native_tools=True, workspace_dir=workspace.name)
                runner.next("ready")
                runner.query()
                runner.next("item")
                runner.runner.send({"type": "steer", "run_id": "run-1", "steer_id": "s", "text": "Also this"})
                self.assertTrue(runner.next("steer_result")[0]["accepted"])
                runner.runner.send({"type": "interrupt", "run_id": "run-1"})
                if script == "shell-old":  # its answer to those words would pass for the answer to the next message
                    self.assertEqual(runner.next("error")[0]["code"], "cancelled")
                    continue
                self.assertEqual(runner.next("result")[0]["subtype"], "cancelled")
                runner.query("run-2")
                self.assertEqual(runner.next("result")[0]["text"], "Read my notes")
                self.assertIn({"subtype": "stop_task", "task_id": "task-1"}, [entry["request"] for entry in runner.logged("control")])

    def test_a_tool_the_session_starts_with_is_never_left_to_claude_codes_tool_search(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = Link(self, "claude", "normal", [*TOOLS, {**TOOLS[0], "name": "fixture_rare", "deferred": True}],
                               native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        always = runner.logged("tools")[0]["always"]
        self.assertEqual((always["fixture_read"], always["fixture_rare"]), (True, False))

    def test_claude_codes_own_tools_show_as_steps_while_they_run(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = Link(self, "claude", "own_tools", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query()
        result, frames = runner.next("result")
        self.assertEqual((result["success"], result["text"]), (True, "Done"))
        self.assertEqual([(f["item_id"], f["name"], f["status"], f.get("summary"), f.get("ok"))
                          for f in frames if f.get("kind") == "tool_call"],
                         [("toolu_1", "Bash", "started", "sleep 300", None),
                          ("toolu_1", "Bash", "completed", None, True),
                          ("toolu_2", "Read", "started", "/missing", None),
                          ("toolu_2", "Read", "completed", None, False)])

    def test_it_tells_the_files_its_own_tools_and_a_subagents_wrote(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        runner = Link(self, "claude", "writes", native_tools=True, workspace_dir=workspace.name)
        runner.next("ready")
        runner.query()
        _, frames = runner.next("result")
        self.assertEqual([f["files"] for f in frames if f["type"] == "files"],
                         [[os.path.join(workspace.name, name)] for name in ("list.md", "a.ipynb", "sub.md")])

    def test_an_answer_held_to_a_schema_is_the_object_alone(self):
        schema = {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"], "additionalProperties": False}
        runner = Link(self, "claude", "structured", output_schema=schema)
        runner.next("ready")
        runner.query()
        result, before = runner.next("result")
        self.assertEqual((result["success"], json.loads(result["text"])), (True, {"title": "x"}))
        self.assertFalse([f for f in before if f["type"] == "extra_tools"])

    def test_an_error_in_one_engine_ends_its_session_and_no_other(self):
        broken, other = Link(self, "claude", "normal"), Link(self, "claude", "normal")
        for runner in (broken, other):
            runner.next("ready")
        broken.runner.client.dispatch = lambda message: message["no such key"]
        broken.query()
        self.assertEqual(broken.next("error")[0]["code"], "claude_invalid_protocol")
        other.query()
        self.assertEqual(other.next("tool_request")[0]["name"], "fixture_read")

    def test_a_turn_without_a_network_says_so_once_and_goes_on_when_it_is_back(self):
        for script, network in (("offline", [False, True]), ("busy", [])):
            with self.subTest(script=script):
                runner = Link(self, "claude", script)
                runner.next("ready")
                runner.query()
                frame, before = runner.next("result")
                self.assertEqual((frame["success"], frame["text"]), (True, "Hello"))
                self.assertEqual([f["ok"] for f in before if f["type"] == "network"], network)


class UnansweredInterruptTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_turn_the_cli_goes_on_with_after_a_cancel_stays_out_of_the_next_run(self):

        async def write(_):
            pass

        async def control(request, timeout=30):
            raise RunnerFailure("claude_control_timeout")
        runner = ClaudeRunner({}, {})
        runner.client = SimpleNamespace(write=write, control=control, closed=None)
        runner.allowed_names = {"fixture_read"}
        frames = []
        runner.emit = frames.append

        async def start(run_id):
            runner.active = {"id": run_id, "cancelled": False}
            runner.run_task = asyncio.create_task(runner.run({"prompt": "Hi", "folders": []}))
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
            runner.cli_message({"type": "system", "subtype": "init", "tools": [TOOL_PREFIX + "fixture_read"]})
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

        class Cli(ClaudeCli):
            async def write(self, message):
                if self.closed:
                    raise RunnerFailure(self.closed)

            def signal(self, force=False):
                self.ended = True

        def stream(*events):
            return [{"type": "stream_event", "parent_tool_use_id": None, "event": event} for event in events]
        text = stream({"type": "message_start", "message": {"id": "msg_1"}},
                      {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello"}},
                      {"type": "message_stop"})

        async def turn(extra):
            runner = ClaudeRunner({}, {})
            runner.client = Cli([], {}, "", runner.cli_message, runner.exited)
            runner.client.ended = False
            runner.allowed_names = {"fixture_read"}
            frames = []
            runner.emit = frames.append
            runner.active = {"id": "run-1", "cancelled": False}
            task = asyncio.create_task(runner.run({"prompt": "Read my notes", "folders": []}))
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
    async def test_native_and_restricted_sessions_keep_no_memory(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            workspace = Path(directory) / "work"
            workspace.mkdir()
            for native in (True, False):
                with self.subTest(native=native):
                    captured = []

                    class DummyCli:
                        def __init__(self, argv, env, cwd, *_, **__):
                            captured.append((argv, env, cwd))

                        async def start(self):
                            pass

                    config = {"cli_path": str(Path(directory) / "claude"), "state_dir": str(state),
                              "native_tools": native, "workspace_dir": str(workspace), "approval_mode": "auto"}
                    with mock.patch.object(claude_runner, "ClaudeCli", DummyCli):
                        await ClaudeRunner(config, {}).start_client()
                    _, env, _ = captured[0]
                    self.assertEqual(env.get("CLAUDE_CODE_SKIP_PROMPT_HISTORY"), "1")
                    self.assertEqual(env.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY"), "1")
                    if native:
                        self.assertNotIn("ENABLE_TOOL_SEARCH", env)
                    else:
                        self.assertEqual(env.get("ENABLE_TOOL_SEARCH"), "false")
