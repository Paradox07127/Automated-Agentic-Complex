"""The Claude Code link against the scripted fake CLI."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from runner_fixture import TOOLS, Link, fake_claude
import support
from support import PICTURE
from character_agent.harness import claude_runner
from character_agent.harness.claude_runner import TOOL_PREFIX, ClaudeCli, ClaudeRunner, cli_argv
from character_agent.harness.cli_transports import ClaudeConfig, ManagedClaudeCodeSession
from character_agent.harness.stdio import RunnerFailure
from character_agent.harness.transport import join_reapers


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

    def test_the_pictures_of_a_message_go_before_its_words(self):
        runner = Link(self, "claude", "pictures")
        runner.next("ready")
        runner.query(images=[PICTURE])
        runner.next("result")
        runner.query("run-2")
        runner.next("result")
        self.assertEqual([turn["said"] for turn in runner.logged("turn")], [
            [{"type": "image", "source": {"type": "base64", "media_type": PICTURE["mimeType"], "data": PICTURE["data"]}},
             {"type": "text", "text": "Read my notes"}], "Read my notes"])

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

    def test_a_task_keeps_the_tools_for_coding_that_a_chat_goes_without(self):
        blocked = lambda task: cli_argv("/fixture/claude", {"native_tools": True, "approval_mode": "auto", "web_access": "search",  # noqa: E731
                                                            "awaits_agents": task})
        chat, task = (set(argv[argv.index("--disallowedTools") + 1].split(",")) for argv in map(blocked, (False, True)))
        self.assertEqual(task, {"AskUserQuestion"})
        self.assertTrue({"Artifact", "Workflow"} <= chat)
        self.assertFalse(chat & {"Bash", "Read", "Edit", "Write", "Skill", "ToolSearch", "Agent", "WebSearch"})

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
                self.assertEqual((request["title"], request["raw_input"]), ("Bash: touch a", {"command": "touch a"}))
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
                result, seen = runner.next("result")
                self.assertEqual((result["text"], [e["text"] for e in seen if e["type"] == "own_turn"]), ("Read my notes", []))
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


def begun(**fields):
    return {"type": "system", "subtype": "init", "session_id": "s", "model": "claude-fake-1", "permissionMode": "default",
            "capabilities": ["interrupt_cancel_queued_v1", "msg_lifecycle_v1"], **fields}


def named(ident):
    return {"user_message_uuid": ident, "user_message_uuids": [ident]} if ident else {}


def says(text, message="$1", at="m"):
    """A message of the model's; message: the user's that it is the first to answer, None in the middle of a turn or in one of the CLI's own."""
    return [{"type": "stream_event", "event": event, "parent_tool_use_id": None, **(named(message) if event["type"] == "message_start" else {})}
            for event in ({"type": "message_start", "message": {"id": at}}, {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}})] + [
            {"type": "assistant", "parent_tool_use_id": None, "message": {"id": at, "content": [{"type": "text", "text": text}]}},
            {"type": "stream_event", "event": {"type": "message_stop"}, "parent_tool_use_id": None}]


def ends(text, message="$1", own=False, **fields):
    return {"type": "result", "subtype": "success", "is_error": False, "result": text, "num_turns": 1, "usage": {"output_tokens": 5}, **named(message),
            **({"origin": {"kind": "task-notification"}} if own else {}), **fields}


def beside(*tasks):
    return {"type": "system", "subtype": "background_tasks_changed", "tasks": [{"task_id": ident, "task_type": kind} for ident, kind in tasks]}


def state(name):
    return {"type": "system", "subtype": "session_state_changed", "state": name}


AGENT, SERVER = ("agent-1", "local_agent"), ("bash-1", "local_bash")
ASKS = {"type": "control_request", "request_id": "ask-1", "request": {
    "subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "ls"}, "tool_use_id": "t", "agent_id": "agent-1"}}


class OwnTurnsTest(unittest.TestCase):
    def link(self, **config):
        runner = Link(self, "claude", "told", native_tools=True, workspace_dir=os.getcwd(), **config)
        runner.next("ready")
        return runner

    def test_a_turn_the_cli_begins_by_itself_is_no_runs(self):
        runner = self.link()
        runner.query()
        runner.tell(begun(), beside(SERVER), *says("One"), ends("One", total_cost_usd=1.0))
        self.assertEqual(runner.next("result")[0]["text"], "One")
        runner.query("run-2")
        runner.tell(begun(), *says("The build is done", None), ends("The build is done", None, own=True, total_cost_usd=1.5),
                    begun(), *says("Two", "$2"), ends("Two", "$2", total_cost_usd=1.75))
        result, seen = runner.next("result")
        own = [(e["run_id"], e["text"], e["usage"], e["cost_usd"]) for e in seen if e["type"] == "own_turn"]
        self.assertEqual(own, [("run-1", "The build is done", {"output_tokens": 5}, 0.5)])
        self.assertEqual((result["run_id"], result["text"], result["cost_usd"]), ("run-2", "Two", 0.25))
        self.assertEqual([e["text"] for e in seen if e["type"] == "text_delta"], ["Two"])

    def test_a_message_read_inside_such_a_turn_parts_its_words(self):
        runner = self.link()
        runner.query()
        runner.tell(begun(), *says("The build is done.", None), *says("Your answer", "$1", "m2"), ends("Your answer", own=True))
        result, seen = runner.next("result")
        self.assertEqual([e["text"] for e in seen if e["type"] == "own_turn"], ["The build is done."])
        self.assertEqual(result["text"], "Your answer")

    def test_ends_that_are_answered_together_are_told_once(self):
        runner = self.link()
        runner.query()
        runner.tell(begun(), *says("One"), ends("One"), begun(), ends("", None, own=True, num_turns=0), begun(), *says("Both are done", None),
                    ends("Both are done", None, own=True), begun(), *says("Later", None), ends("Later", None, own=True))
        # The result of "One" can arrive on either side of the notification. Read through the next distinct notification.
        self.assertEqual([runner.next("own_turn")[0]["text"] for _ in range(2)], ["Both are done", "Later"])

    def test_a_message_that_a_hook_blocks_inside_such_a_turn_ends_its_run(self):
        runner = self.link()
        runner.query()
        runner.tell(begun(), {"type": "command_lifecycle", "command_uuid": "$1", "state": "started"},
                    {"type": "command_lifecycle", "command_uuid": "$1", "state": "completed"},
                    {"type": "system", "subtype": "informational", "content": "blocked by hook: no"},
                    *says("The build is done", None), ends("The build is done", None, own=True))
        result, seen = runner.next("result", timeout=5)
        self.assertEqual((result["run_id"], result["success"], result["text"]), ("run-1", True, "blocked by hook: no"))
        self.assertEqual([e["text"] for e in seen if e["type"] == "own_turn"], ["The build is done"])

    def test_a_sub_agent_that_works_on_asks_after_the_run_until_the_cli_takes_the_question_back(self):
        runner = self.link(approval_mode="ask")
        runner.query()
        runner.tell(begun(), beside(AGENT), *says("One"), ends("One"))
        runner.next("result")
        runner.tell(ASKS)
        request = runner.next("permission_request", timeout=5)[0]
        self.assertEqual((request["run_id"], request["title"], request["beside"]), ("run-1", "Bash: ls", True))
        runner.permit(request, "allow_once")
        runner.tell({**ASKS, "request_id": "ask-2"})
        again = runner.next("permission_request")[0]
        [answer] = runner.logged("answered")
        self.assertEqual((answer["response"]["request_id"], answer["response"]["response"]["behavior"]), ("ask-1", "allow"))
        runner.tell({"type": "control_cancel_request", "request_id": "ask-2"})
        self.assertEqual(runner.next("permission_withdrawn")[0]["request_id"], again["request_id"])

    def test_a_stop_takes_back_what_a_sub_agent_asks(self):
        runner = self.link(approval_mode="ask")
        runner.query()
        runner.tell(begun(), beside(AGENT), ASKS)
        request = runner.next("permission_request")[0]
        runner.runner.send({"type": "interrupt", "run_id": "run-1"})
        self.assertEqual((request["beside"], runner.next("permission_withdrawn", timeout=5)[0]["request_id"]), (True, request["request_id"]))

    def test_a_stop_after_the_run_ends_the_sub_agents_alone_and_takes_back_what_they_ask(self):
        runner = self.link(approval_mode="ask")
        runner.query()
        runner.tell(begun(), beside(AGENT, SERVER), *says("One"), ends("One"))
        runner.next("result")
        runner.tell(ASKS)
        request = runner.next("permission_request", timeout=5)[0]
        before = len(runner.logged("control"))
        runner.runner.stop_run(None)
        self.assertEqual(runner.next("permission_withdrawn", timeout=5)[0]["request_id"], request["request_id"])
        support.wait_for(lambda: len(runner.logged("control")) > before)
        self.assertEqual([line["request"]["subtype"] for line in runner.logged("control")[before:]], ["interrupt"])

    def test_a_job_ends_with_the_turn_after_its_last_sub_agent_and_waits_for_no_command(self):
        runner = self.link(awaits_agents=True)
        runner.query()
        runner.tell(state("running"), begun(), beside(AGENT, SERVER), *says("Two agents work"), ends("Two agents work"),
                    {"type": "assistant", "parent_tool_use_id": "t", "message": {"id": "s", "content": [{"type": "text", "text": "sub"}]}},
                    beside(SERVER), begun(), *says("The whole report", None, "m2"), ends("The whole report", None, own=True), state("idle"))
        result, seen = runner.next("result")
        self.assertEqual((result["success"], result["text"], result["usage"]), (True, "The whole report", {"output_tokens": 10}))
        self.assertEqual([e["text"] for e in seen if e["type"] in ("text_delta", "own_turn")], ["Two agents work", "The whole report"])

    def test_a_job_whose_sub_agents_end_without_a_word_or_whose_turn_fails_ends_with_what_it_has(self):
        for name, last, outcome in (("no turn follows", [beside(), state("idle")], ("success", "Working")),
                                    ("failed", [begun(), ends("overloaded", None, own=True, is_error=True)], ("failed", "Working"))):
            with self.subTest(name):
                runner = self.link(awaits_agents=True)
                runner.query()
                runner.tell(state("running"), begun(), beside(AGENT), *says("Working"), ends("Working"), *last)
                result = runner.next("result")[0]
                self.assertEqual((result["subtype"], result["text"]), outcome)

    def test_a_failed_empty_follow_up_ends_the_job_with_its_error_and_both_turns_usage(self):
        runner = self.link(awaits_agents=True)
        runner.query()
        runner.tell(state("running"), begun(), beside(AGENT), *says("Working"), ends("Working"),
                    beside(), begun(), ends("", None, own=True, num_turns=0, subtype="error_during_execution",
                                            is_error=True, errors=["Tool failed"], usage={"input_tokens": 2}), state("idle"))
        result = runner.next("result")[0]
        self.assertFalse(result["success"])
        self.assertEqual(result["subtype"], "error_during_execution")
        self.assertEqual(result["failure"], {"code": "tool_failed", "detail": "Tool failed"})
        self.assertEqual(result["usage"], {"output_tokens": 5, "input_tokens": 2})

    def test_a_refused_key_is_not_told_as_an_expired_sign_in(self):
        for mode, code in (("existing_login", "auth_expired"), ("api_key", "credentials_rejected")):
            with self.subTest(mode):
                runner = self.link(auth_mode=mode)
                runner.query()
                runner.tell(begun(), {**ends("Invalid API key"), "is_error": True, "api_error_status": 401})
                self.assertEqual(runner.next("result")[0]["failure"]["code"], code)

    def test_a_refused_key_ends_the_run_at_once_and_an_overloaded_service_does_not(self):
        runner = self.link(auth_mode="api_key", settings={"apiKeyHelper": "print-key"})
        runner.query()
        retry = {"type": "system", "subtype": "api_retry", "attempt": 1, "max_retries": 10, "retry_delay_ms": 500}
        runner.tell(begun(), {**retry, "error_status": 529}, {**retry, "error_status": 401})
        self.assertEqual(runner.next("error", timeout=5)[0]["failure"]["code"], "credentials_rejected")

    def test_a_stop_while_only_a_sub_agent_works_ends_the_session(self):
        runner = self.link(awaits_agents=True)
        runner.query()
        runner.tell(state("running"), begun(), beside(AGENT), *says("Working"), ends("Working"), {**ASKS, "request_id": "seen"})
        runner.next("permission_request")
        runner.runner.stop_run("run-1")
        event = runner.next("error", timeout=5)[0]
        self.assertEqual((event["run_id"], event["code"]), ("run-1", "cancelled"))

    def test_its_list_of_steps_becomes_the_plan(self):
        def call(ident, name, args, **result):
            return ({"type": "assistant", "parent_tool_use_id": None, "message": {"id": "m", "content": [
                        {"type": "tool_use", "id": ident, "name": name, "input": args}]}, **named("$1")},
                    {"type": "user", "parent_tool_use_id": None, "tool_use_result": result, "message": {"content": [
                        {"type": "tool_result", "tool_use_id": ident, "content": "ok"}]}})
        runner = self.link()
        runner.query()
        runner.tell(begun(), *call("t1", "TaskCreate", {"subject": "Read"}, task={"id": "1"}), *call("t2", "TaskCreate", {"subject": "Write"}, task={"id": "2"}),
                    *call("t3", "TaskUpdate", {"taskId": "1", "status": "completed"}), *call("t4", "TaskUpdate", {"taskId": "2", "status": "deleted"}),
                    *call("t5", "TodoWrite", {"todos": [{"content": "Check", "status": "in_progress", "activeForm": "Checking"}]}), ends("Done"))
        _, seen = runner.next("result")
        self.assertEqual([[(step["text"], step["status"]) for step in e["steps"]] for e in seen if e["type"] == "plan"], [
            [("Read", "pending")], [("Read", "pending"), ("Write", "pending")], [("Read", "completed"), ("Write", "pending")],
            [("Read", "completed")], [("Check", "in_progress")]])
        self.assertEqual([e for e in seen if e["type"] == "item"], [])


class UnansweredInterruptTest(unittest.TestCase):
    def test_a_stop_the_cli_never_answers_ends_its_process(self):
        with tempfile.TemporaryDirectory() as folder:
            cli, _ = fake_claude(folder, "shell")
            session = ManagedClaudeCodeSession(ClaudeConfig(folder, "", cli_path=cli, workspace_dir=folder, native_tools=True))
            try:
                events = session.stream("Start", system_prompt="", timeout=7)
                self.assertEqual(next(events)["type"], "ready")
                self.assertEqual(next(events)["type"], "item")
                client = session._link.client
                with mock.patch.object(client, "control", side_effect=RunnerFailure(client.TIMEOUT)):
                    session.interrupt()
                    self.assertEqual(list(events)[-1]["subtype"], "cancelled")
                join_reapers()
                self.assertIsNotNone(client.proc.returncode, "the CLI still runs after Stop")
            finally:
                session.close()
                join_reapers()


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
            for native, more in ((True, {}), (False, {}), (False, {"cache": "instructions"}), (False, {"cache": "off"})):
                with self.subTest(native=native, **more):
                    captured = []

                    class DummyCli:
                        def __init__(self, argv, env, cwd, *_, **__):
                            captured.append((argv, env, cwd))

                        async def start(self):
                            pass

                    config = {"cli_path": str(Path(directory) / "claude"), "state_dir": str(state),
                              "native_tools": native, "workspace_dir": str(workspace), "approval_mode": "auto", **more}
                    with mock.patch.object(claude_runner, "ClaudeCli", DummyCli):
                        await ClaudeRunner(config, {}).start_client()
                    _, env, _ = captured[0]
                    self.assertEqual(env.get("CLAUDE_CODE_SKIP_PROMPT_HISTORY"), "1")
                    self.assertEqual(env.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY"), "1")
                    if native:
                        self.assertNotIn("ENABLE_TOOL_SEARCH", env)
                    else:
                        self.assertEqual(env.get("ENABLE_TOOL_SEARCH"), "false")
                    self.assertEqual({key: env[key] for key in env if "PROMPT_CACH" in key}, {
                        "instructions": {"CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL": "5m"}, "off": {"DISABLE_PROMPT_CACHING": "1"}}.get(more.get("cache"), {}))
