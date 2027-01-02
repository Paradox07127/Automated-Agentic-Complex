"""What an ACP agent is started with when it may use only the app's own tools."""
from contextlib import closing
import json
from pathlib import Path
import os
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import acp_agents, deepseek, model_list
import support


class AcpAgentsTest(unittest.TestCase):
    def test_semantic_launch_locks_the_agent_to_endfields_tools(self):
        dsh = {"id": "deepseek-harness", "command": ["/bin/dsh", "--patch", str(deepseek.DSH_PATCH)], "env": {}}
        self.assertEqual(acp_agents.launch(dsh, False)[0], ["/bin/dsh", "--patch", str(deepseek.DSH_LOCKED_PATCH)])
        disabled = {entry["id"] for entry in json.loads(deepseek.DSH_LOCKED_PATCH.read_text(encoding="utf-8"))
                    if entry.get("disabled") is True}
        self.assertLessEqual({"session-log-deepseek", "tool-bash", "tool-pwsh", "tool-fs", "tool-web", "mcp-resources", "agent-instructions"},
                             disabled)
        _, env = acp_agents.launch({"id": "opencode", "command": ["/bin/opencode", "acp"], "env": {}}, False)
        self.assertEqual(json.loads(env["OPENCODE_CONFIG_CONTENT"]),
                         {"permission": {"*": "deny", "agentic_complex_*": "allow"}})
        self.assertEqual(env["OPENCODE_DB"], ":memory:", "a picture of the screen stays in no file of its own")

    def test_opencode_keeps_no_session_unless_its_console_sign_in_is_in_the_same_database(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(acp_agents, "acp_search_dirs", return_value=()), \
                mock.patch.dict(os.environ, {"PATH": tmp, "XDG_DATA_HOME": f"{tmp}/data"}):
            support.program(tmp, "opencode", "unused.py")
            env = lambda: acp_agents.find_local("opencode")[0]["env"]  # noqa: E731
            self.assertEqual(env(), {"OPENCODE_DB": ":memory:"})
            (Path(tmp) / "data/opencode").mkdir(parents=True)
            with closing(sqlite3.connect(Path(tmp) / "data/opencode/opencode.db")) as db:
                db.execute("CREATE TABLE account (id TEXT)")
                self.assertEqual(env(), {"OPENCODE_DB": ":memory:"})
                db.execute("INSERT INTO account VALUES ('acc')")
                db.commit()
                self.assertEqual(env(), {})

    def test_asking_an_agent_for_its_models_or_its_sign_in_leaves_no_conversation_with_the_user(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "log"
            dsh = support.program(tmp, "dsh", Path(__file__).resolve().parent / "fixtures/fake_acp_agent.py", FAKE_ACP_LOG=log, FAKE_ACP_SCRIPT="late")
            command = [dsh, "--profile", "acp", "--patch", str(deepseek.DSH_PATCH)]
            deepseek.signed_in(deepseek.account_command(command))
            self.assertEqual([model["id"] for model in model_list.acp(command, {})], ["fake-small", "fake-large"])
            kept = [Path(line["folder"]) for line in map(json.loads, log.read_text(encoding="utf-8").splitlines()) if line["event"] == "kept"]
            self.assertEqual(len(kept), 2)
            self.assertEqual([folder for folder in kept if folder.exists()], [])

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
