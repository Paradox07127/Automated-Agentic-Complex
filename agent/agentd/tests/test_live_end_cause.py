"""Every way a live session ends logs one summary line with its specific cause, while the published `ended` stays as
the shell maps it. The line carries counts only, never what the user asked."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402

from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from live import provider, routes  # noqa: E402
from live.credential import LiveCredential  # noqa: E402
import test_live_session as base  # noqa: E402
from test_live_session import ScriptedSession  # noqa: E402

ASKED = "斑马七十二号是什么"
SUMMARY = "live session summary: "


def summary(case, logged):
    lines = [r.getMessage() for r in logged.records if r.getMessage().startswith(SUMMARY)]
    case.assertEqual(len(lines), 1, lines)
    case.assertNotIn(ASKED, "\n".join(r.getMessage() for r in logged.records))
    return dict(field.split("=", 1) for field in lines[0][len(SUMMARY):].split())


class SessionEndCauseTest(unittest.TestCase):
    """Entries on LiveSessions itself."""
    setUp, open, frame, ask, later = (getattr(base.LiveSessionTest, name) for name in ("setUp", "open", "frame", "ask", "later"))

    def end(self, ending):
        self.frame(1)
        self.ask(ASKED)
        with self.assertLogs("live.session", "INFO") as logged:
            ending()
        self.assertFalse(self.live.state()["on"])
        return summary(self, logged)

    def test_a_stop_without_a_cause_is_the_users(self):
        fields = self.end(self.live.stop)
        self.assertEqual((fields["cause"], fields["ended"]), ("user", "stopped"))
        self.assertEqual(self.live.state()["ended"], "stopped")
        self.assertEqual(fields["requests"], "1")
        self.assertEqual(fields["turns"], "1")
        for key in ("seconds", "writes", "unknown", "dormant"):
            self.assertTrue(fields[key].isdigit(), key)

    def test_end_from_the_bar_is_the_users_and_a_stop_phrase_is_its_own(self):
        sid = self.live.state()["session_id"]
        fields = self.end(lambda: self.live.input({"session_id": sid, "phase": "end", "mode": "auto"}, None))
        self.assertEqual((fields["cause"], fields["ended"]), ("user", "stopped"))

    def test_a_stop_phrase_with_nothing_running_ends_with_its_cause(self):
        def ending():
            self.addCleanup(self.live._live.turn.cancel)  # detached below, so the session end cannot stop it
            self.live._live.turn = None
            self.relay.playing = False
            self.ask("停")
        fields = self.end(ending)
        self.assertEqual((fields["cause"], fields["ended"]), ("stop_phrase", "stopped"))
        self.assertEqual(self.live.state()["ended"], "stopped")

    def test_a_session_that_went_dormant_counts_it(self):
        self.frame(1)
        self.live._live.turn = None
        self.later(1000)
        self.live.expire()
        with self.assertLogs("live.session", "INFO") as logged:
            self.live.stop("paused")
        self.assertEqual(summary(self, logged)["dormant"], "1")

    def test_a_fatal_capture_error_keeps_its_ended_as_cause(self):
        sid = self.live.state()["session_id"]
        fields = self.end(lambda: self.live.invalidate(session_id=sid, error="permission_denied"))
        self.assertEqual((fields["cause"], fields["ended"]), ("permission_denied", "permission_denied"))
        self.assertEqual(self.live.state()["ended"], "permission_denied")


class DaemonEndCauseTest(unittest.TestCase):
    """Entries in the daemon and the /live routes."""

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

    def end(self, ending):
        status, body = self.request("POST", "/live/start")
        self.assertEqual(status, 200, body)
        self.request("POST", "/live/input", dict(session_id=body["session_id"], phase="text", mode="ask", text=ASKED))
        with self.assertLogs("live.session", "INFO") as logged:
            ending()
        self.assertFalse(self.server.live.state()["on"])
        self.assertEqual(self.server.live.state()["ended"], "stopped")
        return summary(self, logged)

    def assertCause(self, ending, cause):
        fields = self.end(ending)
        self.assertEqual((fields["cause"], fields["ended"]), (cause, "stopped"))

    def test_the_stop_route_is_the_user(self):
        self.assertCause(lambda: self.request("POST", "/live/stop"), "user")

    def test_a_new_key_ends_the_session_as_key_changed(self):
        self.assertCause(lambda: self.request("POST", "/live/key", {"api_key": "fixture-only-key"}), "key_changed")

    def test_turning_the_plug_in_off_is_plugin_off(self):
        # The handler's own plug-in gate answers first over HTTP, so the route is called directly.
        answered = []
        handler = SimpleNamespace(server=self.server, json=lambda *reply: answered.append(reply))

        def ending():
            with patch.dict("infra.plugins.resolved", {"screen_live": False}):
                routes.route(handler, "GET", "/live/state")
        self.assertCause(ending, "plugin_off")
        self.assertEqual(answered, [(409, {"error": "plugin_off", "plugin": "screen_live"})])

    def test_hiding_her_is_hidden(self):
        self.assertCause(lambda: self.server.set_avatar(False, "user"), "hidden")

    def test_a_pause_is_paused_and_a_meeting_is_meeting(self):
        self.assertCause(lambda: self.server.set_paused_until(self.server.clock() + 600), "paused")
        self.server.set_paused_until(None)
        self.assertCause(lambda: self.server.set_meeting(True), "meeting")

    def test_revoking_screen_sharing_is_privacy_revoked(self):
        self.assertCause(lambda: self.server.sync_privacy({"screenshots"}), "privacy_revoked")

    def test_a_character_switch_is_character_switch(self):
        self.assertCause(self.server._switch_cut, "character_switch")

    def test_shutting_down_is_shutdown(self):
        self.assertCause(lambda: self.server.shutdown_cleanly(timeout=0.5), "shutdown")

    def test_two_causes_are_told_apart(self):
        first = self.end(lambda: self.request("POST", "/live/stop"))
        second = self.end(lambda: self.server.set_avatar(False, "user"))
        self.assertNotEqual(first["cause"], second["cause"])


if __name__ == "__main__":
    unittest.main()
