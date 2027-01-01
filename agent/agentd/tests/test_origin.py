import contextlib
import io
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import codex_hook_forward  # noqa: E402
from character_agent.harness.claude_runner import CLI_ENV  # noqa: E402
from infra.tokens import write_secret  # noqa: E402
from support import environment_proxy  # noqa: E402

HOOK = "hook-token"


class FailOpenTest(unittest.TestCase):
    """The forwarder never slows the agent down: exit 0, nothing printed, within its time budget."""
    PAYLOAD = json.dumps({"hook_event_name": "PreToolUse", "session_id": "F", "tool_name": "Bash"}).encode()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.token = Path(self.tmp.name) / "hook.token"
        write_secret(self.token, HOOK + "\n")

    def test_hung_agentd_returns_within_a_second(self):
        sock = socket.socket()
        self.addCleanup(sock.close)
        sock.bind(("127.0.0.1", 0))
        sock.listen(4)  # the backlog accepts; nothing ever answers
        # The script as a hook runs it. --timeout leaves room for process startup and the terminal probe in the second.
        start = time.monotonic()
        done = subprocess.run([sys.executable, "-I", codex_hook_forward.__file__, "--url", f"http://127.0.0.1:{sock.getsockname()[1]}",
                               "--token-file", str(self.token), "--endpoint", "/hook/claude", "--timeout", "0.4"],
                              input=self.PAYLOAD, capture_output=True, timeout=10)
        elapsed = time.monotonic() - start
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, b"", b""))
        self.assertLess(elapsed, 1.0)

    def test_a_hook_written_for_an_older_agentd_does_not_stop_the_agent(self):
        for old in (("--endpoint", "/hook/codex"), ("--observe",)):
            out = io.BytesIO()
            with self.subTest(old), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(codex_hook_forward.main(["--token-file", str(self.token), *old], io.BytesIO(self.PAYLOAD), out), 0)
                self.assertEqual(out.getvalue(), b"")

    def test_a_hook_in_her_own_chat_sends_nothing(self):
        with unittest.mock.patch.object(codex_hook_forward, "forward", return_value=b"{}") as forwarded:
            for env, sent in (({}, 1), (CLI_ENV, 0)):
                forwarded.reset_mock()
                with self.subTest(env), unittest.mock.patch.dict("os.environ", env):
                    codex_hook_forward.main(["--token-file", str(self.token)], io.BytesIO(self.PAYLOAD), io.BytesIO())
                    self.assertEqual(forwarded.call_count, sent)

    def test_agentd_is_never_reached_through_a_proxy_of_the_environment(self):
        proxied = environment_proxy(self)  # the hook's payload holds what the user asked the agent
        with socket.socket() as sock:  # closed below: a port nothing listens on
            sock.bind(("127.0.0.1", 0))
            url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        with self.assertRaises(OSError):
            codex_hook_forward.forward(self.PAYLOAD, url, HOOK, 0.5)
        self.assertFalse(proxied())
