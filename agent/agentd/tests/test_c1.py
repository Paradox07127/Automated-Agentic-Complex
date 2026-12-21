import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
import c1_files  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[3] / "protocol" / "C1-agent-events" / "fixtures"

HOLD = {"event": "behavior", "seq": 7, "behavior_id": "b-e1-1", "type": "hold_window_edge",
        "target": {"kind": "window", "window_id": 4242, "side": "left"},
        "trigger": {"source": "tick", "event": None}, "display_session": None, "turn_id": None,
        "turn_generation": 3, "priority": 0, "expires_at_ms": 1760900600000, "intensity": 0.6,
        "channels": ["full_body", "left_hand", "contact"], "exit": ["target_gone", "user_drag"],
        "replaces": None, "trace_id": "t-1"}


class FixtureTest(unittest.TestCase):
    def test_every_shared_fixture_is_valid(self):
        files = sorted(FIXTURES.glob("*.json"))
        self.assertTrue(files)
        for path in files:
            with self.subTest(path.name):
                self.assertEqual(c1_files.check_file(json.loads(path.read_text(encoding="utf-8"))), [])

    def test_every_definition_has_examples_that_fit_it(self):
        self.assertTrue(c1.C1_MESSAGES)
        for path in sorted((FIXTURES.parent / "messages").glob("*.json")):
            examples = json.loads(path.read_text(encoding="utf-8")).get("examples")
            with self.subTest(path.name):
                self.assertTrue(examples)
                for example in examples:
                    self.assertEqual(c1.check_message({**example, "event": path.stem}), [])


class MessageTest(unittest.TestCase):
    def test_a_snapshot_never_resumes_an_ended_behavior(self):
        lost = {"event": "receipt", "behavior_id": "b-e1-1", "phase": "cancelled", "reason": "connection_lost",
                "at_ms": 1760900000500, "turn_generation": 3}
        running = {**lost, "phase": "running", "reason": None}
        snapshot = {"event": "snapshot", "seq": 12, "turn_generation": 3, "behaviors": [HOLD]}
        self.assertTrue(c1_files.check_file({"description": "x", "messages": [HOLD, running, lost, snapshot]}))
        renewed = {**snapshot, "behaviors": [{**HOLD, "behavior_id": "b-e1-2", "seq": 11}]}
        self.assertEqual(c1_files.check_file({"description": "x", "messages": [HOLD, running, lost, renewed]}), [])

    def test_a_running_behavior_is_renewed_not_resent(self):
        sit = {**HOLD, "type": "sit", "target": None, "channels": ["full_body", "contact"]}
        again = {**sit, "seq": 8, "behavior_id": "b-e1-2"}
        self.assertTrue(c1_files.check_file({"description": "x", "messages": [sit, again]}))
        renewal = {**again, "replaces": "b-e1-1"}
        self.assertEqual(c1_files.check_file({"description": "x", "messages": [sit, renewal]}), [])
        ended = {"event": "receipt", "behavior_id": "b-e1-1", "phase": "completed", "reason": None,
                 "at_ms": 1760900000500, "turn_generation": 3}
        prepared = {**ended, "phase": "prepared"}
        self.assertEqual(c1_files.check_file({"description": "x", "messages": [sit, prepared, ended, again]}), [])

    def test_receipts_start_prepared_running_or_rejected_and_stop_at_a_terminal_phase(self):
        def receipt(phase, reason=None):
            return {"event": "receipt", "behavior_id": "b-e1-1", "phase": phase, "reason": reason,
                    "at_ms": 1760900000500, "turn_generation": 3}
        good = [HOLD, receipt("prepared"), receipt("running"), receipt("completed")]
        self.assertEqual(c1_files.check_file({"description": "x", "messages": good}), [])
        # A target already in place starts running in the same frame.
        self.assertEqual(c1_files.check_file({"description": "x", "messages": [HOLD, receipt("running")]}), [])
        self.assertTrue(c1_files.check_file({"description": "x", "messages": [HOLD, receipt("completed")]}))
        self.assertTrue(c1_files.check_file({"description": "x", "messages": good + [receipt("cancelled")]}))
        rejected = [HOLD, receipt("rejected", "busy")]
        self.assertEqual(c1_files.check_file({"description": "x", "messages": rejected}), [])

    @staticmethod
    def receipt(phase, at_ms, reason=None, behavior_id="b-e1-1", gen=3):
        return {"event": "receipt", "behavior_id": behavior_id, "phase": phase, "reason": reason, "at_ms": at_ms,
                "turn_generation": gen}


class PlayerPrimitivesTest(unittest.TestCase):
    LOOP = {"event": "behavior", "seq": 4, "behavior_id": "b-e7-1", "type": "perform", "target": None,
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": 2, "priority": 1, "expires_at_ms": 1760900010000, "intensity": 1.0,
            "channels": ["full_body"], "exit": [], "replaces": None, "trace_id": "t-1",
            "clip": {"id": "idle_stand_a"}, "layer": "base", "start": "now", "blend_s": 0.4,
            "loop": True, "ttl_s": 30}

    def test_a_perform_carries_exactly_one_payload(self):
        for extra in ({"action": {"id": "wave", "length_s": 2.4}},
                      {"motion": {"id": "gm-0123456789abcdef", "package": "pkg@1.0.0", "length_s": 3.0}}):
            self.assertTrue(c1.check_message({**self.LOOP, **extra}))
        self.assertTrue(c1.check_message({k: v for k, v in self.LOOP.items() if k != "clip"}))


class LocalMotionsTest(unittest.TestCase):
    SIT = {**HOLD, "type": "sit", "target": None, "channels": ["full_body", "contact"], "exit": ["user_drag"],
           "behavior_id": "b-e8-1", "seq": 2}
    WITHIN = {**PlayerPrimitivesTest.LOOP, "behavior_id": "b-e8-2", "seq": 3, "turn_generation": SIT["turn_generation"],
              "within": "b-e8-1"}

    def test_a_clip_within_a_sit_ends_with_it(self):
        file = lambda *m: c1_files.check_file({"description": "x", "messages": list(m)})  # noqa: E731
        stand = {**{k: v for k, v in self.WITHIN.items() if k != "within"}, "behavior_id": "b-e8-3", "seq": 5,
                 "replaces": None}
        cancel = {"event": "behavior_cancel", "seq": 4, "behavior_id": "b-e8-1", "reason": "expired",
                  "turn_generation": self.SIT["turn_generation"]}
        ended = {"event": "receipt", "behavior_id": "b-e8-1", "phase": "completed", "reason": None,
                 "at_ms": 1760900000500, "turn_generation": self.SIT["turn_generation"]}
        running = {**ended, "phase": "running", "at_ms": 1760900000100}
        self.assertEqual(file(self.SIT, self.WITHIN, cancel, stand), [])
        self.assertEqual(file(self.SIT, running, self.WITHIN, ended, stand), [])
        resit = {**self.SIT, "behavior_id": "b-e8-4", "seq": 4, "replaces": "b-e8-1"}
        again = {**self.WITHIN, "behavior_id": "b-e8-5", "seq": 5, "within": "b-e8-4"}
        self.assertEqual(file(self.SIT, self.WITHIN, resit, again), [])


class ChainPerformTest(unittest.TestCase):
    """A base clip perform that plays a whole chain, holds one loop of it until agentd releases it with request_end."""
    CHAIN = {**{k: v for k, v in PlayerPrimitivesTest.LOOP.items() if k != "loop"}, "behavior_id": "b-e9-1",
             "exit": ["request_end"],
             "clip": {"id": "think_start", "chain": ["think_loop", "think_end"], "hold": "think_loop",
                      "hold_s": {"think_start": 0.5}, "release": "cycle_end"}}
    RELEASE = {"event": "behavior_cancel", "seq": 6, "behavior_id": "b-e9-1", "reason": "exit",
               "condition": "request_end", "turn_generation": 2}

    def file(self, *messages):
        return c1_files.check_file({"description": "x", "messages": list(messages)})

    def test_request_end_releases_the_hold_and_the_chain_completes(self):
        at = self.CHAIN["expires_at_ms"] - 1000
        running = MessageTest.receipt("running", at - 10, behavior_id="b-e9-1", gen=2)
        self.assertEqual(self.file(self.CHAIN, running, self.RELEASE,
                                   MessageTest.receipt("completed", at, behavior_id="b-e9-1", gen=2)), [])
        self.assertTrue(self.file(self.CHAIN, running, self.RELEASE,
                                  MessageTest.receipt("cancelled", at, behavior_id="b-e9-1", gen=2)))
        unlisted = {**PlayerPrimitivesTest.LOOP, "behavior_id": "b-e9-1"}
        problems = self.file(unlisted, running, self.RELEASE)
        self.assertTrue(any("request_end" in p for p in problems), problems)


PLAYER = FIXTURES / "player"
INVALID = FIXTURES / "invalid"


class PlayerFixtureTest(unittest.TestCase):
    """The player fixtures: timed C1 messages and local inputs in, the renderer's motion_state sequence out."""
    def test_every_player_fixture_is_valid(self):
        files = sorted(PLAYER.glob("*.json"))
        self.assertTrue(files)
        for path in files:
            with self.subTest(path.name):
                self.assertEqual(c1_files.check_player_fixture(json.loads(path.read_text(encoding="utf-8"))), [])


class InvalidFixtureTest(unittest.TestCase):
    def test_every_invalid_fixture_fails(self):
        files = sorted(INVALID.glob("*.json"))
        self.assertTrue(files)
        for path in files:
            with self.subTest(path.name):
                self.assertTrue(c1_files.check_file(json.loads(path.read_text(encoding="utf-8"))))


if __name__ == "__main__":
    unittest.main()
