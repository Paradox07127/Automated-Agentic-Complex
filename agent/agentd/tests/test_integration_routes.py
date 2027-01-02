from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
import unittest.mock
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.integration import KIND, SESSION, _speakable  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.outside import Outside  # noqa: E402
from character.proactive_log import ProactiveLog  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.line import Part  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from infra.store import open_store  # noqa: E402
from infra.websocket import accept  # noqa: E402
from motion.performer import Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from personal.history import History  # noqa: E402
from personal.timed import Timed  # noqa: E402
from personal.memory import Memory  # noqa: E402
from tools import agentic_complex  # noqa: E402
import support  # noqa: E402
from api import integration  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from websockets.exceptions import InvalidHandshake, InvalidStatus  # noqa: E402
from websockets.sync.client import connect  # noqa: E402

BODY = {"rev": 1, "at_ms": 1, "holder": None, "user_dances": False, "blocks": [],
        "places": {"floor_seat": False, "window_tops": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}}
HOOK, UI, INTEGRATION = "hook-token", support.UI, "integration-token"


class SocketTest(unittest.TestCase):
    def test_a_message_that_is_no_request_is_refused_by_its_id(self):
        outside, sent = Outside(), []
        server = SimpleNamespace(outside=outside, avatar={"visible": True}, closing=False)
        program = integration.Socket(SimpleNamespace(server=server), SimpleNamespace(send=lambda frame: sent.append(json.loads(frame))))
        support.enable_plugins(self, "external_access")
        with outside.connected(program):
            for fields, ident in (({"params": [1]}, 7), ({"jsonrpc": "1.0"}, 7), ({"id": True}, None), ({"id": []}, None), ({"id": {}}, None)):
                with self.subTest(fields):
                    program._take(json.dumps({"jsonrpc": "2.0", "id": 7, "method": "hold", **fields}))
                    self.assertEqual(sent.pop(), {"jsonrpc": "2.0", "id": ident, "error": {"code": -32600, "message": "invalid_request"}})
                    self.assertFalse(outside.held())
            program._take('{"jsonrpc":"2.0","method":"pilot"}')
            self.assertEqual(sent, [])
            program._take('{"jsonrpc":"2.0","method":"pilot","id":null}')
            self.assertEqual((sent[0]["id"], sent[0]["error"]["message"]), (None, "hello_first"))

    def test_an_idle_program_keeps_its_hold_but_one_that_stops_reading_loses_it(self):
        support.enable_plugins(self, "external_access")
        outside = Outside()
        server = SimpleNamespace(outside=outside, avatar={"visible": True}, character=None, closing=False)
        connection, peer = socket.socketpair()
        with ThreadPoolExecutor(1) as workers, connection, peer:
            connection.settimeout(.1)
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
            # A local socket pair has no TCP_NODELAY.
            handler = SimpleNamespace(server=server, connection=unittest.mock.Mock(wraps=connection, setsockopt=lambda *_: None),
                                      requestline="GET /integration/ws HTTP/1.1", headers={"Host": "localhost", "Upgrade": "websocket",
                                      "Connection": "Upgrade", "Sec-WebSocket-Key": "AAAAAAAAAAAAAAAAAAAAAA==", "Sec-WebSocket-Version": "13"})
            program = integration.Socket(handler, accept(handler, 1024))
            run = workers.submit(program.run)
            support.until(self, lambda: outside.open(program))
            outside.hold(program, lambda: True)
            time.sleep(.2)
            self.assertTrue(outside.held())
            for _ in range(8):  # Windows buffers whole sends of any size before one waits
                program.ask("turn", "a" * (1 << 20), "text", None)
            with outside.feed.cv:
                self.assertTrue(outside.feed.cv.wait_for(lambda: not outside.held(), 2), "blocked write kept the hold")
            run.result(2)


class IntegrationRoutesTest(unittest.TestCase):
    request = support.request

    def setUp(self):
        support.enable_plugins(self, "external_access")
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        db = open_store(self.dir / "agentd.sqlite")
        self.addCleanup(db.close)
        gate = Gate(enabled=True, db=db)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, events_token="events-token", gate=gate,
                                   integration_token=INTEGRATION)
        self.server.egress = EgressPolicy()
        self.server.memory = Memory(db)
        self.server.timed = Timed(db)
        support.open_timeline(self, self.dir / "timeline.sqlite",
                              Blacklist(self.dir / "blacklist.json"), self.server)
        thread = support.serve_in_thread(self.server)

        def stop():
            self.server.shutdown()
            self.server.server_close()
            thread.join(2)
        self.addCleanup(stop)

    def call(self, method, path, body=None):
        return self.request(method, path, body, token=INTEGRATION)

    def performer(self):
        package = SimpleNamespace(root=self.dir / "pkg", id="t", version="1.0.0", key=("t", "1.0.0", "pkg", None))
        animation = package.root / "animation"
        animation.mkdir(parents=True)
        actions = [{"id": "nod", "section": "react", "clips": ["a"], "gestures": ["nod"]},
                   {"id": "hello", "section": "talk", "clips": ["a"], "gestures": ["wave"]}]
        (animation / "actions.json").write_text(json.dumps({"actions": actions}), encoding="utf-8")
        (animation / "clip-catalog.json").write_text(json.dumps({"clips": [{"name": "a", "length": 2.0}]}),
                                                     encoding="utf-8")
        self.server.motion = Performer(MotionSettings(self.dir, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: package, self.dir / "cache",
                                       offer=lambda spec: (True, None))

    def test_what_a_program_has_her_say_is_spoken_while_the_user_types(self):
        self.server.gate.user = lambda: support.user(typing=True)
        self.server.avatar["visible"] = True
        self.server.speech, self.server.character_voice_enabled = support.FakeRelay(), True
        self.server.voice = SimpleNamespace(voiced=lambda: True, stop=lambda: None, close=lambda: None)
        self.assertEqual(_speakable(self.server, KIND), (True, None))
        with unittest.mock.patch.object(self.server, "_speaks", return_value=False):  # her voice lacks the reply's language
            self.assertEqual(_speakable(self.server, KIND), (False, "no_voice"))

    def voiced(self):
        self.server.avatar["visible"] = True
        relay = self.server.speech = support.FakeRelay()
        self.server.character_voice_enabled = True
        self.server.voice = SimpleNamespace(voiced=lambda: True, wake=lambda: None, stop=lambda: None, close=lambda: None)
        return relay

    def test_a_long_line_is_said_whole_with_its_emotion(self):
        relay = self.voiced()
        self.server.proactive_log = ProactiveLog(self.server.memory.db)
        self.server.history, self.server.character_agent = History(self.server.memory.db, character_id=self.server.character), support.KernelLines(self.server)
        text = "今天的部署全部完成了，没有一个报错。" * 20
        status, answer = self.call("POST", "/integration/say", {"text": text, "emotion": "happy"})
        self.assertEqual((status, answer["delivered"]), (200, "spoken"))
        said = support.until(self, lambda: (c := [c[2] for c in relay.calls if c[0] == "speak"]) and "".join(c) == text and c)
        self.assertEqual(relay.emotions, ["happy"] * len(said))
        told = support.until(self, lambda: [i["data"] for i in self.server.outside.feed.items if i["event"] == "said"])
        self.assertEqual([(t["line_id"], t["phase"]) for t in told], [(answer["line_id"], "cancelled")], "no player played it")

    def test_notify_and_say_report_inbox_while_hidden_and_card_while_shown(self):
        cases = (
            (False, False, "hidden", "inbox", 0),
            (False, True, "dnd", "inbox", 0),
            (True, False, "muted", "card", 1),
        )
        for visible, dnd, reason, delivered, card_count in cases:
            self.server.avatar["visible"] = visible
            self.server.gate.dnd = dnd
            self.server.muted = True
            for path, text in (("/integration/notify", "构建完成"), ("/integration/say", "准备好了")):
                with self.subTest(visible=visible, dnd=dnd, path=path):
                    before = self.server.feed.seq
                    status, answer = self.call("POST", path, {"text": text, "source": "ci"})
                    self.assertEqual((status, answer), (200, {"delivered": delivered, "reason": reason}))
                    [item] = [i["data"] for i in self.server.feed.since(before) if i["event"] == "announce"]
                    self.server.stack_view.announce(item)
                    cards = [c for c in self.server.stack_view.view()["cards"] if c["id"] == f"announce-{item['seq']}"]
                    self.assertEqual(len(cards), card_count)
                    if card_count:
                        self.assertEqual(cards[0]["variant"], "brief")
                    self.assertTrue(any(r["id"] == f"announce-{item['seq']}" for r in self.server.inbox.view()["recent"]))

    def test_stop_ends_a_program_s_line_and_neither_her_answer_nor_what_she_says_after_it(self):
        def says(line_id, end=False):
            relay = self.server.speech
            utterance = self.server._begin_utterance(line_id, 1, None, "immediate")[1] if line_id is not None \
                else relay.begin_utterance("live-1", None, None, "clause_end")  # live collaboration, which is no line
            if end:
                relay.end_utterance(utterance)
            else:
                relay.add_clause(utterance, "我看到你在写的这一段了。")
            return utterance
        self.addCleanup(setattr, self.server, "speech", None)
        self.server.shell.ask = lambda *_: {"ok": False, "reason": "not_dancing"}
        for earlier, said, stopped in ((None, "integration-1", True), (None, "the-user-s", False), ("integration-1", None, False)):
            with self.subTest(said):
                self.server.speech = SpeechRelay(None, 1, engine=lambda _: SimpleNamespace(provider="gsv_api", wire_provider="gsv-api"))
                self.server.speech.hold(100)  # nothing is synthesized: what is said waits
                if earlier is not None:
                    says(earlier, end=True)
                utterance = says(said)
                self.assertEqual(self.call("POST", "/integration/stop"), (200, {"stopped": stopped}))
                self.assertEqual([clause["state"] for clause in self.server.speech.utterance(utterance)], ["cancelled" if stopped else None])

    def test_she_walks_and_looks_as_told_only_while_she_is_shown(self):
        sent, offered = [], []
        self.server.registry.publish_event = lambda event, data: sent.append((event, data.get("tag") or data["target"]["kind"]))
        self.server.spatial.offer = lambda spec: (offered.append(spec), (True, None))[1]
        self.server.spatial.motion_stage = lambda: {"x": 0, "depth": 1, "near": 0, "far": 4, "width": 4, "z0": 2, "least": .2}
        both = {"expression": "happy", "look_at": "user"}
        for visible, answer in ((False, {"accepted": False, "reason": "hidden"}), (True, {"accepted": True})):
            self.server.avatar["visible"] = visible
            self.assertEqual(self.call("POST", "/integration/face", both), (200, answer))
            self.assertEqual(self.call("POST", "/integration/move", {"where": "left"})[1]["accepted"], visible)
        self.assertEqual((sent, [s["target"]["across"] for s in offered]), ([("expression", "happy"), ("gaze", "user")], [-0.6]))
        self.assertEqual(self.call("POST", "/integration/face", {"seconds": 2})[0], 400)

    def test_a_program_s_dance_waits_until_it_is_made_and_gives_way_to_what_the_user_began_meanwhile(self):
        support.enable_plugins(self, "external_access", "dance")
        server, asked, meanwhile = self.server, [], lambda: None
        server.avatar["visible"] = True
        server.spatial.body_taken = lambda: False
        self.enterContext(unittest.mock.patch.object(server.characters, "motion_titles", lambda cid: {"mmd_waltz": "蜜月", "wave": "Wave"}))

        def ask(event, body, wait_s):
            asked.append(body["op"])
            if body["op"] == "make":
                meanwhile()
            return {"ok": True}
        server.shell.ask = ask

        def danced():
            return [(i["data"]["phase"], i["data"]["reason"]) for i in server.outside.feed.items if i["event"] == "danced"]
        self.assertEqual(self.call("GET", "/integration/dances"), (200, {"dances": [{"id": "mmd_waltz", "name": "蜜月"}]}))
        self.assertEqual(self.call("POST", "/integration/dance", {"dance": "wave"})[0], 404)
        meanwhile = lambda: setattr(server.gate, "at_table", lambda: True)  # noqa: E731
        self.assertTrue(self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})[1]["accepted"])
        support.until(self, danced)
        self.assertEqual((asked, danced()), (["make"], [("rejected", "card_table")]))
        server.gate.at_table, meanwhile = lambda: False, lambda: None
        for owner, name in ((server, "talks"), (server.spatial, "user_asked")):  # she answers the user, or does what they asked
            with unittest.mock.patch.object(owner, name, lambda: True):
                self.assertEqual(self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})[1], {"accepted": False, "reason": "busy"})
        for ends in (lambda: self.call("POST", "/integration/stop"), lambda: integration.stop_all(server)):  # the switch turned off
            asked.clear()
            server.outside.feed.items.clear()
            meanwhile = ends
            self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})
            support.until(self, danced)
            self.assertEqual((asked, danced()), (["make", "stop"], [("rejected", "stopped")]))
        meanwhile = lambda: None  # noqa: E731
        asked.clear()
        server.outside.feed.items.clear()
        dance_id = self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})[1]["dance_id"]
        support.until(self, lambda: asked == ["make", "play"])
        self.assertEqual(self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})[1], {"accepted": False, "reason": "busy"})
        support.fetch(server, "POST", "/behavior/action_played", {"id": "mmd_waltz", "phase": "started", "program": dance_id})
        self.assertEqual(server.together.told()[0], "", "the user did not have her dance")
        self.assertEqual(self.call("POST", "/integration/stop"), (200, {"stopped": True}))
        self.assertEqual((asked[-1], danced()), ("stop", [("running", None)]))
        asked.clear()
        self.assertEqual(self.call("POST", "/integration/stop"), (200, {"stopped": True}))  # agentd started again meanwhile and knows of no dance
        self.assertEqual(asked, ["stop"])
        for plugin in ("dance", "external_access"):  # turned off as it is made
            asked.clear()
            server.outside.feed.items.clear()
            meanwhile = lambda: plugins.resolved.update({plugin: False})  # noqa: E731
            with unittest.mock.patch.dict(plugins.resolved):
                self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})
                support.until(self, danced)
            self.assertEqual((asked, danced()), (["make"], [("rejected", "stopped")]))

    def dancing(self):
        """She is free, the user has one dance, and the shell does what it is asked."""
        support.enable_plugins(self, "external_access", "dance")
        self.server.avatar["visible"] = True
        self.server.spatial.set_capabilities(self.server.character, {"short_walk@stage": True, "perform": True})
        self.server.spatial.body_report(BODY)
        self.enterContext(unittest.mock.patch.object(self.server.characters, "motion_titles", lambda cid: {"mmd_waltz": "蜜月"}))
        asked = []
        self.server.shell.ask = lambda event, body, wait_s: (asked.append(body["op"]), {"ok": True})[1]
        return asked

    def test_a_dance_whose_end_was_never_told_makes_room_once_her_body_no_longer_dances(self):
        asked = self.dancing()
        dance = lambda: self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})[1]  # noqa: E731
        self.assertTrue(dance()["accepted"])
        support.until(self, lambda: asked == ["make", "play"])
        self.server.spatial.body_report({**BODY, "rev": 2, "user_dances": True, "holder": "user"})
        self.assertFalse(dance()["accepted"])
        self.server.spatial.body_report({**BODY, "rev": 1})  # another shell's first
        self.assertTrue(dance()["accepted"])

    def test_of_two_programs_that_ask_at_once_one_has_her_dance(self):
        self.dancing()
        self.server.shell.ask = lambda *_: {"ok": False, "reason": "failed"}
        answers = []
        with unittest.mock.patch("secrets.token_hex", lambda n: (time.sleep(.2), "0" * 2 * n)[1]), \
                unittest.mock.patch.object(integration, "_dance", lambda *_: None):
            programs = [threading.Thread(target=lambda: answers.append(self.call("POST", "/integration/dance", {"dance": "mmd_waltz"})[1]["accepted"]))
                        for _ in range(2)]
            for program in programs:
                program.start()
            for program in programs:
                program.join(10)
        self.assertEqual(sorted(answers), [False, True])

    def test_a_program_moves_her_neither_while_her_answer_is_made_nor_while_it_is_heard(self):
        self.dancing()
        self.performer()
        self.server.spatial.motion_stage = lambda: {"x": 0, "depth": 1, "near": 0, "far": 4, "width": 4, "z0": 2, "least": .2}
        answers = lambda: [self.call("POST", f"/integration/{path}", body)[1].get("reason") for path, body in (  # noqa: E731
            ("dance", {"dance": "mmd_waltz"}), ("move", {"where": "left"}), ("motion", {"phrase": "nods her head"}),
            ("face", {"look_at": "user"}))]
        line = unittest.mock.Mock(line_id="a-user-s")
        with unittest.mock.patch.object(self.server, "_at_work", lambda line: True), \
                unittest.mock.patch.object(self.server, "_live_lines", {line}):  # only her engine works
            self.assertEqual(answers(), ["busy"] * 4)
        self.server._proactive_lines.append("integration-1")
        with unittest.mock.patch.object(self.server, "speech", SimpleNamespace(busy=lambda: True)):
            for spoken, refused in (("a-user-s", ["busy"] * 4), ("integration-1", ["busy", None, None, None])):
                self.server.spatial.cancel_all("expired")
                with unittest.mock.patch.object(self.server, "_voiced", (spoken, "u1", "immediate")):
                    self.assertEqual(answers(), refused)

    def followed(self, *polls, state="completed"):
        """What programs hear of a line of theirs that ends in that state. polls: (who speaks, how its one clause plays) at each look."""
        server, polls, played = self.server, list(polls), [None]
        server.outside.feed.items.clear()

        def look(_):
            speaker, played[0] = polls.pop(0)
            server._voiced = speaker, "u" + speaker, "clause_end"
            if speaker == "none":
                server.speech = None  # her voice was changed
        playing = lambda *_: played[0] in (None, "started")  # noqa: E731
        server.speech = SimpleNamespace(busy=lambda: server._voiced[0] == "another" or playing(), goes_on=playing,
                                        utterance=lambda utterance: [{"speech_id": "s", "played": played[0]}])
        line = unittest.mock.Mock(state=state, parts=[Part(1, server.speech, "uintegration-1")])
        self.addCleanup(setattr, server, "speech", None)
        with unittest.mock.patch.object(integration, "time", SimpleNamespace(sleep=look)):
            integration._follow_line(server, "integration-1", line)
        return [item["data"]["phase"] for item in server.outside.feed.items if item["event"] == "said"]

    def test_a_line_is_told_as_heard_only_when_it_was_and_followed_to_its_own_end(self):
        for never in ("failed", "interrupted", "unknown"):
            self.assertEqual(self.followed(("integration-1", None), ("integration-1", never)), ["cancelled"], never)
        self.assertEqual(self.followed(("integration-1", "started"), ("another", "started"), ("another", "ended")), ["running", "completed"])
        self.assertEqual(self.followed(("another", "ended")), ["running", "completed"], "it was over at the first look")
        self.assertEqual(self.followed(("integration-1", "started"), ("none", "ended")), ["running", "completed"])
        self.assertEqual(self.followed(("integration-1", "ended"), state="cancelled"), ["running", "cancelled"], "cut before its next clause")

    def test_a_line_over_before_it_is_looked_for_is_told_as_heard(self):
        def claim(line_id, *_, **__):
            self.server._voiced_lines[line_id] = unittest.mock.Mock(line_id=line_id, state="completed", parts=[Part(1, speech, "u1")])
            return True
        speech = SimpleNamespace(utterance=lambda utterance: [{"speech_id": "s", "played": "ended"}], goes_on=lambda speech_id: False, busy=lambda: False)
        said = lambda: [i["data"]["phase"] for i in self.server.outside.feed.items if i["event"] == "said"]  # noqa: E731
        with unittest.mock.patch.object(self.server, "claim_line", claim):
            integration._have_her_say(self.server, "喝水", "say", "a program")
        support.until(self, lambda: said() == ["running", "completed"])

    def test_a_dance_that_ended_while_its_answer_was_lost_leaves_the_next_one_alone(self):
        outside, asked = self.server.outside, []
        first = outside.begin_dance(self.server.spatial.body_state)

        def ask(event, body, wait_s):
            asked.append(body["op"])
            if body["op"] == "play":
                outside.dance_told(first, "completed")
                outside.begin_dance(self.server.spatial.body_state)
                return None
            return {"ok": True}
        self.server.shell.ask = ask
        support.enable_plugins(self, "external_access", "dance")
        with unittest.mock.patch.object(integration, "_not_free", lambda server: None):
            integration._dance(self.server, first, "mmd_waltz", "aster")
        told = lambda: [i["data"]["phase"] for i in outside.feed.items if i["event"] == "danced"]  # noqa: E731
        self.assertEqual((asked, told()), (["make", "play"], ["completed"]))
        second = outside.dance
        self.server.shell.ask = lambda event, body, wait_s: outside.drop_dance() and None if body["op"] == "play" else {"ok": True}
        with unittest.mock.patch.object(integration, "_not_free", lambda server: None):
            integration._dance(self.server, second, "mmd_waltz", "aster")  # stopped, and nobody told its end
        self.assertEqual(told(), ["completed", "rejected"])

    def test_stop_ends_her_face_and_waits_for_no_shell_where_no_dance_is_known(self):
        self.dancing()
        sent, answered, stopped = [], threading.Event(), []
        self.addCleanup(answered.set)
        self.server.registry.publish_event = lambda event, data: sent.append((event, data.get("tag"), data.get("hold_s", data.get("duration_s"))))
        self.server.shell.ask = lambda event, body, wait_s: (answered.wait(5), stopped.append(body["op"]), {"ok": True})[2]
        self.call("POST", "/integration/face", {"expression": "happy", "look_at": "own_hand", "seconds": 10})
        self.assertEqual(self.call("POST", "/integration/stop"), (200, {"stopped": True}))
        self.assertEqual(stopped, [], "it was asked, and answers later")
        self.assertEqual(sent, [("expression", "happy", 10), ("gaze", None, 10), ("expression", "happy", .2), ("gaze", None, .2)])
        answered.set()
        support.until(self, lambda: stopped == ["stop"])

    def program(self):
        """A program on the socket: ask(method, **params) gives its answer; told holds what else came."""
        return support.Program(self, self.server, INTEGRATION)

    def test_a_command_answers_the_same_on_the_socket_and_over_http(self):
        self.performer()
        self.server.avatar["visible"] = False
        program = self.program()
        self.assertEqual(program.ask("hello", name="my-bot")["result"]["visible"], False)
        for method, how, path, params in (("say", "POST", "say", {"text": "好了"}), ("motion", "POST", "motion", {"phrase": "nods her head"}),
                                          ("motions", "GET", "motions", {}), ("stop", "POST", "stop", {}), ("move", "POST", "move", {"where": "left"})):
            with self.subTest(method), unittest.mock.patch.dict(plugins.resolved, dance=False):  # no shell is here to end one
                self.assertEqual(program.ask(method, **params)["result"], self.call(how, f"/integration/{path}", params or None)[1])
        self.assertIn("[my-bot] 好了", [item["data"].get("headline") for item in self.server.feed.items])
        self.assertEqual(program.ask("reminder_state", request_id="ab")["error"]["message"], "unknown_request")
        for code, method, params in ((-32601, "nothing", {}), (-32602, "say", {}), (-32602, "hello", {"name": "a b"})):
            self.assertEqual(program.ask(method, **params)["error"]["code"], code, method)

    def test_no_page_and_no_program_without_the_key_gets_a_socket(self):
        for headers in ({"Authorization": f"Bearer {INTEGRATION}", "Origin": "http://127.0.0.1"}, {}):
            with self.subTest(headers), self.assertRaises(InvalidStatus) as refused:
                connect(f"ws://127.0.0.1:{self.server.server_port}/integration/ws", additional_headers=headers, proxy=None)
            self.assertEqual(refused.exception.response.status_code, 403 if headers else 401)

    def test_a_request_that_opens_no_socket_is_over_while_its_program_stays(self):
        upgrade = {"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Key": "AAAAAAAAAAAAAAAAAAAAAA==",
                   "Sec-WebSocket-Version": "13"}
        for headers in ({}, upgrade | {"Content-Length": "1"}):
            with self.subTest(headers), ThreadPoolExecutor(1) as handlers, socket.create_server(("127.0.0.1", 0)) as listener, \
                    socket.create_connection(listener.getsockname()):
                connection, _ = listener.accept()
                self.addCleanup(connection.close)
                handler = SimpleNamespace(connection=connection, requestline="GET /integration/ws HTTP/1.1", headers=headers,
                                          json=lambda *answer: None)
                self.assertIsInstance(handlers.submit(accept, handler, 1024).exception(5), InvalidHandshake)

    def test_a_hold_goes_with_its_program_and_gives_her_sessions_news_back(self):
        held, outside = [], self.server.outside
        self.server.registry.feed_again = lambda: held.append(outside.held())
        self.server.avatar["visible"] = True
        holder, other = self.program(), self.program()
        self.assertEqual(holder.ask("hold")["result"], {"accepted": True})
        self.assertEqual(other.ask("hold")["result"], {"accepted": False, "reason": "held_by_other"})
        other.close()
        other.gone()
        self.assertTrue(outside.held())
        outside.release()  # as hiding her does
        self.assertEqual((outside.held(), held[-1:]), (False, [False]))
        self.assertEqual(holder.ask("hold")["result"], {"accepted": True})
        holder.close()
        support.until(self, lambda: not outside.held() and held[-1:] == [False])

    def test_a_hold_ends_as_she_is_hidden_and_the_next_one_is_told_after_it(self):
        outside, threads = Outside(), []

        def meanwhile(does):
            threads.append(threading.Thread(target=does))
            threads[-1].start()
            threads[-1].join(.2)

        def take():
            outside.hold("next", lambda: True)
            outside.release("next")
        self.assertEqual((outside.hold("first", lambda: False), outside.held()), ("hidden", False))
        self.assertIsNone(outside.hold("first", lambda: (meanwhile(outside.release), True)[1]))
        threads[-1].join(5)
        self.assertFalse(outside.held(), "she was hidden as it began")
        outside.feed.items.clear()
        publish = outside.publish

        def published(event, **data):
            if data.get("on") is False and len(threads) == 1:
                meanwhile(take)
            publish(event, **data)
        outside.publish = published
        take()
        threads[-1].join(5)
        self.assertEqual([item["data"]["on"] for item in outside.feed.items], [True, False, True, False])

    def test_what_needs_her_is_refused_without_a_character_and_dances_without_their_plugin(self):
        with unittest.mock.patch.dict(plugins.resolved, dance=False):
            self.assertEqual(self.call("GET", "/integration/dances"), (409, {"error": "plugin_off", "plugin": "dance"}))
        self.server.no_character = True
        for path, body in (("motion", {"phrase": "nods her head"}), ("move", {"where": "left"}), ("face", {"look_at": "user"})):
            self.assertEqual(self.call("POST", f"/integration/{path}", body), (409, {"error": "no_character"}), path)

    def test_without_a_character_there_is_no_motion_to_name(self):
        self.server.motion = Performer(MotionSettings(self.dir, MemorySecrets()), self.server.registry.publish_event,
                                       unittest.mock.Mock(side_effect=KeyError(None)), self.dir / "cache", offer=None)
        self.server.character = None
        self.assertEqual(self.call("GET", "/integration/motions"), (200, {"phrases": [], "actions": []}))

    # reminders

    def decided(self, request_id, decision, state):
        """The reminder once the user answered its card."""
        [card] = self.request("GET", "/approvals")[1]["approvals"]
        self.assertEqual((card["request_id"], card["source"], card["tool_name"]), (request_id, "codex", "reminder"))
        self.assertIn("交周报", card["tool_summary"])
        path, body = f"/approvals/{request_id}/decision", {"decision": decision, "generation": card["generation"]}
        self.assertEqual(self.call("POST", path, body)[0], 401)  # the program cannot answer its own card
        self.assertEqual((self.call("GET", f"/integration/reminders/{request_id}")[1]["state"], self.server.timed.list()),
                         ("pending", []))
        self.assertEqual(self.request("POST", path, body)[0], 200)
        reminder = lambda: self.call("GET", f"/integration/reminders/{request_id}")[1]  # noqa: E731
        support.until(self, lambda: reminder()["state"] == state)
        return reminder()

    def test_a_reminder_is_kept_only_after_the_user_allows_its_card(self):
        reminder = {"text": "交周报", "due_at": time.time() + 3600, "source": "codex"}
        denied = self.call("POST", "/integration/reminders", reminder)[1]
        self.assertIsNone(self.decided(denied["request_id"], "deny", "declined")["reminder_id"])
        self.assertEqual(self.server.timed.list(), [])
        allowed = self.call("POST", "/integration/reminders", reminder)[1]
        accepted = self.decided(allowed["request_id"], "allow", "accepted")
        [kept] = self.server.timed.list()
        self.assertEqual((kept["id"], kept["text"], kept["at"]), (accepted["reminder_id"], "交周报", reminder["due_at"]))

    def test_a_reminder_nobody_allowed_in_time_leaves_one_message_and_no_reminder(self):
        with unittest.mock.patch("api.integration.CARD_WINDOW", .05):
            asked = self.call("POST", "/integration/reminders", {"text": "交周报", "due_at": time.time() + 3600, "source": "codex"})[1]
        state = lambda: self.call("GET", f"/integration/reminders/{asked['request_id']}")[1]["state"]  # noqa: E731
        support.until(self, lambda: state() == "expired")
        [row] = self.server.inbox.view()["recent"]
        self.assertIn("交周报", row["text"])
        self.assertIn("Codex", row["text"])
        self.assertEqual(self.server.timed.list(), [])

    def test_a_reminder_that_could_not_be_saved_is_told_as_failed(self):
        with unittest.mock.patch.object(self.server.timed, "add", side_effect=sqlite3.OperationalError("disk I/O error")), \
                unittest.mock.patch("threading.excepthook"):
            asked = self.call("POST", "/integration/reminders", {"text": "交周报", "due_at": time.time() + 3600, "source": "codex"})[1]
            self.decided(asked["request_id"], "allow", "failed")

    # memory

    def test_a_memory_nobody_allowed_in_time_leaves_one_message_and_is_not_kept(self):
        with unittest.mock.patch("api.integration.CARD_WINDOW", .05):
            self.call("POST", "/integration/memory", {"text": "用户用 fish", "source": "codex"})
        [row] = support.until(self, lambda: self.server.inbox.view()["recent"])
        self.assertIn("用户用 fish", row["text"])
        self.assertEqual(self.server.memory.active(), [])

    def test_a_memory_of_another_program_is_kept_only_after_the_user_allows_its_card(self):
        def answered(decision):
            status, body = self.call("POST", "/integration/memory", {"text": "用户用 fish", "kind": "preference", "source": "codex"})
            self.assertEqual((status, body["state"], self.server.memory.active()), (202, "pending", []))
            [card] = self.request("GET", "/approvals")[1]["approvals"]
            self.assertEqual((card["request_id"], card["source"], card["title"], card["tool_summary"]),
                             (body["request_id"], "codex", "添加一条记忆", "用户用 fish"))
            if decision:
                answer = {"decision": decision, "generation": card["generation"]}
                self.assertEqual(self.request("POST", f"/approvals/{card['request_id']}/decision", answer)[0], 200)
            else:
                self.server.broker.cancel_session("codex", SESSION)
        for decision in ("deny", None):
            answered(decision)
            support.until(self, lambda: not self.request("GET", "/approvals")[1]["approvals"])
            self.assertEqual(self.server.memory.active(), [])
        answered("allow")
        support.until(self, self.server.memory.active)
        [fact] = self.server.memory.active()
        self.assertEqual((fact["text"], fact["kind"], fact["source"], fact["evidence"]),
                         ("用户用 fish", "preference", "confirmed_by_user", ["integration:codex"]))

    def test_memory_proposals_respect_pause_rejection_and_kinds(self):
        memory = self.server.memory
        memory.delete(memory.add("用户讨厌香菜", "inferred_hypothesis"))
        self.assertEqual(self.call("POST", "/integration/memory", {"text": "用户讨厌香菜"}),
                         (409, {"error": "rejected_before"}))
        self.assertEqual(self.call("POST", "/integration/memory", {"text": "x", "kind": "name"})[0], 400)
        memory.set_paused(True)
        for text in ("用户用 fish", "用户讨厌香菜"):
            self.assertEqual(self.call("POST", "/integration/memory", {"text": text}), (200, {"paused": True}))
        self.assertEqual((memory.active(), self.request("GET", "/approvals")[1]["approvals"]), ([], []))

    def test_a_memory_made_from_the_screen_is_found_only_while_the_screen_may_be_read(self):
        for text, source, evidence in (("用户在看季度预算", "inferred_hypothesis", ["requires:window_text"]),
                                       ("用户在聊季度预算", "inferred_hypothesis", []),
                                       ("用户在改季度预算", "observed_context", []),
                                       ("用户要交季度预算", "asserted_by_user", ["requires:window_text"])):
            self.server.memory.add(text, source, evidence=evidence)
        found = lambda: {f["text"] for f in self.call("GET", "/integration/memory?q=" + quote("季度预算"))[1]["facts"]}  # noqa: E731
        self.server.share_screen_text = True
        self.assertEqual(found(), {"用户在看季度预算", "用户在聊季度预算", "用户在改季度预算", "用户要交季度预算"})
        self.server.share_screen_text = False
        self.server.capture = SimpleNamespace(share_text=True, vision=None, clear=lambda: None)  # Screen Reading alone
        self.assertEqual(found(), {"用户在聊季度预算", "用户要交季度预算"})

    def test_nothing_can_be_looked_up_during_do_not_disturb(self):
        self.server.memory.add("用户用 fish", "asserted_by_user")
        now = time.time()
        self.server.timeline.ingest([self.record(now - 60)])
        search = "/integration/memory?q=" + quote("用户用 fish")
        self.assertEqual([f["text"] for f in self.call("GET", search)[1]["facts"]], ["用户用 fish"])
        self.assertTrue(self.call("GET", "/integration/timeline")[1]["segments"])
        self.server.set_quiet_until(now + 600)
        self.assertEqual(self.call("GET", search), (200, {"paused": True, "facts": []}))
        status, body = self.call("GET", "/integration/timeline")
        self.assertEqual((status, body["paused"], body["segments"]), (200, True, []))

    # timeline

    def record(self, ts, kind="window", app="Code", title="main.py — Endfield", host=None, text=None):
        return {"ts": ts, "kind": kind, "app": app, "bundle_id": None, "pid": 1, "window_id": 1, "window_title": title,
                "url_host": host, "target": {"value": "secret"} if text else None, "keys": "cmd+s" if text else None,
                "text": text, "tree": {"mode": "full", "text": "tree secret"} if text else None}

    def test_a_timeline_stored_before_it_was_switched_off_is_not_given_out(self):
        config = self.dir / "config.json"
        self.server.privacy_config = config
        config.write_text(json.dumps({"share_screen_text": True}), encoding="utf-8")
        self.server.timeline.ingest([self.record(time.time() - 60)])
        client = agentic_complex.Client(self.dir)
        client.runtime = self.dir / "runtime.json"
        client.runtime.write_text(json.dumps({"base_url": f"http://127.0.0.1:{self.server.server_port}",
                                              "integration_token": INTEGRATION}), encoding="utf-8")
        asked = lambda: [self.call("GET", "/integration/timeline")[1],  # noqa: E731
                         agentic_complex.invoke(client, "timeline_query", {}, "codex")[1]]
        self.assertTrue(all("main.py" in json.dumps(answer) for answer in asked()))
        config.write_text(json.dumps({"share_screen_text": False}), encoding="utf-8")
        self.assertEqual([answer["segments"] for answer in asked()], [[], []])

    def test_timeline_sums_focus_by_app_without_text(self):
        base = (int(time.time()) // 600 - 2) * 600
        self.server.timeline.ingest([
            self.record(base - 300, app="Finder", title="Downloads"),
            self.record(base + 10), self.record(base + 70, kind="text_input", text="password123"),
            self.record(base + 130, app="Safari", title="Docs", host="example.com"),
            self.record(base + 190, title="README.md — Endfield"), self.record(base + 250, kind="click"),
            self.record(base + 700, app="Terminal", title="zsh"),
        ])
        status, body = self.call("GET", f"/integration/timeline?since={base}&until={base + 900}")
        self.assertEqual(status, 200)
        self.assertNotIn("secret", json.dumps(body))
        self.assertNotIn("password123", json.dumps(body))
        self.assertEqual(body["paused"], False)
        # Focus runs from each window record to the next or until, across segments, from the last one before since.
        self.assertEqual(body["segments"], [
            {"start": base, "end": base + 600, "apps": [
                {"app": "Code", "seconds": 530, "titles": ["main.py — Endfield", "README.md — Endfield"], "hosts": []},
                {"app": "Safari", "seconds": 60, "titles": ["Docs"], "hosts": ["example.com"]},
                {"app": "Finder", "seconds": 10, "titles": ["Downloads"], "hosts": []}]},
            {"start": base + 600, "end": base + 1200, "apps": [
                {"app": "Terminal", "seconds": 200, "titles": ["zsh"], "hosts": []},
                {"app": "Code", "seconds": 100, "titles": ["README.md — Endfield"], "hosts": []}]}])

    def test_a_timeline_gives_no_time_without_records_to_the_window_before_it(self):
        base = (int(time.time()) // 600 - 24) * 600
        self.server.timeline.ingest([self.record(base - 6900, app="Mail", title="Inbox"), self.record(base - 3600, app="Finder", kind="click"),
                                     self.record(base + 60), self.record(base + 120, kind="click"),
                                     self.record(base + 7200, app="Terminal", title="zsh")])
        body = self.call("GET", f"/integration/timeline?since={base - 600}&until={base + 9000}")[1]
        self.assertEqual([(s["start"], app["app"], app["seconds"]) for s in body["segments"] for app in s["apps"]],
                         [(base, "Code", 540), (base + 600, "Code", 120), (base + 7200, "Terminal", 600)])

    def test_a_timeline_counts_no_time_still_to_come(self):
        now = time.time()
        self.server.timeline.ingest([self.record(now - 60)])
        body = self.call("GET", f"/integration/timeline?since={now - 60}&until={now + 3600}")[1]
        self.assertLess(sum(app["seconds"] for segment in body["segments"] for app in segment["apps"]), 70)

    def test_what_other_programs_read_has_mail_addresses_and_keys_masked(self):
        key = "sk-ant-api03-" + "A1b2C3d4" * 6
        self.server.memory.add(f"用户的邮箱是 liang@example.org，密钥 {key}", "asserted_by_user")
        base = (int(time.time()) // 600 - 2) * 600
        self.server.timeline.ingest([self.record(base + 10, title=f"liang@example.org — 收件箱 {key}")])
        found = self.call("GET", "/integration/memory?q=" + quote("用户的邮箱"))
        seen = self.call("GET", f"/integration/timeline?since={base}&until={base + 900}")
        self.assertIn("用户的邮箱是", found[1]["facts"][0]["text"])
        self.assertIn("收件箱", seen[1]["segments"][0]["apps"][0]["titles"][0])
        for answer in (found, seen):
            self.assertNotIn("liang@example.org", str(answer))
            self.assertNotIn(key, str(answer))
