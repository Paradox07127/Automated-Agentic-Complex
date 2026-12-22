import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.discovery import DiscoveryService, native_status, runtime_version
from character_agent.harness.transport import runner_environment


def codex_cli(tmp):
    cli = Path(tmp) / "codex"; cli.write_text("#!/bin/sh\n", encoding="utf-8"); cli.chmod(0o700)
    return cli


class DiscoveryTests(unittest.TestCase):
    def test_login_status_never_exports_account_or_token(self):
        completed = type("Result", (), {"returncode": 0, "stdout": "Logged in using ChatGPT as private@example.com",
                                        "stderr": "token not-for-output"})()
        with patch("character_agent.harness.discovery.run_tree", return_value=completed):
            result = native_status("/fixture/codex", "codex")
        self.assertTrue(result["authenticated"])
        self.assertEqual(result["auth_mode"], "existing_login")
        self.assertEqual(result["auth_method"], "chatgpt")
        self.assertNotIn("private", json.dumps(result))
        self.assertNotIn("not-for-output", json.dumps(result))

    def test_concurrent_refreshes_share_one_inspection(self):
        with tempfile.TemporaryDirectory() as tmp:
            cli = codex_cli(tmp)
            service = DiscoveryService()
            service._local_candidates = lambda: [("codex", "local_cli", cli)]
            inspected, started = [], threading.Event()
            def slow(candidate):
                inspected.append(candidate); started.set(); time.sleep(0.3)
                return {"backend": "codex", "path": str(candidate[2])}
            results = []
            with patch.object(service, "_inspect", side_effect=slow):
                first = threading.Thread(target=lambda: results.append(service.scan(refresh=True)))
                first.start(); started.wait(5)
                second = threading.Thread(target=lambda: results.append(service.scan(refresh=True)))
                second.start(); first.join(5); second.join(5)
                self.assertEqual(len(inspected), 1)
                self.assertEqual(len(results), 2)
                self.assertEqual(results[0], results[1])
                service.scan(refresh=True)
                self.assertEqual(len(inspected), 2)

    def test_missing_protocol_entry_is_discovered_but_not_enabled(self):
        with tempfile.TemporaryDirectory() as tmp:
            cli = codex_cli(tmp)
            service = DiscoveryService()
            service._local_candidates = lambda: [("codex", "app_cli", cli)]
            with patch("character_agent.harness.discovery.runtime_version", return_value="0.999.0-alpha.1"), \
                 patch("character_agent.harness.discovery.native_status", return_value={"authenticated": True, "auth_mode": "existing_login"}):
                entry = service.scan()["runtimes"][0]
            self.assertFalse(entry["entry_supported"])
            self.assertFalse(entry["boundary_verified"])

    def test_existing_login_preserves_native_profiles_and_the_users_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"CODEX_HOME": "/native-profile", "OPENAI_API_KEY": "wrong-account",
                                         "CLAUDE_CONFIG_DIR": "/claude-profile"}):
                env = runner_environment(tmp, auth_mode="existing_login")
                api_key_env = runner_environment(tmp)
            self.assertEqual((env["CODEX_HOME"], env["CLAUDE_CONFIG_DIR"]), ("/native-profile", "/claude-profile"))
            self.assertEqual(env["OPENAI_API_KEY"], "wrong-account")
            self.assertFalse({"CODEX_HOME", "CLAUDE_CONFIG_DIR"} & set(api_key_env))
            self.assertFalse(Path("/native-profile").exists())

    def test_native_keychain_login_names_survive_environment_isolation(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"USER": "fixture-user", "LOGNAME": "fixture-user"}):
            env = runner_environment(tmp, auth_mode="existing_login")
            self.assertEqual(env["USER"], "fixture-user")
            self.assertEqual(env["LOGNAME"], "fixture-user")

    def test_windows_install_locations_are_candidates(self):
        from infra.platform import windows_cli_dirs
        home, appdata, local = Path(r"C:\Users\u"), r"C:\Users\u\AppData\Roaming", r"C:\Users\u\AppData\Local"
        dirs = lambda: windows_cli_dirs(home, {"APPDATA": appdata, "LOCALAPPDATA": local})
        with patch("character_agent.harness.discovery.agent_cli_dirs", dirs), \
             patch("character_agent.harness.discovery.shutil.which", return_value=None):
            candidates = DiscoveryService()._local_candidates()
        for backend, path in (("claude", home / ".local/bin/claude.exe"), ("claude", Path(appdata) / "npm/claude.cmd"),
                              ("codex", Path(appdata) / "npm/codex.cmd"),
                              ("codex", Path(local) / "Programs/OpenAI/Codex/bin/codex.exe"),
                              ("claude", Path(local) / "Microsoft/WinGet/Links/claude.exe"),
                              ("codex", home / "scoop/shims/codex.exe"), ("codex", Path(local) / "pnpm/codex.cmd"),
                              ("claude", Path(local) / "Volta/bin/claude.cmd")):
            self.assertIn((backend, "local_cli", path), candidates)

    @unittest.skipUnless(sys.platform == "win32", "an npm .cmd shim")
    def test_version_probe_runs_an_npm_cmd_shim(self):
        with tempfile.TemporaryDirectory() as tmp:
            claude, codex = Path(tmp) / "claude.cmd", Path(tmp) / "codex.cmd"
            claude.write_text("@echo 2.1.3 (Claude Code)\r\n", encoding="utf-8")
            # npm's shim hands %* to node as it came; Codex's probe puts -c sqlite_home="..." before --version.
            codex.write_text("@echo %*> \"%~dp0args.txt\"\r\n@echo codex-cli 0.77.0\r\n", encoding="utf-8")
            self.assertEqual(runtime_version(claude, "claude"), "2.1.3")
            self.assertEqual(runtime_version(codex, "codex"), "0.77.0")
            args = (Path(tmp) / "args.txt").read_text(encoding="utf-8").strip()
            self.assertTrue(args.startswith("-c sqlite_home=") and args.endswith(" --version"), args)

    @unittest.skipUnless(sys.platform == "win32", "an npm .cmd shim")
    def test_a_probe_past_its_limit_ends_the_shim_s_child_too(self):
        with tempfile.TemporaryDirectory() as tmp:
            # npm's shim runs node as a child of cmd.exe; that child holds the output pipes.
            claude = Path(tmp) / "claude.cmd"
            claude.write_text("@ping -n 6 127.0.0.1 >nul\r\n@echo 2.1.3 (Claude Code)\r\n", encoding="utf-8")
            started = time.monotonic()
            self.assertIsNone(runtime_version(claude, "claude", timeout=1))
            self.assertLess(time.monotonic() - started, 3)

    def test_a_probe_that_fails_to_start_tracking_ends_its_child(self):
        from infra.platform import run_tree
        started = time.monotonic()
        with patch("infra.platform.track_group", side_effect=OSError("no job")), self.assertRaises(OSError):
            run_tree([sys.executable, "-c", "import time; time.sleep(5)"], 1)
        self.assertLess(time.monotonic() - started, 3)


if __name__ == "__main__":
    unittest.main()
