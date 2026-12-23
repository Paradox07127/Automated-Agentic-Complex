import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import codex_hook_forward  # noqa: E402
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

    def test_agentd_is_never_reached_through_a_proxy_of_the_environment(self):
        proxied = environment_proxy(self)  # the hook's payload holds what the user asked the agent
        with socket.socket() as sock:  # closed below: a port nothing listens on
            sock.bind(("127.0.0.1", 0))
            url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        with self.assertRaises(OSError):
            codex_hook_forward.forward(self.PAYLOAD, url, HOOK, 0.5)
        self.assertFalse(proxied())


if __name__ == "__main__":
    unittest.main()
