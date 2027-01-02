import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.discovery import DiscoveryService, native_status, runtime_version
from support import program

# A Codex that is not signed in; NEEDS: whether its configuration takes an OpenAI sign-in.
SIGNED_OUT = r'''
import json, os, sys
if "login" in sys.argv: sys.exit(1)
for line in sys.stdin:
    m = json.loads(line)
    if "id" in m:
        print(json.dumps({"id": m["id"], "result": {"account": None, "requiresOpenaiAuth": os.environ["NEEDS"] == "yes"}}), flush=True)
'''


class DiscoveryTests(unittest.TestCase):
    def test_a_removed_cli_is_absent_while_the_inventory_refreshes(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = DiscoveryService(path=Path(tmp) / "scan.json")
            paths = [Path(program(tmp, name, "unused.py")) for name in ("first", "second")]
            candidates = [("codex", "local_cli", path) for path in paths]
            with patch.object(service, "_local_candidates", return_value=candidates), \
                    patch.object(service, "_inspect", lambda item: {"path": str(item[2]), "backend": "codex"}):
                service.scan()
                paths[0].unlink()
                with service._scanning:
                    rows = service.scan()["runtimes"]
                    refresh = service._background
                refresh.join()
                self.assertEqual([row["path"] for row in rows], [str(paths[1])])

    def test_desktop_engines_alongside_standalone_commands(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for system, codex, claude in (
                    ("windows", "app/resources/codex.exe", "claude-code/2.1.10/build/claude.exe"),
                    ("macos", "Applications/Codex.app/Contents/Resources/codex",
                     "claude-code/2.1.10/claude.app/Contents/MacOS/claude")):
                home = root / system
                desktop = {"codex": home / codex, "claude": home / "Claude" / claude}
                old = home / "Claude" / claude.replace("2.1.10", "2.1.9")
                commands = {name: home / "bin" / name for name in desktop}
                for path in [old, *desktop.values(), *commands.values()]:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.touch()
                    path.chmod(0o755)
                os.utime(old, (1e9, 1e9))
                service = DiscoveryService(path=home / "scan.json")
                def inspect(candidate):
                    backend, source, path = candidate
                    return dict(backend=backend, runtime_source=source, path=str(path))

                def found():
                    rows = service.scan(refresh=True)["runtimes"]
                    return [(r["backend"], r["runtime_source"], Path(r["path"])) for r in rows]

                with self.subTest(system=system), patch("infra.platform.OS_NAME", system), \
                        patch("infra.platform.user_app_dir", return_value=home / "Claude"), \
                        patch("infra.platform.store_app_folders", return_value=[home]), \
                        patch("infra.platform.store_app_data_dirs", return_value=[]), \
                        patch("infra.platform.windows_desktop_app_dirs", return_value=[]), \
                        patch.object(Path, "home", return_value=home), \
                        patch("shutil.which", side_effect=commands.get), \
                        patch("character_agent.harness.discovery._runnable", lambda p: home in p.parents and p.is_file()), \
                        patch.object(service, "_inspect", inspect):
                    self.assertCountEqual(found(), [(b, "app_cli", p) for b, p in desktop.items()] +
                                          [(b, "local_cli", p) for b, p in commands.items()])
                    # A shell started from the desktop app can also have its resources on PATH.
                    commands.clear()
                    commands["codex"] = desktop["codex"]
                    self.assertCountEqual(found(), [(b, "app_cli", p) for b, p in desktop.items()])

    def test_windows_claude_msix_data_dir_and_unreadable_paths(self):
        from character_agent.harness.discovery import _runnable
        from infra.platform import desktop_agent_clis
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            win32_claude = root / "Claude"
            msix_claude = root / "Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude"
            older = win32_claude / "claude-code/2.1.9/claude.exe"
            newer = msix_claude / "claude-code/2.1.10/claude.exe"
            for path, mtime in ((older, 1e9), (newer, 2e9)):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
                path.chmod(0o755)
                os.utime(path, (mtime, mtime))
            with patch("infra.platform.OS_NAME", "windows"), \
                    patch("infra.platform.user_app_dir", return_value=win32_claude), \
                    patch("infra.platform.store_app_folders", return_value=[]), \
                    patch("infra.platform.windows_desktop_app_dirs", return_value=[]), \
                    patch("infra.platform.store_app_data_dirs", return_value=[msix_claude]):
                found = list(desktop_agent_clis())
            self.assertEqual(found, [("claude", newer)])
            with patch.object(Path, "is_file", side_effect=PermissionError("denied")):
                self.assertFalse(_runnable(newer))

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

    def test_a_codex_with_the_users_own_provider_needs_no_sign_in(self):
        for needs, method in (("yes", "none"), ("no", "own_provider")):
            with self.subTest(needs=needs), tempfile.TemporaryDirectory() as tmp:
                script = Path(tmp) / "fake.py"
                script.write_text(SIGNED_OUT, encoding="utf-8")
                status = native_status(program(tmp, "codex", script, NEEDS=needs), "codex")
                self.assertEqual((status["authenticated"], status["auth_method"]), (needs == "no", method))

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
