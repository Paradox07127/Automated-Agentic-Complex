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
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(acp_agents, "acp_search_dirs", return_value=()), \
                mock.patch.dict(os.environ, {"PATH": tmp}):
            self.assertEqual(acp_agents.find_local(), [])
            paths = {name: support.program(tmp, name, "unused.py") for name in ("npx", "uvx", "claude-agent-acp", "codex-acp", "muse", "goose")}
            self.assertEqual(acp_agents.find_local(), [
                {"id": "goose", "name": "goose", "command": [paths["goose"], "acp"], "env": {}},
                {"id": "muse-code", "name": "Muse Code", "command": [paths["muse"], "acp"], "env": {"MUSE_EXPERIMENTAL_ACP": "on"}}])

    def test_an_agent_a_node_version_manager_installed_is_found(self):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home)
            if sys.platform == "win32":
                layout = (
                    ("AppData/Roaming/nvm/v22.1.0", "qwen"),
                    ("AppData/Local/Volta/bin", "cline"),
                    ("AppData/Local/pnpm", "copilot"),
                    ("AppData/Roaming/fnm/node-versions/v22.1.0/installation", "kilo"),
                    ("AppData/Local/cursor-agent", "cursor-agent"),
                    ("AppData/Local/agy/bin", "agy"),
                    ("AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin", "dsh"),
                )
                expected = {"qwen-code", "cline", "github-copilot-cli", "kilo", "cursor", "antigravity-acp", "deepseek-harness"}
                env = {k: v for k, v in os.environ.items() if k.upper() not in {
                    "NVM_HOME", "NVM_SYMLINK", "FNM_DIR", "PNPM_HOME", "VOLTA_HOME",
                    "BUN_INSTALL", "CARGO_HOME", "SCOOP", "CHOCOLATEYINSTALL",
                }}
                env.update({
                    "PATH": "",
                    "HOME": home,
                    "USERPROFILE": home,
                    "APPDATA": str(root / "AppData/Roaming"),
                    "LOCALAPPDATA": str(root / "AppData/Local"),
                    "ProgramFiles": str(root / "ProgramFiles"),
                    "ProgramFiles(x86)": str(root / "ProgramFilesX86"),
                })
                extra_patches = (
                    mock.patch("infra.platform.windows._registry_uninstall_dirs", return_value=[]),
                    mock.patch("infra.platform.windows._app_paths_exe", return_value=[]),
                    mock.patch("infra.platform.windows.store_app_folders", return_value=[]),
                )
            else:
                layout = (
                    (".nvm/versions/node/v22.1.0/bin", "qwen"),
                    (".volta/bin", "cline"),
                    ("Library/pnpm", "copilot"),
                    ("Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin", "dsh"),
                )
                expected = {"cline", "github-copilot-cli", "qwen-code", "deepseek-harness"}
                env = {"PATH": "", "HOME": home, "USERPROFILE": home}
                extra_patches = ()
            for folder, command in layout:
                target = root / folder
                target.mkdir(parents=True, exist_ok=True)
                support.program(str(target), command, "unused.py")
            with mock.patch.dict(os.environ, env, clear=True):
                with mock.patch("infra.platform.posix.Path.home" if sys.platform != "win32" else "infra.platform.windows.Path.home",
                                return_value=root):
                    for ctx in extra_patches:
                        ctx.start()
                    try:
                        self.assertLessEqual(expected, {agent["id"] for agent in acp_agents.find_local()})
                    finally:
                        for ctx in extra_patches:
                            ctx.stop()
