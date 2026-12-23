from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.danger import classify  # noqa: E402
from sessions.events import approval_targets, command_text, normalize_claude, tool_summary  # noqa: E402
from tool_gateway.policy import POLICY  # noqa: E402

COMMON = {"session_id": "s1", "transcript_path": "/tmp/t.jsonl", "cwd": "/work"}


class NormalizeTest(unittest.TestCase):
    def test_multi_edit_preview_covers_every_replacement(self):
        card = normalize_claude({**COMMON, "hook_event_name": "PermissionRequest", "tool_name": "MultiEdit",
                                 "tool_input": {"file_path": "/x", "edits": [
                                     {"new_string": "a"}, {"new_string": "b" * 1000}]}}).to_dict()
        content = "a\n---\n" + "b" * 1000 + "\n(2 edits)"
        self.assertTrue(card["content_preview_truncated"])
        self.assertEqual(card["content_preview_length"], len(content))

    def test_a_dangerous_command_is_judged_whole_in_every_form_it_comes_in(self):
        argv = ["bash", "-lc", "rm -rf ~"]
        for tool_input in ({"command": argv}, {"cmd": argv}, {"cmd": "rm -rf ~"}, {"command": "echo " + "x" * 2500 + "; rm -rf ~"}):
            with self.subTest(tool_input):
                self.assertTrue(classify("Bash", command_text(tool_input))["dangerous"])
        self.assertFalse(classify("Bash", command_text({"cmd": "pytest -q"}))["dangerous"])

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

    def target(self, tool_name, tool_input):
        return normalize_claude({**COMMON, "hook_event_name": "PreToolUse", "tool_name": tool_name,
                                 "tool_input": tool_input}).tool_target

    def test_search_tools_name_no_pattern_and_fetch_names_the_host(self):
        self.assertIsNone(self.target("Grep", {"pattern": "password", "path": "/w"}))
        self.assertIsNone(self.target("Glob", {"pattern": "**/*.key"}))
        self.assertIsNone(self.target("WebSearch", {"query": "private question"}))
        self.assertEqual(self.target("WebFetch", {"url": "https://api.github.com/repos/x?token=sk-SECRET"}),
                         "api.github.com")
        self.assertIsNone(self.target("WebFetch", {"url": "not a url"}))



if __name__ == "__main__":
    unittest.main()
