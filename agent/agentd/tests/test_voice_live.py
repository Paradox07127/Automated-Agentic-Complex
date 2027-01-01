"""Another speech engine or address in config.json while agentd runs: POST /settings/changed gives her the new voice."""
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.binding import Bindings  # noqa: E402
from character.guide import Guide  # noqa: E402
from daemon import start_voice  # noqa: E402
from daemon.arguments import parse_args  # noqa: E402
import support  # noqa: E402
from support import wait_for  # noqa: E402
import test_guide  # noqa: E402
import test_gsv_api_engine as gsv  # noqa: E402
from test_history_server import HistoryServerCase  # noqa: E402
import test_openai_speech_engine as openai  # noqa: E402
from voice.tuning import EMPTY, VoiceTuning  # noqa: E402

FIRST, REST = "第一句话说完了。", "第二句话也说完了。"


class VoiceLiveTest(HistoryServerCase):
    def setUp(self):
        super().setUp()
        self.old, self.new = self.service(openai.FakeService()), self.service(gsv.FakeService())
        self.services = {"tts_openai": self.at(self.old), "tts_api": self.at(self.new)}
        kept, tokens = {}, Path(self.data.name) / "tokens"
        secrets = SimpleNamespace(get=kept.get, put=kept.__setitem__, delete=lambda key: kept.pop(key, None))
        flags = [f"--tts_{name}-token-file={tokens / name}" for name in ("api", "openai", "breeze")]
        self.save("openai_speech")
        args = parse_args([*self.config, "--state-dir", self.data.name, *flags])
        args.character = self.server.character
        server = self.server
        server.privacy_config, server.state_dir, server.speech_readers = args.privacy_config, Path(self.data.name), 1
        server.voice_tuning = VoiceTuning(self.data.name)
        server.bindings = Bindings(self.data.name, server.characters, lambda: "game", args.voice_provider, args.voice_url)
        server.bindings.set("aster", openai_speech=openai.VOICE, gsv_api=gsv.VOICE)
        start_voice.start(server, args, secrets)
        server.tts_credentials["tts_openai"].put("openai-key")
        server.renew_voice()
        self.addCleanup(lambda: server.voice.close())

    def service(self, service):
        service.handle_error = lambda *_: None  # the engine it leaves hangs up
        thread = support.serve_in_thread(service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(service.server_close)
        self.addCleanup(service.shutdown)
        return service

    @staticmethod
    def at(service):
        return {"mode": "url", "url": f"http://127.0.0.1:{service.server_port}"}

    def save(self, provider):
        self.config = support.saved_config(self.data.name, voice_provider=provider, services=self.services)

    def change(self, provider):
        """The shell saves her voice engine and the services, then sends its notice."""
        self.save(provider)
        self.assertEqual(self.request("POST", "/settings/changed", {"ui_language": "zh-Hans"}), (200, {"ok": True}))

    @staticmethod
    def said(service):
        return [body.get("input") or body.get("text") for method, _, body, *_ in service.requests if method == "POST"]

    def speaking(self, reply=(FIRST, REST), **asked):
        """She says the first clause of a reply whose second is still to come: the feed, its line id."""
        self.old.hold, self.fake.chunks, self.fake.hold = threading.Event(), list(reply), threading.Event()
        self.addCleanup(self.old.hold.set)
        conn, response = self.open_feed()
        self.addCleanup(conn.close)
        status, body = self.request("POST", "/say", {"text": "你好", **asked})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: self.said(self.old)))
        self.assertTrue(wait_for(lambda: self.server.speech.busy()))
        return response, body["line_id"]

    def finish(self, response, line_id):
        """The rest of that reply comes: it is shown and kept whole."""
        self.fake.hold.set()
        shown = "".join(event["text_delta"] for event in self.lines_until_final(response))
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        [row] = [row for row in self.rows() if row["turn_id"] == line_id]
        self.assertEqual((shown, row["reply"], row["state"]), (FIRST + REST, FIRST + REST, "completed"))
        self.fake.hold = None

    def test_the_line_being_spoken_is_cut_its_text_goes_on_and_the_next_comes_from_the_new_engine(self):
        response, line_id = self.speaking()
        utterance = self.server._voiced[1]
        self.change("gsv_api")
        [cut] = [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]
        self.assertEqual((cut["utterance_id"], cut["session_epoch"]), (utterance, self.server.speech.epoch))
        self.finish(response, line_id)
        self.assertEqual((self.said(self.old), self.said(self.new)), ([FIRST], []))
        self.line("再说一句")
        self.assertTrue(wait_for(lambda: self.said(self.new) == [FIRST, REST]))
        self.assertEqual(self.said(self.old), [FIRST])

    def test_what_the_cut_and_the_unspoken_clauses_point_at_is_framed_and_leaves_again(self):
        server, timers = self.server, test_guide.FakeTimer
        timers.made = []
        server.character_agent = test_guide.SeenLines(server)
        server.capture = test_guide.CaptureManager(server.feed, test_guide.Blacklist(Path(self.data.name) / "blacklist.json"),
                                                   lambda: {**test_guide.test_capture.CODE, "pid": 7}, support.budget_store(self),
                                                   vision=test_guide.test_capture.FakeVision())
        server.guide = Guide(server.feed.publish, timer=timers)
        self.enterContext(patch("character.guide.revoke_session"))
        server.guide.client = test_guide.FakeClient(test_guide.observed(window_id=2))
        framed = lambda: [[a["rect"]["y"] for a in shown if a["kind"] == "box"]  # noqa: E731
                          for shown in test_guide.GuideTurnTest.annotations(self)]
        response, line_id = self.speaking(["[point:#2]" + FIRST, "[point:#3]" + REST], look=True)
        self.assertEqual(framed(), [])
        self.change("gsv_api")
        self.assertEqual(framed(), [[60]])
        self.finish(response, line_id)
        self.assertEqual(framed()[-1], [60, 90])
        timers.made[-1].fn()  # six seconds after
        self.assertEqual(framed()[-1], [])

    def test_a_line_that_plays_on_before_the_latest_is_cut_too(self):
        self.old.hold = threading.Event()
        self.addCleanup(self.old.hold.set)
        relay, lines = self.server.speech, []
        for text in (FIRST, REST):
            lines.append(relay.begin_utterance(f"announce-{text}", interrupt_policy="clause_end"))
            relay.add_clause(lines[-1], text)
            self.assertTrue(wait_for(lambda: self.said(self.old)))
        self.change("gsv_api")
        self.assertFalse(relay.busy())
        self.assertEqual([i["utterance_id"] for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"], lines)

    def test_an_engine_that_is_not_set_up_leaves_the_reply_as_text(self):
        response, line_id = self.speaking()
        self.change("breeze_api")
        self.finish(response, line_id)
        self.assertEqual(self.server.voice.state().reason, "not_configured:breeze_api")
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "barge_in"})[0], 202)
        self.line("再说一句")
        self.assertEqual(self.said(self.old), [FIRST])

    def test_a_new_address_is_used_at_once_and_never_gets_the_key_saved_for_the_old_one(self):
        self.line("你好")
        self.assertTrue(wait_for(lambda: self.said(self.old)))
        self.assertEqual([request[3] for request in self.old.requests if request[0] == "POST"], ["Bearer openai-key"])
        moved = self.service(openai.FakeService())
        self.services["tts_openai"] = self.at(moved)
        ref = self.server.tts_credentials["tts_openai"].ref
        ref.replace(ref.with_suffix(".revoked"))  # as the shell sets it aside
        self.change("openai_speech")
        self.line("再说一句")
        self.assertTrue(wait_for(lambda: self.said(moved)))
        self.assertEqual({request[3] for request in moved.requests}, {None})

    def test_a_service_that_takes_the_place_of_another_at_its_address_never_gets_its_key(self):
        self.line("你好")
        self.assertTrue(wait_for(lambda: self.said(self.old)))
        relay, before = self.server.speech, len(self.old.requests)
        self.services["tts_openai"] = {**self.at(self.old), "mode": "local", "command": ["serve"]}
        ref = self.server.tts_credentials["tts_openai"].ref
        ref.replace(ref.with_suffix(".revoked"))  # as the shell sets it aside
        self.change("openai_speech")
        self.assertIs(self.server.speech, relay)
        self.line("再说一句")
        self.assertTrue(wait_for(lambda: len(self.said(self.old)) == 2))
        self.assertEqual({request[3] for request in self.old.requests[before:]}, {None})

    def test_a_service_changed_while_another_character_is_tried_gets_no_key_but_its_own(self):
        """She has no voice there, so a trial, a test and the voice list each take the key and the address themselves."""
        server, credential = self.server, self.server.tts_credentials["tts_openai"]
        server.bindings.set("aster", openai_speech=None)
        server.bindings.set("birch", openai_speech=openai.VOICE)
        server.renew_voice()
        read, places = credential.get, [(self.old, "Bearer openai-key")]

        def replaced(key):
            """Another service in the settings, with a key of its own, as the shell does it."""
            credential.ref.replace(credential.revoked)
            self.change("openai_speech")
            self.assertEqual(self.request("POST", "/voice/token", {"service": "tts_openai", "token": key})[0], 200)

        for count, (method, path, body, first) in enumerate((method, path, body, first) for first in (True, False)
                for method, path, body in (("POST", "/voice/preview", {"character": "birch", "text": "你好", "tuning": EMPTY}),
                                           ("POST", "/voice/test", {}), ("GET", "/characters/birch/voice", None))):
            with self.subTest(path=path, changed="before" if first else "after"):
                key, changing = f"key-{count}", []

                def get():
                    if changing:
                        return read()
                    kept = None if first else read()
                    changing.append(threading.Thread(target=replaced, args=(key,)))
                    changing[0].start()
                    changing[0].join(0.5)
                    return read() if first else kept
                moved = self.service(openai.FakeService())
                places = [places[-1], (moved, f"Bearer {key}")]
                places[0][0].requests.clear()
                self.services["tts_openai"] = self.at(moved)
                with patch.object(credential, "get", get):
                    self.assertEqual(self.request(method, path, body)[0], 200)
                changing[0].join(5)
                for service, own in places:
                    self.assertLessEqual({request[3] for request in service.requests}, {own, None})

    def test_a_change_of_something_else_leaves_her_voice_alone(self):
        voice = self.server.voice
        self.services["tts_api"] = {"mode": "off"}
        self.change("openai_speech")
        self.assertEqual((self.server.voice, self.server.speech.token), (voice, "openai-key"))

    def test_the_player_can_accept_a_live_line_after_chat_even_when_the_voice_changes(self):
        chat, _ = self.line("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        for provider in ("openai_speech", "gsv_api"):
            with self.subTest(provider=provider):
                self.change(provider)
                relay = self.server.speech
                speech_id = support.say_line(relay, "live-test", FIRST)  # no chat turn of its own
                turns = wait_for(lambda: [m["turn_generation"] for m in (i["data"] for i in relay.lines.since(0))
                                          if m["event"] == "speech.begin" and m["speech_id"] == speech_id])
                self.assertEqual(turns, [chat["generation"]])
