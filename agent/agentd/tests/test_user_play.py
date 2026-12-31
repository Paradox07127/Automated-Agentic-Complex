"""The user's own play holds her body until it ends or its renderer is gone; no line of hers starts and no announcement plays
during a dance. At the card table she only plays and answers the user, whichever way it ends."""
import threading
import unittest
import unittest.mock

import support

from api import play as play_api  # noqa: E402
from character.interactions import PRESETS  # noqa: E402
from daemon.line import Line  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from support import FakeMouth, FakeRelay  # noqa: E402
from play.table import Table  # noqa: E402
from test_play_director import Timers, start  # noqa: E402
from test_server import FeedServerCase  # noqa: E402
from test_spatial import BODY, PACK, SpatialCase, perform  # noqa: E402

USER_ENDED = {"behavior_id": None, "origin": "user", "phase": "ended", "resting": True, "busy": False, "clip": "wave"}
DANCE = "round_dance"
CAPS = {"perform": True}


def user_state(dances):
    return {**BODY, "holder": "user", "user_dances": dances, "blocks": ["user_plays"]}


def start_play(sp, clip, dance=True):
    """The shell asks for the user's play and the renderer starts its clip."""
    sp.user_play(True)
    sp.motion_state({**USER_ENDED, "phase": "started", "resting": False, "busy": True, "clip": clip})
    sp.body_report(user_state(dance))


def end_play(sp, clip):
    sp.motion_state({**USER_ENDED, "clip": clip})
    sp.body_report(BODY)


class UserPlayTest(SpatialCase):
    def setUp(self):
        super().setUp()
        self.wear(MotionChooser(PACK))

    def performs(self):
        """What her chooser sends within two seconds."""
        self.sent.clear()
        self.run_clock(2)
        return self.sent

    def test_a_play_ends_with_the_renderer_that_played_it(self):
        for told in (True, False):  # the shell's word of its lost link
            with self.subTest(told=told):
                self.setUp()
                start_play(self.spatial, DANCE)
                self.assertEqual((self.spatial.dancing(), self.performs()), (True, []))
                if told:
                    self.spatial.user_play(False)
                    self.spatial.body_report(None)
                    self.assertFalse(self.spatial.dancing())
                self.connect("aster", CAPS)
                self.assertFalse(self.spatial.dancing())
                self.assertTrue(self.performs())

    def test_she_dances_as_long_as_the_renderer_says_so(self):
        start_play(self.spatial, "wave", dance=False)
        self.assertFalse(self.spatial.dancing())
        start_play(self.spatial, DANCE)
        self.spatial.user_play(True)  # another play, asked for while she still dances
        self.assertTrue(self.spatial.dancing())
        self.spatial.body_report(user_state(False))
        self.assertFalse(self.spatial.dancing())

    def test_a_live_follow_keeps_her_own_motions_off_whoever_held_her_body_as_it_began(self):
        for holder in ("agent", "walk"):
            with self.subTest(holder):
                self.setUp()
                self.assertTrue(self.performs())
                self.spatial.body_report({**BODY, "holder": holder})
                self.spatial.follow(True)
                self.spatial.body_report({**BODY, "rev": 2})  # what the renderer says of her body does not end it
                self.assertEqual((self.spatial.dancing(), self.spatial.body_taken(), self.performs()), (True, True, []))
                self.spatial.follow(False)
                self.assertFalse(self.spatial.dancing())
                self.assertTrue(self.performs())

    def test_a_dance_and_a_live_follow_begun_at_the_card_table_have_her_body_until_they_end(self):
        deal = lambda: self.spatial.offer({**perform(self.generation), "action": {"id": "deal", "length_s": 1.0}})[0]  # noqa: E731
        for begin, end in ((lambda: start_play(self.spatial, DANCE), lambda: end_play(self.spatial, DANCE)),
                           (lambda: self.spatial.follow(True), lambda: self.spatial.follow(False))):
            self.setUp()
            self.step()
            self.spatial.table({"deal"})
            begin()
            self.assertEqual((deal(), self.spatial.at_table()), (False, True))
            end()
            self.assertTrue(deal())

    def test_quiet_during_a_play_does_not_send_her_across_the_screen_afterwards(self):
        for mode in ("dance", "play", "table", "follow", "drag", "pose"):
            with self.subTest(mode=mode):
                self.setUp()
                sp = self.spatial
                if mode == "table":
                    sp.table([])
                elif mode == "follow":
                    sp.follow(True)
                elif mode in ("drag", "pose"):
                    sp.body_report({**BODY, "holder": mode})
                else:
                    start_play(sp, DANCE, dance=mode == "dance")
                sp.stage = lambda: "quiet"
                sp.stage_event("stage.quiet")
                self.step()
                if mode == "table":
                    sp.table(None)
                elif mode == "follow":
                    sp.follow(False)
                elif mode in ("drag", "pose"):
                    sp.body_report(BODY)
                else:
                    end_play(sp, DANCE)
                self.step()
                self.assertFalse(any(m["type"] == "short_walk" for m in self.sent))
                sp.stage = lambda: "normal"
                sp.stage_event("stage.normal")
                self.step()
                sp.stage = lambda: "quiet"
                sp.stage_event("stage.quiet")
                self.step()
                self.assertEqual([m["target"]["kind"] for m in self.sent if m["type"] == "short_walk"], ["edge"])

    def test_a_dance_drops_the_walk_and_greetings_instead_of_replaying_them(self):
        sp = self.spatial
        sp.stage = lambda: "quiet"
        sp.stage_event("stage.quiet")
        start_play(sp, DANCE)
        self.step()
        end_play(sp, DANCE)
        self.step()
        self.assertFalse(any(m["type"] == "short_walk" for m in self.sent))
        sp.stage = lambda: "normal"
        sp.stage_event("stage.normal")
        sp.user_play(True)
        greet = {"kind": "event", "key": "user.greet"}
        sp.motion(greet)
        start_play(sp, DANCE)
        sp.motion(greet)
        end_play(sp, DANCE)
        self.assertNotIn("wave", [m.get("clip", {}).get("id") for m in self.performs()])
        sp.motion(greet)
        self.run_clock(2)
        self.assertIn("wave", [m.get("clip", {}).get("id") for m in self.sent])

    def test_an_agentd_started_anew_during_a_dance_knows_of_it(self):
        self.spatial.set_capabilities("aster", CAPS)
        self.spatial.body_report(user_state(True))
        self.assertTrue(self.spatial.dancing())

    def test_only_an_unconfirmed_play_releases_her_body_without_an_end_message(self):
        start_play(self.spatial, "wave", dance=False)
        self.step(600)
        self.assertTrue(self.spatial.body_taken())
        self.assertEqual(self.performs(), [])
        end_play(self.spatial, "wave")

        self.spatial.user_play(True)
        self.step(600)
        self.assertFalse(self.spatial.body_taken())
        self.assertTrue(self.performs())

    def test_her_body_is_the_user_s_from_the_asking_until_the_play_ends_or_fails(self):
        self.spatial.user_play(True)
        for holder in ("walk", None):  # the walk the play waits for still ends
            self.spatial.body_report({**BODY, "holder": holder})
            self.assertTrue(self.spatial.body_taken())
        self.spatial.user_play(False)  # refused: it never started
        self.assertFalse(self.spatial.body_taken())
        self.spatial.user_play(True)
        self.spatial.body_report({**BODY, "holder": "user"})
        self.spatial.body_report(BODY)
        self.assertFalse(self.spatial.body_taken())


class DanceLineTest(FeedServerCase):
    request = support.request

    def say(self, text):
        return self.request("POST", "/say", {"text": text, "source": "text"})

    def setUp(self):
        super().setUp()
        self.server.speech = FakeRelay()
        self.server.mouth = FakeMouth(["嗯。"])

    def test_no_line_of_her_own_starts_during_a_dance(self):
        start_play(self.server.spatial, DANCE)
        self.assertFalse(self.server.claim_line("p-1", "（主动搭话）"))
        self.assertIs(self.server.start_line("p-2", "（主动搭话）"), False)
        self.assertEqual(self.server._live_lines, set())
        end_play(self.server.spatial, DANCE)
        self.assertTrue(self.server.claim_line("p-3", "（主动搭话）"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))

    def test_a_result_during_a_dance_is_not_said_after_it_and_one_during_live_is(self):
        self.server.gate.set_interaction(True, PRESETS["balanced"])
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)

        def result():
            self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "任务完成了",
                                  "project": "/repo", "session_id": None, "detail": None})
        start_play(self.server.spatial, DANCE)
        result()
        self.server._announce_due()
        end_play(self.server.spatial, DANCE)
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.live = unittest.mock.Mock(active=lambda: True)
        self.assertEqual(self.server.tap(self.server.character), (200, {"kind": None}))
        result()
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.live = unittest.mock.Mock(active=lambda: False)
        self.server._announce_due()
        self.assertEqual(len(self.server.speech.calls), 1)

    def spoken(self):
        return [text for call, _, text in self.server.speech.calls if call == "speak"]

    def answered(self, text):
        line = self.start_line(text)["line_id"]
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        return self.server.history.conversations.turn(self.server.history.conversations.active, line)["reply"]

    def test_what_the_user_writes_during_a_dance_is_answered_in_text_only(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        start_play(self.server.spatial, DANCE)
        self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", []))
        end_play(self.server.spatial, DANCE)
        self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", ["嗯。"]))

    def test_an_answer_to_words_sent_during_a_dance_stays_text_when_it_comes_after_it(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        first = threading.Event()
        self.addCleanup(first.set)

        def words():
            first.wait(support.HANG)
            yield "嗯。"
        self.server.mouth.stream = lambda *_, **__: words()
        start_play(self.server.spatial, DANCE)
        accepted = self.start_line("你好")
        end_play(self.server.spatial, DANCE)
        first.set()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(self.spoken(), [])
        events = [i["data"] for i in self.server.feed.since(0) if i["event"] in ("turn_accepted", "line")]
        self.assertGreater(len(events), 1)
        self.assertEqual({e.get("quiet") for e in (accepted, *events)}, {True})

    def test_a_voice_about_to_start_as_a_dance_begins_does_not(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)

        def dance_begins(*_):
            self.assertEqual(self.request("POST", "/behavior/body_state", user_state(True))[0], 204)
        with unittest.mock.patch.object(Line, "_user_has_the_word", dance_begins):
            self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", []))
            end_play(self.server.spatial, DANCE)
            self.assertEqual(self.request("POST", "/behavior/body_state", user_state(False))[0], 204)
            told = []
            self.assertTrue(self.server.claim_line("own-1", "想说一句", on_voiced=lambda: told.append(self.spoken())))
            self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(told, [[]], "told once, as it was only written")

    def test_a_result_about_to_be_said_as_a_dance_begins_is_not_said_after_it(self):
        self.server.gate.set_interaction(True, PRESETS["balanced"])
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)

        def dance_begins(session_id):
            start_play(self.server.spatial, DANCE)
            return session_id
        self.server.sessions = unittest.mock.Mock(own_id=dance_begins)
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "任务完成了",
                              "project": "/repo", "session_id": "s1", "detail": None})
        end_play(self.server.spatial, DANCE)
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])

    def test_a_voice_that_is_no_line_of_the_chat_stops_as_a_dance_or_a_live_follow_begins(self):
        body = lambda state: self.assertEqual(self.request("POST", "/behavior/body_state", state)[0], 204)  # noqa: E731
        for begin, end in ((lambda: body(user_state(True)), lambda: body(BODY)),
                           (lambda: self.server.follow_video(True), lambda: self.server.follow_video(False))):
            self.server.speech = FakeRelay()
            self.server.speech.begin_utterance("live-1", None, None, "clause_end")
            self.assertIsNone(self.server._voiced)
            begin()
            self.assertIn(("cancel", "client_cancel", True), self.server.speech.calls)
            end()
            self.assertFalse(self.server.spatial.dancing())

    def test_her_voice_stops_as_a_dance_begins_and_the_rest_of_the_line_stays_text_after_it(self):
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        rest = threading.Event()
        self.addCleanup(rest.set)

        def words():
            yield "第一句说到这里。"
            yield "第"
            rest.wait(support.HANG)
            yield "二句说到这里。"
        self.server.mouth.stream = lambda *_, **__: words()
        self.start_line("你好")
        self.assertTrue(support.wait_for(self.spoken, timeout=support.HANG))
        for state in (user_state(True), BODY):
            self.assertEqual(self.request("POST", "/behavior/body_state", state)[0], 204)
        self.assertIn(("cancel", "client_cancel", True), self.server.speech.calls)
        rest.set()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(self.spoken(), ["第一句说到这里。"])


class CardTableTest(FeedServerCase):
    request = support.request
    say = DanceLineTest.say
    spoken = DanceLineTest.spoken
    answered = DanceLineTest.answered

    def setUp(self):
        super().setUp()
        self.server.speech = FakeRelay()
        self.server.mouth = FakeMouth(["嗯。"])
        self.server.voice = unittest.mock.Mock(voiced=lambda: True)
        self.server.gate.set_interaction(True, PRESETS["balanced"])
        self.server.card_table = Table(timer=Timers())
        self.beats, self.opens = Timers(), Timers()
        play_api.director(self.server, timer=self.beats)
        play_api.seat(self.server, timer=self.opens)

    def leave(self):
        self.assertEqual(self.request("POST", "/play/blackjack/leave")[0], 200)

    def stands_up(self):
        """The shell's receipt of the last close."""
        close = [i["data"] for i in self.server.feed.since(0) if i["event"] == "room" and "close" in i["data"]][-1]
        self.assertEqual(self.request("POST", "/play/blackjack/receipts",
                                      {"request_id": close["request_id"], "seq": close["seq"], "ok": True}), (200, {"applied": True}))

    def result(self):
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "session_failed", "headline": "任务完成了",
                              "project": "/repo", "session_id": None, "detail": None})

    def test_she_says_nothing_of_her_own_there_and_tells_the_results_once_she_has_left(self):
        start(self.server)
        self.assertEqual(self.server.gate.admit("comment"), (False, "card_table"))
        self.result()
        self.server._announce_due()
        self.assertEqual(self.spoken(), [])
        self.leave()
        self.stands_up()
        self.server._announce_due()
        self.assertEqual((self.spoken(), self.server.gate.admit("comment")), (["任务完成了"], (True, None)))

    def test_what_she_was_saying_of_her_own_and_the_collaboration_end_as_she_sits_down(self):
        self.result()
        self.server.live = unittest.mock.Mock(active=lambda: False)
        words = threading.Event()
        self.addCleanup(words.set)
        self.server.mouth.stream = lambda *_, **__: iter([words.wait(support.HANG) and "想到一件事。"])
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）"))
        start(self.server)
        self.assertIn(("cancel", "client_cancel", True), self.server.speech.calls)
        self.server.live.stop.assert_called_once_with("card_table")
        words.set()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(self.spoken(), ["任务完成了"])

    def test_the_user_is_answered_aloud_there_and_her_face_and_eyes_still_play(self):
        start(self.server)
        self.beats.run()
        self.assertEqual((self.answered("你好"), self.spoken()), ("嗯。", ["嗯。"]))
        shown = {i.get("event") for i in self.server.registry.intents_since(0)}
        self.assertLessEqual({"expression", "gaze", "cards"}, shown)

    def test_nothing_looks_at_the_screen_or_asks_a_model_by_itself_until_she_has_left(self):
        server = self.server
        server.summarizer, server.capture = unittest.mock.Mock(), unittest.mock.Mock(asked=lambda body: body["request_id"])
        text = {"window_id": 2, "app": "Code", "bundle_id": "x", "title": "a", "text": "字", "source": "ax"}

        def beat():
            server.summarizer.reset_mock(), server.capture.reset_mock()
            server._beat(0.0, {})
            return server.summarizer.tick.called, server.capture.tick.called
        start(server)
        self.assertEqual(beat(), (False, False))
        self.assertEqual(self.request("POST", "/context/timeline", {"records": [{}]}), (200, {"paused": True}))
        for reason, dropped in ((None, True), ("look", False)):
            server.capture.asked = lambda body: reason
            server.capture.text.return_value = {"accepted": True}
            status, answer = self.request("POST", "/context/text", text)
            self.assertEqual((status, answer, server.capture.text.called), (200, {"paused": True}, False) if dropped else (202, {"accepted": True}, True))
        self.leave()
        self.stands_up()
        self.assertEqual(beat(), (True, True))

    def test_every_way_off_the_table_ends_it(self):
        ways = {"left": self.leave, "plug-in off": lambda: self.server.on_switch["card_game"](False),
                "hidden": lambda: self.server.set_avatar(False, "user"),
                "the user is gone": lambda: self.server.card_table.away(self.server.card_table.game),
                "never opened": self.opens.run}
        for name, way in ways.items():
            with self.subTest(name):
                self.server.set_avatar(True, "user")
                if name == "never opened":
                    support.fetch(self.server, "POST", "/play/table")
                else:
                    start(self.server)
                self.assertTrue(self.server.gate.at_table())
                self.assertIsNotNone(self.server.stack_view._held)
                way()
                self.stands_up()
                self.assertFalse(self.server.gate.at_table())
                self.assertIsNone(self.server.stack_view._held)
