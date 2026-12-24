"""T1 in the server: one typed turn can be followed from its input to the TTS; a cut turn shows its cancel."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Message  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.facing_decisions import GLANCE_LEASE  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import HANG, budget_store, until  # noqa: E402
from models.usage import UsageMeter  # noqa: E402
import test_character_agent_integration  # noqa: E402
import test_server  # noqa: E402
from test_server import EVENTS, Script, ScriptedMouth  # noqa: E402
from test_turn import wait_for  # noqa: E402
from support import give_stores, validate_stream  # noqa: E402

REPLY = ["[intent:greet]你来了", "，管理员。"]
# A turn of the mouth double; the character agent's context and model span are HarnessTurnTest's.
CHAIN = ["input.received", "line.parsed", "turn.settled"]


class TraceServerCase(test_server.FeedServerCase):
    request, lines_until_final = test_server.SayTest.request, test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.data = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.data.cleanup)
        self.db = Path(self.data.name) / "agentd.sqlite"
        give_stores(self, self.server, self.data.name)
        self.server.events_token = EVENTS
        self.use_mouth(REPLY)

    def use_mouth(self, chunks, delay=0.0):
        self.server.mouth = ScriptedMouth(Script(chunks, delay), character="aster")

    def use_attention(self):
        self.server.attention = AttentionStore(Path(self.data.name) / "attention.sqlite",
                                               Blacklist(Path(self.data.name) / "blacklist.json"))

    def line(self, text, **extra):
        conn, response = self.open_feed()
        status, body = self.request("POST", "/say", {"text": text, "source": "text", **extra})
        self.assertEqual(status, 202)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        return body

    def only_turn(self):
        status, body = self.request("GET", "/trace/turns")
        self.assertEqual(status, 200)
        [turn] = body["turns"]
        return turn

    def events(self, trace_id, with_text=False):
        status, body = self.request("GET", f"/trace/turns/{trace_id}{'?with_text=1' if with_text else ''}")
        self.assertEqual(status, 200)
        self.assertEqual(validate_stream(body["events"]), [])
        return body["events"]

    def of(self, events, kind):
        return [e for e in events if e["kind"] == kind]


class TraceEndpointTest(TraceServerCase):
    def test_one_read_gives_all_the_turns_it_names(self):
        for text in ("你好", "今天如何", "再见"): self.line(text)
        ids = [turn["turn_id"] for turn in self.request("GET", "/trace/turns")[1]["turns"]]
        status, body = self.request("GET", f"/trace/turns?turn_id={ids[0]}&turn_id={ids[2]}")
        self.assertEqual((status, [turn["turn_id"] for turn in body["turns"]]), (200, [ids[0], ids[2]]))

    def test_the_player_s_receipts_of_each_line_are_one_span_in_its_turn_s_trace(self):
        speech = self.server.speech = Mock()
        speech.receipt.return_value, speech.added_as.side_effect = (True, None), lambda speech_id: speech_id
        speech.clause_of.side_effect, speech.turn_of.return_value = {"s1": "c1"}.get, "announce-1"
        speech.utterance_of.return_value, speech.clause_ref.return_value, speech.utterance.return_value = "u1", None, []
        speech.busy.return_value = speech.was_cut.return_value = False
        self.server.speech_readers = 0
        trace = self.server._open_trace("announce-1", 1, "text", "你好")
        for speech_id in ("s1", "s2", "s3"):
            self.server._speech_requested(trace, speech, speech_id, "announce-1", "你好")
        for speech_id, state, reason in (
                ("s1", "started", None), ("s1", "buffering", None), ("s1", "resumed", None), ("s1", "degraded", "late"), ("s1", "ended", None),
                ("s1", "ended", None), ("s2", "started", None), ("s2", "interrupted", "stalled"), ("s3", "failed", "no_device"), ("other", "started", None)):
            self.server.playback(speech_id, state, 0, 48000, reason)
        played = [e for e in self.events(trace["trace_id"]) if e["kind"].startswith("playback.")]
        self.assertEqual([(e["kind"][9:], e["status"], e["attrs"]) for e in played], [
            *[(kind, "ok", {"speech_id": "s1", "clause_id": "c1"}) for kind in ("started", "buffering", "resumed")],
            ("degraded", "ok", {"speech_id": "s1", "clause_id": "c1", "reason": "late"}),
            ("ended", "ok", {"speech_id": "s1", "clause_id": "c1"}),
            ("started", "ok", {"speech_id": "s2", "clause_id": None}),
            ("interrupted", "cancelled", {"speech_id": "s2", "clause_id": None, "reason": "stalled", "planned_ms": None}),
            ("ended", "failed", {"speech_id": "s3", "clause_id": None})])
        self.assertEqual([len({e["span_id"] for e in part}) for part in (played[:5], played[5:7], played)], [1, 1, 3])
        self.assertEqual({e["turn_id"] for e in played}, {"announce-1"})
        self.assertEqual(self.server.stage_times.diag()["nodes"]["play"]["n"], 1)

    def test_a_read_gives_the_users_words_only_when_asked_to(self):
        self.line("你好")
        trace_id = self.only_turn()["trace_id"]
        [received] = self.of(self.events(trace_id), "input.received")
        self.assertEqual(received["attrs"]["text"], {"len": 2})
        self.assertNotIn("text", received)
        [received] = self.of(self.events(trace_id, with_text=True), "input.received")
        self.assertEqual(received["text"], {"text": "你好"})
        self.assertEqual(self.server.trace_errors, 0)

    def test_a_line_cut_by_delete_attention_stores_no_trace_after_the_clear(self):
        self.use_attention()
        self.use_mouth(["[intent:explain]第一段", "第二段", "第三段。"])
        stream, cleared = self.server.mouth.stream, []

        def cleared_mid_line(text, context):
            for n, delta in enumerate(stream(text, context)):
                if n == 1:
                    cleared.append(self.request("DELETE", "/attention")[0])
                yield delta

        self.server.mouth.stream = cleared_mid_line
        said = self.line("你看我在看什么")
        self.assertEqual(cleared, [200])
        self.server.trace.flush()
        kinds = self.server.activity_db.execute("SELECT kind FROM trace_events WHERE turn_id = ?",
                                            (said["line_id"],)).fetchall()
        self.assertEqual(kinds, [])
        self.server.mouth.stream = stream
        self.line("你好")
        turn = self.only_turn()
        self.assertEqual([e["kind"] for e in self.events(turn["trace_id"])], CHAIN)
        self.assertEqual(self.server.trace_errors, 0)


def codex_reply(session, prompt, options):
    yield {"type": "ready", "model": "gpt-test", "effort": "low", "tool_names": []}
    yield {"type": "text_delta", "text": "Hello"}
    yield {"type": "result", "success": True, "text": "Hello", "session_id": "thread-1", "cost_usd": 0.0123,
           "usage": {"input_tokens": 2, "output_tokens": 1, "cache_read_input_tokens": 5,
                     "cache_creation_input_tokens": 3, "reasoning_output_tokens": 7}}


class HarnessTurnTest(test_character_agent_integration.IntegrationFixture):
    """A character agent turn: its context goes into the trace before the harness's model span."""

    def setUp(self):
        super().setUp()
        # Pi has no default model; the trace format rejects a model span without one.
        self.controller.configure({"provider": "deepseek", "model": "deepseek-chat"})

    def test_tool_failure_and_turn_completion_are_separate_and_private(self):
        def script(session, prompt, options):
            yield {"type": "item", "item_id": "call", "kind": "tool_call", "status": "started",
                   "name": "desktop_observe", "args": {"window": "PRIVATE WINDOW LABEL"}}
            yield {"type": "item", "item_id": "result", "kind": "tool_result", "status": "completed",
                   "parent_item_id": "call", "result": {"error": {"code": "permission_timeout",
                   "message": "PRIVATE TOOL OUTPUT"}}}
            yield from codex_reply(session, prompt, options)

        self.script = script
        self.server.usage = UsageMeter(self.db, lock=self.server.history.lock)
        status, body = self.server.say(Message("你好"))
        self.assertEqual(status, 202, body)
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        events = self.server.trace.turn(body["trace_id"])["events"]
        [finished] = [e["attrs"] for e in events if e["kind"] == "model.finished"]
        self.assertEqual((finished.get("cost_usd"), finished.get("cached_tokens"), finished.get("cache_write_tokens")), (0.0123, 5, 3))
        usage = self.server.usage.today()["by_call"].get("character_agent", {})
        self.assertEqual(usage.get("calls"), 1)
        self.assertAlmostEqual(usage["cost_usd"], 0.0123)
        self.assertNotIn("PRIVATE", json.dumps(events))
        self.assertEqual(validate_stream(events), [])


class BrokenTraceTest(TraceServerCase):
    def test_an_approval_card_still_comes_and_goes(self):
        self.server.trace.emit = Mock(side_effect=OSError("disk full"))
        broker, before = self.server.broker, self.server.feed.stream_state()["latest_seq"]
        request = broker.open("claude", "A", "Bash")
        self.assertEqual(broker.decide(request.request_id, request.generation, "allow"), (True, None))
        self.assertEqual([item["data"]["action"] for item in self.server.feed.items
                          if item["seq"] > before and item.get("event") == "approval"], ["opened", "decided"])


class ProactiveGlanceTest(test_character_agent_integration.IntegrationFixture):
    """A proactive line looks at the focus window first, eyes, head and body, and turns back to the user at its first
    word; its glance is in its trace."""

    def setUp(self):
        super().setUp()
        self.controller.configure({"provider": "deepseek", "model": "deepseek-chat"})
        self.script = codex_reply
        spatial = self.server.spatial
        self.server.share_screen_text = True  # automatic facing follows the consent its behavior source needs
        self.look_at(101)
        spatial.set_capabilities(self.server.character, {"face": True})
        box = {"x": 380, "y": 600, "w": 60, "h": 160}  # her middle at 410; window 101's at 500, 1.5 of her widths
        spatial.window_scene.post(1, {"display_id": 1, "y_down": True, "body": box, "visual": dict(box),
                                      "her": "free", "attached_visible": None, "window_drag": False, "front": None,
                                      "pointed": [], "windows": [{"window_id": 101, "generation": 1, "display_id": 1,
                                                                  "order": 0, "edges": [],
                                                                  "frame": {"x": 350, "y": 0, "w": 300, "h": 400}}]},
                                  "shell")
        spatial.body_state.update({"rev": 1, "at_ms": 1, "holder": None, "blocks": [],
                                   "places": {"floor_seat": True, "window_tops": [], "edges": [],
                                              "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100,
                                                       "free_right": 100}}})
        spatial.director.level = "idle"

    def look_at(self, window_id):
        """The user is just back in front of window_id: one beat has come."""
        attention = self.server.attention = AttentionStore(Path(self.tmp.name) / "attention.sqlite", Blacklist(
            Path(self.tmp.name) / "blacklist.json"))
        self.addCleanup(attention.close)
        self.server.capture = build_capture(self.server.feed, attention, self.tmp.name, False, budget_store(self))
        attention.ingest({"ts": time.time(), "front": {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11,
                                                       "window_id": window_id, "title": "server.py"},
                          "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False,
                          "secure_input": False})

    def proactive(self):
        """Its line's glance events, and the behaviors and cancels it sent, once it ended."""
        self.server.start_line(f"proactive-{len(self.sessions)}", "轻声问候", source="proactive")
        trace_id = self.server._turn_trace["trace_id"]
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        events = self.server.trace.turn(trace_id)["events"]
        self.assertEqual(validate_stream(events), [])
        sent = [m for m in self.server.registry.intents_since(0) if m.get("event") in ("behavior", "behavior_cancel")]
        return [e for e in events if e["kind"] in ("glance", "model.first_token")], sent

    def test_its_eyes_and_body_turn_to_the_window_and_back_to_the_user_at_its_first_word(self):
        events, sent = self.proactive()
        self.assertEqual([(e["kind"], e["attrs"].get("phase"), e["attrs"].get("reason")) for e in events],
                         [("glance", "start", "proactive"), ("model.first_token", None, None),
                          ("glance", "over", "first_token")])
        self.assertEqual((events[0]["attrs"]["window_id"], events[0]["attrs"]["yaw"]), (101, 22.5))
        observe, face, *cancels = sent
        self.assertEqual((observe["type"], observe["target"]["window_id"], face["type"], face["facing_yaw"]),
                         ("observe", 101, "face", 22.5))
        for behavior in (observe, face):
            self.assertEqual(self.server.spatial.records[behavior["behavior_id"]]["spec"]["lifetime"], GLANCE_LEASE)
        # The renderer turns a body no face holds back to the front.
        self.assertEqual([(m["event"], m["behavior_id"]) for m in cancels],
                         [("behavior_cancel", observe["behavior_id"]), ("behavior_cancel", face["behavior_id"])])

    def test_her_own_glance_needs_a_front_window_she_can_see(self):
        glance = lambda: self.controller._native("avatar_face", {}, run_id="turn-1", is_current=lambda: True)  # noqa: E731
        self.look_at(None)
        self.assertEqual(glance(), {"accepted": False, "reason": "no_window"})
        self.look_at(101)
        self.assertEqual(glance(), {"accepted": True})
        self.assertEqual([m["type"] for m in self.server.registry.intents_since(0) if m.get("event") == "behavior"],
                         ["observe", "face"])


if __name__ == "__main__":
    unittest.main()
