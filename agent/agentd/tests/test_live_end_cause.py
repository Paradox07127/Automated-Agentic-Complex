"""A new key, a pause, a meeting, revoked screen sharing or a character switch ends the live session at once, and the log
never holds what the user asked."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402

from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from live import provider  # noqa: E402
from live.credential import LiveCredential  # noqa: E402
from test_live_session import ScriptedSession  # noqa: E402

ASKED = "斑马七十二号是什么"


class DaemonEndCauseTest(unittest.TestCase):
    def request(self, method, path, body=None):
        if path == "/live/start" and body is None:
            body = {"scope": "window", "fps": 30, "video": False}
        return support.request(self, method, path, body)

    def setUp(self):
        registered = patch.dict(provider.PROVIDERS, {"scripted": ScriptedSession})
        registered.start()
        self.addCleanup(registered.stop)
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI)
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.live.stop)
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        config = Path(tmp.name) / "config.json"
        config.write_text('{"live_provider": "scripted"}', encoding="utf-8")
        self.server.privacy_config = str(config)
        self.server.live_key = LiveCredential(config.parent, MemorySecrets())
        support.enable_plugins(self, "screen_live", "computer_use")
        self.server.avatar["visible"] = True

    def test_each_privacy_or_owner_change_ends_the_session_and_the_log_holds_no_request(self):
        for name, ending in (("key", lambda: self.request("POST", "/live/key", {"api_key": "fixture-only-key"})),
                             ("pause", lambda: self.server.set_paused_until(self.server.clock() + 600)),
                             ("meeting", lambda: self.server.set_meeting(True)),
                             ("privacy", lambda: self.server.sync_privacy({"screenshots"})),
                             ("character", self.server._switch_cut)):
            with self.subTest(name):
                self.server.set_paused_until(None)
                self.server.set_meeting(False)
                status, body = self.request("POST", "/live/start")
                self.assertEqual(status, 200, body)
                with self.assertLogs(None, "INFO") as logged:
                    self.request("POST", "/live/input", dict(session_id=body["session_id"], phase="text", mode="ask", text=ASKED))
                    ending()
                self.assertFalse(self.server.live.state()["on"])
                self.assertNotIn(ASKED, "\n".join(r.getMessage() for r in logged.records))


if __name__ == "__main__":
    unittest.main()
