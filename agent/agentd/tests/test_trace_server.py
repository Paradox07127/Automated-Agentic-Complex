"""T1 in the server: one typed turn can be followed from its input to the TTS; a cut turn shows its cancel."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.main import build_capture  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.facing_decisions import GLANCE_LEASE, FacingDecisions  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import HANG, deny_blacklist, until  # noqa: E402
from models.usage import UsageMeter  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_character_agent_integration  # noqa: E402
import test_server  # noqa: E402
from test_server import EVENTS, Script, ScriptedMouth  # noqa: E402
from test_turn import relay_for, wait_for  # noqa: E402
from support import validate_stream  # noqa: E402
from traces.trace_store import TraceStore, new_span_id  # noqa: E402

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
        self.server.trace = TraceStore(open_store(self.db), producer_epoch=self.server.registry.epoch)
        self.server.events_token = EVENTS
        self.use_mouth(REPLY)

    def use_mouth(self, chunks, delay=0.0):
        self.server.mouth = ScriptedMouth(Script(chunks, delay), character="aster")

    def use_attention(self):
        self.server.attention = AttentionStore(Path(self.data.name) / "attention.sqlite",
                                               Blacklist(deny_blacklist(Path(self.data.name) / "blacklist.json")))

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


class TypedTurnTest(TraceServerCase):
    def test_typed_turn_runs_from_input_to_the_parsed_line(self):
        said = self.line("你好")
        turn = self.only_turn()
        self.assertEqual((turn["turn_id"], turn["source"]), (said["line_id"], "text"))
        events = self.events(turn["trace_id"])
        self.assertEqual([e["kind"] for e in events if e["kind"] in CHAIN], CHAIN)
        self.assertTrue(all(e["turn_id"] == said["line_id"] and e["turn_generation"] == said["generation"]
                            for e in events))
        self.assertTrue(all(e["causation_id"] == prev["event_id"] for prev, e in zip(events, events[1:])))
        self.assertNotIn("text", [k for e in events for k in e])
        [parsed] = self.of(events, "line.parsed")
        self.assertEqual((parsed["attrs"]["line_id"], parsed["attrs"]["intents"], parsed["attrs"]["target"],
                          parsed["attrs"]["first_sentence_only"], parsed["attrs"]["text"]["len"]),
                         (said["line_id"], ["greet"], None, False, len("你来了，管理员。")))
        full = self.events(turn["trace_id"], with_text=True)
        self.assertEqual(self.of(full, "input.received")[0]["text"], {"text": "你好"})
        self.assertEqual(self.of(full, "line.parsed")[0]["text"], {"text": "你来了，管理员。"})
        self.assertEqual(self.server.trace_errors, 0)


class TraceEndpointTest(TraceServerCase):
    def test_reads_need_the_ui_token_and_a_store(self):
        self.line("你好")
        trace_id = self.only_turn()["trace_id"]
        for path in ("/trace/turns", f"/trace/turns/{trace_id}", "/trace/decisions", "/trace/export"):
            self.assertEqual(self.request("GET", path, token=EVENTS)[0], 401, path)
        self.assertEqual(self.request("GET", "/trace/turns?limit=0"), (400, {"error": "invalid_query"}))
        self.assertEqual(self.request("GET", f"/trace/turns/{uuid.uuid4()}"), (404, {"error": "unknown_trace"}))
        self.assertEqual(self.request("GET", "/trace/decisions?kind=gate.decided"), (200, {"events": []}))
        exported = self.request("GET", "/trace/export")[1]["events"]
        received = [e for e in exported if e["kind"] == "input.received"][0]
        self.assertEqual(received["attrs"]["text"], {"len": 2})
        self.assertNotIn("text", received)
        exported = self.request("GET", "/trace/export?with_text=1")[1]["events"]
        self.assertEqual([e for e in exported if e["kind"] == "input.received"][0]["text"], {"text": "你好"})
        self.server.trace = None
        self.assertEqual(self.request("GET", "/trace/turns"), (503, {"error": "no_trace"}))
        self.assertEqual(self.request("POST", "/trace/events", {"events": []}), (503, {"error": "no_trace"}))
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
        kinds = open_store(self.db).execute("SELECT kind FROM trace_events WHERE turn_id = ?",
                                            (said["line_id"],)).fetchall()
        self.assertEqual(kinds, [])
        self.server.mouth.stream = stream
        self.line("你好")
        turn = self.only_turn()
        self.assertEqual([e["kind"] for e in self.events(turn["trace_id"])], CHAIN)
        self.assertEqual(self.server.trace_errors, 0)

    def test_a_trace_opened_before_delete_attention_writes_nothing_after_it(self):
        self.use_attention()
        _, self.server.speech = relay_for(self)
        trace = self.server._open_trace("l1", self.server.turn_generation, "text", "你好")
        self.assertEqual(self.request("DELETE", "/attention")[0], 200)
        self.assertIsNone(self.server._step(trace, "model.started", new_span_id(),
                                            attrs={"model": "m", "call": "character_agent"}))
        self.server._tts_event({"trace": trace, "span": new_span_id(), "at": time.monotonic(), "last": None},
                               "speech.first_audio", "s1", {}, time.monotonic())
        self.assertEqual(self.request("GET", "/trace/export")[1], {"events": []})


def codex_reply(session, prompt, options):
    yield {"type": "ready", "model": "gpt-test", "effort": "low", "tool_names": []}
    yield {"type": "text_delta", "text": "Hello"}
    yield {"type": "result", "success": True, "final_text": "Hello", "session_id": "thread-1", "cost_usd": 0.0123,
           "usage": {"input_tokens": 2, "output_tokens": 1, "cache_read_input_tokens": 5, "reasoning_output_tokens": 7}}


class HarnessTurnTest(test_character_agent_integration.IntegrationFixture):
    """A character agent turn: its context goes into the trace before the harness's model span."""

    def setUp(self):
        super().setUp()
        # Pi has no default model; the trace format rejects a model span without one.
        self.controller.configure({"provider": "deepseek", "model": "deepseek-chat"})
        self.server.trace = TraceStore(open_store(self.root / "trace.sqlite"), producer_epoch=self.server.registry.epoch)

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
        status, body = self.server.say("你好")
        self.assertEqual(status, 202, body)
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        events = self.server.trace.turn(body["trace_id"])["events"]
        [finished] = [e["attrs"] for e in events if e["kind"] == "model.finished"]
        self.assertEqual((finished.get("cost_usd"), finished.get("cached_tokens")), (0.0123, 5))
        usage = self.server.usage.today()["by_call"].get("character_agent", {})
        self.assertEqual(usage.get("calls"), 1)
        self.assertAlmostEqual(usage["cost_usd"], 0.0123)
        [started] = [e for e in events if e["kind"] == "tool.started"]
        [tool] = [e for e in events if e["kind"] == "tool.settled"]
        [turn] = [e for e in events if e["kind"] == "turn.settled"]
        self.assertEqual(started["span_id"], tool["span_id"])
        self.assertEqual(tool["attrs"], {"tool": "desktop_observe", "call_id": "call",
                                         "outcome": "failed", "error_code": "permission_timeout"})
        self.assertEqual(turn["attrs"]["state"], "completed")
        self.assertNotIn("PRIVATE", json.dumps(events))
        self.assertEqual(validate_stream(events), [])

    def test_a_prompt_the_server_cut_is_traced_each_turn_and_recorded_once_per_session(self):
        def cut(session, prompt, options):
            yield {"type": "text_delta", "text": "Hello"}
            yield {"type": "result", "success": True, "final_text": "Hello", "context_tokens": 2050,
                   "usage": {"input_tokens": 2050, "output_tokens": 1}}
        self.script = cut
        lines = []
        self.server.errors.write = lines.append
        self.controller._served_window = lambda config: 4096
        finished, settled = [], []
        for text in ("你好", "在吗"):
            status, body = self.server.say(text)
            self.assertEqual(status, 202, body)
            until(self, lambda: not self.server._live_lines, timeout=HANG)
            events = self.server.trace.turn(body["trace_id"])["events"]
            self.assertEqual(validate_stream(events), [])
            finished += [e for e in events if e["kind"] == "model.finished"]
            settled += [e["attrs"]["state"] for e in events if e["kind"] == "turn.settled"]
        self.assertEqual([e["status"] for e in finished], ["ok", "ok"])
        self.assertEqual([e["attrs"]["prompt_truncated"] for e in finished],
                         [{"served_window": 4096, "context_tokens": 2050}] * 2)
        self.assertEqual(settled, ["completed", "completed"])
        [line] = [json.loads(line) for line in lines]
        self.assertEqual({key: line[key] for key in ("component", "code", "turn_id")},
                         {"component": "provider", "code": "context_window_too_small", "turn_id": finished[0]["turn_id"]})

    def test_avatar_tool_and_real_c1_receipt_handler_share_the_turn_trace(self):
        generation = self.server.turn_generation
        trace = self.server._open_trace("turn-face", generation, "text", "测试右转")
        self.server.spatial.set_capabilities(self.server.character, {"face": None})
        facing = self.controller._native("avatar_face", {"yaw_degrees": 25, "reason": "测试", "hold_seconds": 8},
                                         run_id="turn-face", is_current=lambda: True)
        self.assertTrue(facing["accepted"], facing)
        body = {"behavior_id": facing["behavior_id"], "reason": None, "at_ms": 1, "turn_generation": generation}
        for phase in ("prepared", "running", "completed"):
            self.assertEqual(self.request("POST", "/behavior/receipts", {**body, "phase": phase}),
                             (200, {"applied": True, "why": None}))
        self.assertEqual(self.request("POST", "/behavior/receipts", {**body, "phase": "completed"}),
                         (200, {"applied": False, "why": "after_terminal"}))
        events = self.server.trace.turn(trace["trace_id"])["events"]
        self.assertEqual([e["kind"] for e in events], ["input.received", "behavior.dispatched", *["behavior.receipt"] * 3])
        self.assertTrue(all(e["turn_id"] == "turn-face" for e in events))
        self.assertEqual([e["attrs"]["phase"] for e in events[2:]], ["prepared", "running", "completed"])
        self.assertEqual(validate_stream(events), [])

        next_face = self.controller._native("avatar_face", {"yaw_degrees": 25, "reason": "测试"},
                                            run_id="turn-face", is_current=lambda: True)
        self.assertTrue(next_face["accepted"], next_face)
        self.assertEqual(self.server.spatial.active[next_face["behavior_id"]]["spec"]["lifetime"], 10)
        with self.server._write_lock:
            self.server.trace_generation += 1
            self.server.trace.clear()
        body["behavior_id"] = next_face["behavior_id"]
        self.assertEqual(self.request("POST", "/behavior/receipts", {**body, "phase": "running"}),
                         (200, {"applied": True, "why": None}))
        self.assertEqual(self.server.trace.turn(trace["trace_id"])["events"], [])


def silent_reply(session, prompt, options):
    yield {"type": "ready", "model": "gpt-test", "effort": "low", "tool_names": []}
    yield {"type": "result", "success": False, "final_text": "", "session_id": "thread-1"}


class ProactiveGlanceTest(test_character_agent_integration.IntegrationFixture):
    """A proactive line looks at the focus window first, eyes, head and body, and turns back to the user at its first
    word; its glance is in its trace."""

    def setUp(self):
        super().setUp()
        self.controller.configure({"provider": "deepseek", "model": "deepseek-chat"})
        self.server.trace = TraceStore(open_store(self.root / "trace.sqlite"), producer_epoch=self.server.registry.epoch)
        self.script = codex_reply
        spatial = self.server.spatial
        self.server.facing_decisions = FacingDecisions()
        self.server.share_page_text = True  # automatic facing follows the consent its behavior source needs
        self.look_at(101)
        spatial.set_capabilities(self.server.character, {"face": None})
        box = {"x": 380, "y": 600, "w": 60, "h": 160}  # her middle at 410; window 101's at 500, 1.5 of her widths
        spatial.window_scene.post(1, {"display_id": 1, "y_down": True, "play": False, "body": box, "visual": dict(box),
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
        """The focus window is window_id."""
        self.server.capture = build_capture(self.server.feed, None, self.tmp.name, False)
        self.server.capture.focus = lambda: {"window_id": window_id}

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
        observe, face, cancel, back = sent
        self.assertEqual((observe["type"], observe["target"]["window_id"], face["type"], face["facing_yaw"]),
                         ("observe", 101, "face", 22.5))
        for behavior in (observe, face):
            self.assertEqual(self.server.spatial.records[behavior["behavior_id"]]["spec"]["lifetime"], GLANCE_LEASE)
        self.assertEqual((cancel["event"], cancel["behavior_id"], back["type"], back["facing_yaw"]),
                         ("behavior_cancel", observe["behavior_id"], "face", 0))

    def test_a_line_that_ends_without_a_word_ends_its_glance(self):
        self.script = silent_reply
        events, sent = self.proactive()
        self.assertEqual([(e["attrs"]["phase"], e["attrs"]["reason"]) for e in events],
                         [("start", "proactive"), ("over", "line_ended")])
        self.assertEqual([m.get("type") or m["event"] for m in sent], ["observe", "face", "behavior_cancel", "face"])

    def test_no_focus_window_one_off_the_scene_or_no_body_state_skips_it(self):
        def no_capture():
            self.server.capture = None

        def off_scene():
            self.look_at(202)

        def no_body_state():
            self.server.spatial.body_state.lost()

        for arrange, reason in ((no_capture, "no_window"), (off_scene, "not_in_scene"),
                                (no_body_state, "no_body_state")):
            with self.subTest(reason=reason):
                arrange()
                events, sent = self.proactive()
                self.assertEqual([(e["attrs"]["phase"], e["attrs"]["reason"]) for e in events if e["kind"] == "glance"],
                                 [("skipped", reason)])
                self.assertEqual(sent, [])
                self.look_at(101)


if __name__ == "__main__":
    unittest.main()
