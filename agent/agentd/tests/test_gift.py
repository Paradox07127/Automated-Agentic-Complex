import threading
import unittest
from unittest.mock import patch

import support
import test_server
from character.gifts import FITS, grade

TASTE = {"picks": ["harbour"], "topics": ["life", "art"]}


def present(name, pick, *topics):
    return {"name": {"zh-Hans": name, "en": name + " (en)", "ja": name + " (ja)"},
            "about": {"zh-Hans": name + "的说明。", "en": name + " in English.", "ja": name + "の説明。"}, "pick": pick, "topics": list(topics)}


TEA, CAKE, WEIGHTS = present("茶盒", "harbour", "life", "culture"), present("蛋糕", "market", "art"), present("哑铃", "harbour", "sport")


class GradeTest(unittest.TestCase):
    def test_a_topic_of_hers_makes_a_gift_liked_and_her_pick_too_makes_it_loved(self):
        self.assertEqual([grade(gift, TASTE) for gift in (TEA, CAKE, WEIGHTS)], ["loved", "liked", "plain"])

    def test_nothing_is_known_of_a_gift_without_a_name_or_without_her_taste(self):
        self.assertEqual((grade(None, TASTE), grade(TEA, None)), (None, None))


class GiftTest(test_server.FeedServerCase):
    request = support.request

    def setUp(self):
        super().setUp()
        self.server.mouth = support.FakeMouth(["谢谢你的礼物。"])
        self.server.speech = support.FakeRelay()

    def feed(self, event):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == event]

    def test_idle_gift_is_one_answer_and_a_current_conversation_turn(self):
        self.server.set_character("birch")
        history = self.server.history.conversations
        conversation = history.active
        self.assertEqual(self.request("POST", "/interaction/gift", {"character_id": "birch", "action_id": "receive_gift"})[0], 202)
        support.until(self, lambda: any(line["final"] for line in self.feed("line")) and not self.server._live_lines)
        [line_id] = {line["line_id"] for line in self.feed("line")}
        self.assertEqual(sum(line["final"] for line in self.feed("line")), 1)
        [turn] = history.turns(conversation)["turns"]
        self.assertEqual((turn["turn_id"], turn["source"], turn["user_text"], turn["reply"], turn["state"]),
                         (line_id, "gift", "（送了你一份礼物）", "谢谢你的礼物。", "completed"))
        self.assertIn(("speak", line_id, "谢谢你的礼物。"), self.server.speech.calls)

    def give(self, gift, taste=TASTE):
        with patch("character_library.Package.taste", return_value=taste):
            self.assertEqual(self.request("POST", "/interaction/gift", {"character_id": "aster", "gift": gift})[0], 202)

    def test_she_hears_which_gift_it_is_and_how_it_fits_her_taste(self):
        said = support.Script(["谢谢。"])
        self.server.mouth = support.ScriptedMouth(said)
        for gift, taste, fits in ((TEA, TASTE, "exactly to your taste"), (CAKE, TASTE, "the kind of thing you like"),
                                  (WEIGHTS, TASTE, "not the kind of thing you care for"), (TEA, None, None)):
            with self.subTest(gift["name"]["zh-Hans"], taste=taste):
                said.calls.clear()
                self.give(gift, taste)
                support.until(self, lambda: said.calls and not self.server._live_lines)
                [(text, told, _)] = said.calls
                self.assertEqual(text, f"（送了你「{gift['name']['zh-Hans']}」）")
                self.assertIn(gift["about"]["zh-Hans"], told)
                self.assertEqual([f for f in FITS.values() if f in told], [f for f in FITS.values() if fits and fits in f])
        self.assertIn('the user gave you a gift (The gift "哑铃" is described as: 哑铃的说明。', self.server.together.told()[0])

    def test_gifts_that_waited_are_named_in_one_answer(self):
        self.server.mouth = None
        with patch.object(self.server, "_occupied", return_value=True):
            self.give(TEA)
            self.give(CAKE)
        with patch.object(self.server, "_scripted_line", return_value=("gift", "谢谢。")):
            self.server._gift_due()
        history = self.server.history.conversations
        support.until(self, lambda: history.turns(history.active)["turns"] and not self.server._live_lines)
        self.assertEqual([turn["user_text"] for turn in history.turns(history.active)["turns"]], ["（送了你「茶盒」「蛋糕」）"])

    def test_the_better_it_fits_the_more_it_does_to_her_mood_and_a_loved_one_shows_at_once(self):
        moved, faces = [], []
        for gift, taste in ((TEA, TASTE), (CAKE, TASTE), (WEIGHTS, TASTE), (TEA, None)):
            self.server.mood.reset()
            before = len(self.feed("mood"))
            with patch.object(self.server, "_gift_due"):
                self.give(gift, taste)
                self.give(gift, taste)
            moved.append(self.server.mood.numbers()[0])
            faces.append([row["face"] for row in self.feed("mood")[before:]].count("happy"))
        loved, liked, plain, unknown = moved
        self.assertTrue(loved > liked > plain == unknown > 0, moved)
        self.assertEqual([count > 0 for count in faces], [True, False, False, False])

    def test_a_gift_waiting_for_a_tap_and_late_interactions_do_not_follow_a_switch(self):
        s = self.server
        script = support.Script(["你好", "。"])
        script.hold = threading.Event()
        self.addCleanup(script.hold.set)
        s.mouth_factory = lambda cid: support.FakeMouth(["谢谢你的礼物。"])
        s.mouth = support.ScriptedMouth(script)
        old = {"character_id": s.character}
        self.assertEqual(self.request("POST", "/interaction/tap", old)[0], 202)
        support.until(self, lambda: script.calls)
        self.assertEqual(self.request("POST", "/interaction/gift", old)[0], 202)
        s.speech.playing = True
        self.assertTrue(s.set_character("birch"))
        for action in ("tap", "gift"):
            self.assertEqual(self.request("POST", "/interaction/" + action, old), (409, {"error": "character_changed"}))
        self.assertEqual(self.request("POST", "/interaction/gift", {"character_id": "birch"})[0], 202)
        s.speech.playing = False
        history = s.history.conversations
        support.until(self, lambda: history.turns(history.active)["turns"])
        [turn] = history.turns(history.active)["turns"]
        self.assertEqual((turn["character_id"], turn["user_text"]), ("birch", "（送了你一份礼物）"))

    def test_a_tap_a_gift_and_a_character_switch_at_once_have_one_line_at_a_time(self):
        s, script = self.server, support.Script(["你好", "。"])
        script.hold = threading.Event()
        self.addCleanup(script.hold.set)
        s.mouth_factory = lambda cid: support.ScriptedMouth(script)
        s.mouth = support.ScriptedMouth(script)
        calls, done = (lambda: s.tap("aster"), lambda: s.gift({"character_id": "aster"}), lambda: s.set_character("birch")), []
        with s._switch_lock:  # all three wait for it, then go together
            threads = [threading.Thread(target=lambda call=call: done.append(call()), daemon=True) for call in calls]
            for thread in threads:
                thread.start()
        for thread in threads:
            thread.join(support.HANG)
        self.assertEqual((len(done), s.character), (3, "birch"))
        self.assertLessEqual(len(s._live_lines), 1)
        script.hold.set()
        support.until(self, lambda: not s._live_lines)
