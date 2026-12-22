"""ACP agent discovery against fake executables, and probe against the scripted fake ACP agent."""
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import acp_agents, deepseek
from character_agent.harness.acp_runner import CLIENT_CAPABILITIES, RunnerFailure
from support import program

FAKE = Path(__file__).resolve().parent / "fixtures/fake_acp_agent.py"


class AcpAgentsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bin = Path(self.tmp.name) / "bin"
        self.bin.mkdir()

    def executable(self, name, mode=0o755):
        path = self.bin / name
        path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        path.chmod(mode)
        return str(path)

    def test_semantic_launch_locks_the_agent_to_endfields_tools(self):
        dsh = {"id": "deepseek-harness", "command": ["/bin/dsh", "--patch", str(deepseek.DSH_PATCH)]}
        self.assertEqual(acp_agents.launch(dsh, True), (dsh["command"], {}, None, None))
        command, _, _, _ = acp_agents.launch(dsh, False)
        self.assertEqual(command, ["/bin/dsh", "--patch", str(deepseek.DSH_LOCKED_PATCH)])
        disabled = {entry["id"] for entry in json.loads(deepseek.DSH_LOCKED_PATCH.read_text(encoding="utf-8"))
                    if entry.get("disabled") is True}
        self.assertLessEqual({"session-log-deepseek", "tool-bash", "tool-fs", "tool-web", "mcp-resources"}, disabled)
        opencode = {"id": "opencode", "command": ["/bin/opencode", "acp"], "env": {"A": "1"}}
        self.assertEqual(acp_agents.launch(opencode, True), (opencode["command"], {"A": "1"}, None, None))
        _, env, _, _ = acp_agents.launch(opencode, False)
        self.assertEqual(json.loads(env.pop("OPENCODE_CONFIG_CONTENT")),
                         {"permission": {"*": "deny", "agentic_complex_*": "allow"}})
        self.assertEqual(env, {"A": "1"})
        claude = {"id": "claude-acp", "command": ["/bin/claude-agent-acp"]}
        _, env, meta, mode = acp_agents.launch(claude, True)
        self.assertEqual((meta, mode), (None, None))
        self.assertTrue(set(env) <= {"CLAUDE_CODE_EXECUTABLE"})
        # No built-in tool: Claude Code runs its read-only ones without asking, so a refused permission cannot stop them.
        self.assertEqual(acp_agents.launch(claude, False)[2:], ({"claudeCode": {"options": {"settingSources": [], "tools": []}}}, "default"))

    def test_the_search_path_covers_opencodes_own_installer(self):
        home = Path(self.tmp.name)
        with mock.patch.dict(os.environ, {"HOME": str(home), "USERPROFILE": str(home), "PATH": ""}):
            self.assertIn(str(home / ".opencode" / "bin"), [str(Path(p)) for p in acp_agents.search_path().split(os.pathsep)])

    def test_probe_sends_initialize_only(self):
        log = os.path.join(self.tmp.name, "agent.jsonl")
        result = acp_agents.probe([sys.executable, "-I", "-B", str(FAKE)], env={"FAKE_ACP_LOG": log})
        self.assertTrue(result["ok"])
        self.assertIsNone(result["error"])
        self.assertEqual(result["agent_info"], {"name": "fake-acp", "title": "Fake ACP", "version": "0.1.0"})
        self.assertEqual(result["auth_methods"], [{"id": "fake-login", "name": "Fake login"}])
        self.assertEqual(result["capabilities"]["sessionCapabilities"], {"systemPrompt": {}})
        with open(log, encoding="utf-8") as f:
            events = [json.loads(line) for line in f]
        self.assertEqual([e["event"] for e in events], ["initialize"])
        self.assertEqual(events[0]["params"]["clientCapabilities"], CLIENT_CAPABILITIES)

    def test_probe_sign_in_and_account_children_get_a_scrubbed_env_on_the_search_path(self):
        seen = []

        class Agent:
            def __init__(self, argv, env, *_):
                seen.append(env)

            async def start(self):
                raise RunnerFailure("acp_agent_unavailable")

            async def disconnect(self):
                pass

        with mock.patch.dict(os.environ, {"AGENTD_HOOK_TOKEN": "t", "AAC_TTS_TOKEN": "t", "PATH": "/usr/bin"}, clear=True), \
                mock.patch.object(acp_agents, "AcpAgent", Agent):
            acp_agents.probe(["/bin/agent"], env={"A": "1"})
            acp_agents.authenticate(["/bin/agent"], None, "login", 5, None)
            acp_agents.deepseek_signed_in(["/bin/dsh"])
        self.assertEqual(len(seen), 3)
        for env in seen:
            self.assertFalse({"AGENTD_HOOK_TOKEN", "AAC_TTS_TOKEN"} & set(env))
            self.assertIn(acp_agents.SEARCH_DIRS[0], env["PATH"].split(os.pathsep))
        self.assertEqual(seen[0]["A"], "1")


class AcpInstallTest(unittest.TestCase):
    """npm and uv are fake executables that record their argv."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bin = Path(self.tmp.name) / "bin"
        self.bin.mkdir()
        self.log = Path(self.tmp.name) / "argv.log"

    def fake(self, name):
        script = Path(self.tmp.name) / f"{name}.py"
        script.write_text(f"import sys\nwith open({str(self.log)!r}, 'a', encoding='utf-8') as log: print({name!r}, *sys.argv[1:], file=log)\n",
                          encoding="utf-8")
        return program(self.bin, name, script)

    def test_install_runs_without_agentds_own_variables(self):
        self.fake("npm")
        with mock.patch.dict(os.environ, {"AGENTD_HOOK_TOKEN": "t", "PATH": "/usr/bin"}, clear=True), \
                mock.patch.object(acp_agents.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=b"")) as run:
            acp_agents.install("qoder", [str(self.bin)])
        env = run.call_args.kwargs["env"]
        self.assertNotIn("AGENTD_HOOK_TOKEN", env)
        self.assertEqual(env["PATH"], str(self.bin))

    def test_refuses_binary_only_local_only_and_unknown_agents_and_a_missing_installer(self):
        npm = self.fake("npm")
        self.fake("uv")
        for agent_id, code in (("goose", "acp_install_unsupported"), ("deepseek-harness", "acp_install_unsupported"),
                               ("no-such-agent", "invalid_acp_agent")):
            with self.subTest(agent_id), self.assertRaisesRegex(ValueError, code):
                acp_agents.install(agent_id, [str(self.bin)])
        os.unlink(npm)
        with self.assertRaisesRegex(ValueError, "acp_installer_missing"):
            acp_agents.install("qoder", [str(self.bin)])
        self.assertFalse(self.log.exists())


if __name__ == "__main__":
    unittest.main()
