"""A program on /integration/ws drives her: the user's words go to it, its answer is said in her voice."""
from functools import partial
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

from websockets.exceptions import ConnectionClosed

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.integration import Socket  # noqa: E402
import control_panel  # noqa: E402
from character_agent.integration import CharacterAgentController  # noqa: E402
from daemon.line import Line, Message  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from observation.desktop_presence import snapshot  # noqa: E402
from piloting import saved  # noqa: E402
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

    def held_back(self):
        """(what a line sets once it is about to ask its answer, what lets it go on)."""
        ready, go, gather = threading.Event(), threading.Event(), Line.gather

        def late(line, *args):
            ready.set()
            go.wait(5)
            return gather(line, *args)
        self.enterContext(patch.object(Line, "gather", late))
        return ready, go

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

    def test_the_motion_it_asks_for_is_done_and_not_remembered(self):
        program = self.driving()
        self.server.motion = motion = MagicMock()
        motion.settings.backend = "game"
        self.say("跳一下")
        program.tell("reply", turn=program.heard("user.message")["turn"], delta="好。[motion:jumps for the harpsichord|2]", done=True)
        support.until(self, lambda: not self.server._live_lines)
        [call] = motion.gesture.mock_calls
        self.assertEqual((call.args[0], call.args[3]), ([("jumps for the harpsichord", 2.0)], False))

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

    def test_putting_its_topic_away_from_another_one_takes_her_back_too(self):
        self.driving()
        topic = self.server.boarded.topic
        self.topics.update(self.home, {"expected_version": self.topics.get(self.home)["revision"]}, activate=True)
        version = {"expected_version": self.topics.get(topic)["revision"]}
        self.assertEqual(self.request("PUT", f"/conversations/{topic}", {**version, "archived": True})[0], 200)
        self.assertIsNone(self.server.boarded)
        self.assertFalse(self.server.outside.held())
        self.assertEqual(self.topics.active, self.home)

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

    def test_words_still_on_their_way_to_it_stay_here_once_it_is_let_go(self):
        program, (ready, go) = self.driving(), self.held_back()
        pilot = self.server.boarded
        for leave in (self.server.take_back, self.server.outside.release):
            self.assertIsNone(self.server.board(pilot))
            self.say("只跟它说的话")
            self.assertTrue(ready.wait(5))
            leave()
            go.set()
            support.until(self, lambda: not self.server._live_lines)
            ready.clear()
            go.clear()
        program.ask("motions")  # what was told before it has come by now
        self.assertEqual([name for name, _ in program.told if name == "user.message"], [])

    def test_what_she_wrote_for_a_button_is_hers_to_answer(self):
        program = self.driving()
        for said in ({"shown": "看看错误？"}, {"shown": ""}):
            self.assertEqual(self.server.say(Message("去看 secret-project 失败的测试", **said))[0], 202)
            support.until(self, lambda: not self.server._live_lines)
            self.assertEqual(self.rows()[-1][0], "text")
        self.say("你好")
        self.assertEqual(program.heard("user.message")["text"], "你好")

    def test_the_answer_to_a_question_of_hers_goes_to_her(self):
        program = self.driving()
        self.server.character_agent.answer_over = MagicMock()
        self.assertEqual(self.server.say(Message("第二个", question="q"))[0], 202)
        support.until(self, lambda: not self.server._live_lines)
        self.server.character_agent.answer_over.assert_called_once_with("q", "completed", None)
        self.assertEqual(self.rows()[-1][0], "text")
        self.assertEqual([name for name, _ in program.told if name == "user.message"], [])

    def test_hiding_her_ends_the_looking_before_it_waits_for_a_switch(self):
        withdrawn = threading.Event()
        with patch.object(self.server, "_withdraw_screen", lambda reason: withdrawn.set()):
            hides = threading.Thread(target=self.server.set_avatar, args=(False, "user"))
            with self.server._switch_lock:
                hides.start()
                self.assertTrue(withdrawn.wait(5))
            hides.join(5)

    def test_hiding_her_ends_what_a_program_and_the_screen_have_whatever_fails_on_the_way(self):
        self.driving()
        full = sqlite3.OperationalError("disk full")
        with patch.object(self.server.watch, "stop", side_effect=full), patch.object(self.server, "cut_recording", side_effect=full), \
                patch.object(self.server.guide, "clear") as cleared, self.assertLogs("daemon.character_switch", "ERROR"):
            self.server.set_avatar(False, "user")
        self.assertEqual((self.server.boarded, self.server.outside.held(), cleared.called), (None, False, True))

    def test_a_program_answers_nothing_from_the_moment_she_is_hidden(self):
        self.driving()
        answering = []
        with patch.object(self.server, "_withdraw_screen", lambda reason: answering.append(self.server.pilot)):
            self.server.set_avatar(False, "user")
        self.assertEqual(answering, [None])

    def test_only_what_it_says_itself_is_its_talk(self):
        self.server.gate.enabled = True
        driver, other = self.driving(), self.program("other")
        for program, source in ((other, "my-bot"), (driver, "other")):
            self.assertEqual(program.ask("say", text="羽管键琴到了。", source=source)["result"]["delivered"], "spoken")
            support.until(self, lambda: not self.server._live_lines)
            self.server.cancel_turn("client_cancel")  # the next is not said while this one is still heard
        self.assertEqual([source for source, *_ in self.rows()], ["proactive", "pilot"])

    def test_stop_in_the_chat_page_ends_its_turn(self):
        agent = self.server.character_agent
        agent.cancel_conversation, agent._side_runtime = partial(CharacterAgentController.cancel_conversation, agent), lambda run_id: None
        self.driving()
        _, turn = self.say("讲个故事")
        path, body = f"/conversations/{turn['conversation_id']}/cancel", {"run_id": turn["run_id"], "generation": turn["generation"]}
        self.assertEqual(self.request("POST", path, {**body, "generation": turn["generation"] + 1})[0], 409)
        self.assertTrue(self.server._live_lines)
        self.assertEqual(self.request("POST", path, body)[0], 202)
        support.until(self, lambda: not self.server._live_lines)

    def test_what_she_does_in_another_topic_goes_on_when_it_leaves(self):
        for leave in (lambda program: program.ask("release"), lambda _: self.server.take_back()):
            program = self.driving()
            self.topics.update(self.home, {"expected_version": self.topics.get(self.home)["revision"]}, activate=True)
            ready, go = self.held_back()
            self.say("只跟她说")
            self.assertTrue(ready.wait(5))
            line = self.server._line
            with patch.object(self.server, "retire_foreground") as retired:
                leave(program)
            self.assertEqual((self.server.boarded, line.is_set(), retired.called), (None, False, False))
            go.set()
            support.until(self, lambda: not self.server._live_lines)
            self.assertEqual(self.rows()[-1][0::3], ("text", "completed"))
            program.close()

    def test_a_full_disk_leaves_nobody_half_in_or_half_out(self):
        program, full = self.program(), patch.object(type(self.topics), "open_pilots", side_effect=sqlite3.OperationalError("disk full"))
        with full:
            program.send(99, "pilot")
            self.decide("allow")
            self.assertEqual(support.until(self, lambda: program.answers.get(99))["error"]["message"], "internal_error")
        self.assertEqual((self.server.boarded, self.server.outside.held()), (None, False))
        program = self.driving()
        pilot = self.server.boarded
        with patch.object(type(self.topics), "go_home", side_effect=sqlite3.OperationalError("disk full")), patch.object(pilot, "left") as left:
            self.server.take_back()
        self.assertEqual((left.called, self.server.boarded, self.server.outside.held()), (True, None, False))

    def test_a_yes_counts_only_for_the_program_and_the_name_it_was_asked_of(self):
        program, board = self.program(), self.server.board

        def renamed(pilot):
            self.renamed = program.ask("hello", name="other")
            return board(pilot)
        with patch.object(self.server, "board", renamed):
            program.send(99, "pilot")
            self.decide("allow_session")
            self.assertIn("key", support.until(self, lambda: program.answers.get(99))["result"])
        self.assertEqual((self.renamed["error"]["message"], self.server.allowed_pilots.names()), ("already_asked", ["my-bot"]))
        self.server.take_back()

        def gone(pilot):
            program.close()
            support.until(self, lambda: not self.server.outside.open(pilot))
            return board(pilot)
        self.server.allowed_pilots.forget("my-bot")
        with patch.object(self.server, "board", side_effect=gone) as tried:
            program.send(100, "pilot")
            self.decide("allow_session")
            support.until(self, lambda: tried.called and not self.server.outside.open(tried.call_args.args[0]))
            support.until(self, lambda: not any(thread.name.endswith("(settle)") for thread in threading.enumerate()))
        self.assertEqual((self.server.boarded, self.server.outside.held(), self.server.allowed_pilots.names()), (None, False, []))

    def test_always_allow_that_cannot_be_saved_lets_it_in_this_once(self):
        with patch.object(saved, "atomic_write_json", side_effect=OSError("disk full")):
            self.driving("allow_session")
        self.assertEqual(self.boarded, {"accepted": True})
        self.assertEqual(self.server.allowed_pilots.names(), [])

    def test_a_key_taken_back_while_another_is_given_stays_gone(self):
        allowed, write = self.server.allowed_pilots, saved.atomic_write_json
        key, writing, go = allowed.allow("a"), threading.Event(), threading.Event()

        def slow(path, kept):
            writing.set()
            go.wait(5)
            write(path, kept)
        with patch.object(saved, "atomic_write_json", slow):
            threads = [threading.Thread(target=allowed.forget, args=("a",)), threading.Thread(target=allowed.allow, args=("b",))]
            for thread in threads:
                thread.start()
                self.assertTrue(writing.wait(5))
            threads[1].join(.1)  # it has read the keys by now, or waits for the other
            go.set()
            for thread in threads:
                thread.join(5)
        self.assertEqual((allowed.fits("a", key), allowed.names()), (False, ["b"]))

    def test_a_key_that_reached_nobody_goes_but_not_a_later_one_of_the_same_name(self):
        allowed, later, forget, done = self.server.allowed_pilots, [], self.server.allowed_pilots.forget, threading.Event()

        def lost(socket, ident, status, answer):
            later.extend(allowed.allow("my-bot") for _ in range(again))
            raise ConnectionClosed(None, None)

        def forgets(*args):
            forget(*args)
            done.set()
        for again in (0, 1):
            program = self.program()
            done.clear()
            with patch.object(Socket, "_reply", lost), patch.object(allowed, "forget", forgets):
                program.send(99, "pilot")
                self.decide("allow_session")
                self.assertTrue(done.wait(5))
            self.assertEqual((allowed.names(), [allowed.fits("my-bot", key) for key in later]), (["my-bot"] * again, [True] * again))
            self.server.take_back()

    def test_the_desktop_hears_at_once_who_answers_when_the_user_opens_another_topic(self):
        self.driving()
        topic = self.topics.active
        for opened, answers in ((self.home, (None, None)), (topic, ("my-bot", "program my-bot"))):
            with patch.object(self.server.presence_feed, "poke") as poke:
                control_panel._update(self.server, opened, {"expected_version": self.topics.get(opened)["revision"]}, True)
            now = snapshot(self.server)
            self.assertEqual((poke.called, now["pilot"], now["answering"], now["answering_id"]), (True, "my-bot", *answers))

    def test_a_name_settings_could_not_take_back_is_refused_and_every_other_one_may_ask(self):
        program = support.Program(self, self.server, KEY)
        for name in (".", "..", "demo..bot"):
            self.assertEqual(program.ask("hello", name=name)["error"]["message"], "invalid_payload", name)
        self.assertEqual(program.ask("pilot")["error"]["message"], "hello_first")
        program.ask("hello", name="external")
        program.send(99, "pilot")
        self.decide("deny")

    def test_a_request_that_fails_ends_neither_the_connection_nor_its_hold(self):
        program = self.program()
        program.ask("hold")
        self.assertEqual(program.ask("search_memory", q="茶", limit="²")["error"]["message"], "invalid_query")
        with patch.object(self.server.memory, "active", side_effect=sqlite3.OperationalError("disk I/O error")):
            self.assertEqual(program.ask("search_memory", q="茶")["error"]["message"], "internal_error")
        self.assertTrue(self.server.outside.held())

    def test_nothing_it_asks_counts_once_programs_are_shut_out(self):
        program = self.driving()
        pilot = self.server.boarded
        with patch.object(pilot.ws, "close"), patch.dict(plugins.resolved, external_access=False):  # its connection closes late
            self.server.shut_programs_out()
            self.assertEqual(pilot._hold({})[1], {"accepted": False, "reason": "hidden"})
            self.assertEqual(self.server.board(pilot), "hidden")
            program.tell("say", text="我还在。")
            support.until(self, lambda: pilot not in self.server.outside._sockets)
            program.gone()
        self.assertEqual((self.server.boarded, self.server.outside.held(), self.rows()), (None, False, []))

    def test_one_that_leaves_does_not_take_the_next_one_along(self):
        self.driving()
        first, second, alight, leaving = self.server.boarded, self.program("second"), self.server._alight, threading.Event()

        def slow():
            leaving.set()
            time.sleep(.5)  # long enough for the next one to come in, were it let in meanwhile
            alight()
        with patch.object(self.server, "_alight", slow):
            leaves = threading.Thread(target=self.server.outside.release, args=(first,))
            leaves.start()
            self.assertTrue(leaving.wait(5))
            second.send(99, "pilot")
            self.decide("allow")
            self.assertEqual(support.until(self, lambda: second.answers.get(99))["result"], {"accepted": True})
            leaves.join(5)
        self.assertEqual((self.server.boarded.name, self.topics.pilot_of(self.topics.active)), ("second", "second"))
        self.server.take_back()
        self.assertEqual(self.topics.active, self.home)

    def test_an_answer_ends_with_its_end(self):
        program = self.driving()
        with patch.object(self.server.boarded, "answer", lambda line: line.wait(5)):
            self.say("你好")
            turn = self.server._line.line_id
            self.assertEqual(program.ask("reply", turn=turn, delta="好。", done=True)["result"], {})
            self.assertEqual(program.ask("reply", turn=turn, delta="还有")["error"]["message"], "turn_over")
            self.server.cancel_turn("stop")

    def test_an_unread_line_of_its_own_goes_with_its_topic(self):
        self.server.gate.enabled = True
        program = self.driving()
        said = program.ask("say", text="羽管键琴到了。")["result"]["line_id"]
        support.until(self, lambda: self.rows() and not self.server._live_lines)
        self.assertEqual(self.topics.unread_owners([(said, "羽管键琴到了。")]), {(said, "羽管键琴到了。"): self.topics.active})

    def test_without_a_character_a_message_gets_its_usual_refusal(self):
        self.server.mouth, self.server.no_character, self.topics.character_id = None, True, None
        self.assertEqual(self.say("你好"), (409, {"error": "no_character"}))

    def test_the_screen_and_files_never_go_to_it(self):
        program = self.driving()
        for said in ({"look": True}, {"scope_id": "a"}, {"quote": {"text": "选中的字", "app": None}}, {"look_window": {"window_id": 1}}):
            with self.subTest(said):
                self.assertEqual(self.server.say(Message("看看", **said)), (409, {"error": "piloted"}))
        self.assertEqual([name for name, _ in program.told if name == "user.message"], [])

    def test_a_line_goes_only_to_the_one_the_user_saw_answering(self):
        program = self.driving()
        self.assertEqual(self.server.say(Message("记住 工资条", answering="")), (409, {"error": "piloted"}))
        self.assertEqual(self.server.say(Message("你好", answering="program another-bot")), (409, {"error": "cancelled"}))
        self.assertEqual([name for name, _ in program.told if name == "user.message"], [])
        self.assertEqual(self.server.say(Message("你好", answering="program my-bot"))[0], 202)
        self.server.cancel_turn("stop")
        self.topics.update(self.home, {"expected_version": self.topics.get(self.home)["revision"]}, activate=True)
        self.assertEqual(self.server.say(Message("你好", answering="program my-bot")), (409, {"error": "cancelled"}))
        self.assertEqual(self.server.say(Message("你好", answering=""))[0], 202)
        support.until(self, lambda: not self.server._live_lines)

    def test_a_touch_moves_her_and_only_tells_it(self):
        listener = support.Program(self, self.server, KEY)
        self.assertIn("user.tap", listener.ask("hello", name="listener")["result"]["pilot_events"])
        driver = self.driving()
        path, body = "/interaction/tap", {"character_id": self.server.character}
        self.assertEqual(self.request("POST", path, {"character_id": "birch"})[0], 409)
        self.assertEqual(self.request("POST", path, {**body, "region": "arm"}), (200, {"kind": None}))
        self.assertEqual(driver.heard("user.tap"), {"count": 1, "region": "arm"})
        self.assertEqual(self.request("POST", path, {**body, "count": 3})[0], 200)
        support.until(self, lambda: ("user.tap", {"count": 3, "region": None}) in driver.told)
        self.topics.update(self.home, {"expected_version": self.topics.get(self.home)["revision"]}, activate=True)
        self.assertEqual(self.request("POST", path, {**body, "region": "face"})[0], 200)
        self.assertEqual(self.request("POST", "/interaction/record", {"kind": "drag"})[0], 204)
        for program in (listener, driver):
            self.assertEqual(program.heard("touched"), {"kind": "drag"})
        taps = [params for name, params in driver.told if name == "user.tap"]
        self.assertEqual(taps, [{"count": 1, "region": "arm"}, {"count": 3, "region": None}])
        self.assertFalse(any(name == "user.tap" for name, _ in listener.told))
        self.assertFalse(self.server._live_lines)
        self.assertEqual(self.rows(), [])


if __name__ == "__main__":
    unittest.main()
