"""One turn_generation runs through the line, the look and the speech; a newer turn drops older results."""
import base64
import http.client
import json
from pathlib import Path
import sqlite3
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from brain.language import ReplyLanguage  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
import daemon.speech_control as agentd  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.providers.gsv_cpp_proc import STARTING, STOPPED, GsvCppStatus  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402
from live import provider  # noqa: E402
import test_capture  # noqa: E402
from test_live_session import ScriptedSession  # noqa: E402
import test_server  # noqa: E402
import test_speech  # noqa: E402
from support import serve_in_thread  # noqa: E402
from support import wait_for  # noqa: E402


class GatedTTS(test_speech.FakeTTS):
    """FakeTTS that sends nothing until the test sets its gate."""

    def __init__(self, **fake):
        super().__init__(**fake)
        self.gate = threading.Event()
        self.RequestHandlerClass = _GatedHandler


class _GatedHandler(test_speech._TTSHandler):
    def do_POST(self):
        self.server.gate.wait(5)
        super().do_POST()


class TimedTTS(test_speech.FakeTTS):
    """FakeTTS that notes when each request arrives."""

    def __init__(self, **fake):
        super().__init__(**fake)
        self.times = []
        self.RequestHandlerClass = _TimedHandler


class _TimedHandler(test_speech._TTSHandler):
    def do_POST(self):
        self.server.times.append(time.monotonic())
        super().do_POST()


class TimedMouth(test_server.FakeMouth):
    """FakeMouth that notes when each delta goes out."""

    def stream(self, text, context):
        self.times = []
        for chunk in super().stream(text, context):
            self.times.append(time.monotonic())
            yield chunk


class FlipMouth(test_server.FakeMouth):
    """FakeMouth that calls before_first as its stream starts, after the line's claim and before its first delta."""

    def __init__(self, chunks, before_first):
        super().__init__(chunks)
        self.before_first = before_first

    def stream(self, text, context):
        self.before_first()
        yield from super().stream(text, context)


class BlockedMouth(test_server.FakeMouth):
    """FakeMouth whose stream sends nothing until cancel_active aborts it, as a provider stream waits for its
    next delta."""

    def __init__(self):
        super().__init__(["这句不会说完。"])
        self.started, self.release, self.aborts, self.open = threading.Event(), threading.Event(), 0, False

    def stream(self, text, context):
        self.calls.append((text, context))
        self.open = True
        self.started.set()
        self.release.wait(5)
        self.open = False
        yield from self.chunks

    def cancel_active(self):
        """As Mouth.cancel_active: aborts the stream open now; with none open it does nothing."""
        if self.open:
            self.aborts += 1
            self.release.set()


class FakeEnsurer:
    def __init__(self):
        self.requests = 0

    def request(self):
        self.requests += 1


class StoppedProcesses:
    """A GsvCppProcesses double, stopped until start(), which adds "start" to order; it never turns ready."""

    def __init__(self, order):
        self.order, self.state = order, STOPPED

    def start(self):
        self.order.append("start")
        self.state = STARTING

    def stop(self):
        self.state = STOPPED

    close = stop

    def status(self):
        return GsvCppStatus(self.state, None, None, None, None, None, None)


class OrderedRelay(test_server.FakeRelay):
    """FakeRelay that adds "clause" to order per clause; a local voice's relay names her package."""
    character, package = "voice_a", None

    def __init__(self, order):
        super().__init__()
        self.order = order

    def add_clause(self, utterance_id, text, text_language=None, *, emotion=None):
        self.order.append("clause")
        return super().add_clause(utterance_id, text, text_language, emotion=emotion)


def relay_for(case,tts_class=test_speech.FakeTTS, clock=time.monotonic, **fake):
    tts = tts_class(**fake)
    serve_in_thread(tts)
    case.addCleanup(tts.server_close)
    case.addCleanup(tts.shutdown)
    return tts, SpeechRelay(f"http://127.0.0.1:{tts.server_port}", epoch=1, character="voice_a", language="zh",
                            clock=clock)



class TurnTest(test_server.FeedServerCase):
    request = test_server.SayTest.request
    say = test_server.SayTest.say
    lines_until_final = test_server.SayTest.lines_until_final
    collect = test_speech.SpeechRelayTest.collect

    def setUp(self):
        super().setUp()
        self.server.mouth = test_server.FakeMouth(["[intent:greet]好。"])
        self.server.character_agent = test_server.KernelLines(self.server)

    def cancel(self, **body):
        return self.request("POST", "/turn/cancel", {"reason": "barge_in", **body})

    def relay_events(self, relay):
        return [item["data"]["event"] for item in relay.lines.since(0)]

    def test_cancel_while_generating_ends_the_line_and_sends_no_speech(self):
        self.server.mouth = test_server.FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
        self.server.speech = test_server.FakeRelay()
        conn, response = self.open_feed()
        status, said = self.say("说个长的")
        self.next_event(response)
        status, cut = self.cancel()
        self.assertEqual(status, 202)
        self.assertEqual(cut["generation"], said["generation"] + 1)
        self.assertTrue(cut["cancelled"]["line"])
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertLess(len(events), 10)
        time.sleep(0.3)
        later = [i for i in self.server.feed.since(events[-1]["seq"]) if i["event"] == "line"]
        self.assertEqual(later, [])
        self.assertNotIn("speak", [c[0] for c in self.server.speech.calls])

    def test_cancel_before_first_audio_ends_the_stream_with_cancelled(self):
        tts, relay = relay_for(self, delay=0.3)
        self.server.speech = relay
        self.say("你好")
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        status, cut = self.cancel()
        self.assertEqual((status, cut["cancelled"]["speech"]), (202, True))
        lines = self.collect(relay, 1)
        self.assertEqual(lines[-1]["event"], "cancelled")
        self.assertNotIn("audio", [l["event"] for l in lines])
        time.sleep(0.8)  # FakeTTS would have sent its audio by now
        self.assertEqual(len(relay.lines.since(0)), len(lines))

    def test_cancel_while_playing_cuts_the_speech(self):
        tts, relay = relay_for(self, segments=4)
        self.server.speech = relay
        self.say("你好")
        self.assertTrue(wait_for(lambda: "complete" in self.relay_events(relay)))
        self.assertTrue(relay.busy())
        status, cut = self.cancel()
        self.assertEqual((status, cut["cancelled"]["speech"]), (202, True))
        self.assertFalse(relay.busy())

    def test_cancel_after_playback_cuts_nothing_but_bumps_the_generation(self):
        now = [0.0]
        tts, relay = relay_for(self, clock=lambda: now[0])
        self.server.speech = relay
        status, said = self.say("你好")
        self.assertTrue(wait_for(lambda: "complete" in self.relay_events(relay)))
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        now[0] = 100.0  # past the playback estimate
        self.assertEqual(self.cancel(), (202, {"generation": said["generation"] + 1,
                                              "cancelled": {"line": False, "speech": False, "observation": False}}))
        self.assertEqual(self.server.turn_generation, said["generation"] + 1)

    def test_a_character_line_stays_live_until_its_turn_settles(self):
        settled, live = self.server._turn_settled, []
        self.server._turn_settled = lambda *args, **kwargs: (live.append(bool(self.server._live_lines)),
                                                             settled(*args, **kwargs))
        self.say("你好")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(live, [True])

    def test_barge_in_wakes_local_voice_engine(self):
        woke = []
        self.server.voice = unittest.mock.Mock(wake=lambda: woke.append(True))
        self.server.muted = False
        self.assertEqual(self.cancel()[0], 202)
        self.assertEqual(woke, [True])

    def test_clause_splitter_follows_the_voice_under_auto_and_the_language_the_user_picked(self):
        from types import SimpleNamespace
        import daemon.turns as daemon_turns
        relay = test_server.FakeRelay()
        relay.language = "zh"
        self.server.speech = relay
        agent = self.server.character_agent
        agent.reply_language = ReplyLanguage("en", voice=lambda: relay.language)
        seen = []
        real_splitter = daemon_turns.ClauseSplitter
        for setting in ("auto", "en"):
            agent.settings = SimpleNamespace(snapshot=lambda setting=setting: {"reply_language": setting})
            agent.reply_language.observe(setting, "hello")
            with unittest.mock.patch.object(daemon_turns, "ClauseSplitter",
                                            side_effect=lambda lang, *rest: seen.append(lang) or real_splitter(lang, *rest)):
                self.say("hello")
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(seen, ["zh-Hans", "en"])

    def test_late_observation_is_refused_and_the_line_calls_no_model(self):
        self.server.capture = CaptureManager(self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")),
                                             lambda: test_capture.CODE, None, vision=test_capture.FakeVision())
        conn, response = self.open_feed()
        status, said = self.request("POST", "/say", {"text": "看一下", "look": True})
        self.assertEqual((status, said["command"]), (202, "look"))
        [request] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "request"]
        status, cut = self.cancel()
        self.assertEqual((status, cut["cancelled"]["observation"], cut["cancelled"]["line"]), (202, True, True))
        image = base64.b64encode(test_capture.png()).decode()
        self.assertEqual(self.request("POST", "/context/image", {"request_id": request["request_id"],
                                                                 "window_id": 2, "png_base64": image})[0], 404)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertEqual(self.server.mouth.calls, [])
        record = self.server.capture.observation(request["request_id"])
        self.assertEqual((record["status"], record["reason"]), ("cancelled", "turn_cancelled"))

    def test_shutdown_settles_pending_look_without_starting_model(self):
        capture = self.server.capture = CaptureManager(
            self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: test_capture.CODE, None,
            vision=test_capture.FakeVision())
        status, said = self.request("POST", "/say", {"text": "看一下", "look": True})
        self.assertEqual((status, said["command"]), (202, "look"))
        [request] = [item["data"] for item in self.server.feed.since(0) if item["event"] == "request"]
        request_id = request["request_id"]
        self.assertEqual(capture.result(request_id), "pending")

        self.server.shutdown_cleanly(timeout=1)

        self.assertEqual(capture.result(request_id), "cancelled")
        self.assertEqual(capture.image(request_id, 2, test_capture.png())[0], 404)
        self.assertFalse(self.server._live_lines)
        [line] = [item["data"] for item in self.server.feed.since(0) if item["event"] == "line"]
        self.assertEqual((line["line_id"], line["final"], line["cancelled"]), (said["line_id"], True, True))
        self.assertEqual(self.server.say("你好"), (503, {"error": "shutting_down"}))
        self.assertFalse(self.server.start_line("late-proactive", "你好"))
        self.assertEqual(self.server.mouth.calls, [])

    def test_stale_cancel_leaves_the_new_turn_alone(self):
        self.server.mouth = test_server.FakeMouth(["一", "二。"], delay=0.05)
        self.server.speech = test_server.FakeRelay()
        conn, response = self.open_feed()
        first = self.say("一")[1]
        self.lines_until_final(response)
        second = self.say("二")[1]
        self.assertEqual(second["generation"], first["generation"] + 1)
        self.assertEqual(self.cancel(generation=first["generation"]),
                         (409, {"error": "stale_generation", "generation": second["generation"]}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual((events[-1]["line_id"], events[-1]["cancelled"]), (second["line_id"], False))
        self.assertTrue(wait_for(lambda: ("speak", second["line_id"], "一二。") in self.server.speech.calls))

    def test_no_asr_result_keeps_the_old_speech_cancelled(self):
        tts, relay = relay_for(self, delay=0.3)
        self.server.speech = relay
        line_id = self.say("你好")[1]["line_id"]
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        self.assertEqual(self.cancel()[0], 202)
        self.collect(relay, 1)
        time.sleep(0.8)  # no /say follows: the user said nothing
        self.assertEqual(len(tts.bodies), 1)
        self.assertEqual(self.relay_events(relay)[-1], "cancelled")
        self.assertFalse(relay.busy())
        self.assertEqual(relay.interrupted(), line_id)

    def test_say_line_and_state_carry_the_generation(self):
        conn, response = self.open_feed()
        status, said = self.say("你好")
        self.assertEqual(status, 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual({e["generation"] for e in events}, {said["generation"]})
        status, state = self.request("GET", "/state")
        self.assertEqual(state["turn_generation"], said["generation"])
        self.assertEqual(self.say("再说一句")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.request("GET", "/state")[1]["turn_generation"], said["generation"] + 1)

    def test_regular_say_and_voice_never_enter_the_collaboration_session(self):
        opened = []
        registered = patch.dict(provider.PROVIDERS, {"scripted": lambda config: opened.append(ScriptedSession(config))
                                                     or opened[-1]})
        registered.start()
        self.addCleanup(registered.stop)
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"live_provider": "scripted"}), encoding="utf-8")
        self.server.privacy_config = str(config)
        accepted = lambda: [i for i in self.server.feed.since(0) if i["event"] == "turn_accepted"]  # noqa: E731
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server.live.start()[0], 200)
        self.addCleanup(self.server.live.stop)
        self.assertEqual(self.say("这个按钮是干什么的")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server.say("帮我操作，打印", source="voice")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(opened[0].texts, [])
        self.assertTrue(self.server.live.state()["on"])
        self.assertEqual(len(accepted()), 3)

    def test_stop_and_deny_only_intercept_when_active_or_pending(self):
        # Idle: "stop", "quiet", "deny", "拒绝" flow to the LLM instead of being intercepted.
        for text in ("停下", "stop", "quiet", "拒绝", "deny"):
            with self.subTest(idle_text=text):
                status, body = self.say(text)
                self.assertEqual(status, 202)
                self.assertNotIn("command", body)
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
        # When speech is playing, "quiet" / "停下" intercepts as stop.
        tts, relay = relay_for(self, segments=4)
        self.server.speech = relay
        self.say("你好")
        self.assertTrue(wait_for(lambda: "complete" in self.relay_events(relay)))
        self.assertTrue(relay.busy())
        self.assertEqual(self.say("quiet"), (200, {"command": "stop"}))
        self.assertFalse(relay.busy())
        # When an unambiguous approval is pending, "拒绝" intercepts as deny.
        self.server.broker.window = 5.0
        result = {}
        payload = {"hook_event_name": "PermissionRequest", "session_id": "A", "cwd": "/w",
                   "tool_name": "Bash", "tool_input": {"command": "ls"}}
        hook = threading.Thread(target=lambda: result.update(
            body=self.request("POST", "/hook/claude", payload, token=test_server.HOOK)[1]))
        hook.start()
        self.assertTrue(wait_for(lambda: self.request("GET", "/approvals")[1]["approvals"]))
        status, body = self.say("拒绝")
        hook.join(5)
        self.assertEqual((status, body["command"]), (200, "deny"))

    def test_deny_with_two_pending_approvals_asks_which_one(self):
        self.server.broker.pending = lambda: [{"request_id": "a", "generation": 1}, {"request_id": "b", "generation": 1}]
        self.assertEqual(self.say("拒绝"), (409, {"error": "ambiguous_approval"}))

    def test_a_side_line_delivers_only_after_the_line_delivering_before_it(self):
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        class HeldMouth(test_server.FakeMouth):
            def stream(self, text, context):
                if text == "前台":
                    entered.set()
                    release.wait(3)
                yield from super().stream(text, context)

        self.server.mouth = HeldMouth(["[intent:greet]好。"])
        status, foreground = self.say("前台")
        self.assertEqual(status, 202)
        self.assertTrue(entered.wait(2))
        self.server.character_agent.busy = lambda: True  # the foreground run works: new input is a side line
        status, side = self.say("顺便问一下")
        self.assertEqual(status, 202)
        finals = lambda: [i["data"]["line_id"] for i in self.server.feed.since(0)  # noqa: E731
                          if i["event"] == "line" and i["data"]["final"]]
        time.sleep(0.3)
        self.assertEqual(finals(), [])
        release.set()
        self.assertTrue(wait_for(lambda: len(finals()) == 2))
        self.assertEqual(finals(), [foreground["line_id"], side["line_id"]])

    def tasking(self):
        """Her run run-1 works (each new input is a side line) with real leases over test_desktop_guide's client."""
        from unittest.mock import patch
        from tool_gateway.desktop import DesktopLeases
        from tool_gateway.gateway import SessionKey
        import test_desktop_guide
        test_desktop_guide.Logged.log = []
        patcher = patch("tool_gateway.desktop.ComputerControlClient", side_effect=test_desktop_guide.Logged)
        patcher.start()
        self.addCleanup(patcher.stop)
        leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        self.server.character_agent.tools = SimpleNamespace(desktop=leases)
        self.server.character_agent.busy = lambda: True
        key = SessionKey("character", "run-1", "conv-1")
        leases.enter(key)
        return leases, key, test_desktop_guide.Logged

    def test_the_users_next_turn_ends_the_guide_she_waits_in_and_her_own_line_does_not(self):
        from character.guide import Guide
        leases, key, shell = self.tasking()
        guide, done = Guide(lambda event, data: None), []

        def follow():
            with leases.task("run-1"):
                done.append(leases.computer_call(key, "desktop_wait_user",
                    {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60}, timeout=60, guide=guide))
        waiting = threading.Thread(target=follow, daemon=True)
        waiting.start()
        self.assertTrue(wait_for(lambda: guide._pressed))
        self.server.start_line("own-1", "我自己想说一句", source="proactive")
        time.sleep(0.5)
        self.assertEqual(done, [], "her own line leaves the user's guide waiting")
        said = time.monotonic()
        self.assertEqual(self.say("算了，先不弄了")[0], 202)
        waiting.join(1)
        self.assertEqual(done, [{"outcome": "stopped"}])
        self.assertLess(time.monotonic() - said, 1)
        self.assertTrue(wait_for(lambda: "desktop_cancel" in shell.log))
        shell.log = []
        show = {"snapshot_id": "s0", "element_id": "3", "text": "再点这里"}
        self.assertEqual(leases.computer_call(key, "desktop_show", show, timeout=60, guide=guide)["error"]["code"], "stopped")
        self.assertEqual(shell.log, [])

    def test_the_users_next_turn_ends_her_own_wait_for_their_step_and_the_act_she_is_about_to_send(self):
        from character.guide import Guide
        from tool_gateway.gateway import SessionKey
        leases, key, shell = self.tasking()
        guide, done = Guide(lambda event, data: None), []
        wait = {"snapshot_id": "s0", "element_id": "3", "timeout_s": 60}
        waiting = threading.Thread(target=lambda: done.append(leases.call(key, "desktop_wait_user", wait, guide=guide)),
                                   daemon=True)
        waiting.start()
        self.assertTrue(wait_for(lambda: guide._pressed))
        self.assertEqual(self.say("算了，先不弄了")[0], 202)
        waiting.join(1)
        self.assertEqual(done, [{"outcome": "stopped"}])
        leases.release("run-1", "run_end")
        key = SessionKey("character", "run-2", "conv-1")
        leases.enter(key)
        going = threading.Event()

        class Going:
            def before_act(self, snapshot_id, element_id=None, client=None, point=None, is_current=lambda: True):
                going.set()
                deadline = time.monotonic() + 3
                while is_current() and time.monotonic() < deadline:
                    time.sleep(0.01)

            def after_act(self, ran=True):
                pass
        act = {"snapshot_id": "s0", "action": "press", "element_id": "3"}
        acting = threading.Thread(target=lambda: done.append(leases.call(key, "desktop_act", act, guide=Going())),
                                  daemon=True)
        acting.start()
        self.assertTrue(going.wait(2))
        shell.log = []
        self.assertEqual(self.say("等一下，我自己来")[0], 202)
        acting.join(1)
        self.assertEqual(done[-1]["error"]["code"], "stopped")
        self.assertNotIn("desktop_act", shell.log)

    def test_the_users_next_turn_refuses_the_next_act_of_her_desktop_task(self):
        leases, key, shell = self.tasking()
        act = {"snapshot_id": "s0", "action": "press", "element_id": "3"}
        with leases.task("run-1"):
            self.assertNotIn("error", leases.computer_call(key, "desktop_act", act, timeout=60))
            self.assertEqual(self.say("等一下，我自己来")[0], 202)
            self.assertEqual(leases.computer_call(key, "desktop_act", act, timeout=60)["error"]["code"], "stopped")
        self.assertEqual([method for method in shell.log if method != "desktop_cancel"], ["desktop_act"])

    def test_a_line_whose_cleanup_fails_still_frees_the_mouth(self):
        def failing():
            raise RuntimeError("window")
        self.server._window_changed = failing
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server._streaming_lines, 0)

    def test_turn_cancel_payload_and_auth(self):
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "boom"}),
                         (400, {"error": "invalid_payload"}))
        self.assertEqual(self.cancel(generation="1")[0], 400)
        self.assertEqual(self.cancel(generation=True)[0], 400)
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"}, token="events")[0], 401)
        # No mouth and no TTS: only the generation moves.
        self.server.mouth = None
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel", "generation": 0}),
                         (202, {"generation": 1, "cancelled": {"line": False, "speech": False,
                                                               "observation": False}}))

    def test_a_cancel_while_her_run_works_takes_that_run_off_the_users_desktop(self):
        from tool_gateway.desktop import DesktopLeases
        from tool_gateway.gateway import SessionKey
        import test_tool_gateway_desktop
        calls = test_tool_gateway_desktop.fake_bridge(self)
        leases = DesktopLeases(lambda: object(), lambda: None, lambda *args: None)
        self.server.character_agent.busy = lambda: True  # the run goes on: only her speech and her desktop work stop
        self.server.character_agent.tools = SimpleNamespace(desktop=leases)
        key = SessionKey("character", "run-1", "conv-1")
        leases.enter(key)
        self.assertEqual(leases.call(key, "desktop_status", {}), {"ready": True})
        status, cut = self.request("POST", "/turn/cancel", {"reason": "client_cancel"})
        self.assertEqual((status, cut["cancelled"]), (202, {"line": False, "speech": False, "observation": False}))
        self.assertTrue(wait_for(lambda: ("character:conv-1", "desktop_cancel") in calls))
        act = {"snapshot_id": "s1", "action": "press", "element_id": "3"}
        self.assertEqual(leases.call(key, "desktop_act", act)["error"]["code"], "stopped")
        self.assertNotIn(("character:conv-1", "desktop_act"), calls)

    def test_a_cancel_naming_a_line_cuts_only_while_that_line_streams_or_speaks(self):
        self.assertEqual(self.cancel(line_id="")[0], 400)
        self.assertEqual(self.cancel(line_id=7)[0], 400)
        self.assertEqual(self.cancel(line_id="x" * 65)[0], 400)
        self.server.mouth = test_server.FakeMouth(["一"] + ["二"] * 50, delay=0.05)
        conn, response = self.open_feed()
        said = self.say("说个长的")[1]
        self.next_event(response)
        self.assertEqual(self.cancel(line_id="earlier"), (409, {"error": "stale_line"}))
        self.assertEqual(self.server.turn_generation, said["generation"])
        status, cut = self.cancel(line_id=said["line_id"])
        self.assertEqual((status, cut["cancelled"]["line"]), (202, True))
        self.assertTrue(self.lines_until_final(response)[-1]["cancelled"])
        conn.close()

        self.server.mouth = test_server.FakeMouth(["好。"])
        tts, relay = relay_for(self, segments=4)
        self.server.speech = relay
        said = self.say("你好")[1]
        self.assertTrue(wait_for(lambda: "complete" in self.relay_events(relay) and not self.server._live_lines))
        self.assertEqual(self.cancel(line_id="earlier"), (409, {"error": "stale_line"}))
        self.assertTrue(relay.busy())
        status, cut = self.cancel(line_id=said["line_id"])
        self.assertEqual((status, cut["cancelled"]["speech"]), (202, True))
        self.assertEqual(self.cancel(line_id=said["line_id"]), (409, {"error": "stale_line"}))

    def test_first_clause_goes_to_tts_while_the_model_still_streams(self):
        tts, relay = relay_for(self, tts_class=TimedTTS)
        self.server.speech = relay
        self.server.mouth = TimedMouth(["[intent:greet]你来了，管理员。", "今天的测试", "都过了。"], delay=0.4)
        self.say("你好")
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2 and not self.server._live_lines))
        self.assertLess(tts.times[0], self.server.mouth.times[-1])
        self.assertEqual([b["text"] for _, b in tts.bodies], ["你来了，管理员。", "今天的测试都过了。"])
        self.assertEqual({b["turn_id"] for _, b in tts.bodies}, {self.server._turn_trace["turn_id"]})
        # Control: a muted line sends nothing.
        self.assertEqual(self.say("静音")[0], 200)
        self.server.mouth = TimedMouth(["[intent:greet]你来了，管理员。", "今天的测试", "都过了。"], delay=0.1)
        self.say("你好")
        self.assertTrue(wait_for(lambda: self.server.mouth.calls and not self.server._live_lines))
        self.assertEqual(len(tts.bodies), 2)

    def test_interrupt_policy_follows_the_source(self):
        tts, relay = relay_for(self)
        self.server.speech = relay
        self.say("你好")
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 1 and not self.server._live_lines))
        self.server.start_line("p1", "（主动搭话）")
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2 and not self.server._live_lines))
        self.server.gate.enabled = True
        self.server.announce({"ts": 1.0, "level": "P0", "kind": "dispatch_done", "headline": "codex 的任务完成了",
                              "project": "/repo", "session_id": None, "detail": None})
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 3))
        self.assertEqual([(b["text"], b["interrupt_policy"]) for _, b in tts.bodies],
                         [("好。", "immediate"), ("好。", "clause_end"), ("扣德克斯 的任务完成了", "clause_end")])
        self.assertEqual(tts.bodies[2][1]["turn_generation"], self.server.turn_generation)
        self.assertGreater(self.server.turn_generation, 0)

    def speech_cancelled(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]

    def test_turn_cancel_tells_events_speech_cancelled_with_the_new_generation(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        status, cut = self.cancel()  # nothing speaks
        self.assertEqual(status, 202)
        [event] = self.speech_cancelled()
        self.assertEqual({k: event[k] for k in ("session_epoch", "turn_generation", "speech_id", "reason")},
                         {"session_epoch": "1", "turn_generation": cut["generation"], "speech_id": None,
                          "reason": "client_cancel"})
        self.say("你好")
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        speech_id = tts.bodies[0][1]["speech_id"]
        status, cut = self.cancel()
        self.assertEqual((status, cut["cancelled"]["speech"]), (202, True))
        self.assertEqual([(e["turn_generation"], e["speech_id"]) for e in self.speech_cancelled()],
                         [(cut["generation"] - 2, None), (cut["generation"], speech_id)])
        # On the wire: `event: speech_cancelled`, the fields at the top level of data.
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", "/events?after=0", headers={"Authorization": f"Bearer {test_server.UI}"})
        response = conn.getresponse()
        events = []
        while len(events) < 2:
            event = self.next_event(response)
            if event["event"] not in ("intent", "clause_intent"):
                events.append(event)
        conn.close()
        self.assertEqual([e["event"] for e in events], ["speech_cancelled"] * 2)
        self.assertEqual(json.loads(events[1]["data"]),
                         {"seq": int(events[1]["id"]), "session_epoch": "1", "turn_generation": cut["generation"],
                          "speech_id": speech_id, "utterance_id": relay.utterance_of(speech_id),
                          "reason": "client_cancel"})

    def test_a_new_line_superseding_an_immediate_line_tells_events_speech_cancelled(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        self.say("你好")
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        old = self.server._voiced[1]
        status, said = self.say("再说一句")
        self.assertEqual(status, 202)
        [event] = self.speech_cancelled()
        self.assertEqual((event["reason"], event["turn_generation"], event["utterance_id"], event["speech_id"]),
                         ("superseded", said["generation"], old, tts.bodies[0][1]["speech_id"]))

    def test_a_new_line_superseding_a_proactive_line_tells_events_nothing(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        self.server.start_line("p1", "（主动搭话）")
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        self.assertEqual(self.server._voiced[2], "clause_end")
        self.say("再说一句")
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2))
        self.assertEqual(self.speech_cancelled(), [])

    def test_mute_and_hiding_tell_events_the_utterance_they_cut(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        self.say("你好")
        self.assertTrue(wait_for(lambda: "speech.begin" in self.relay_events(relay)))
        muted = self.server._voiced[1]
        self.assertEqual(self.say("静音")[0], 200)
        self.assertEqual(self.say("取消静音")[0], 200)
        self.server.start_line("p1", "（主动搭话）")
        self.assertTrue(wait_for(lambda: self.relay_events(relay).count("speech.begin") == 2))
        hidden = self.server._voiced[1]
        self.server.set_avatar(False, "user")
        self.assertEqual([(e["reason"], e["utterance_id"]) for e in self.speech_cancelled()],
                         [("client_cancel", muted), ("client_cancel", hidden)])
        self.assertNotIn(None, (muted, hidden))

    def blocked_line(self):
        """A line said whose model stream waits for its next delta; its BlockedMouth."""
        mouth = self.server.mouth = BlockedMouth()
        self.addCleanup(mouth.release.set)
        self.assertEqual(self.say("说个长的")[0], 202)
        self.assertTrue(mouth.started.wait(2))
        return mouth

    def test_stop_command_aborts_the_model_stream(self):
        mouth = self.blocked_line()
        self.assertEqual(self.say("停下")[0], 200)
        self.assertEqual(mouth.aborts, 1)
        self.assertTrue(wait_for(lambda: not self.server._mouth_lock.locked(), 1))

    def test_typed_input_aborts_the_old_model_stream(self):
        mouth = self.blocked_line()
        self.assertEqual(self.say("再说一句")[0], 202)
        self.assertEqual(mouth.aborts, 1)
        self.assertTrue(wait_for(lambda: not self.server._live_lines and not self.server._mouth_lock.locked(), 1))

    def test_character_switch_aborts_the_model_stream(self):
        mouth = self.blocked_line()
        self.assertEqual(self.server.prepare_switch("birch")[0], 200)
        self.assertEqual(mouth.aborts, 1)
        self.assertTrue(wait_for(lambda: not self.server._mouth_lock.locked(), 1))

    def test_barge_in_warms_the_tts_unless_muted(self):
        ensurer = self.server.tts_ensurer = FakeEnsurer()
        self.assertEqual(self.cancel()[0], 202)
        self.assertEqual(ensurer.requests, 1)
        muted = self.server.tts_ensurer = FakeEnsurer()
        self.assertEqual(self.say("静音")[0], 200)
        self.assertEqual(self.cancel()[0], 202)
        self.assertEqual(muted.requests, 0)

    def local_voice(self):
        """A local engine's EngineVoice on stopped processes, as server.voice and its relay as server.speech; the list
        it returns gets "start" when the processes start, "warm" when the warm-up line runs and "clause" per clause."""
        order = []
        processes = StoppedProcesses(order)
        relay = OrderedRelay(order)
        relay.engine = SimpleNamespace(provider="gsv_cpp", wire_provider="local-gsv", warm=lambda *voice: order.append("warm"))
        voice = EngineVoice(relay, base=SimpleNamespace(state=lambda: SimpleNamespace(name="ready")),
                            processes=processes)
        self.addCleanup(voice.close)
        self.server.voice, self.server.speech = voice, relay
        return order

    def test_a_voiced_turn_starts_the_stopped_engine_and_its_warm_up_before_the_first_clause(self):
        order = self.local_voice()
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: "clause" in order and "warm" in order))
        self.assertEqual(order[0], "start", order)

    def test_a_turn_with_her_voice_off_starts_no_engine(self):
        order = self.local_voice()
        self.server.character_voice_enabled = False
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(order, [])

    def test_a_voiced_proactive_line_wakes_the_engine_and_a_text_only_one_does_not(self):
        wakes = []
        self.server.voice.wake = lambda: wakes.append(1)
        self.server.start_line("p1", "（主动搭话）")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(len(wakes), 1)
        self.server.character_voice_enabled = False
        self.server.start_line("p2", "（主动搭话）")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(len(wakes), 1)

    def test_barge_in_cuts_a_proactive_line_at_once(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        self.server.start_line("p1", "（主动搭话）")
        self.assertTrue(wait_for(lambda: "audio" in self.relay_events(relay)))
        self.assertEqual(tts.bodies[0][1]["interrupt_policy"], "clause_end")
        self.assertEqual(self.cancel()[0], 202)
        lines = self.collect(relay, 1)
        self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "client_cancel"))
        self.assertLess(len(lines), 30)

    def test_a_proactive_line_that_fails_its_delivery_check_is_never_voiced(self):
        tts, relay = relay_for(self)
        self.server.speech = relay
        rows = []
        self.server.history = SimpleNamespace(record=lambda **row: rows.append(row), conversations=SimpleNamespace(active=None))
        for holds in (False, True):
            with self.subTest(holds=holds):
                still, checked, sent = [True], [], len(tts.bodies)
                self.server.mouth = FlipMouth(["好久", "没动了。"], lambda: still.__setitem__(0, holds))
                recheck = lambda: checked.append(still[0]) or still[0]
                line_id = f"p-{holds}"
                self.assertTrue(self.server.claim_line(line_id, "（主动搭话）", recheck))
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
                time.sleep(0.2)  # a clause sent to TTS would have arrived by now
                self.assertEqual(checked, [True, holds])  # before the kernel runs, then before its first text
                lines = [i["data"] for i in self.server.feed.since(0)
                         if i["event"] == "line" and i["data"]["line_id"] == line_id]
                self.assertEqual((lines[-1]["final"], lines[-1]["cancelled"], rows[-1]["turn_id"], rows[-1]["state"]),
                                 (True, not holds, line_id, "completed" if holds else "cancelled"))
                self.assertEqual([b["text"] for _, b in tts.bodies[sent:]], ["好久没动了。"] if holds else [])
                self.assertEqual("".join(line["text_delta"] for line in lines), "好久没动了。" if holds else "")

    def test_a_line_shown_only_as_text_that_fails_its_delivery_check_shows_none_of_its_text(self):
        self.server.speech = None
        self.server.mouth = test_server.FakeMouth(["好久", "没动了。"])
        checked = []
        # It holds before the kernel runs, and no longer at the line's delivery.
        recheck = lambda: checked.append(1) or len(checked) == 1  # noqa: E731
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）", recheck))
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line" and i["data"]["line_id"] == "p-1"]
        self.assertEqual(([line["text_delta"] for line in lines if line["text_delta"]], lines[-1]["cancelled"], len(checked)),
                         ([], True, 2))

    def test_user_now_hears_of_a_turn_after_the_switch_lock_is_let_go(self):
        """user_now's subscribers claim lines (_slot_lock, then _switch_lock), as another thread's claim may meanwhile:
        the turn holding _switch_lock while it tells user_now deadlocks the two."""
        from unittest.mock import patch
        blocked = []

        def user_turn(live):
            claim = threading.Thread(target=self.server.claim_line, args=("back-1", "（回来了）"), daemon=True)
            claim.start()
            claim.join(1)
            blocked.append(claim.is_alive())
        with patch.object(self.server.user_now, "user_turn", user_turn):
            self.assertEqual(self.say("你好")[0], 202)
        self.assertEqual(blocked, [False])

    def test_a_line_cancelled_by_its_delivery_check_leaves_the_mouth_window(self):
        _, relay = relay_for(self)
        self.server.speech = relay

        class WindowMouth(test_server.FakeMouth):
            """Appends the turn once its stream finishes, as the real mouth does."""
            history = []

            def stream(self, text, context):
                yield from super().stream(text, context)
                self.turn = [{"role": "user", "content": text}, {"role": "assistant", "content": "好久没动了。"}]
                self.history.append(self.turn)

        self.server.mouth = WindowMouth(["好久没动了。"])
        self.assertTrue(self.server.claim_line("p-window", "（主动搭话）", lambda: False))
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server.mouth.history, [])

    def test_a_line_cancelled_for_a_changed_fact_takes_only_itself_out_of_the_mouth_window(self):
        self.server.speech = test_server.FakeRelay()
        reads = []
        # The first read is the text the second line used; every later one sees the correction.
        self.server.memory = SimpleNamespace(
            text=lambda fact_id: reads.append(fact_id) or ("我养了一只狗" if len(reads) > 1 else "我养了一只猫"),
            touch=lambda fact_ids: None, record_uses=lambda used, line_id, mode: None)

        class FactMouth(test_server.FakeMouth):
            """Appends the turn once its stream finishes; injects the fact for 猫."""

            def __init__(self, chunks):
                super().__init__(chunks)
                self.history = []

            def pick_facts(self, query, derived=False, character_id=None):
                facts = [{"fact_id": "f1", "version": 1}] if "猫" in query else []
                return {"trusted": facts, "low_trust": []}

            def stream(self, text, context):
                yield from super().stream(text, context)
                self.turn = [{"role": "user", "content": text}, {"role": "assistant", "content": "好。"}]
                self.history.append(self.turn)

        mouth = self.server.mouth = FactMouth(["[intent:greet]好。"])
        for text in ("你好", "我的猫"):
            self.assertEqual(self.say(text)[0], 202)
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        finals = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line" and i["data"]["final"]]
        self.assertEqual([final["error"] for final in finals], [None, "memory_changed"])
        self.assertEqual([user["content"] for user, _ in mouth.history], ["你好"])

    def test_client_cancel_drops_the_slotted_announcements(self):
        self.server.gate.enabled = True
        relay = self.server.speech = test_server.FakeRelay()
        relay.playing = True
        self.server.announce({"ts": 1.0, "level": "P1", "kind": "gate_fail", "headline": "A 门禁失败",
                              "project": "/repo", "session_id": "A", "detail": None})
        self.assertTrue(self.server._announce_slots)
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
        relay.playing = False
        self.server._announce_due()
        self.assertEqual([call for call in relay.calls if call[0] == "speak"], [])

    def test_a_stop_or_a_switch_cancels_the_pending_look_and_new_input_keeps_it(self):
        capture = self.server.capture = CaptureManager(
            self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: test_capture.CODE, None,
            vision=test_capture.FakeVision())
        cancelled, real = [], capture.cancel
        capture.cancel = lambda request_id, reason: cancelled.append(request_id) or real(request_id, reason)

        def drain_lines():
            self.server.cancel_turn("client_cancel")
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.addCleanup(drain_lines)

        def requests():
            return [i["data"]["request_id"] for i in self.server.feed.since(0) if i["event"] == "request"]
        # The switch goes last: an open switch refuses every /say after it.
        cuts = (("new_input", lambda: self.request("POST", "/say", {"text": "看一下", "look": True})),
                ("stop", lambda: self.say("停下")),
                ("switch", lambda: self.server.prepare_switch("birch")))
        for name, cut in cuts:
            with self.subTest(cut=name):
                self.assertEqual(self.request("POST", "/say", {"text": "看一下", "look": True})[1].get("command"), "look")
                pending = requests()[-1]
                cut()
                if name == "new_input":  # its image still comes in (test_capture: each look waits for its own)
                    self.assertNotIn(pending, cancelled)
                    self.assertEqual(capture.result(pending), "pending")
                else:
                    self.assertEqual(cancelled[-1:], [pending])

    def test_stale_look_does_not_read_capture(self):
        for initially_stale in (True, False):
            with self.subTest(initially_stale=initially_stale):
                cancel = threading.Event()
                reads = []
                if initially_stale:
                    cancel.set()

                def result(request_id):
                    reads.append(request_id)
                    return "pending"

                self.server.capture = SimpleNamespace(
                    share_text=False, vision=None, result=result,
                    observation=lambda _: self.fail("a stale look accessed observation data"))
                waited = self.server._await_look("view-1", cancel, self.server.turn_generation, lambda _: cancel.set())
                self.assertEqual(waited, "view-1")
                self.assertEqual(reads, [] if initially_stale else ["view-1"])

    def test_a_turn_cancelled_during_its_look_saves_no_name(self):
        self.server.capture = CaptureManager(
            self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: test_capture.CODE, None,
            vision=test_capture.FakeVision())
        heard = []
        self.server.character_agent.memory_pipeline.heard = lambda text, line_id: heard.append(text)

        def cancelled_look(wait, cancel, generation, waiter):
            self.server.cancel_turn("client_cancel", generation)
            return wait
        self.server._await_look = cancelled_look
        self.assertEqual(self.request("POST", "/say", {"text": "叫我阿岚", "look": True})[1].get("command"), "look")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(heard, [])

    def test_a_cancel_of_the_old_generation_leaves_a_line_said_meanwhile_alone(self):
        server, main = self.server, threading.current_thread()
        rows = []
        server.history = SimpleNamespace(record=lambda **row: rows.append(row), conversations=SimpleNamespace(active=None))
        turn_lock, announce_lock = server._turn_lock, server._announce_lock
        settled, said = threading.Event(), []  # settled: the /say returned, or waits for the turn lock

        def say():
            said.append(server.say("你好"))
            settled.set()
        sayer = threading.Thread(target=say, daemon=True)

        class TurnLock:
            def __enter__(lock):
                if not turn_lock.acquire(blocking=False):
                    if threading.current_thread() is sayer:
                        settled.set()
                    turn_lock.acquire()

            def __exit__(lock, *exc):
                turn_lock.release()

        class AnnounceLock:
            """The barge-in's slot clearing runs the /say first, from a thread of its own."""
            armed = True

            def __enter__(lock):
                if lock.armed and threading.current_thread() is main:
                    lock.armed = False
                    sayer.start()
                    settled.wait(5)
                announce_lock.acquire()

            def __exit__(lock, *exc):
                announce_lock.release()
        server._turn_lock, server._announce_lock = TurnLock(), AnnounceLock()
        generation = server.turn_generation
        self.assertEqual(server.cancel_turn("barge_in", generation)[:2], ("cancelled", generation + 1))
        sayer.join(5)
        [(status, body)] = said
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not server._live_lines))
        [final] = [i["data"] for i in server.feed.since(0)
                   if i["event"] == "line" and i["data"]["line_id"] == body["line_id"] and i["data"]["final"]]
        self.assertFalse(final["cancelled"])
        self.assertEqual(rows[-1]["state"], "completed")

    def test_a_store_error_reading_the_conversation_is_logged_and_the_line_goes_on(self):
        class Conversations:
            @property
            def active(self):
                raise sqlite3.OperationalError("disk I/O error")
        rows = []
        self.server.history = SimpleNamespace(record=lambda **row: rows.append(row), conversations=Conversations())
        with self.assertLogs("daemon.turns", "ERROR") as logs:
            self.assertEqual(self.server.say("你好")[0], 202)
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
            self.server.start_line("p1", "（主动搭话）")
            self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(sum("disk I/O error" in line for line in logs.output), 2)
        self.assertEqual([(row["conversation_id"], row["state"]) for row in rows], [(None, "completed")] * 2)

    def test_await_look_polls_adaptively_and_tracks_fallback_image_request(self):
        from daemon import turns as daemon_turns
        pauses = []
        polls = 0
        fallback_asked = []

        def result(request_id):
            nonlocal polls
            if request_id == "text-1":
                polls += 1
                return "pending" if polls <= 3 else "unavailable"
            return "ready"

        def observation(request_id):
            if request_id == "text-1":
                return {"mode": "text", "reason": "ax_empty", "window_id": 77}
            return {"mode": "image", "reason": None, "window_id": 77}

        def look(window_id=None, mode="text"):
            fallback_asked.append((window_id, mode))
            return 202, {"request_id": "img-1", "status": "pending"}

        self.server.capture = SimpleNamespace(
            share_text=False, vision=None, cancel=lambda *_: False,
            result=result, observation=observation, look=look)
        self.server._look = "text-1"
        cancel = threading.Event()
        waited = self.server._await_look("text-1", cancel, self.server.turn_generation,
                                         lambda interval: pauses.append(interval))
        self.assertEqual(waited, "img-1")
        self.assertEqual(fallback_asked, [(77, "image")])
        self.assertEqual(self.server._look, "img-1")
        self.assertEqual(pauses, [daemon_turns.LOOK_POLL_MIN, daemon_turns.LOOK_POLL_MIN * 2,
                                  daemon_turns.LOOK_POLL_MIN * 4])

    def test_cancelled_turn_skips_guide_observe_and_prepare(self):
        capture = self.server.capture = CaptureManager(
            self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")),
            lambda: test_capture.CODE, None, vision=test_capture.FakeVision(), share_text=True)
        observed = []
        prepared = []
        self.server.guide.observe = lambda target: (observed.append(target), (None, {"reason": "no_client"}))[1]
        real_prepare = self.server.character_agent.prepare

        def spy_prepare(*args, **kwargs):
            prepared.append(args[0])
            return real_prepare(*args, **kwargs)
        self.server.character_agent.prepare = spy_prepare

        # Cancel during _await_look: prepare is never called, yet the line settles cancelled.
        def cancel_during_look(wait, cancel, generation, waiter):
            self.server.cancel_turn("client_cancel", generation)
            return wait
        self.server._await_look = cancel_during_look
        conn, response = self.open_feed()
        status, body = self.request("POST", "/say", {"text": "看一下", "look_window": {"window_id": 2, "pid": 7}})
        self.assertEqual(status, 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual((events[-1]["line_id"], events[-1]["cancelled"]), (body["line_id"], True))
        self.assertEqual(prepared, [])
        self.assertEqual(len(observed), 1)

        # Already stale before _run_character_line starts: skips guide.observe and prepare too.
        observed.clear()
        cancel = threading.Event()
        cancel.set()
        trace = self.server._open_trace("stale-1", self.server.turn_generation, "text", "看一下")
        self.server._run_character_line("stale-1", "看一下", cancel, self.server.turn_generation,
                                        source="text", trace=trace, controls={"pid": 7, "window_id": 2})
        self.assertEqual(observed, [])
        self.assertEqual(prepared, [])
        self.assertEqual(trace["line_state"], "cancelled")
        self.assertNotIn(cancel, self.server._live_lines)
        self.assertIsNotNone(capture)

    def test_side_line_streams_before_prepare_finishes(self):
        from character_agent.presentation import PreparedReply
        release = threading.Event()
        self.addCleanup(release.set)

        def streaming_side_prepare(line_id, text, cancel, generation, source, trace, **kwargs):
            self.assertTrue(kwargs.get("side"))
            self.assertIsNotNone(getattr(cancel, "answer", None))
            cancel.answer.delta("马上", item_id="side-1", final=True)
            release.wait(5)
            cancel.answer.delta("就好。", item_id="side-1", final=True)
            return PreparedReply(self.server.mouth, "马上就好。", "fake", final_item_id="side-1")

        self.server.mouth.max_turns = 10
        self.server.character_agent.busy = lambda: True
        self.server.character_agent.prepare = streaming_side_prepare
        conn, response = self.open_feed()
        status, body = self.say("进度怎么样")
        self.assertEqual(status, 202)
        first = lambda: [i["data"] for i in self.server.feed.since(0)  # noqa: E731
                         if i["event"] == "line" and i["data"]["line_id"] == body["line_id"] and i["data"]["text_delta"]]
        self.assertTrue(wait_for(lambda: any("马上" in e["text_delta"] for e in first())),
                        "first delta must stream before prepare finishes")
        self.assertFalse(any(e["final"] for e in first()))
        release.set()
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual("".join(e["text_delta"] for e in events), "马上就好。")
        self.assertEqual(events[-1].get("final_item_id"), "side-1")
        self.assertEqual(events[-1]["lane"], "side")

    def test_voiced_say_warms_tts_ensurer_before_prepare_and_text_only_does_not(self):
        ensurer = self.server.tts_ensurer = FakeEnsurer()
        seen = []
        real_prepare = self.server.character_agent.prepare

        def spy_prepare(*args, **kwargs):
            seen.append(ensurer.requests)
            return real_prepare(*args, **kwargs)
        self.server.character_agent.prepare = spy_prepare
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertGreaterEqual(seen[0], 1, "tts_ensurer.request must fire before prepare runs")

        silent = self.server.tts_ensurer = FakeEnsurer()
        self.server.character_voice_enabled = False
        self.assertEqual(self.say("静音测试")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(silent.requests, 0)


class ClauseEmotionTest(test_server.FeedServerCase):
    """Each clause_intent carries the reply's latest [emotion:x] at or before its clause's end, else null."""
    say, request = test_server.SayTest.say, test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final
    line, clause_intents = test_server.ClauseIntentTest.line, test_server.ClauseIntentTest.clause_intents

    def setUp(self):
        super().setUp()
        self.server.speech = test_server.FakeRelay()

    def cues(self, chunks):
        _, events = self.line(chunks)
        for event in events:
            self.assertEqual(c1.check_message(event), [])
        return [(e["clause_id"], e["intent"], e["emotion"]) for e in events]

    def test_a_feeling_change_sends_the_clause_with_the_new_emotion(self):
        self.assertEqual(self.cues(["[intent:greet][emotion:happy]你好，管", "理员。[emotion:wor", "ried]可是构建失败了。"]),
                         [("u1.c0", "greet", "happy"), ("u1.c1", "greet", "worried")])

    def test_an_emotion_without_an_intent_still_emits_clause_intent_in_voiced_and_text_only_modes(self):
        self.assertEqual(self.cues(["[emotion:happy]太好了！明天见。"]), [("u1.c0", "none", "happy")])
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.cues(["[emotion:happy]太好了！"]), [("u1.c0", "none", "happy"), (None, "none", "happy")])

    def test_each_clause_goes_to_tts_with_its_emotion(self):
        self.cues(["你好，管理员。[emotion:happy]构建通过了，", "[emotion:wor", "ried]可是测试失败了。"])
        self.assertEqual(self.server.speech.emotions, [None, "happy", "worried"])

    def test_a_clause_before_any_emotion_marker_carries_null(self):
        self.assertEqual(self.cues(["[intent:greet]你好，管理员。[intent:explain][emotion:serious]今天先看构建。"]),
                         [("u1.c0", "greet", None), ("u1.c1", "explain", "serious")])

    def test_an_emotion_holds_for_the_clauses_after_it(self):
        self.assertEqual(self.cues(["[intent:greet][emotion:calm]你好，管理员。[intent:explain]今天先看构建。"]),
                         [("u1.c0", "greet", "calm"), ("u1.c1", "explain", "calm")])

    def test_a_line_shown_only_as_text_carries_its_first_emotion(self):
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.cues(["[intent:greet][emotion:shy]你好，管理员。[emotion:happy]今天先看构建。"]),
                         [(None, "greet", "shy")])

    def test_a_line_shown_only_as_text_gets_the_same_cue_however_its_text_arrives(self):
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.cues(["[intent:greet]你好，管理员。[emotion:happy]今天先看构建。"]),
                         [(None, "greet", None)])
        self.assertEqual(self.cues(["[intent:greet]你好，管理员。", "[emotion:happy]今天先看构建。"]),
                         [(None, "greet", None)] * 2)

    def test_a_line_shown_only_as_text_sends_an_intent_that_comes_after_its_first_emotion(self):
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.cues(["[emotion:happy]好的，我这就来。[intent:greet]我们开始吧。"]),
                         [(None, "greet", "happy")])
        self.assertEqual(self.cues(["[emotion:happy]好的，我这就来。", "[intent:greet]我们开始吧。"])[1:],
                         [(None, "none", "happy"), (None, "greet", "happy")])


class BreezeLineTest(test_server.FeedServerCase):
    """Under breeze_cpp a line's clauses end where its emotion changes, and its inline sounds reach the voice while the
    setting is on; the user reads none of them."""
    say, request = test_server.SayTest.say, test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final

    def line(self, chunks, provider, sounds=True):
        """(the text shown, [the text of each clause sent to TTS], the reply the history keeps)."""
        relay = self.server.speech = test_server.FakeRelay()
        relay.engine = SimpleNamespace(provider=provider, wire_provider="x")
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"voice_inline_sounds": sounds}), encoding="utf-8")
        self.server.privacy_config = config
        rows = []
        self.server.history = SimpleNamespace(record=lambda **row: rows.append(row),
                                              conversations=SimpleNamespace(active=None))
        self.server.mouth = test_server.FakeMouth(chunks)
        conn, response = self.open_feed()
        self.say("你好")
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: rows))
        return ("".join(e["text_delta"] for e in events), [c[2] for c in relay.calls if c[0] == "speak"],
                rows[0]["reply"])

    def test_a_clause_ends_where_the_emotion_changes(self):
        chunks = ["[intent:greet][emotion:happy]好啊[emotion:worried]不过构建失败了。"]
        self.assertEqual(self.line(chunks, "breeze_cpp")[1], ["好啊", "不过构建失败了。"])
        self.assertEqual(self.server.speech.emotions, ["happy", "worried"])
        self.assertEqual(self.line(chunks, "gsv_remote")[1], ["好啊不过构建失败了。"])

    def test_inline_sounds_reach_only_the_voice_while_on_under_breeze(self):
        chunks = ["[intent:greet]哈哈[笑]，你好呀管理员(la", "ugh)。今天[叹气]有点累。"]
        shown = "哈哈，你好呀管理员。今天有点累。"
        for provider in ("breeze_cpp", "breeze_api"):
            with self.subTest(provider=provider):
                self.assertEqual(self.line(chunks, provider),
                                 (shown, ["哈哈[笑]，你好呀管理员(laugh)。", "今天[叹气]有点累。"], shown))
        for provider, sounds in (("breeze_cpp", False), ("gsv_remote", True)):
            with self.subTest(provider=provider, sounds=sounds):
                self.assertEqual(self.line(chunks, provider, sounds), (shown, ["哈哈，你好呀管理员。", "今天有点累。"], shown))


class LateSpeechTest(unittest.TestCase):
    collect = test_speech.SpeechRelayTest.collect

    def test_lines_arriving_after_the_generation_moved_are_dropped(self):
        tts, relay = relay_for(self, tts_class=GatedTTS)
        relay.generation = 1
        relay.speak("t1", "你好", generation=1)
        relay.generation = 2
        tts.gate.set()
        self.assertTrue(relay._current.done.wait(5))
        self.assertEqual(relay.lines.since(0), [])
        self.assertFalse(relay.busy())
        # Control: an announcement has no generation and is never compared.
        relay.speak("announce-1", "你好")
        self.assertEqual(self.collect(relay, 1)[-1]["event"], "complete")

    def test_stream_cut_mid_way_ends_as_superseded(self):
        tts, relay = relay_for(self, delay=0.2)
        relay.generation = 1
        relay.speak("t1", "你好", generation=1)
        self.assertTrue(wait_for(lambda: relay.lines.since(0)))
        relay.generation = 2
        lines = self.collect(relay, 1)
        self.assertEqual([l["event"] for l in lines], ["speech.begin", "cancelled"])
        self.assertEqual(lines[-1]["reason"], "superseded")


if __name__ == "__main__":
    unittest.main()
