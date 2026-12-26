import threading

import support
import test_server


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
