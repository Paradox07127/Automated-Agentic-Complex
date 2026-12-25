import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.discovery import native_status, runtime_version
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
