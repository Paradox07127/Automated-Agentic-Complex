"""One turn_generation runs through the line, the look and the speech; a newer turn drops older results."""
import base64
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist, history_double  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.providers.gsv_cpp_proc import STARTING, STOPPED, GsvCppStatus  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402
from infra import plugins  # noqa: E402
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
        said = self.start_line("说个长的")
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
        self.start_line("你好")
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
        self.start_line("你好")
        self.assertTrue(wait_for(lambda: "complete" in self.relay_events(relay)))
        self.assertTrue(relay.busy())
        status, cut = self.cancel()
        self.assertEqual((status, cut["cancelled"]["speech"]), (202, True))
        self.assertFalse(relay.busy())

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
        first = self.start_line("一")
        self.lines_until_final(response)
        second = self.start_line("二")
        self.assertEqual(second["generation"], first["generation"] + 1)
        self.assertEqual(self.cancel(generation=first["generation"]),
                         (409, {"error": "stale_generation", "generation": second["generation"]}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual((events[-1]["line_id"], events[-1]["cancelled"]), (second["line_id"], False))
        self.assertTrue(wait_for(lambda: ("speak", second["line_id"], "一二。") in self.server.speech.calls))

    def test_a_stop_naming_a_line_cuts_it_before_its_context_is_built(self):
        conn, response = self.open_feed()
        first = self.start_line("一")
        self.lines_until_final(response)
        self.server.capture = CaptureManager(self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")),
                                             lambda: test_capture.CODE, None, vision=test_capture.FakeVision())
        status, said = self.request("POST", "/say", {"text": "看一下", "look": True})
        self.assertEqual(status, 202)
        [request] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "request"]
        self.assertEqual(self.server.capture.result(request["request_id"]), "pending")  # held before its context
        self.assertEqual(self.cancel(reason="client_cancel", line_id=first["line_id"]), (409, {"error": "stale_line"}))
        status, cut = self.cancel(reason="client_cancel", line_id=said["line_id"])
        self.assertEqual(status, 202, cut)
        self.assertTrue(cut["cancelled"]["line"])
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual((events[-1]["line_id"], events[-1]["cancelled"]), (said["line_id"], True))
        self.assertEqual([text for text, _ in self.server.mouth.calls], ["一"])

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

    def test_a_plug_in_action_s_line_names_its_plug_in_when_accepted(self):
        self.assertEqual(self.server.say("翻译", remember=False, plugin="alice.t.translate")[0], 202)
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        accepted = [i["data"] for i in self.server.feed.since(0) if i["event"] == "turn_accepted"]
        self.assertEqual([a.get("plugin") for a in accepted], ["alice.t.translate", None])

    def test_a_refused_say_leaves_the_announcements_and_the_line_it_answers_alone(self):
        server, said = self.server, []
        server.proactive = SimpleNamespace(said=lambda reply_to: said.append(reply_to), reset=lambda: None)
        reply_to = {"kind": "thought", "id": "t1"}
        mouth, history = server.mouth, server.history
        refusals = {"plugin_off": (lambda: patch.dict(plugins.resolved, screen_reading=False), {"look": True}),
                    "no_llm": (lambda: patch.object(server, "mouth", None), {}),
                    "conversation_not_active": (lambda: patch.object(
                        server, "history", SimpleNamespace(conversations=SimpleNamespace(active="c-now"))),
                        {"conversation_id": "c-old"})}
        for error, (refusing, extra) in refusals.items():
            with self.subTest(error), refusing():
                server._announce_slots["s1"] = (0.0, 1, "任务完成", "session_done", "P2")
                self.assertEqual(server.say("好", reply_to=reply_to, **extra)[1]["error"], error)
                self.assertEqual((list(server._announce_slots), said), (["s1"], []))
        self.assertEqual((server.mouth, server.history), (mouth, history))
        self.assertEqual(server.say("好", reply_to=reply_to)[0], 202)  # control
        self.assertTrue(wait_for(lambda: not server._live_lines))
        self.assertEqual((server._announce_slots, said), ({}, [reply_to]))

    def test_deny_with_two_pending_approvals_asks_which_one(self):
        self.server.broker.pending = lambda: [{"request_id": "a", "generation": 1}, {"request_id": "b", "generation": 1}]
        self.assertEqual(self.say("拒绝"), (409, {"error": "ambiguous_approval"}))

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

    def test_first_clause_goes_to_tts_while_the_model_still_streams(self):
        tts, relay = relay_for(self, tts_class=TimedTTS)
        self.server.speech = relay
        self.server.mouth = TimedMouth(["[intent:greet]你来了，管理员。", "今天的测试", "都过了。"], delay=0.4)
        self.start_line("你好")
        self.assertTrue(wait_for(lambda: len(tts.bodies) == 2 and not self.server._live_lines))
        self.assertLess(tts.times[0], self.server.mouth.times[-1])
        self.assertEqual([b["text"] for _, b in tts.bodies], ["你来了，管理员。", "今天的测试都过了。"])
        self.assertEqual({b["turn_id"] for _, b in tts.bodies}, {self.server._turn_trace["turn_id"]})
        # Control: a muted line sends nothing.
        self.assertEqual(self.say("静音")[0], 200)
        self.server.mouth = TimedMouth(["[intent:greet]你来了，管理员。", "今天的测试", "都过了。"], delay=0.1)
        self.start_line("你好")
        self.assertTrue(wait_for(lambda: self.server.mouth.calls and not self.server._live_lines))
        self.assertEqual(len(tts.bodies), 2)

    def speech_cancelled(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "speech_cancelled"]

    def test_mute_and_hiding_tell_events_the_utterance_they_cut(self):
        tts, relay = relay_for(self, segments=20, delay=0.05)
        self.server.speech = relay
        self.start_line("你好")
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

    def test_character_switch_aborts_the_model_stream(self):
        mouth = self.blocked_line()
        self.assertEqual(self.server.prepare_switch("birch")[0], 200)
        self.assertEqual(mouth.aborts, 1)
        self.assertTrue(wait_for(lambda: not self.server._mouth_lock.locked(), 1))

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

    def test_a_turn_with_her_voice_off_starts_no_engine(self):
        order = self.local_voice()
        self.server.character_voice_enabled = False
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(order, [])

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

    def test_a_cancel_of_the_old_generation_leaves_a_line_said_meanwhile_alone(self):
        server, main = self.server, threading.current_thread()
        rows = []
        server.history = history_double(rows)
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

    def test_each_clause_goes_to_tts_with_its_emotion(self):
        self.cues(["你好，管理员。[emotion:happy]构建通过了，", "[emotion:wor", "ried]可是测试失败了。"])
        self.assertEqual(self.server.speech.emotions, [None, "happy", "worried"])


class BreezeLineTest(test_server.FeedServerCase):
    """Local and remote Breeze can speak inline sounds without showing them or saving them in history."""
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
        self.server.history = history_double(rows)
        self.server.mouth = test_server.FakeMouth(chunks)
        conn, response = self.open_feed()
        self.start_line("你好")
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: rows))
        return ("".join(e["text_delta"] for e in events), [c[2] for c in relay.calls if c[0] == "speak"],
                rows[0]["reply"])

    def test_inline_sounds_reach_only_the_voice_while_on_under_breeze(self):
        chunks = ["[intent:greet]哈哈[笑]，你好呀管理员(la", "ugh)。今天[叹气]有点累。"]
        shown = "哈哈，你好呀管理员。今天有点累。"
        for engine in ("breeze_cpp", "breeze_api"):
            with self.subTest(provider=engine):
                self.assertEqual(self.line(chunks, engine),
                                 (shown, ["哈哈[笑]，你好呀管理员(laugh)。", "今天[叹气]有点累。"], shown))
        for engine, sounds in (("breeze_cpp", False), ("gsv_remote", True)):
            with self.subTest(provider=engine, sounds=sounds):
                self.assertEqual(self.line(chunks, engine, sounds), (shown, ["哈哈，你好呀管理员。", "今天有点累。"], shown))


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


if __name__ == "__main__":
    unittest.main()
