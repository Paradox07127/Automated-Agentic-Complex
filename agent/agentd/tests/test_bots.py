"""The user's own bots drive her: a framework that speaks OneBot v11, and an agent behind an OpenAI-compatible address."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

from websockets.sync.server import serve

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Message  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import ModelError  # noqa: E402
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
        self.events, self.answers, self.headers, self.ws = [], {}, None, None
        self.server = serve(self._run, "127.0.0.1", 0, process_request=self._check)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        test.addCleanup(self.server.shutdown)
        self.url = f"ws://127.0.0.1:{self.server.socket.getsockname()[1]}/onebot/v11/ws"

    def _check(self, ws, request):
        if request.headers.get("Authorization") != "Bearer secret":
            return ws.respond(403, "no")

    def _run(self, ws):
        self.headers, self.ws = ws.request.headers, ws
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
        self.drive(self.bot)
        self.framework.message(self, "[emotion:happy]该喝水了。")
        support.until(self, lambda: self.tts.bodies)
        support.until(self, lambda: not self.server._live_lines)
        self.requested()
        self.assertEqual(self.spoken(), "该喝水了。")
        self.assertEqual(self.rows(), [("pilot", "", "该喝水了。", "completed")])
        self.assertEqual(self.server.history.exchanges(self.server.character, 5), [])
        self.assertNotIn("喝水", str(self.server.memory.db.execute("SELECT * FROM proactive_log").fetchall()))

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
        self.hangs = False
        threading.Thread(target=self.serve_forever, daemon=True).start()
        test.addCleanup(self.server_close)
        test.addCleanup(self.shutdown)
        self.url = f"http://127.0.0.1:{self.server_port}/v1"


class Chat(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        ok = self.headers.get("Authorization") == "Bearer secret"
        self.send_response(200 if ok else 401)
        self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": "my-agent"}]}).encode())

    def do_POST(self):
        server = self.server
        server.asked.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(server.status)
        self.end_headers()
        for piece in server.pieces:
            self.wfile.write(f"data: {json.dumps({'choices': [{'delta': {'content': piece}}]})}\n\n".encode())
        if server.hangs:
            self.rfile.read(1)  # returns once the other side closes
            server.closed.set()
        self.wfile.write(b"data: [DONE]\n\n")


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

    def test_a_stop_closes_the_request(self):
        self.chat.hangs = True
        self.drive(self.bot)
        self.say("讲个长故事")
        support.until(self, lambda: self.tts.bodies)
        self.server.cancel_turn("stop")
        self.assertTrue(self.chat.closed.wait(5))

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


if __name__ == "__main__":
    unittest.main()
