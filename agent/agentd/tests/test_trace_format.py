import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from traces.trace_format import validate_event, validate_stream  # noqa: E402

SAMPLE = Path(__file__).with_name("trace-sample.ndjson")
SCRIPT = Path(__file__).resolve().parents[1] / "traces" / "trace_format.py"


def sample():
    return [json.loads(line) for line in SAMPLE.read_text(encoding="utf-8").splitlines() if line.strip()]


class TraceFormatTest(unittest.TestCase):
    def test_sample_is_valid_and_covers_one_typed_turn_to_playback_end(self):
        events = sample()
        self.assertEqual(validate_stream(events), [])
        kinds = [e["kind"] for e in events]
        for kind in ("input.received", "model.finished", "speech.first_audio", "playback.ended", "gate.decided"):
            self.assertIn(kind, kinds)
        self.assertEqual({e["producer"] for e in events}, {"agentd", "tts", "avatar"})

    def test_script_exit_codes(self):
        ok = subprocess.run([sys.executable, "-I", str(SCRIPT), str(SAMPLE)], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual((ok.returncode, ok.stdout.strip().splitlines()[-1]), (0, "27 events, 0 errors"))
        events = sample()
        del events[0]["trace_id"]
        with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False, encoding="utf-8") as f:
            f.write("".join(json.dumps(e, ensure_ascii=False) + "\n" for e in events))
        self.addCleanup(Path(f.name).unlink)
        bad = subprocess.run([sys.executable, "-I", str(SCRIPT), f.name], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("missing trace_id", bad.stdout)

    def broken(self, index, change):
        event = copy.deepcopy(sample()[index])
        change(event)
        return validate_event(event)

    def test_each_event_rule_rejects(self):
        cases = {
            "missing producer": (0, lambda e: e.pop("producer")),
            "bad producer": (0, lambda e: e.update(producer="unity")),
            "unknown field color": (0, lambda e: e.update(color=1)),
            "bad kind": (0, lambda e: e.update(kind="input.typed")),
            "bad t_wall": (0, lambda e: e.update(t_wall="2026-10-19 09:12:03")),
            "bad seq": (0, lambda e: e.update(seq=0)),
            "turn_id and turn_generation": (0, lambda e: e.update(turn_generation=None)),
            "ends a span and needs duration_ms": (5, lambda e: e.pop("duration_ms")),
            "does not end a span": (0, lambda e: e.update(duration_ms=3)),
            "needs attrs.source": (0, lambda e: e["attrs"].pop("source")),
            "bad attrs.text": (0, lambda e: e["attrs"]["text"].update(head="一二三四五六七八九")),
            "bad text.text": (0, lambda e: e["text"].update(text="别的话")),
            "bad status": (0, lambda e: e.update(status="done")),
        }
        for expected, (index, change) in cases.items():
            with self.subTest(expected):
                self.assertTrue(any(expected in error for error in self.broken(index, change)),
                                self.broken(index, change))

    def test_judge_failure_reason_is_optional_and_sanitized(self):
        event = copy.deepcopy(sample()[0])
        event.pop("text", None)
        event.update(kind="judge.decided", attrs={"backend": "character_agent", "answers": []})
        self.assertEqual(validate_event(event), [])
        event.update(status="failed")
        event["attrs"].update(failure_reason="decision_rate_limited")
        self.assertEqual(validate_event(event), [])
        event["attrs"]["failure_reason"] = "sensitive private exception"
        self.assertTrue(any("bad attrs.failure_reason" in e for e in validate_event(event)))

    def test_model_finished_cost_is_optional_and_a_non_negative_number(self):
        event = copy.deepcopy(sample()[5])
        self.assertEqual((event["kind"], event["attrs"]["cost_usd"]), ("model.finished", 0.0031))
        del event["attrs"]["cost_usd"]
        self.assertEqual(validate_event(event), [])
        for value in (-0.01, True, "0.01", float("nan")):
            event["attrs"]["cost_usd"] = value
            self.assertTrue(any("bad attrs.cost_usd" in e for e in validate_event(event)), value)

    def test_local_motion_has_no_behavior_id(self):
        # Click reactions, idle fidgets and talk gestures start in the renderer without an agentd behavior.
        for index in (10, 13):
            event = copy.deepcopy(sample()[index])
            event["attrs"]["behavior_id"] = None
            self.assertEqual(validate_event(event), [])

    def test_steer_settled_event(self):
        event = copy.deepcopy(sample()[13])
        event.pop("duration_ms", None)
        event.update(kind="steer.settled", attrs={"accepted": True, "code": None})
        self.assertEqual(validate_event(event), [])
        event["attrs"] = {"accepted": False, "code": "not_steerable_now"}
        self.assertEqual(validate_event(event), [])
        event["attrs"]["accepted"] = "no"
        self.assertTrue(any("bad attrs.accepted" in e for e in validate_event(event)))

    def test_marker_dropped_names_the_kind_and_reason_only(self):
        event = copy.deepcopy(sample()[13])
        event.pop("duration_ms", None)
        event.update(kind="marker.dropped", attrs={"kind": "emotion", "reason": "unknown"})
        self.assertEqual(validate_event(event), [])
        for key, value in (("kind", "mood"), ("reason", "nope")):
            with self.subTest(key=key):
                self.assertIn(f"bad attrs.{key}: {value!r}", validate_event({**event, "attrs": {**event["attrs"], key: value}}))

    def test_interrupted_playback_carries_planned_ms(self):
        event = copy.deepcopy(sample()[13])
        event.update(kind="playback.interrupted",
                     attrs={"speech_id": "s1", "clause_id": None, "reason": "barge_in", "planned_ms": 2400})
        self.assertEqual(validate_event(event), [])
        event["attrs"]["planned_ms"] = None
        self.assertEqual(validate_event(event), [])
        del event["attrs"]["planned_ms"]
        self.assertTrue(any("needs attrs.planned_ms" in e for e in validate_event(event)))
        event["attrs"]["planned_ms"] = -1
        self.assertTrue(any("bad attrs.planned_ms" in e for e in validate_event(event)))

    def test_playback_buffering_resumed_and_degraded(self):
        # The renderer's buffering, resumed and degraded receipts go into the trace as their own kinds.
        base = copy.deepcopy(sample()[13])
        base.pop("duration_ms")
        for kind, extra in (("playback.buffering", {}), ("playback.resumed", {}),
                            ("playback.degraded", {"reason": "pcm_length_mismatch"})):
            with self.subTest(kind):
                event = {**base, "kind": kind, "attrs": {"speech_id": "s1", "clause_id": None, **extra}}
                self.assertEqual(validate_event(event), [])
        event = {**base, "kind": "playback.degraded", "attrs": {"speech_id": "s1", "clause_id": None}}
        self.assertTrue(any("needs attrs.reason" in e for e in validate_event(event)))

    def test_proactive_feedback_takes_every_value_the_bubble_posts(self):
        event = copy.deepcopy(sample()[15])
        for value in ("useful", "dont_disturb", "dismissed", "less"):
            with self.subTest(value):
                event.update(kind="proactive.feedback", attrs={"line_id": "a1b2c3d4e5f6", "value": value})
                self.assertEqual(validate_event(event), [])
        event["attrs"]["value"] = "ignored"  # agentd sets it on the log row; it is never posted
        self.assertTrue(any("bad attrs.value" in e for e in validate_event(event)))

    def test_judge_decided_accepts_each_decision_source(self):
        event = copy.deepcopy(sample()[15])
        for backend in ("rules", "haiku", "character_agent"):
            event.update(kind="judge.decided", attrs={"backend": backend, "answers": []})
            self.assertEqual(validate_event(event), [], backend)
        event["attrs"]["backend"] = "gpt"
        self.assertTrue(any("bad attrs.backend" in e for e in validate_event(event)))

    def test_the_motion_lane_kinds(self):
        lane = sample()[16:]
        self.assertEqual([e["kind"] for e in lane],
                         ["signal.changed", "stage.changed", "motion.chosen", "behavior.dispatched", "motion.state",
                          "behavior.receipt", "motion.chosen", "behavior.refused", "motion.state", "motion.chosen",
                          "behavior.refused"])
        self.assertEqual([e["causation_id"] for e in lane[1:4]], [e["event_id"] for e in lane[:3]])
        signal, stage, chosen, state, refused = lane[0], lane[1], lane[2], lane[4], lane[7]
        for value in (True, 0.5, "unknown"):
            self.assertEqual(validate_event({**signal, "attrs": {**signal["attrs"], "value": value}}), [], value)
        cases = [
            (signal, "source", "mouse"), (signal, "value", "Visual Studio Code"), (signal, "value", None),
            (signal, "value", float("nan")), (signal, "revision", -1), (stage, "to", "away"),
            (chosen, "layer", "face"), (chosen, "t_s", -1), (chosen, "behavior_id", ""), (state, "origin", "remote"),
            (state, "phase", "running"), (refused, "channels", "full_body"), (refused, "priority", None),
        ]
        for event, key, value in cases:
            with self.subTest(key=key, value=value):
                self.assertIn(f"bad attrs.{key}: {value!r}",
                              validate_event({**event, "attrs": {**event["attrs"], key: value}}))
        self.assertEqual(validate_event({**signal, "attrs": {**signal["attrs"], "revision": None}}), [])
        self.assertEqual(validate_event({**chosen, "attrs": {**chosen["attrs"], "layer": None, "behavior_id": None}}),
                         [])
        self.assertIn("motion.state needs attrs.behavior_id",
                      validate_event({**state, "attrs": {k: v for k, v in state["attrs"].items() if k != "behavior_id"}}))
        blend = {**chosen, "kind": "motion.blend", "attrs": {"from": "dialog", "to": "relax", "from_clip": "base_loop",
                                                             "to_clip": "relax_loop", "gap_cm": 28.6, "blend_s": 0.672,
                                                             "skipped": False}}
        self.assertEqual(validate_event(blend), [])
        self.assertEqual(validate_event({**blend, "attrs": {**blend["attrs"], "from": "air", "to": "stand",
                                                            "gap_cm": None, "blend_s": None, "skipped": True}}), [])
        self.assertIn("bad attrs.skipped: None", validate_event({**blend, "attrs": {**blend["attrs"], "skipped": None}}))

    def test_the_motion_lane_s_replay_inputs(self):
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        good = {
            "spatial.began": {"seed": 7, "epoch": 3, "preset": "balanced", "stage": "normal"},
            "situation.observed": {"by": "poll", "fullscreen": False, "user_speaking": False, "speaking": True,
                                   "voicing": False, "typing": False, "line_id": "l1", "absence_since": None,
                                   "session": "claude:s1", "state": "thinking", "needs_user": False, "related": ["claude:s1"],
                                   "window_id": 101, "activity": None, "idle": "active", "turn_traced": True},
            "motion.chooser": {"pack": "demo", "seeds": {"tier": 13}, "kept": {"clip": "base_loop", "until_ms": 5}},
            "motion.intent": {"intent": "think", "state": "thinking", "activity": None, "mood": None,
                              "display_session": "role:r1"},
            "motion.input": {"item": {"kind": "clause", "intent": "explain"}},
            "motion.clock": {"frames": 1440},
            "motion.prefs": {"action_switches": {"touch_tap": False},
                             "motion_overrides": {"chains": {}, "pools": {}, "blend_in": {}}},
            "motion.return": {"row": "welcome", "away_s": 900.5, "ended": 0, "why": None},
            "behavior.switches": {"switches": {"stay_in_place": False}},
            "behavior.capabilities": {"character": "aster", "capabilities": {"sit": None, "face": "no head"}},
            "behavior.cancel_all": {"reason": "character_switch"},
            "interaction.preset": {"preset": "quiet"},
        }
        for kind, attrs in good.items():
            with self.subTest(kind):
                self.assertEqual(validate_event({**base, "kind": kind, "attrs": attrs}), [])
        self.assertEqual(validate_event({**base, "kind": "spatial.began", "attrs": {**good["spatial.began"],
                                                                                     "seed": None}}), [])
        self.assertEqual(validate_event({**base, "kind": "motion.chooser",
                                         "attrs": {"pack": None, "seeds": None, "kept": None}}), [])
        cases = [
            ("spatial.began", "stage", "away"), ("spatial.began", "seed", -1), ("situation.observed", "by", "tick"),
            ("situation.observed", "idle", 12.5), ("situation.observed", "related", "claude:s1"),
            ("situation.observed", "window_id", "w1"), ("motion.chooser", "seeds", {"tier": "x"}),
            ("motion.chooser", "kept", {"clip": "base_loop"}), ("motion.input", "item", {"on": True}),
            ("motion.clock", "frames", 1.5), ("motion.return", "away_s", None),
            ("behavior.switches", "switches", {"stay_in_place": 1}),
            ("behavior.capabilities", "capabilities", {"sit": False}), ("behavior.cancel_all", "reason", ""),
            ("interaction.preset", "preset", None),
        ]
        for kind, key, value in cases:
            with self.subTest(kind=kind, key=key, value=value):
                self.assertIn(f"bad attrs.{key}: {value!r}",
                              validate_event({**base, "kind": kind, "attrs": {**good[kind], key: value}}))
        self.assertIn("situation.observed needs attrs.typing", validate_event(
            {**base, "kind": "situation.observed",
             "attrs": {k: v for k, v in good["situation.observed"].items() if k != "typing"}}))

    def test_the_return_s_outcome(self):
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        good = {"row": "welcome", "played": ["welcome"], "why": None}
        self.assertEqual(validate_event({**base, "kind": "motion.returned", "attrs": good}), [])
        self.assertIn("bad attrs.played: 'welcome'",
                      validate_event({**base, "kind": "motion.returned", "attrs": {**good, "played": "welcome"}}))

    def test_the_card_table_room_and_cards(self):
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        good = {
            "scene.room": {"room": "cardtable", "station": "cards", "reason": "start", "request_id": "0123456789abcdef"},
            "table.cards": {"event": "deal:character", "deal": {"id": "h7", "action": "playcard_deal_self", "to": "her"},
                            "her": ["h7"], "user": 0, "deck": 55, "gone": 0},
        }
        for kind, attrs in good.items():
            with self.subTest(kind):
                self.assertEqual(validate_event({**base, "kind": kind, "attrs": attrs}), [])
        self.assertEqual(validate_event({**base, "kind": "scene.room", "attrs": {**good["scene.room"], "room": None,
                                                                                  "station": None, "reason": "hidden"}}), [])
        self.assertEqual(validate_event({**base, "kind": "table.cards", "attrs": {**good["table.cards"], "deal": None}}), [])
        cases = [("scene.room", "reason", "auto"), ("scene.room", "request_id", None), ("table.cards", "deal", {"id": "h7"}),
                 ("table.cards", "her", "h7"), ("table.cards", "deck", -1)]
        for kind, key, value in cases:
            with self.subTest(kind=kind, key=key, value=value):
                self.assertIn(f"bad attrs.{key}: {value!r}",
                              validate_event({**base, "kind": kind, "attrs": {**good[kind], key: value}}))

    def test_stream_rules_reject(self):
        events = sample()
        events[2]["event_id"] = events[1]["event_id"]
        self.assertTrue(any("duplicate event_id" in e for e in validate_stream(events)))
        events = sample()
        events[3]["seq"] = events[2]["seq"]
        self.assertTrue(any("is not above" in e for e in validate_stream(events)))
        events = sample()
        events[1]["causation_id"] = "00000000-0000-4000-8000-000000000000"
        self.assertTrue(any("is not an earlier event" in e for e in validate_stream(events)))
        events = sample()
        events[1]["parent_span_id"] = "0123456789abcdef"
        self.assertTrue(any("is no span in the stream" in e for e in validate_stream(events)))

    def test_each_member_a_desktop_task_reports_is_a_valid_event(self):
        from test_desktop_task import CONFIG, TARGET, Bridge, Session
        from tool_gateway import computer_toolset
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        for mode, tools in (("act", computer_toolset.TOOLS), ("guide", computer_toolset.GUIDE_TOOLS)):
            reported = []
            computer_toolset.run_desktop_task(Bridge(), {"target": TARGET, "goal": "x", "mode": mode}, config=CONFIG,
                session_factory=lambda definitions, config: Session([(d["name"], {}) for d in definitions]),
                is_current=lambda: True, report=reported.append)
            self.assertEqual({e["member"] for e in reported}, {t["name"] for t in tools} - {"done"})
            for attrs in reported:
                with self.subTest(mode=mode, member=attrs["member"]):
                    self.assertEqual(validate_event({**base, "kind": "desktop.task_member", "attrs": attrs}), [])

    def test_companion_ui_event_shape(self):
        # Field for field what companion TraceForwarder.event(...) sends for a ui.* mark.
        event = {"v": 1, "event_id": "8f14e45f-ceea-467a-9b36-7a5c1d3e2b10",
                 "trace_id": "c9f0f895-fb98-4b91-a1c2-3d4e5f6a7b8c", "turn_id": "l1", "turn_generation": 7,
                 "span_id": "0123456789abcdef", "parent_span_id": None, "causation_id": None,
                 "producer": "companion", "producer_epoch": 3, "seq": 1, "kind": "ui.submitted",
                 "t_wall": "2026-11-09T10:00:00.250+08:00", "t_mono_ms": 5, "status": "ok", "attrs": {}}
        self.assertEqual(validate_event(event), [])
        event["turn_generation"] = None
        self.assertIn("turn_id and turn_generation must both be null or both be set", validate_event(event))


if __name__ == "__main__":
    unittest.main()
