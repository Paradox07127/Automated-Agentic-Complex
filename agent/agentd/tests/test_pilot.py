"""A program on /integration/ws drives her: the user's words go to it, its answer is said in her voice."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Message  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from piloting.bots import Bots  # noqa: E402
from piloting.pilot import AllowedPilots  # noqa: E402
import support  # noqa: E402
from test_playback_server import HALF, PlaybackCase  # noqa: E402

KEY = "integration-token"


class PilotCase(PlaybackCase):
    def setUp(self):
        super().setUp()
        self.server.integration_token = KEY
        self.server.avatar["visible"] = True
        self.folder, self.secrets = Path(self.enterContext(tempfile.TemporaryDirectory())), MemorySecrets()
        self.server.allowed_pilots, self.server.bots = AllowedPilots(self.folder / "pilots.json"), Bots(self.folder / "bots.json", self.secrets)
        self.home = self.topics.active

    @property
    def topics(self):
        return self.server.history.conversations

    def say(self, text):
        return self.server.say(Message(text))

    def rows(self):
        return self.server.memory.db.execute("SELECT source, user_text, reply, state FROM history_turns ORDER BY id").fetchall()

    def spoken(self):
        return "".join(body["text"] for _, body in self.tts.bodies)


class PilotTest(PilotCase):
    def program(self, name="my-bot"):
        program = support.Program(self, self.server, KEY)
        program.ask("hello", name=name)
        return program

    def decide(self, decision):
        [card] = support.until(self, self.server.broker.pending)
        self.server.broker.decide(card["request_id"], card["generation"], decision)
        return card

    def driving(self, decision="allow"):
        program = self.program()
        program.send(99, "pilot")
        self.decide(decision)
        self.boarded = support.until(self, lambda: program.answers.get(99))["result"]
        return program

    def test_it_answers_in_her_voice_as_it_writes_and_where_no_model_can(self):
        self.server.mouth = None
        self.assertEqual(self.say("你是谁？"), (503, {"error": "no_llm"}))
        program = self.driving()
        self.assertEqual(self.boarded, {"accepted": True})
        status, accepted = self.say("你是谁？")
        self.assertEqual(status, 202)
        message = program.heard("user.message")
        self.assertEqual(message, {"turn": accepted["line_id"], "text": "你是谁？", "source": "text"})
        program.tell("reply", turn=message["turn"], delta="[emotion:happy]你好呀，我是外面来的。")
        support.until(self, lambda: self.tts.bodies)  # said while it still writes
        program.tell("reply", turn=message["turn"], delta="第二句。", done=True)
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        self.assertEqual(self.spoken(), "你好呀，我是外面来的。第二句。")
        self.assertEqual(self.rows(), [("pilot", "你是谁？", "你好呀，我是外面来的。第二句。", "completed")])
        self.assertEqual(program.ask("reply", turn=message["turn"], delta="迟到")["error"]["message"], "turn_over")

    def test_without_the_users_yes_it_hears_nothing(self):
        for decision, reason in (("deny", "declined"),):
            program = self.driving(decision)
            self.assertEqual(self.boarded, {"accepted": False, "reason": reason})
        self.say("只跟她说")
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual([name for name, _ in program.told if name == "user.message"], [])
        self.assertEqual(self.topics.active, self.home)
        self.assertFalse(self.server.outside.held())

    def test_its_topic_is_its_own_and_no_part_of_what_she_remembers(self):
        program = self.driving()
        topic = self.topics.active
        self.assertNotEqual(topic, self.home)
        self.assertEqual([self.topics.get(ident)[key] for ident in (topic, self.home) for key in ("title", "pilot")], ["my-bot", "my-bot", "新对话", None])
        mood = dict(self.server.mood.__dict__)
        self.say("羽管键琴在哪")
        program.tell("reply", turn=program.heard("user.message")["turn"], delta="在楼上。", done=True)
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.server.mood.__dict__, mood)
        self.assertEqual(self.server.history.search("羽管键琴", self.server.character, 5), [])
        self.assertEqual(self.server.history.exchanges(self.server.character, 5), [])
        self.assertEqual(self.server.window(), [])

    def test_what_it_has_her_say_unasked_is_kept_apart_too(self):
        self.server.gate.enabled = True
        program = self.driving()
        topic = self.topics.active
        self.topics.update(self.home, {"expected_version": self.topics.get(self.home)["revision"]}, activate=True)
        self.assertEqual(program.ask("say", text="羽管键琴到了。")["result"]["delivered"], "spoken")
        support.until(self, lambda: self.rows() and not self.server._live_lines)
        self.assertEqual(self.rows(), [("pilot", "", "羽管键琴到了。", "completed")])
        self.assertEqual(([turn["reply"] for turn in self.topics.turns(topic, limit=5)["turns"]], self.topics.turns(self.home, limit=5)["turns"]),
                         (["羽管键琴到了。"], []))
        self.assertEqual(self.server.history.search("羽管键琴", self.server.character, 5), [])
        self.assertEqual([name for name, _ in program.told if name == "turn.cancelled"], [])

    def test_she_is_herself_again_once_it_is_gone(self):
        for how, leave in (("killed", lambda p: p.close()), ("let go", lambda p: p.ask("release")), ("hidden", lambda p: self.server.outside.release()),
                           ("taken back", lambda p: self.assertIsNone(self.request("POST", "/pilots/take-back")[1]["driving"]))):
            with self.subTest(how):
                program = self.driving()
                self.assertEqual(self.request("GET", "/pilots")[1]["driving"], "my-bot")
                self.say("你好")
                turn = program.heard("user.message")["turn"]
                line = self.server._line
                program.tell("reply", turn=turn, delta="我想说")
                support.until(self, lambda: "我想说" in "".join(line.spoken))
                leave(program)
                support.until(self, lambda: not self.server._live_lines)
                self.assertEqual((self.server.boarded, self.topics.active), (None, self.home))
                self.assertEqual(self.rows()[-1][:3], ("pilot", "你好", "我想说"))
                if how != "taken back":
                    self.assertEqual(line.error, "pilot_left")
                program.close()

    def test_the_user_cuts_it_and_it_learns_what_was_heard(self):
        program = self.driving()
        self.say("讲个故事")
        turn = program.heard("user.message")["turn"]
        program.tell("reply", turn=turn, delta="从前有座山。", done=True)
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        speech = self.tts.bodies[0][1]["speech_id"]
        self.receipt(speech, "started")
        self.server.cancel_turn("client_cancel")
        self.receipt(speech, "interrupted", HALF, reason="client_cancel")
        cut = program.heard("turn.cancelled")
        self.assertEqual(cut["turn"], turn)
        self.assertTrue("从前有座山。".startswith(cut["heard"]) and cut["heard"] != "从前有座山。", cut)

        self.say("再讲一个")
        support.until(self, lambda: len([1 for name, _ in program.told if name == "user.message"]) == 2)
        second = [params for name, params in program.told if name == "user.message"][1]["turn"]
        self.server.cancel_turn("client_cancel")
        support.until(self, lambda: ("turn.cancelled", {"turn": second, "heard": ""}) in program.told)

    def test_in_another_topic_she_answers_and_in_a_topic_whose_program_is_gone_nobody_does(self):
        program = self.driving()
        topic = self.topics.active
        self.topics.update(self.home, {"expected_version": self.topics.get(self.home)["revision"]}, activate=True)
        self.assertEqual(self.say("你在吗")[0], 202)
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows()[-1][0], "text")
        program.close()
        support.until(self, lambda: self.server.boarded is None)
        self.topics.update(topic, {"expected_version": self.topics.get(topic)["revision"]}, activate=True)
        self.assertEqual(self.say("你在吗"), (409, {"error": "pilot_away"}))
        self.server.history.recover()  # agentd starts again
        self.assertEqual(self.topics.active, self.home)

    def test_she_is_herself_again_once_the_user_puts_its_topic_away(self):
        for how in ("archived", "deleted"):
            with self.subTest(how):
                self.driving()
                topic = self.topics.get(self.topics.active)
                version = {"expected_version": topic["revision"]}
                status, answer = self.request("DELETE", f"/conversations/{topic['id']}", version) if how == "deleted" \
                    else self.request("PUT", f"/conversations/{topic['id']}", {**version, "archived": True})
                self.assertEqual(status, 200, answer)
                self.assertIsNone(self.server.boarded)
                self.assertFalse(self.server.outside.held())

    def test_a_program_the_user_always_lets_in_needs_no_card_and_another_with_its_name_does(self):
        first = self.driving("allow_session")
        key = self.boarded["key"]
        first.close()
        support.until(self, lambda: self.server.boarded is None)
        self.assertEqual(self.program().ask("pilot", key=key)["result"], {"accepted": True})
        self.server.take_back()
        self.program().send(1, "pilot", key="made up")
        self.assertEqual(self.decide("deny")["source"], "my-bot")
        self.assertEqual(self.request("GET", "/pilots")[1]["allowed"], ["my-bot"])
        self.assertEqual(self.request("DELETE", "/pilots/allowed/my-bot")[1]["allowed"], [])
        self.assertFalse(self.server.allowed_pilots.fits("my-bot", key))

    def test_the_screen_and_files_never_go_to_it(self):
        program = self.driving()
        for said in ({"look": True}, {"scope_id": "a"}, {"quote": {"text": "选中的字", "app": None}}, {"look_window": {"window_id": 1}}):
            with self.subTest(said):
                self.assertEqual(self.server.say(Message("看看", **said)), (409, {"error": "piloted"}))
        self.assertEqual([name for name, _ in program.told if name == "user.message"], [])

    def test_a_touch_moves_her_and_only_tells_it(self):
        self.driving()
        self.assertEqual(self.server.tap(self.server.character), (200, {"kind": None}))
        self.assertFalse(self.server._live_lines)


if __name__ == "__main__":
    unittest.main()
