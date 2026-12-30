"""一起看 on a running agentd: her look at the picked window, and everything that ends it."""
import tempfile
import sys
import unittest

import support

from daemon.agentd_server import AgentdServer
from test_director import body

WINDOW = {"window_id": 640, "pid": 702, "app": "IINA", "bundle_id": "com.colliderli.iina", "title": "film.mkv"}


class WatchTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "watch_together")
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), support.HOOK, support.UI)
        support.give_stores(self, self.server, tmp.name)
        self.server.character_agent = support.KernelLines(self.server)
        thread = support.serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.server.set_avatar(True, "user")

    def request(self, method, path, body=None):
        return support.request(self, method, path, body)

    def start(self):
        status, body = self.request("POST", "/watch/start", {"window": WINDOW})
        self.assertEqual(status, 200)
        return body["watch"]["id"]

    def seen(self, watch_id, state):
        return self.request("POST", "/watch/seen", {"id": watch_id, "state": state})[1]

    def eyes(self):
        self.server.spatial.poll()
        return [r["behavior"]["target"]["window_id"] for r in self.server.spatial.active.values() if r["behavior"]["type"] == "observe"]

    def test_her_eyes_are_on_the_window_while_it_shows_and_leave_it_for_good_once_it_is_gone(self):
        self.server.spatial.body_report(body())
        watch_id = self.start()
        self.assertEqual(self.eyes(), [640])
        self.assertTrue(self.seen(watch_id, "away")["watch"]["paused"])
        self.assertEqual(self.eyes(), [])
        self.assertFalse(self.seen(watch_id, "shown")["watch"]["paused"])
        self.assertEqual(self.eyes(), [640])
        self.assertEqual(self.seen(watch_id, "gone"), {"watch": None, "ended": "window_gone"})
        self.assertEqual(self.eyes(), [])
        self.assertIsNone(self.seen(watch_id, "shown")["watch"], "a late word of it brings nothing back")

    def test_a_window_the_user_excludes_is_let_go_and_its_title_not_shown(self):
        self.start()
        self.server.watch.leave(lambda window: window["title"] == "another")
        self.assertIsNotNone(self.server.watch.state()["watch"])
        self.server.watch.leave(lambda window: window["title"] == "film.mkv")
        self.assertEqual(self.server.watch.state(), {"watch": None, "ended": "window_gone"})

    def test_whatever_sends_her_away_ends_it_at_once(self):
        server = self.server
        ends = {"user": lambda: self.request("POST", "/watch/stop"),
                "plugin_off": lambda: server.on_switch["watch_together"](False),
                "character_switch": server._switch_cut,
                "locked": lambda: server.user_now.coarse({"ts": server.clock(), "idle_s": 0, "edge": "lock"}),
                "quiet": lambda: server.set_quiet_until(server.clock() + 600),
                "hidden": lambda: server.set_avatar(False, "user")}
        for reason, end in ends.items():
            with self.subTest(reason):
                self.start()
                end()
                self.assertEqual(server.watch.state(), {"watch": None, "ended": reason})
                self.assertIsNone(server.spatial_situation()["watch"])
                server.set_quiet_until(None) if reason == "quiet" else None
        self.assertEqual(self.request("POST", "/watch/start", {"window": WINDOW}), (409, {"error": "hidden"}))
        server.set_avatar(True, "user")
        server.set_quiet_until(server.clock() + 600)
        self.assertEqual(self.request("POST", "/watch/start", {"window": WINDOW}), (409, {"error": "quiet"}))


if __name__ == "__main__":
    unittest.main()
