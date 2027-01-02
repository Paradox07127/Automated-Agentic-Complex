"""The user's own bots drive her: a framework that speaks OneBot v11, and an agent behind an OpenAI-compatible address."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from websockets.sync.server import serve

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Message  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import ModelError  # noqa: E402
from observation.desktop_presence import snapshot  # noqa: E402
from piloting import onebot  # noqa: E402
from piloting.bots import Bots  # noqa: E402
from piloting.pilot import AllowedPilots  # noqa: E402
import support  # noqa: E402
from test_pilot import PilotCase  # noqa: E402
from test_playback_server import HALF  # noqa: E402


class BotCase(PilotCase):
    def add(self, **bot):
        status, state = self.request("POST", "/pilots/bots", {"name": "小助手", "key": "secret", **bot})
        self.assertEqual(status, 200, state)
        return state["bots"][-1]["id"]

    def drive(self, ident):
        return self.request("POST", f"/pilots/bots/{ident}/drive", {})[1]


class Framework:
    """The side a bot framework has: a reverse WebSocket that takes events and sends actions."""

    def __init__(self, test):
        self.events, self.answers, self.headers, self.ws, self.moved = [], {}, None, None, None
        self.server = serve(self._run, "127.0.0.1", 0, process_request=self._check)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        test.addCleanup(self.server.shutdown)
        self.url = f"ws://127.0.0.1:{self.server.socket.getsockname()[1]}/onebot/v11/ws"

    def _check(self, ws, request):
        if self.moved:
            answer = ws.respond(302, "")
            answer.headers["Location"] = self.moved
            return answer
        if request.headers.get("Authorization") != "Bearer secret":
            return ws.respond(403, "no")
        self.headers, self.ws = request.headers, ws  # before the other side knows that it is connected

    def _run(self, ws):
        for frame in ws:
            message = json.loads(frame)
            if "echo" in message:
                self.answers[json.dumps(message["echo"])] = message
            else:
                self.events.append(message)

    def do(self, test, action, echo, **params):
        self.ws.send(json.dumps({"action": action, "params": params, "echo": echo}))
        return support.until(test, lambda: self.answers.get(json.dumps(echo)))

    def message(self, test, text, echo="1"):
        return self.do(test, "send_private_msg", echo, user_id=1002, message=[{"type": "text", "data": {"text": text}}])

    def heard(self, test, count=1):
        return support.until(test, lambda: (found := [e for e in self.events if e["post_type"] == "message"])[count - 1:] and found)


class OneBotMessagesTest(unittest.TestCase):
    def test_who_it_asks_about_is_who_it_is_told_about(self):
        pilot = onebot.OneBot({"id": "b", "name": "b", "url": "ws://localhost", "user_id": 1002}, "", say=None, busy=None, gone=None)
        for user in (1001, 1002, 77):
            self.assertEqual(pilot._do("get_stranger_info", {"user_id": user})["user_id"], user)

    def test_a_new_message_cannot_use_the_free_moment_of_one_that_was_cut(self):
        said = []

        def busy():
            pilot.cut("first", "")
            pilot._said("该喝水了。")
            pilot._ws.close_code = 1000
            return False
        pilot = onebot.OneBot({"id": "b", "name": "b", "url": "ws://localhost", "user_id": 1002}, "", say=said.append, busy=busy, gone=None)
        pilot._ws = SimpleNamespace(close_code=None, send=lambda frame: None)
        pilot._sent = "first"
        pilot._said("故事的结尾。")
        pilot._sent = "second"
        pilot._write()
        self.assertEqual(said, [])


@patch.object(onebot, "QUIET", .4)
class OneBotTest(BotCase):
    def setUp(self):
        super().setUp()
        self.framework = Framework(self)
        self.bot = self.add(kind="onebot", url=self.framework.url)

    def test_the_users_words_reach_the_framework_and_all_parts_of_its_answer_are_one_answer(self):
        self.assertEqual(self.drive(self.bot), {"accepted": True})
        self.assertEqual((self.framework.headers["X-Self-ID"], self.framework.headers["X-Client-Role"]), ("1001", "Universal"))
        self.say("你好")
        event = self.framework.heard(self)[0]
        self.assertEqual((event["message_type"], event["user_id"], event["message"]), ("private", 1002, [{"type": "text", "data": {"text": "你好"}}]))
        # aiocqhttp's echo is an object, Koishi's a number
        self.assertEqual(self.framework.message(self, "[emotion:happy]你好呀", {"seq": 1})["status"], "ok")
        self.framework.do(self, "send_msg", 2, message_type="private", user_id=1002, message="第二句[CQ:face,id=1]&#91;完&#93;")
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        self.assertEqual(self.rows(), [("pilot", "你好", "你好呀\n第二句[完]", "completed")])

    def test_a_short_message_is_said_before_the_next_can_come(self):
        self.drive(self.bot)
        with patch.object(onebot, "QUIET", 30):
            self.say("在吗")
            self.framework.heard(self)
            self.framework.message(self, "在")
            support.until(self, lambda: self.tts.bodies)
            self.server.cancel_turn("stop")

    def test_what_it_cannot_do_is_answered_and_a_message_to_somebody_else_is_not_said(self):
        self.drive(self.bot)
        self.assertEqual(self.framework.do(self, "set_group_ban", "a")["retcode"], 1404)
        self.assertEqual(self.framework.do(self, "send_group_msg", "b", group_id=5, message="群里的话")["status"], "failed")
        self.assertEqual(self.framework.do(self, "send_msg", "c", user_id=77, message="给别人的话")["status"], "failed")
        self.assertEqual(self.framework.do(self, "get_login_info", "d")["data"]["user_id"], 1001)
        self.assertEqual(self.rows(), [])

    def test_what_it_says_of_its_own_accord_is_said_with_its_markers_read(self):
        self.server.mouth, self.server.gate.enabled = None, True
        self.server.motion = motion = MagicMock()
        motion.settings.backend = "game"
        self.drive(self.bot)
        self.framework.message(self, "[emotion:happy]该喝水了。[motion:jumps for the harpsichord|2]")
        support.until(self, lambda: self.tts.bodies)
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        self.assertEqual(self.spoken(), "该喝水了。")
        self.assertEqual(self.rows(), [("pilot", "", "该喝水了。", "completed")])
        self.assertEqual(self.server.history.exchanges(self.server.character, 5), [])
        self.assertNotIn("喝水", str(self.server.memory.db.execute("SELECT * FROM proactive_log").fetchall()))
        [call] = motion.gesture.mock_calls
        self.assertEqual((call.args[0], call.args[3]), ([("jumps for the harpsichord", 2.0)], False), "done, and not remembered")

    def test_it_does_not_say_its_own_words_over_a_line_that_began_while_it_waited(self):
        """Her line and the words come at the same time: between the look at her and the wait's end."""
        began = threading.Event()
        pilot = onebot.OneBot({"id": "b", "name": "b", "url": self.framework.url, "user_id": "", "key_ref": "k"}, "secret", say=(said := []).append,
                              busy=began.is_set, gone=lambda pilot: None)
        wait_for = pilot._cv.wait_for

        def both(*args):
            if not began.is_set():
                pilot._own.append(("该喝水了。", time.monotonic(), None))
                began.set()
            return wait_for(*args)
        self.assertIsNone(pilot.connect())
        self.addCleanup(pilot.left)
        with patch.object(pilot._cv, "wait_for", both):
            pilot.begin()
            support.until(self, began.is_set)
            time.sleep(3 * onebot.TICK)
            self.assertEqual(said, [])
            pilot._busy = lambda: False
            support.until(self, lambda: said)

    def test_the_text_it_marks_as_plain_is_said_as_it_is(self):
        self.drive(self.bot)
        self.say("代码怎么写")
        self.framework.heard(self)
        self.framework.do(self, "send_msg", "p", user_id=1002, message="写成&#91;CQ:at&#93;或[CQ:face,id=1]", auto_escape=True)
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows()[-1][2], "写成&#91;CQ:at&#93;或[CQ:face,id=1]")

    def test_after_a_stop_the_rest_of_the_answer_is_not_said(self):
        self.drive(self.bot)
        self.say("讲个故事")
        self.framework.heard(self)
        self.server.cancel_turn("stop")
        self.framework.message(self, "从前有座山。")
        self.say("算了")
        self.framework.heard(self, 2)
        self.framework.message(self, "好的。", "2")
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows()[-1][:3], ("pilot", "算了", "好的。"))
        self.assertNotIn("从前", self.spoken())

    def test_an_answer_that_comes_after_the_stop_is_not_the_answer_to_the_next_question(self):
        self.drive(self.bot)
        self.say("讲个故事")
        self.framework.heard(self)
        self.server.cancel_turn("stop")
        self.say("几点了")
        self.framework.message(self, "从前有座山。")
        self.framework.message(self, "山里有座庙。", "2")
        self.framework.heard(self, 2)
        self.framework.message(self, "三点。", "3")
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows()[-1][:3], ("pilot", "几点了", "三点。"))
        self.assertNotIn("山", self.spoken())

    def test_an_answer_that_never_ends_after_a_stop_holds_the_next_question_three_minutes(self):
        self.server.mouth, self.server.gate.enabled = None, True
        now = [1000.0]
        with patch.object(onebot, "time", SimpleNamespace(monotonic=lambda: now[0], time=time.time)), patch.object(onebot, "QUIET", 5):
            self.drive(self.bot)
            self.say("今天有什么新闻")
            self.framework.heard(self)
            self.framework.message(self, "正在查。")
            self.server.cancel_turn("stop")
            support.until(self, lambda: self.server.boarded._turn is None)
            for n in range(44):
                now[0] += 4
                self.framework.message(self, "还在查。", f"a{n}")
            self.say("几点了")
            time.sleep(.6)  # a round of the writer
            self.assertEqual(len([e for e in self.framework.events if e["post_type"] == "message"]), 1)
            now[0] += 4
            self.framework.message(self, "还在查。", "b")
            self.framework.heard(self, 2)
            self.framework.message(self, "三点。", "c")
            now[0] += 6
            support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows()[-1][:3], ("pilot", "几点了", "三点。"))
        self.assertNotIn("还在查", self.spoken())

    def test_what_comes_soon_after_a_stop_is_not_said_however_long_ago_its_last_message_was(self):
        self.server.mouth, self.server.gate.enabled = None, True
        self.drive(self.bot)
        with patch.object(onebot, "QUIET", 30):
            self.say("今天有什么新闻")
            self.framework.heard(self)
            self.framework.message(self, "正在查。")
            self.server.boarded._last -= 29
            self.server.cancel_turn("stop")
            time.sleep(1.2)
            self.framework.message(self, "头条是下雨。", "2")
            time.sleep(.6)  # a round of the writer
        self.assertNotIn("下雨", self.spoken())
        self.assertNotIn("下雨", str(self.rows()))

    def test_what_it_says_long_after_a_stop_is_said(self):
        self.server.mouth, self.server.gate.enabled = None, True
        self.drive(self.bot)
        with patch.object(onebot, "SILENT", .3):
            self.say("讲个故事")
            self.framework.heard(self)
            self.server.cancel_turn("stop")
            support.until(self, lambda: not self.server._live_lines)
        time.sleep(.4)
        self.framework.message(self, "该喝水了。")
        support.until(self, lambda: self.tts.bodies)

    def test_the_parts_she_has_not_said_yet_go_with_the_answer_the_user_stops_or_talks_over(self):
        onebot.QUIET = 1.5  # a busy machine may need more than the .4 s of the class, which puts the real value back
        self.server.mouth, self.server.gate.enabled = None, True
        for how, end in (("stopped", lambda: self.server.stop_turn("stop")), ("talked over", lambda: self.say("几点了"))):
            with self.subTest(how):
                self.framework.events.clear()
                self.framework.answers.clear()
                self.tts.bodies.clear()
                self.drive(self.bot)
                self.say("讲个故事")
                self.framework.heard(self)
                self.framework.message(self, "从前有座山。")
                support.until(self, lambda: not self.server._live_lines)
                self.requested()
                self.receipt(self.tts.bodies[0][1]["speech_id"], "started")
                self.framework.message(self, "山里有座庙。", "2")
                end()
                self.framework.message(self, "庙里有个和尚。", "3")
                if how == "talked over":
                    self.framework.heard(self, 2)
                    self.framework.message(self, "三点。", "4")
                    support.until(self, lambda: not self.server._live_lines)
                    self.assertEqual(self.rows()[-1][:3], ("pilot", "几点了", "三点。"))
                    self.requested()
                    self.receipt(self.tts.bodies[-1][1]["speech_id"], "ended", 2 * HALF)
                time.sleep(1.8)  # longer than QUIET and a round of the writer
                self.assertNotRegex(self.spoken(), "庙")
                self.framework.message(self, "该喝水了。", "5")
                support.until(self, lambda: "喝水" in self.spoken())
                self.request("POST", "/pilots/take-back")

    def test_a_part_that_arrives_after_stopping_a_finished_turn_is_not_said(self):
        self.server.mouth, self.server.gate.enabled = None, True
        self.drive(self.bot)
        self.say("讲个故事")
        self.framework.heard(self)
        self.framework.message(self, "从前有座山。")
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        self.receipt(self.tts.bodies[0][1]["speech_id"], "started")
        with patch.object(onebot, "QUIET", 1.5):
            self.server.stop_turn("stop")
            self.framework.message(self, "山里有座庙。", "2")
            time.sleep(.6)
        self.assertNotIn("庙", self.spoken())

    def test_stopping_a_later_part_drops_the_parts_waiting_behind_it(self):
        self.server.mouth, self.server.gate.enabled = None, True
        self.drive(self.bot)
        self.say("讲个故事")
        self.framework.heard(self)
        self.framework.message(self, "从前有座山。")
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        self.receipt(self.tts.bodies[0][1]["speech_id"], "ended", 2 * HALF)
        self.framework.message(self, "山里有座庙。", "2")
        support.until(self, lambda: len(self.tts.bodies) >= 2 and not self.server._live_lines)
        self.requested()
        self.receipt(self.tts.bodies[1][1]["speech_id"], "started")
        self.framework.message(self, "庙里有个和尚。", "3")
        with patch.object(onebot, "QUIET", 1.5):
            self.server.stop_turn("stop")
            self.framework.message(self, "老和尚在讲故事。", "4")
            time.sleep(.6)
        self.assertNotIn("和尚", self.spoken())

    def test_an_old_answer_does_not_attach_to_a_new_question_after_reconnecting(self):
        self.server.mouth, self.server.gate.enabled = None, True
        self.drive(self.bot)
        self.say("讲个故事")
        self.framework.heard(self)
        self.request("POST", "/pilots/take-back")
        self.assertEqual(self.drive(self.bot), {"accepted": True})
        self.say("几点了")
        support.until(self, lambda: self.server.boarded._turn is not None)
        time.sleep(.2)
        self.framework.message(self, "从前有座山。")
        self.framework.heard(self, 2)
        self.framework.message(self, "三点。", "2")
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows()[-1][:3], ("pilot", "几点了", "三点。"))
        self.assertNotIn("从前", self.spoken())

    def test_words_that_were_not_sent_yet_stay_here_after_a_stop_and_after_it_is_let_go(self):
        def stop():
            self.server.cancel_turn("stop")
        # The pilot hears of a stop only when its line has ended, which waits for what she still says: here it never does.
        for how, end, told in (("stopped", stop, True), ("stopped and not told yet", stop, False),
                               ("taken back", lambda: self.request("POST", "/pilots/take-back"), True)):
            with self.subTest(how):
                self.framework.events.clear()
                self.drive(self.bot)
                pilot, held, go = self.server.boarded, threading.Event(), threading.Event()

                def busy():
                    held.set()
                    go.wait(5)
                    return False
                with patch.object(pilot, "_busy", busy):
                    self.assertTrue(held.wait(5))
                    asked, ask = threading.Event(), pilot.ask
                    with patch.object(pilot, "ask", lambda *args: (ask(*args), asked.set())), patch.object(pilot._ws, "close"), \
                            patch.object(pilot, "cut", pilot.cut if told else lambda *_: None):
                        self.say("秘密")
                        self.assertTrue(asked.wait(5))
                        end()
                        support.until(self, lambda: not self.server._live_lines)
                        go.set()
                        time.sleep(.3)
                self.assertEqual([e for e in self.framework.events if e["post_type"] == "message"], [])
                pilot._ws.close()
                support.until(self, lambda: self.server.boarded is None)

    def test_a_malformed_message_fails_alone(self):
        self.drive(self.bot)
        self.assertEqual(self.framework.do(self, "send_private_msg", "a", user_id=1002, message=[{"type": "text", "data": "x"}])["status"], "failed")
        self.assertEqual(self.framework.do(self, "get_status", "b")["status"], "ok")

    def test_it_is_let_go_when_its_messages_can_no_longer_be_read(self):
        self.drive(self.bot)
        with patch.object(self.server.boarded, "_do", side_effect=RuntimeError("bug")), patch("threading.excepthook"):
            self.framework.ws.send(json.dumps({"action": "get_status"}))
            support.until(self, lambda: self.server.boarded is None)

    def test_an_address_that_sends_it_elsewhere_is_refused(self):
        other = Framework(self)
        self.framework.moved = other.url
        self.assertEqual(self.drive(self.bot), {"accepted": False, "reason": "wrong_address"})
        self.assertIsNone(other.ws)

    def test_a_saved_key_that_is_gone_is_said_and_it_is_not_asked_without_one(self):
        self.secrets._values.clear()
        with patch("websockets.sync.client.reconnect.connect") as connect:
            self.assertEqual(self.drive(self.bot), {"accepted": False, "reason": "refused"})
        connect.assert_not_called()

    def test_what_the_user_quotes_goes_with_their_words(self):
        self.drive(self.bot)
        self.server.say(Message("为什么？", reply_to={"kind": "turn", "id": "t", "text": "今天别出门。\n会下雨。"}))
        self.assertEqual(self.framework.heard(self)[0]["raw_message"], "> 今天别出门。\n> 会下雨。\n\n为什么？")

    def test_taken_back_or_removed_while_it_still_connects_it_does_not_drive(self):
        def hidden_and_shown():
            self.server.set_avatar(False, "user")
            self.server.set_avatar(True, None)

        def switched():
            self.server.set_character(next(ident for ident in self.server.characters.ids() if ident != self.server.character))

        def turned_off():
            with patch.dict(plugins.resolved, external_access=False):
                self.server.shut_programs_out()
        edited = {"id": self.bot, "name": "别的名字", "kind": "onebot", "url": self.framework.url}
        for how, meanwhile in (("taken back", lambda: self.request("POST", "/pilots/take-back")), ("hidden", hidden_and_shown),
                               ("another character", switched), ("turned off", turned_off),
                               ("edited", lambda: self.request("POST", "/pilots/bots", edited)),
                               ("removed", lambda: self.request("DELETE", f"/pilots/bots/{self.bot}"))):
            with self.subTest(how):
                connect = onebot.OneBot.connect

                def slow(pilot):
                    refused = connect(pilot)
                    meanwhile()
                    return refused
                with patch.object(onebot.OneBot, "connect", slow):
                    self.assertEqual(self.drive(self.bot), {"accepted": False})
                self.assertEqual((self.server.boarded, self.server.boarding, self.server.outside.held()), (None, None, False))
                support.until(self, lambda: self.framework.ws.close_code is not None)

    def test_called_off_while_its_key_is_read_it_is_not_asked(self):
        def turned_off():
            self.enterContext(patch.dict(plugins.resolved, external_access=False))
            self.server.shut_programs_out()
        get = self.server.bots.get
        for how, meanwhile in (("taken back", self.server.take_back), ("hidden", lambda: self.server.set_avatar(False, "user")),
                               ("turned off", turned_off)):
            with self.subTest(how), patch.object(self.server.bots, "get", lambda ident: (get(ident), meanwhile())[0]):
                self.server.set_avatar(True, None)
                self.assertEqual(self.drive(self.bot), {"accepted": False})
                self.assertIsNone(self.framework.ws)

    def test_a_bot_that_says_nothing_ends_the_turn_with_that_reason(self):
        self.drive(self.bot)
        with patch.object(onebot, "SILENT", .2):
            self.say("你好")
            line = self.server._line
            support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(line.error, "pilot_silent")

    def test_she_is_herself_again_once_the_framework_is_gone_and_leaves_it_when_taken_back(self):
        self.drive(self.bot)
        self.framework.ws.close()
        support.until(self, lambda: self.server.boarded is None and self.topics.active == self.home)
        self.drive(self.bot)
        self.request("DELETE", f"/pilots/bots/{self.bot}")
        support.until(self, lambda: self.framework.ws.close_code is not None)
        self.assertEqual((self.server.boarded, self.server.bots.shown(), self.secrets._values), (None, [], {}))

    def test_an_edit_disconnects_it_and_removing_another_bot_does_not(self):
        other = self.add(name="连不上", kind="onebot", url=self.framework.url, key="wrong")
        self.drive(self.bot)
        self.assertEqual(self.drive(other)["reason"], "refused")
        self.request("DELETE", f"/pilots/bots/{other}")
        self.assertEqual(self.server.boarded.bot["id"], self.bot)
        self.request("POST", "/pilots/bots", {"id": self.bot, "name": "小助手", "kind": "onebot", "url": self.framework.url})  # saved as it was
        self.assertIsNotNone(self.server.boarded)
        self.request("POST", "/pilots/bots", {"id": self.bot, "name": "别的名字", "kind": "onebot", "url": self.framework.url})
        self.assertIsNone(self.server.boarded)
        support.until(self, lambda: self.framework.ws.close_code is not None)

    def test_why_it_cannot_be_reached_is_said(self):
        self.request("POST", "/pilots/bots", {"id": self.bot, "name": "小助手", "kind": "onebot", "url": self.framework.url, "key": "wrong"})
        self.assertEqual(self.drive(self.bot), {"accepted": False, "reason": "refused"})
        self.framework.server.shutdown()
        self.assertEqual(self.drive(self.bot), {"accepted": False, "reason": "unreachable"})
        self.assertFalse(self.server.outside.held())


class ChatServer(ThreadingHTTPServer):
    def __init__(self, test):
        super().__init__(("127.0.0.1", 0), Chat)
        self.asked, self.pieces, self.closed, self.status = [], ["[emotion:happy]你好呀。", "第二句。"], threading.Event(), 200
        self.lingers = False  # the connection stays open after the end of the answer
        self.hangs, self.marks = False, [b"data: [DONE]\n\n"]  # what the stream ends with
        self.listing = 200, {"data": [{"id": "my-agent"}]}
        threading.Thread(target=self.serve_forever, daemon=True).start()
        test.addCleanup(self.server_close)
        test.addCleanup(self.shutdown)
        self.url = f"http://127.0.0.1:{self.server_port}/v1"


class Chat(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        ok = self.headers.get("Authorization") == "Bearer secret"
        status, body = self.server.listing if ok else (401, {})
        self.send_response(status)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_POST(self):
        server = self.server
        server.asked.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(server.status)
        self.end_headers()
        for piece in server.pieces:
            self.wfile.write(f"data: {json.dumps({'choices': [{'delta': {'content': piece}}]})}\n\n".encode())
        for mark in [] if server.hangs else server.marks:
            self.wfile.write(mark)
        if server.hangs or server.lingers:
            self.rfile.read(1)  # returns once the other side closes
            server.closed.set()


class ChatApiTest(BotCase):
    def setUp(self):
        super().setUp()
        self.chat = ChatServer(self)
        self.bot = self.add(kind="chat", url=self.chat.url)

    def test_its_answer_streams_and_each_question_carries_the_talk_so_far(self):
        self.assertEqual(self.drive(self.bot), {"accepted": True})
        self.say("你好")
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows(), [("pilot", "你好", "你好呀。第二句。", "completed")])
        self.say("再说一次")
        support.until(self, lambda: not self.server._live_lines)
        first, second = self.chat.asked
        self.assertEqual((first["model"], first["stream"], first["messages"]), ("my-agent", True, [{"role": "user", "content": "你好"}]))
        self.assertEqual([(m["role"], m["content"].replace("[emotion:happy]", "")) for m in second["messages"]],
                         [("user", "你好"), ("assistant", "你好呀。第二句。"), ("user", "再说一次")])

    def test_another_service_hears_nothing_of_the_talk_with_the_one_before(self):
        bot = {"name": "小助手", "kind": "chat", "url": self.chat.url}

        def asked(chat, ident):
            self.assertEqual(self.drive(ident), {"accepted": True})
            self.say("说吧")
            support.until(self, lambda: not self.server._live_lines)
            return len(chat.asked[-1]["messages"])
        self.assertEqual(asked(self.chat, self.bot), 1)
        self.assertEqual(asked(self.chat, self.bot), 3)
        moved = ChatServer(self)
        self.request("POST", "/pilots/bots", {**bot, "id": self.bot, "url": moved.url, "key": "secret"})
        self.assertEqual(asked(moved, self.bot), 1)
        self.request("POST", "/pilots/bots", {**bot, "id": self.bot, "key": "secret"})
        self.assertEqual(asked(self.chat, self.bot), 5)
        self.request("DELETE", f"/pilots/bots/{self.bot}")
        self.assertEqual(asked(self.chat, self.add(**bot)), 1)

    def test_a_line_for_one_service_goes_to_no_other_of_the_same_name(self):
        self.drive(self.bot)
        before = snapshot(self.server)
        moved = ChatServer(self)
        self.request("POST", "/pilots/bots", {"name": "小助手", "kind": "chat", "url": moved.url, "id": self.bot, "key": "secret"})
        self.drive(self.bot)
        now = snapshot(self.server)
        self.assertEqual((before["answering"], now["answering"]), ("小助手", "小助手"))
        self.assertEqual(self.server.say(Message("工资多少", answering=before["answering_id"])), (409, {"error": "cancelled"}))
        self.assertEqual(moved.asked, [])
        self.assertEqual(self.server.say(Message("你好", answering=now["answering_id"]))[0], 202)
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual([m["content"] for m in moved.asked[-1]["messages"]], ["你好"])

    def test_an_answer_that_was_cut_goes_back_as_far_as_it_was_heard(self):
        self.drive(self.bot)
        self.say("你好")
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        speech = self.tts.bodies[0][1]["speech_id"]
        self.receipt(speech, "started")
        self.server.cancel_turn("client_cancel")
        self.receipt(speech, "interrupted", HALF, reason="client_cancel")
        self.say("再说一次")
        support.until(self, lambda: len(self.chat.asked) == 2)
        _, heard, _ = [m["content"] for m in self.chat.asked[1]["messages"]]
        self.assertTrue(heard and "你好呀。第二句。".startswith(heard) and "第二句" not in heard, heard)

    def test_a_talk_that_cannot_be_read_ends_the_turn(self):
        self.drive(self.bot)
        with patch.object(self.server.boarded, "_past", side_effect=ValueError("unknown_conversation")):
            self.say("你好")
            line = self.server._line
            support.until(self, lambda: not self.server._live_lines)
        self.assertIsNotNone(line.error)

    def test_what_the_user_quotes_goes_with_their_words(self):
        self.drive(self.bot)
        self.server.say(Message("为什么？", reply_to={"kind": "turn", "id": "t", "text": "今天别出门。"}))
        support.until(self, lambda: self.chat.asked)
        self.assertEqual(self.chat.asked[0]["messages"], [{"role": "user", "content": "> 今天别出门。\n\n为什么？"}])

    def test_a_question_stopped_before_it_is_sent_stays_here_though_its_line_has_not_ended(self):
        self.drive(self.bot)
        pilot, tried = self.server.boarded, threading.Event()
        fetch, connect, sockets = pilot._fetch, socket.create_connection, []

        def track(*args, **kwargs):
            sock = connect(*args, **kwargs)
            if sock.getpeername()[1] == self.chat.server_port:
                sockets.append(sock)  # keep it alive so garbage collection cannot close it for the client
            return sock

        with patch.object(socket, "create_connection", track), \
                patch.object(pilot, "_past", lambda topic: self.server.cancel_turn("stop") and []), patch.object(pilot, "cut"), \
                patch.object(pilot, "_fetch", lambda *args: (fetch(*args), tried.set())):
            self.say("秘密")
            self.assertTrue(tried.wait(5))
        self.assertEqual(self.chat.asked, [])
        self.assertTrue(all(sock.fileno() == -1 for sock in sockets))

    def test_a_stop_closes_the_request(self):
        self.chat.hangs = True
        self.drive(self.bot)
        self.say("讲个长故事")
        support.until(self, lambda: self.tts.bodies)
        self.server.cancel_turn("stop")
        self.assertTrue(self.chat.closed.wait(5))

    def test_a_new_question_closes_the_request_before_it(self):
        self.chat.hangs = True
        self.drive(self.bot)
        with patch.object(self.server.boarded, "cut"):  # it comes after the next question
            self.say("讲个长故事")
            support.until(self, lambda: self.tts.bodies)
            self.chat.hangs = False
            self.say("几点了")
            self.assertTrue(self.chat.closed.wait(5))

    def test_an_answer_ends_with_its_mark_though_the_connection_stays_open(self):
        self.chat.lingers = True
        self.drive(self.bot)
        self.say("你好")
        support.until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.rows(), [("pilot", "你好", "你好呀。第二句。", "completed")])
        self.assertTrue(self.chat.closed.wait(5))

    def test_an_answer_that_breaks_off_ends_with_an_error(self):
        finish = b'data: {"choices": [{"delta": {}, "finish_reason": "stop"}]}\n\n'
        self.drive(self.bot)
        for marks, error in (([], "pilot_failed"), ([finish], None)):
            with self.subTest(error):
                self.chat.marks = marks
                self.say("你好")
                line = self.server._line
                support.until(self, lambda: not self.server._live_lines)
                self.assertEqual(line.error, error)

    def test_an_address_that_cannot_answer_is_not_taken(self):
        for (status, body), model, reason in (((500, {}), "m", "unreachable"), ((302, {}), "m", "wrong_address"), ((404, {}), "m", None),
                                              ((501, {}), "m", None), ((200, {"data": [{"id": 5}]}), "", "model_needed"),
                                              ((200, {"data": [{"id": ""}]}), "", "model_needed")):
            with self.subTest(status=status, body=body):
                self.chat.listing = status, body
                self.request("POST", "/pilots/bots", {"id": self.bot, "name": "小助手", "kind": "chat", "url": self.chat.url, "model": model})
                self.assertEqual(self.drive(self.bot), {"accepted": True} if reason is None else {"accepted": False, "reason": reason})
                self.request("POST", "/pilots/take-back")

    def test_a_saved_key_that_is_gone_is_said_and_it_is_not_asked_without_one(self):
        self.secrets._values.clear()
        with patch("piloting.chat_api.httpx.get") as get:
            self.assertEqual(self.drive(self.bot), {"accepted": False, "reason": "refused"})
        get.assert_not_called()

    def test_a_refusal_and_an_empty_answer_end_the_turn_with_their_reason(self):
        self.drive(self.bot)
        for status, pieces, error in ((500, [], "pilot_failed"), (401, [], "pilot_refused"), (200, [], "pilot_silent")):
            with self.subTest(error):
                self.chat.status, self.chat.pieces = status, pieces
                self.say("你好")
                line = self.server._line
                support.until(self, lambda: not self.server._live_lines)
                self.assertEqual(line.error, error)


class BotsTest(BotCase):
    def test_a_key_is_kept_out_of_the_file_and_goes_to_no_open_address(self):
        bot = {"name": "a", "kind": "chat", "url": "https://bot.example.com/v1", "key": "secret"}
        self.add(**bot)
        self.assertNotIn("secret", (self.folder / "bots.json").read_text(encoding="utf-8"))
        for change, error in (({"url": "http://bot.example.com/v1"}, "insecure"), ({"url": "ws://127.0.0.1:1"}, "malformed"), ({}, "name_taken"),
                              ({"kind": "onebot", "name": "b", "url": "ws://bot.example.com/ws"}, "insecure")):
            with self.subTest(error):
                self.assertEqual(self.request("POST", "/pilots/bots", {**bot, **change}), (400, {"error": error}))

    def test_a_key_goes_only_to_the_service_it_was_given_for(self):
        bot = {"name": "a", "kind": "chat", "url": "https://bot.example.com/v1", "key": "secret"}
        for kept, change in ((True, {"url": "https://bot.example.com:443/v2", "name": "b"}), (False, {"url": "https://other.example.com/v1"}),
                             (False, {"url": "https://bot.example.com:444/v1"}), (False, {"kind": "onebot", "url": "wss://bot.example.com/v1"})):
            with self.subTest(change):
                ident = self.add(**bot)
                [saved] = self.request("POST", "/pilots/bots", {"id": ident, **{key: bot[key] for key in ("name", "kind", "url")}, **change})[1]["bots"]
                self.assertEqual((saved["has_key"], len(self.secrets._values)), (kept, int(kept)))
                self.request("DELETE", f"/pilots/bots/{ident}")

    def test_a_bot_whose_key_cannot_be_read_can_be_removed(self):
        ident = self.add(name="a", kind="chat", url="https://bot.example.com/v1")
        with patch.object(self.secrets, "get", side_effect=ModelError("secret_store_failed")):
            self.assertEqual(self.request("DELETE", f"/pilots/bots/{ident}")[1]["bots"], [])

    def test_a_file_that_cannot_be_read_now_is_not_written_over(self):
        self.add(name="a", kind="chat", url="https://bot.example.com/v1")
        key = self.server.allowed_pilots.allow("my-bot")
        bots, allowed = Bots(self.folder / "bots.json", self.secrets), AllowedPilots(self.folder / "pilots.json")
        body = {"name": "b", "kind": "chat", "url": "https://bot.example.com/v1"}
        with patch("infra.set_aside.read_json", side_effect=PermissionError("locked")):
            for does in (bots.shown, lambda: bots.save(body), allowed.names, lambda: allowed.allow("other")):
                self.assertRaises(OSError, does)
        self.assertIsNone(bots.save(body))
        allowed.allow("other")
        self.assertEqual(([bot["name"] for bot in bots.shown()], allowed.names(), allowed.fits("my-bot", key)), (["a", "b"], ["my-bot", "other"], True))

    def test_pasted_url_model_and_key_are_cleaned_and_invalid_key_refused(self):
        ident = self.add(name="cleaned", kind="chat", url="127.0.0.1:8080/v1/chat/completions/",
                         model='"gpt-5",', key='Authorization: Bearer "bot-secret"')
        bot, key = self.server.bots.get(ident)
        self.assertEqual((bot["url"], bot["model"], key), ("http://127.0.0.1:8080/v1", "gpt-5", "bot-secret"))
        self.assertEqual(self.request("POST", "/pilots/bots",
                                      {"name": "bad", "kind": "chat", "url": "https://bot.example.com/v1", "key": "密钥"}),
                         (400, {"error": "invalid_api_key"}))


if __name__ == "__main__":
    unittest.main()
