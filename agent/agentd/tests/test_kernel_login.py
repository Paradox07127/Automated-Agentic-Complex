"""In-app kernel sign-in against fake codex and claude executables."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import AsyncMock, patch

from support import exists, program, until
from character_agent.harness.stdio import RunnerFailure
from character_agent.services.kernel_login import KernelLogin


# One script plays both CLIs. `mode` beside it: ok or hang. "signed" in the profile directory is the login.
FAKE_CLI = r'''
import json, os, subprocess, sys, time
here = os.path.dirname(os.path.abspath(__file__))
mode = open(os.path.join(here, "mode")).read().strip()
args = sys.argv[1:]
while args[:1] == ["-c"]:
    args = args[2:]
home = os.environ.get("CODEX_HOME") or os.environ["CLAUDE_CONFIG_DIR"]
signed = os.path.join(home, "signed")
with open(os.path.join(here, "calls"), "a") as f:
    f.write(json.dumps({"args": args, "home": home}) + "\n")
if args in (["login", "status"], ["auth", "status", "--json"]):
    if args[0] == "auth":
        print(json.dumps({"loggedIn": os.path.exists(signed), "email": "c@example.com", "subscriptionType": "max"}))
    sys.exit(0 if os.path.exists(signed) else 1)
if args in (["logout"], ["auth", "logout"]):
    os.path.exists(signed) and os.remove(signed)
    sys.exit(0)
if args == ["auth", "login", "--claudeai"]:
    print("If the browser didn't open, visit: https://claude.ai/oauth/authorize?x", flush=True)
    if mode == "helper":
        helper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        with open(os.path.join(here, "helper"), "w") as f:
            f.write(str(helper.pid))
        sys.exit(0)
    if mode == "hang":
        time.sleep(60)
    open(signed, "w").close()
    sys.exit(0)
if args[:1] == ["app-server"]:
    def send(m):
        print(json.dumps(m), flush=True)
    for line in sys.stdin:
        m = json.loads(line)
        if m.get("method") == "initialize":
            send({"id": m["id"], "result": {}})
        elif m.get("method") == "account/login/start":
            send({"id": m["id"], "result": {"type": "chatgpt", "loginId": "L1", "authUrl": "https://auth.example/authorize"}})
            if mode != "hang":
                open(signed, "w").close()
                send({"method": "account/login/completed", "params": {"loginId": "L1", "success": True}})
        elif m.get("method") == "account/read":
            send({"id": m["id"], "result": {"account": {"type": "chatgpt", "email": "x@example.com", "planType": "plus"}}})
'''


class KernelLoginTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.bin = root / "bin"
        self.bin.mkdir()
        source = self.bin / "cli.py"
        source.write_text(FAKE_CLI, encoding="utf-8")
        self.cli = program(self.bin, "cli", source)
        self.mode("ok")
        self.opened = []
        self.login = KernelLogin(root / "state", open_url=lambda url: self.opened.append(url) or True,
                                 on_acp_login=lambda agent, ok: None)

    def mode(self, value):
        (self.bin / "mode").write_text(value, encoding="utf-8")

    def calls(self):
        return [json.loads(line) for line in (self.bin / "calls").read_text(encoding="utf-8").splitlines()]

    def finished(self):
        until(self, lambda: self.login.public()["pending"] is None, 15, "sign-in did not finish")
        return self.login.public()

    def refresh(self, backend, cli):
        changed = threading.Event()
        with patch.object(self.login, "on_change", changed.set), patch("character_agent.services.kernel_login.STATUS_SECONDS", 0), \
                patch("character_agent.services.kernel_login.DEEPSEEK_SECONDS", 0, create=True):
            self.login.signed_in(backend, cli, False)
            self.assertTrue(changed.wait(5))

    def test_deepseek_timeout_keeps_the_last_answer_until_a_successful_sign_out(self):
        def models(*names):
            values = [json.dumps(["deepseek-account", name], separators=(",", ":")) for name in names]
            return {"sessionId": "s", "configOptions": [{"id": "model", "category": "model", "type": "select", "currentValue": values[0], "options": [
                {"group": "deepseek-account", "options": [{"value": value} for value in values]}]}]}

        agent = AsyncMock(cwd=self.tmp.name)
        timeout = RunnerFailure("acp_request_timeout")
        signed_out, signed_in = models("deepseek-flash"), models("deepseek-flash", "other")
        agent.request.side_effect = [timeout, signed_out, signed_in, timeout, signed_out, signed_out, signed_out]
        with patch("character_agent.harness.acp_agents.initialized_agent") as opened:
            opened.return_value.__aenter__.return_value = agent, {}
            self.assertIsNone(self.login.signed_in("deepseek", [self.cli], True))
            for expected in (True, True, False):
                self.refresh("deepseek", [self.cli])
                self.assertIs(self.login.signed_in("deepseek", [self.cli], True), expected)

    def test_a_deepseek_sign_in_is_asked_about_again_after_ten_minutes_and_a_missing_one_after_one(self):
        for signed_in, asked_again in ((True, 601), (False, 61)):
            with self.subTest(signed_in=signed_in), patch.object(self.login, "status", {}), \
                    patch.object(self.login, "_probe", return_value={"signed_in": signed_in, "email": None, "plan": None}) as probe, \
                    patch("character_agent.services.kernel_login.time.monotonic", return_value=1000.0) as clock:
                self.login.signed_in("deepseek", [self.cli], True)
                clock.return_value = 1000.0 + asked_again - 2
                self.login.signed_in("deepseek", [self.cli], True)
                self.assertEqual((probe.call_count, self.login.probing), (1, {}))
                clock.return_value = 1000.0 + asked_again
                self.login.signed_in("deepseek", [self.cli], True)
                until(self, lambda: probe.call_count == 2 and not self.login.probing, 5, "it was not asked again")

    def test_a_turn_joins_the_initial_status_check(self):
        started, release = threading.Event(), threading.Event()

        def probe(*_):
            started.set()
            release.wait(5)
            return {"signed_in": True, "email": None, "plan": None}

        with patch.object(self.login, "_probe", side_effect=probe) as check, ThreadPoolExecutor() as pool:
            self.assertIsNone(self.login.signed_in("codex", self.cli, False))
            self.assertTrue(started.wait(5))
            turn = pool.submit(self.login.signed_in, "codex", self.cli, True)
            try:
                with self.assertRaises(TimeoutError):
                    turn.result(timeout=0.1)
            finally:
                release.set()
            self.assertTrue(turn.result())
            self.assertEqual(check.call_count, 1)

    def test_a_probe_from_before_login_or_logout_cannot_restore_the_old_account(self):
        for signed in (False, True):
            started, release = threading.Event(), threading.Event()

            def probe(*_):
                started.set()
                release.wait(5)
                return {"signed_in": signed, "email": None, "plan": None}

            with self.subTest(signed=signed), patch.object(self.login, "_probe", probe), ThreadPoolExecutor() as pool:
                old = pool.submit(self.login.signed_in, "claude", self.cli, True)
                self.assertTrue(started.wait(5))
                if signed:
                    self.login.logout("claude", self.cli)
                else:
                    self.login.start("claude", self.cli)
                    self.assertIsNone(self.finished()["error"])
                release.set()
                old.result()
                self.assertNotIn("claude", self.login.public()["accounts"])

    def test_codex_signs_in_to_the_apps_own_keyring_profile_and_shows_the_account(self):
        home = self.login.home("codex")
        self.assertFalse(self.login.signed_in("codex", self.cli, True))
        self.assertEqual(self.login.start("codex", self.cli)["pending"], {"backend": "codex", "acp_agent": None})
        self.assertIsNone(self.finished()["error"])
        self.assertEqual(self.opened, ["https://auth.example/authorize"])
        self.assertTrue(self.login.signed_in("codex", self.cli, True))
        self.assertEqual(self.login.public()["accounts"]["codex"],
                         {"signed_in": True, "email": "x@example.com", "plan": "plus"})
        self.assertEqual((home / "config.toml").read_text(encoding="utf-8"), 'cli_auth_credentials_store = "keyring"\n')
        self.assertEqual({call["home"] for call in self.calls()}, {str(home)})

    def test_claude_signs_in_with_its_own_cli_and_reads_the_account_from_its_status(self):
        self.login.start("claude", self.cli)
        self.assertIsNone(self.finished()["error"])
        # The CLI opens the browser itself.
        self.assertEqual(self.opened, [])
        self.assertTrue(self.login.signed_in("claude", self.cli, True))
        self.assertEqual(self.login.public()["accounts"]["claude"],
                         {"signed_in": True, "email": "c@example.com", "plan": "max"})
        self.assertEqual(self.login.logout("claude", self.cli)["accounts"], {})
        self.assertFalse(self.login.signed_in("claude", self.cli, True))

    def test_a_check_without_an_answer_keeps_the_last_one_and_says_nothing_without_one(self):
        with patch("character_agent.services.kernel_login._probe", side_effect=subprocess.TimeoutExpired("cli", 8)):
            self.assertIsNone(self.login.signed_in("claude", self.cli, True))
            self.assertEqual(self.login.public()["accounts"], {})
        self.login.start("claude", self.cli); self.finished()
        self.assertTrue(self.login.signed_in("claude", self.cli, True))
        with patch("character_agent.services.kernel_login._probe", side_effect=subprocess.TimeoutExpired("cli", 8)):
            self.refresh("claude", self.cli)
        self.assertTrue(self.login.signed_in("claude", self.cli, True))

    def test_a_sign_in_that_times_out_ends_the_helper_its_cli_left_behind(self):
        self.mode("helper")
        with patch("character_agent.services.kernel_login.TIMEOUT", 2):
            self.login.start("claude", self.cli)
            self.assertEqual(self.finished()["error"], "login_timeout")
        helper = int((self.bin / "helper").read_text(encoding="utf-8"))
        until(self, lambda: not exists(helper), 5, "the helper still runs")
        self.mode("ok")
        self.assertIsNone(self.login.logout("claude", self.cli)["error"])

    def test_cancel_ends_the_waiting_cli_without_an_error_and_a_second_start_waits_for_the_first(self):
        self.mode("hang")
        self.login.start("claude", self.cli)
        with self.assertRaisesRegex(ValueError, "login_pending"):
            self.login.start("codex", self.cli)
        started = time.monotonic()
        self.login.cancel()
        self.assertIsNone(self.finished()["error"])
        self.assertLess(time.monotonic() - started, 10)
