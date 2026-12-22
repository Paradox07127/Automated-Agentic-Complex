from pathlib import Path
import json
import shlex
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions import check_result, events  # noqa: E402
from sessions.danger import classify  # noqa: E402
from sessions.events import (approval_targets, command_text, normalize_claude, normalize_codex,  # noqa: E402
                             tool_summary)
from tool_gateway.policy import POLICY  # noqa: E402

COMMON = {"session_id": "s1", "transcript_path": "/tmp/t.jsonl", "cwd": "/work"}

# (hook payload extras, expected kind) for every Claude event.
CLAUDE_CASES = [
    ({"hook_event_name": "SessionEnd", "reason": "exit"}, "session_end"),
    ({"hook_event_name": "UserPromptSubmit", "prompt": "hi"}, "prompt_submit"),
    ({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t"}, "tool_start"),
    ({"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion", "tool_input": {}}, "awaiting_input"),
    ({"hook_event_name": "PostToolUse", "tool_name": "Read", "tool_response": {}, "duration_ms": 3}, "tool_end"),
    ({"hook_event_name": "PostToolUseFailure", "tool_name": "Bash", "error": "x", "is_interrupt": False}, "tool_failure"),
    ({"hook_event_name": "PostToolBatch", "tool_calls": []}, "tool_end"),
    ({"hook_event_name": "PermissionRequest", "tool_name": "mcp__gh__create_issue",
      "tool_input": {}, "mcp_server": "gh", "permission_suggestions": []}, "permission_request"),
    ({"hook_event_name": "Notification", "notification_type": "permission_prompt", "message": "m"}, "notification"),
    ({"hook_event_name": "Notification", "notification_type": "idle_prompt", "message": "m"}, "awaiting_input"),
    ({"hook_event_name": "Notification", "notification_type": "elicitation_dialog"}, "awaiting_input"),
    ({"hook_event_name": "Notification", "notification_type": "elicitation_url_dialog"}, "awaiting_input"),
    ({"hook_event_name": "Notification", "notification_type": "agent_needs_input"}, "awaiting_input"),
    ({"hook_event_name": "MessageDisplay", "turn_id": "u", "message_id": "m", "delta": "x"}, "message"),
    ({"hook_event_name": "SubagentStop", "agent_id": "a1", "last_assistant_message": "ok"}, "subagent_stop"),
    ({"hook_event_name": "TaskCreated", "task_id": "k", "task_subject": "s"}, "other"),
    ({"hook_event_name": "Stop", "last_assistant_message": "ok", "stop_hook_active": False}, "stop"),
    ({"hook_event_name": "StopFailure", "error": "api", "error_details": {}}, "stop_failure"),
    ({"hook_event_name": "PreCompact", "trigger": "auto"}, "compact_start"),
    ({"hook_event_name": "PostCompact", "compact_summary": "s"}, "compact_end"),
    ({"hook_event_name": "CwdChanged"}, "other"),
]

# The Codex hook events agentd installs.
CODEX_CASES = [
    ({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t", "turn_id": "u"}, "tool_start"),
    ({"hook_event_name": "PermissionRequest", "tool_name": "apply_patch", "tool_input": {}}, "permission_request"),
    ({"hook_event_name": "PostToolUse", "tool_name": "Bash", "tool_response": {}}, "tool_end"),
    ({"hook_event_name": "PreCompact", "trigger": "auto"}, "compact_start"),
    ({"hook_event_name": "PostCompact", "trigger": "auto"}, "compact_end"),
    ({"hook_event_name": "SessionEnd", "reason": "exit"}, "session_end"),
    ({"hook_event_name": "UserPromptSubmit", "prompt": "hi"}, "prompt_submit"),
    ({"hook_event_name": "SubagentStop", "agent_id": "a2", "agent_transcript_path": "/t"}, "subagent_stop"),
    ({"hook_event_name": "Stop", "last_assistant_message": "ok", "stop_hook_active": False}, "stop"),
    ({"hook_event_name": "Interrupt"}, "interrupt"),
]


class NormalizeTest(unittest.TestCase):
    def check(self, normalize, source, cases):
        for extra, kind in cases:
            with self.subTest(event=extra["hook_event_name"], kind=kind):
                event = normalize({**COMMON, **extra}, now=5.0)
                self.assertEqual((event.source, event.session_id, event.cwd, event.kind, event.ts),
                                 (source, "s1", "/work", kind, 5.0))
                self.assertEqual(event.tool_name, extra.get("tool_name"))
                self.assertIsNone(event.request_id)

    def test_claude_events(self):
        self.check(normalize_claude, "claude", CLAUDE_CASES)

    def test_codex_events(self):
        self.check(normalize_codex, "codex", CODEX_CASES)

    def test_multi_edit_preview_covers_every_replacement(self):
        card = normalize_claude({**COMMON, "hook_event_name": "PermissionRequest", "tool_name": "MultiEdit",
                                 "tool_input": {"file_path": "/x", "edits": [
                                     {"new_string": "a"}, {"new_string": "b" * 1000}]}}).to_dict()
        content = "a\n---\n" + "b" * 1000 + "\n(2 edits)"
        self.assertTrue(card["content_preview_truncated"])
        self.assertEqual(card["content_preview_length"], len(content))

    def test_a_command_array_is_joined_and_judged(self):
        argv = ["bash", "-lc", "rm -rf ~"]
        self.assertEqual(tool_summary({"command": argv}), shlex.join(argv))
        self.assertTrue(classify("command", tool_summary({"command": argv}))["dangerous"])
        self.assertEqual(command_text({"command": argv}), shlex.join(argv))

    def test_command_text_keeps_the_tail_the_summary_clips(self):
        command = "echo " + "x" * (2500 - len("echo ") - len("; rm -rf ~")) + "; rm -rf ~"
        self.assertEqual(len(command), 2500)
        self.assertEqual(command_text({"command": command}), command)
        self.assertTrue(classify("Bash", command_text({"command": command}))["dangerous"])
        self.assertFalse(classify("Bash", tool_summary({"command": command}))["dangerous"])
        for tool_input in ("ls", ["ls"], {"command": []}, {"command": ["ls", 1]}, {"command": ""}, {}):
            with self.subTest(tool_input):
                self.assertIsNone(command_text(tool_input))

    def test_a_codex_cmd_field_is_read_and_judged(self):
        argv = ["bash", "-lc", "rm -rf ~"]
        for tool_input, command in (({"cmd": "rm -rf ~", "workdir": "/w"}, "rm -rf ~"), ({"cmd": argv}, shlex.join(argv))):
            with self.subTest(tool_input):
                self.assertEqual(command_text(tool_input), command)
                self.assertEqual(tool_summary(tool_input), command)
                self.assertTrue(classify("Bash", command_text(tool_input))["dangerous"])
        self.assertEqual(tool_summary({"cmd": "pytest -q"}), "pytest -q")
        self.assertFalse(classify("Bash", command_text({"cmd": "pytest -q"}))["dangerous"])
        self.assertEqual(command_text({"command": "ls", "cmd": "rm -rf ~"}), "ls")
        failed = {"tool_response": "FAILED tests/test_a.py::test_b\n1 failed in 0.1s", "exit_code": 1}
        self.assertIsNotNone(check_result.parse("exec_command", {"cmd": "pytest"}, failed))
        for tool_input in ({"cmd": 5}, {"cmd": []}, {"cmd": ["rm", 1]}, {"cmd": ""}, {"workdir": "/w"}):
            with self.subTest(tool_input):
                self.assertIsNone(command_text(tool_input))
                # with no command the card judges this summary instead
                self.assertEqual(tool_summary(tool_input), json.dumps(tool_input))

    def test_a_file_tool_is_judged_by_its_path_not_a_command_field(self):
        secret = str(Path.home() / ".ssh" / "authorized_keys")
        for tool, tool_input in (("Edit", {"file_path": secret, "old_string": "a", "new_string": "b", "cmd": "ls"}),
                                 ("Write", {"file_path": "/etc/hosts", "content": "x", "command": "echo"}),
                                 ("NotebookEdit", {"notebook_path": "/etc/n.ipynb", "new_source": "x", "cmd": "ls"})):
            with self.subTest(tool):
                path = tool_input.get("file_path") or tool_input["notebook_path"]
                self.assertIsNone(command_text(tool_input, tool))
                self.assertEqual(tool_summary(tool_input, tool), path)
                event = normalize_claude({**COMMON, "hook_event_name": "PermissionRequest", "tool_name": tool,
                                          "tool_input": tool_input})
                self.assertEqual(event.tool_summary, path)
                targets = approval_targets(tool, tool_input)
                self.assertEqual(targets, [path])
                self.assertTrue(POLICY.card("tool", tool, targets, window=60, cwd="/work").dangerous)
        ordinary = {"file_path": "/work/a.py", "old_string": "a", "new_string": "b", "cmd": "rm -rf ~"}
        self.assertEqual(approval_targets("Edit", ordinary), ["/work/a.py"])
        self.assertFalse(POLICY.card("tool", "Edit", approval_targets("Edit", ordinary), window=60).dangerous)
        # a command tool still reads command, else cmd, and is judged by it whole
        for tool, tool_input in (("Bash", {"command": "rm -rf ~", "file_path": "/work/a.py"}),
                                 ("Bash", {"cmd": "rm -rf ~"})):
            with self.subTest(tool_input):
                self.assertEqual(approval_targets(tool, tool_input), ["rm -rf ~"])
                self.assertEqual(tool_summary(tool_input, tool), "rm -rf ~")
                self.assertTrue(POLICY.card("tool", tool, approval_targets(tool, tool_input), window=60).dangerous)
        self.assertIsNone(approval_targets("Bash", {"cmd": ""}))
        self.assertIsNone(approval_targets("mcp__gh__create_issue", {"title": "x"}))

    def test_permission_suggestions_keep_only_session_scoped_allows(self):
        rule = {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "rm -rf node_modules"},
                                              {"toolName": "Read"}],
                "behavior": "allow", "destination": "localSettings"}
        edits = {"type": "setMode", "mode": "acceptEdits", "destination": "session", "extra": 1}
        dirs = {"type": "addDirectories", "directories": ["/x"], "destination": "userSettings"}
        dropped = [{"type": "setMode", "mode": "bypassPermissions", "destination": "session"},
                   {"type": "addRules", "rules": [{"toolName": "Bash"}], "behavior": "deny"},
                   {"type": "addRules", "rules": [], "behavior": "allow"},
                   {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": 5}], "behavior": "allow"},
                   {"type": "addDirectories", "directories": []},
                   {"type": "addDirectories", "directories": [1]},
                   {"type": "removeRules", "rules": [{"toolName": "Bash"}], "behavior": "allow"},
                   "addRules", None]
        payload = {**COMMON, "hook_event_name": "PermissionRequest", "tool_name": "Bash",
                   "tool_input": {"command": "rm -rf node_modules"},
                   "permission_suggestions": [rule, edits, dirs] + dropped}
        event = normalize_claude(payload)
        self.assertEqual(event.suggestions, [
            {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "rm -rf node_modules"},
                                           {"toolName": "Read"}], "behavior": "allow", "destination": "session"},
            {"type": "setMode", "mode": "acceptEdits", "destination": "session"},
            {"type": "addDirectories", "directories": ["/x"], "destination": "session"}])
        without = normalize_claude({k: v for k, v in payload.items() if k != "permission_suggestions"})
        self.assertEqual((event.tool_fp, event.tool_summary), (without.tool_fp, without.tool_summary))
        self.assertIsNone(normalize_claude({**payload, "permission_suggestions": dropped}).suggestions)
        self.assertIsNone(normalize_claude({**payload, "permission_suggestions": "x"}).suggestions)
        self.assertIsNone(without.suggestions)


class ToolTargetTest(unittest.TestCase):
    """The short action a session card shows: never a whole command, path, pattern or file body."""

    def target(self, tool_name, tool_input, normalize=normalize_claude):
        return normalize({**COMMON, "hook_event_name": "PreToolUse", "tool_name": tool_name,
                          "tool_input": tool_input}).tool_target

    def test_search_tools_name_no_pattern_and_fetch_names_the_host(self):
        self.assertIsNone(self.target("Grep", {"pattern": "password", "path": "/w"}))
        self.assertIsNone(self.target("Glob", {"pattern": "**/*.key"}))
        self.assertIsNone(self.target("WebSearch", {"query": "private question"}))
        self.assertEqual(self.target("WebFetch", {"url": "https://api.github.com/repos/x?token=sk-SECRET"}),
                         "api.github.com")
        self.assertIsNone(self.target("WebFetch", {"url": "not a url"}))

    def test_host_internal_mcp_targets_are_hidden_but_user_servers_remain(self):
        for name in ("mcp__ccd_turn__wrap_up", "mcp__ccd_plan__update", "mcp__agentic_complex__receipt_check"):
            with self.subTest(name=name):
                self.assertIsNone(self.target(name, {}))

    def test_a_codex_cmd_names_its_program(self):
        self.assertEqual(self.target("exec_command", {"cmd": "pytest -q", "workdir": "/w"}, normalize_codex), "pytest")
        self.assertEqual(self.target("exec_command", {"cmd": ["/usr/bin/git", "status"]}, normalize_codex), "git")

    def test_a_windows_command_keeps_its_backslashes(self):
        with mock.patch.object(events, "CODEX_SHELL_POSIX", False):
            for cmd, program in ((r"C:\Tools\bin\check.exe --all", "check.exe"),
                                 (r'"C:\Program Files\Git\bin\git.exe" status', "git.exe"),
                                 ("pytest -q", "pytest"), (r'"C:\unclosed\run.exe', "run.exe")):
                with self.subTest(cmd):
                    self.assertEqual(self.target("exec_command", {"cmd": cmd}, normalize_codex), program)
            # Claude Code's Bash runs in Git Bash there: a POSIX shell, which reads a backslash as an escape
            for cmd, program in ((r"./run\ me.sh", "run me.sh"), ('FOO="a b" pytest -q', "pytest")):
                with self.subTest(cmd):
                    self.assertEqual(self.target("Bash", {"command": cmd}), program)


if __name__ == "__main__":
    unittest.main()
