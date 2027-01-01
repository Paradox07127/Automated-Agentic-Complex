"""一起看 on a running agentd: her look at the picked window, and everything that ends it."""
import base64
import tempfile
import sys
import time
import unittest
from unittest import mock

import numpy as np

import support

from brain.egress import EgressPolicy
from character.gate import UNSEEN
from daemon.agentd_server import AgentdServer
from infra import plugins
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
        self.server.gate.enabled, self.server.egress = True, EgressPolicy()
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

    def test_while_the_picture_moves_the_user_is_there_without_a_key_and_she_talks_of_nothing_else(self):
        def presence():
            for idle in range(200, 210):
                self.server.user_now.coarse({"ts": self.server.clock() + idle, "idle_s": float(idle)})
            return self.server.user_now.snapshot()["presence"]
        watch_id = self.start()
        self.assertEqual(presence(), "away")
        held = lambda: [self.server.gate.check(kind) for kind in ("started", "needs_input", "watch")]  # noqa: E731
        self.server.gate.user = lambda: UNSEEN
        self.assertEqual(held(), [None, None, None])
        for seq, level in enumerate((60, 200)):
            gray = base64.b64encode(np.full((72, 128), level, np.uint8).tobytes()).decode()
            self.assertEqual(self.request("POST", "/watch/frame", {"id": watch_id, "seq": seq, "gray": gray})[0], 200)
        self.assertEqual(presence(), "present")
        self.assertEqual(held(), ["quiet", None, None])

    def test_a_watch_that_cannot_begin_is_not_shown_as_begun(self):
        with mock.patch.object(self.server.watch.viewer, "_talk", side_effect=OSError("no engine")), self.assertRaises(OSError):
            self.server.watch.start(WINDOW)
        self.assertIsNone(self.server.watch.state()["watch"])
        begun = self.start()
        with mock.patch.object(self.server.watch.viewer, "_talk", side_effect=OSError("no engine")), self.assertRaises(OSError):
            self.server.watch.start(WINDOW)
        self.assertEqual((self.server.watch.state()["watch"]["id"], self.server.watch.viewer.watching()), (begun, True))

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

    def test_what_she_saw_and_read_is_in_her_chat_while_it_goes_on_and_gone_after(self):
        watch_id = self.start()
        for seq in range(2):
            gray = np.random.default_rng(seq).integers(0, 256, 128 * 72, dtype=np.uint8).tobytes()
            status, body = self.request("POST", "/watch/frame", {"id": watch_id, "seq": seq, "gray": base64.b64encode(gray).decode()})
            self.assertEqual((status, body["moments"]), (200, []))
        now = time.monotonic()
        for later, lines in enumerate((["今晚十二点前睡"], [])):
            with mock.patch.object(self.server.watch.viewer, "_clock", return_value=now + later):
                self.assertEqual(self.request("POST", "/watch/words", {"id": watch_id, "lines": lines})[0], 200)
        told = self.server._attention_context(turn=True)
        self.assertIn("film.mkv", told)
        self.assertIn("今晚十二点前睡", told)
        self.assertNotIn("今晚十二点前睡", self.server._attention_context(), "not in what her own thoughts begin from")
        self.request("POST", "/watch/stop")
        self.assertNotIn("film.mkv", self.server._attention_context(turn=True))
        self.assertEqual(self.request("POST", "/watch/frame", {"id": watch_id, "seq": 9, "gray": base64.b64encode(bytes(128 * 72)).decode()}),
                         (200, {"on": False, "read": False, "now": False, "moments": []}))
        self.assertEqual(self.request("POST", "/watch/frame", {"id": watch_id, "seq": 9, "gray": "AAAA"})[0], 400)

    def test_she_speaks_over_the_full_screen_film_they_watch_but_not_over_a_meeting(self):
        server, viewer = self.server, self.server.watch.viewer
        self.start()
        line = "原来是他！"

        def say(**user):
            server.gate.user = lambda: {**UNSEEN, **user}
            return viewer._say(line, "surprised", lambda: True)
        full = {"stage": "quiet", "doing": "watching", "flags": {"fullscreen": True, "user_speaking": False}}
        self.assertTrue(say(**full))
        self.assertEqual(server.gate.check("thought"), "quiet")
        self.assertFalse(say(doing="meeting"))
        server.gate.dnd = True
        self.assertFalse(say(**full))
        server.gate.dnd = False
        said = lambda: [row[0] for row in server.proactive_log.db.execute("SELECT text FROM proactive_log WHERE trigger = 'watch'")]  # noqa: E731
        self.assertEqual(said(), ["原来是他！"])
        remark = next(item["data"]["line_id"] for item in server.feed.since(0) if item["data"].get("text_delta") == line)
        server.inbox.keep(server.state_dir / "inbox.json", "launch")
        unseen = {"kind": "thought", "id": remark, "text": line}  # as the bubble reports it
        self.assertEqual(self.request("POST", "/desktop/inbox/unread", unseen)[1]["unread"]["text"], line)
        server.watch.stop("user")
        self.assertEqual(said(), [""])
        for late in (False, True):
            with self.subTest(late=late):
                if late:  # its bubble was still up
                    self.assertIsNone(self.request("POST", "/desktop/inbox/unread", unseen)[1]["unread"])
                self.assertNotIn(line, str(server.feed.since(0)), "nor in what a page that opens later is sent")
                self.assertNotIn(line, (server.state_dir / "inbox.json").read_text(encoding="utf-8"))

    def test_her_words_over_one_film_are_not_kept_for_the_end_of_the_next(self):
        server, line = self.server, "晚安"
        self.start()
        self.assertTrue(server.watch.viewer._say(line, None, lambda: True))
        server.watch.stop("user")
        server.inbox.add_unread({"kind": "line", "id": "chat", "text": line})
        self.start()
        server.watch.stop("user")
        self.assertIn(line, str(server.feed.since(0)), "what she said in a chat is no remark of the film")

    def test_what_she_said_over_a_film_is_gone_at_the_start_after_a_kill(self):
        line, path = {"kind": "thought", "id": "w1", "text": "原来是他！"}, self.server.state_dir / "inbox.json"
        self.server.inbox.keep(path, "launch")
        for killed in ("before the end", "before the inbox was saved"):
            with self.subTest(killed):
                self.server.proactive_log.shown("w1", "thought", "watch", None, line["text"], None, None, time.time())
                self.server.inbox.add_unread(line)
                if killed == "before the inbox was saved":
                    self.server.proactive_log.forget_trigger("watch")
                again = AgentdServer(("127.0.0.1", 0), support.HOOK, support.UI)
                self.addCleanup(again.server_close)
                again.inbox.keep(path, "launch")
                self.assertEqual(again.inbox.view()["unread"]["text"], line["text"])
                support.give_stores(self, again, self.server.state_dir)
                self.assertEqual(again.proactive_log.recent(5), [])
                self.assertIsNone(again.inbox.view()["unread"])
                self.assertNotIn(line["text"], path.read_text(encoding="utf-8"))
                self.assertIsNone(again.inbox.add_unread(line)["unread"], "its bubble was still up")

    def test_no_model_looks_at_the_window_while_they_play_cards(self):
        alone, table = self.server.watch.viewer._alone, self.server.spatial.table
        self.assertTrue(alone())
        table(())
        self.assertFalse(alone())
        table(None)
        self.assertTrue(alone())

    def test_a_start_that_passed_the_route_before_the_switch_went_off_watches_nothing(self):
        with mock.patch.dict(plugins.resolved, watch_together=False):
            self.assertEqual(self.server.watch.start(WINDOW), "plugin_off")
        self.assertIsNone(self.server.watch.state()["watch"])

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
