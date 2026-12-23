"""What an ACP agent is started with when it may use only the app's own tools."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import acp_agents, deepseek


class AcpAgentsTest(unittest.TestCase):
    def test_semantic_launch_locks_the_agent_to_endfields_tools(self):
        dsh = {"id": "deepseek-harness", "command": ["/bin/dsh", "--patch", str(deepseek.DSH_PATCH)]}
        self.assertEqual(acp_agents.launch(dsh, False)[0], ["/bin/dsh", "--patch", str(deepseek.DSH_LOCKED_PATCH)])
        disabled = {entry["id"] for entry in json.loads(deepseek.DSH_LOCKED_PATCH.read_text(encoding="utf-8"))
                    if entry.get("disabled") is True}
        self.assertLessEqual({"session-log-deepseek", "tool-bash", "tool-fs", "tool-web", "mcp-resources"}, disabled)
        _, env, _, _ = acp_agents.launch({"id": "opencode", "command": ["/bin/opencode", "acp"]}, False)
        self.assertEqual(json.loads(env["OPENCODE_CONFIG_CONTENT"]),
                         {"permission": {"*": "deny", "agentic_complex_*": "allow"}})
        claude = {"id": "claude-acp", "command": ["/bin/claude-agent-acp"]}
        # No built-in tool: Claude Code runs its read-only ones without asking, so a refused permission cannot stop them.
        for native in (True, False):
            self.assertEqual(acp_agents.launch(claude, native)[1]["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"], "0")
        self.assertEqual(acp_agents.launch(claude, False)[2:], ({"claudeCode": {"options": {"settingSources": [], "tools": []}}}, "default"))


if __name__ == "__main__":
    unittest.main()
