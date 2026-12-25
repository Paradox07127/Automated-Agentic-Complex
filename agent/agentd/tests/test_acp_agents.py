"""What an ACP agent is started with when it may use only the app's own tools."""
import json
from pathlib import Path
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import acp_agents, deepseek
import support


class AcpAgentsTest(unittest.TestCase):
    def test_semantic_launch_locks_the_agent_to_endfields_tools(self):
        dsh = {"id": "deepseek-harness", "command": ["/bin/dsh", "--patch", str(deepseek.DSH_PATCH)], "env": {}}
        self.assertEqual(acp_agents.launch(dsh, False)[0], ["/bin/dsh", "--patch", str(deepseek.DSH_LOCKED_PATCH)])
        disabled = {entry["id"] for entry in json.loads(deepseek.DSH_LOCKED_PATCH.read_text(encoding="utf-8"))
                    if entry.get("disabled") is True}
        self.assertLessEqual({"session-log-deepseek", "tool-bash", "tool-fs", "tool-web", "mcp-resources"}, disabled)
        _, env = acp_agents.launch({"id": "opencode", "command": ["/bin/opencode", "acp"], "env": {}}, False)
        self.assertEqual(json.loads(env["OPENCODE_CONFIG_CONTENT"]),
                         {"permission": {"*": "deny", "agentic_complex_*": "allow"}})
        self.assertEqual(env["OPENCODE_DB"], ":memory:", "a picture of the screen stays in no file of its own")

    def test_only_the_agents_on_this_computer_are_found_each_with_what_starts_it(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(acp_agents, "SEARCH_DIRS", ()), \
                mock.patch.dict(os.environ, {"PATH": tmp}):
            self.assertEqual(acp_agents.find_local(), [])
            paths = {name: support.program(tmp, name, "unused.py") for name in ("npx", "uvx", "claude-agent-acp", "codex-acp", "muse", "goose")}
            self.assertEqual(acp_agents.find_local(), [
                {"id": "goose", "name": "goose", "command": [paths["goose"], "acp"], "env": {}},
                {"id": "muse-code", "name": "Muse Code", "command": [paths["muse"], "acp"], "env": {"MUSE_EXPERIMENTAL_ACP": "on"}}])

    def test_an_agent_a_node_version_manager_installed_is_found(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {"PATH": "", "HOME": home, "USERPROFILE": home}):
            for folder, command in ((".nvm/versions/node/v22.1.0/bin", "qwen"), (".volta/bin", "cline"), ("Library/pnpm", "copilot")):
                (Path(home) / folder).mkdir(parents=True)
                support.program(str(Path(home) / folder), command, "unused.py")
            self.assertLessEqual({"cline", "github-copilot-cli", "qwen-code"}, {agent["id"] for agent in acp_agents.find_local()})
