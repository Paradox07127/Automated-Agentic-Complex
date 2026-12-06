"""tools/motion_replay.py: a recorded stretch of the motion lane, fed again to a fresh Spatial and chooser on a fake
clock with a fake renderer, gives the decisions that were recorded."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

import support  # noqa: F401

import c1  # noqa: E402
from infra.store import open_store  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from tools import motion_replay  # noqa: E402
from traces.motion_lane import MotionLane  # noqa: E402
from traces.trace_format import validate_stream  # noqa: E402
from traces.trace_store import TraceStore, new_trace_id  # noqa: E402
from test_spatial import HELD_THINK, TIMED_THINK, think_pack  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "motion-chooser"  # one runtime character directory per pack
TOOL = Path(__file__).resolve().parents[1] / "tools" / "motion_replay.py"
T0 = 1760900000.0
SEEDS = {"activity": 11, "event": 12, "tier": 13, "fidget": 14, "gesture": 15}  # not the chooser's own
DECISIONS = ("motion.chosen", "behavior.dispatched", "behavior.refused")


def role(state):
    """A role focus row in `state`, as the character agent sets it."""
    done = state == "done"
    return {"display_session": "role:r1", "state": state, "priority": 7 if done else 4, "tool_name": None,
            "tool_category": None, "expires_at": time.time() + 600, "run_id": "r1", "conversation_id": "c",
            "run_generation": 1, "phase": "completed" if done else "running",
            **({"outcome": "succeeded"} if done else {})}


class Recording:
    """agentd's motion lane on a fake clock in whole milliseconds: UserNow, the registry and Spatial with the demo pack
    write into a trace store, Spatial polls each second and its motion clock wakes about every 0.1 s, and a fake
    renderer answers each behavior with prepared and running, each cancel and each replacement, as the Companion
    forwards them."""

    def __init__(self, root):
        self.ms = 0
        self.store = TraceStore(open_store(root / "trace.sqlite3"), producer_epoch=7, clock=self.clock,
                                mono=self.clock)
        lane = MotionLane(lambda kind, trace_id, **fields: self.store.emit(kind, trace_id, **fields))
        self.s = {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
                  "typing": False, "absence": None, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
                  "activity": "switching", "idle_s": None}  # her routine starts nothing while the user switches
        self.registry = Registry(epoch=7)
        self.user_now = UserNow(clock=self.clock, lane=lane)
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 3, 7, clock=self.clock,
                               stage=lambda: self.user_now.snapshot()["stage"], lane=lane)
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.user_now.subscribe(lambda e: e["name"].startswith("stage.") and self.spatial.stage_event(e["name"]))
        self.spatial.use_motion(MotionChooser(FIXTURES / "demo", SEEDS))
        self.spatial.begin()
        self.seen, self.running, self.mic, self.hidden = 0, {}, False, False
        # the motion clock's wakes: late by a few ms each, as a thread's are
        self.wakes = {8 + 100 * k + (3 + 5 * k % 7 if k else 0) for k in range(1000)}

    def clock(self):
        return T0 + self.ms / 1000

    def run(self, until_s, inputs):
        """Each millisecond up to until_s: what runs out expires, the poll, the motion clock and the inputs at their
        ms, {ms: callable}."""
        while self.ms < until_s * 1000:
            self.ms += 1
            for behavior_id, message in list(self.running.items()):
                if message["expires_at_ms"] <= self.clock() * 1000:
                    self.receipt(behavior_id, "expired")
            if self.ms % 1000 == 41:  # a coarse beat each second
                self.user_now.coarse({"ts": self.clock(), "idle_s": 3, "mic_active": self.mic})
            if self.ms in inputs:
                inputs[self.ms]()
                self.flush()
            if self.ms % 1000 == 503 and not self.hidden:
                self.spatial.poll()
                self.flush()
            if self.ms in self.wakes and self.hidden:
                with self.spatial._lock:
                    self.spatial._motion_at = None  # as the motion loop does while she is hidden
            elif self.ms in self.wakes:
                self.spatial.motion_step()
                self.flush()

    def hide(self, hidden):
        """The shell hides or shows her: no poll and no frames while she is hidden."""
        def call():
            self.hidden = hidden
            self.user_now.set_overrides(hidden=hidden)
        return call

    def flush(self):
        while True:
            items = self.registry.intents_since(self.seen)
            if not items:
                return
            message = items[0]
            self.seen = message["seq"]
            if message.get("event") == "behavior":
                old = self.running.get(message["replaces"])
                if old is not None and old["priority"] > message["priority"]:
                    self.receipt(message["behavior_id"], "rejected", "busy")
                    continue
                if old is not None:
                    self.receipt(message["replaces"], "cancelled")
                self.running[message["behavior_id"]] = message
                self.receipt(message["behavior_id"], "prepared")
                self.receipt(message["behavior_id"], "running")
            elif message.get("event") == "behavior_cancel" and message["behavior_id"] in self.running:
                self.receipt(message["behavior_id"], "cancelled")

    def receipt(self, behavior_id, phase, reason=None):
        """One receipt to Spatial, and into the trace once applied, as POST /behavior/receipts does."""
        message = self.running.get(behavior_id)
        generation = 3 if message is None else message["turn_generation"]
        if phase in c1.ENDED:
            self.running.pop(behavior_id, None)
        applied, _ = self.spatial.receipt({"behavior_id": behavior_id, "phase": phase, "reason": reason,
                                           "at_ms": int(self.clock() * 1000), "turn_generation": generation})
        linkage = self.spatial.receipt_trace(behavior_id) if applied else None
        if linkage is not None:
            trace_id, turn_id, behavior_type, _ = linkage
            self.store.emit("behavior.receipt", trace_id, turn_id=turn_id,
                            turn_generation=None if turn_id is None else generation,
                            attrs={"behavior_id": behavior_id, "behavior_type": behavior_type, "phase": phase,
                                   "reason": reason})
        self.flush()

    def base(self):
        return next(b for b, m in self.running.items() if m["type"] == "perform" and m["layer"] == "base")

    def state(self, origin, phase, clip, behavior_id=None, busy=True):
        self.spatial.motion_state({"behavior_id": behavior_id, "origin": origin, "phase": phase, "resting": False,
                                   "busy": busy, "clip": clip})

    def voice(self, on):
        self.s["voicing"] = on
        self.spatial.motion({"kind": "voice", "on": on})

    def set(self, **over):
        return lambda: self.s.update(over)

    def mic_on(self, on):
        return lambda: setattr(self, "mic", on)

    def play(self):
        """The user plays a clip of hers: the renderer cuts her base loop for it."""
        self.receipt(self.base(), "cancelled", "user_play")
        self.state("user", "started", "wave")

    def disconnect(self):
        """The renderer goes away: each behavior it ran ends lost."""
        for behavior_id in list(self.running):
            self.receipt(behavior_id, "cancelled", "connection_lost")

    def export(self, path):
        events = self.store.export()
        path.write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
        return events


class MotionReplayTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.recording = r = Recording(self.root)
        self.addCleanup(r.store.db.close)
        r.run(150, {
            4041: r.set(typing=True), 6041: r.set(typing=False),  # the user types: she accompanies it
            7041: lambda: r.registry.set_role_focus(role("thinking"), generation=3),  # an intent
            9041: lambda: r.voice(True),
            9341: lambda: r.spatial.motion_clause(("u1", "c1"), "explain"),  # a speech clause and its gesture
            10541: lambda: r.spatial.motion_clause_end(("u1", "c1")),
            11041: lambda: r.voice(False),
            12041: lambda: r.registry.set_role_focus(role("done"), generation=3),
            16041: r.play,  # the user's play refuses her base clips
            18041: lambda: r.registry.set_role_focus(role("thinking"), generation=3),
            20041: lambda: r.spatial.set_interaction("active"),  # PUT /settings/live
            24041: lambda: r.state("user", "ended", "wave", busy=False),  # the user's play gives her body back
            24541: lambda: r.registry.set_role_focus(role("done"), generation=3),
            25500: r.mic_on(True),  # a meeting: the quiet stage walks her to the edge
            29041: lambda: r.receipt(next(b for b, m in r.running.items() if m["type"] == "short_walk"), "completed"),
            32500: r.mic_on(False),
            34041: r.disconnect,
            36041: lambda: r.state("local", "started", "pat_react"),
            37041: lambda: r.state("local", "ended", "pat_react"),
        })
        self.path = self.root / "recorded.ndjson"
        self.events = r.export(self.path)

    def replay(self, path, *args):
        out = self.root / "out"
        done = subprocess.run([sys.executable, "-I", str(TOOL), str(path), "--packs", str(FIXTURES), "--out", str(out),
                               *args], capture_output=True, encoding="utf-8", timeout=120)
        diff = json.loads((out / "diff.json").read_text(encoding="utf-8"))
        replayed = [json.loads(line) for line in (out / "replayed.ndjson").read_text(encoding="utf-8").splitlines()]
        return done, diff, replayed

    def kinds(self, events, *kinds):
        return [e for e in events if e["kind"] in kinds]

    def test_a_recording_of_the_current_code_replays_to_the_same_decisions(self):
        self.assertEqual(validate_stream(self.events), [])
        kinds = {e["kind"] for e in self.events}
        self.assertLessEqual({"spatial.began", "motion.chooser", "situation.observed", "motion.intent", "motion.input",
                              "stage.changed", "motion.state", "behavior.receipt", "interaction.preset", *DECISIONS},
                             kinds)
        [began] = self.kinds(self.events, "spatial.began")
        self.assertIsInstance(began["attrs"]["seed"], int)
        self.assertEqual(self.kinds(self.events, "motion.chooser")[-1]["attrs"]["seeds"], SEEDS)
        refused = {e["attrs"]["reason"] for e in self.kinds(self.events, "behavior.refused")}
        self.assertIn("user_play", refused)
        self.assertIn("connection_lost", {e["attrs"]["reason"] for e in self.kinds(self.events, "behavior.receipt")})
        self.assertGreater(len(self.kinds(self.events, *DECISIONS)), 20)
        done, diff, replayed = self.replay(self.path)
        self.assertEqual((done.returncode, diff["differences"]), (0, []), done.stderr)
        self.assertEqual(diff["recorded"], len(self.kinds(self.events, *DECISIONS)))
        self.assertEqual(diff["replayed"], diff["recorded"])
        self.assertIn("0 differences", done.stdout)
        self.assertEqual(validate_stream(replayed), [])
        self.assertEqual([e["attrs"] for e in self.kinds(replayed, "interaction.preset")], [{"preset": "active"}])
        self.assertEqual([(e["kind"], e["attrs"].get("clip"), e["attrs"].get("why"), e["attrs"].get("reason"))
                          for e in self.kinds(replayed, *DECISIONS)],
                         [(e["kind"], e["attrs"].get("clip"), e["attrs"].get("why"), e["attrs"].get("reason"))
                          for e in self.kinds(self.events, *DECISIONS)])

    def test_a_changed_input_shows_in_the_diff(self):
        changed = []
        for e in self.events:
            if e["kind"] == "motion.input" and e["attrs"]["item"]["kind"] == "clause":
                e = {**e, "attrs": {"item": {**e["attrs"]["item"], "intent": "agree"}}}  # no gesture for it
            changed.append(e)
        path = self.root / "changed.ndjson"
        path.write_text("".join(json.dumps(e) + "\n" for e in changed), encoding="utf-8")
        done, diff, _ = self.replay(path)
        self.assertEqual(done.returncode, 1, done.stderr)
        missing = [d["recorded"] for d in diff["differences"] if d["op"] == "missing"]
        self.assertIn(("motion.chosen", "point"), [(d["kind"], d["clip"]) for d in missing])

    def test_from_and_to_narrow_the_decisions_compared(self):
        decisions = self.kinds(self.events, *DECISIONS)
        start, end = decisions[len(decisions) // 3]["t_wall"], decisions[2 * len(decisions) // 3]["t_wall"]
        inside = [e for e in decisions if start <= e["t_wall"] <= end]
        done, diff, _ = self.replay(self.path, "--from", start, "--to", end)
        self.assertEqual((done.returncode, diff["differences"], diff["recorded"]), (0, [], len(inside)), done.stderr)


class ChainAnswerTest(unittest.TestCase):
    """The replay's fake renderer answers a chain perform as the renderer does."""

    def start(self, clips):
        """A replay whose Spatial plays the think pack of clips, the role thinking from 1 s; the chain's id."""
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        self.replay = run = motion_replay.Replay([{"kind": "spatial.began", "producer_epoch": 7, "attrs": {}}], None, root)
        self.addCleanup(run.store.db.close)
        run.begin({"seed": 1, "epoch": 7, "preset": "balanced", "stage": "normal"})
        self.sp, self.registry, self.answers = run.spatial, Registry(epoch=7), []
        self.sp.set_capabilities("think", {"perform": None, "perform/chain": None})
        self.sp.use_motion(MotionChooser(think_pack(root, clips)))
        self.registry.on_intent = self.sp.motion_intent
        receipt = run.receipt
        run.receipt = lambda behavior_id, phase, reason: (
            self.answers.append((behavior_id, phase, round(run.now, 1))), receipt(behavior_id, phase, reason))
        self.clock(1)
        self.registry.set_role_focus(role("thinking"), generation=3)
        self.clock(1)
        [chain] = [m["behavior_id"] for m in run.c1 if m["event"] == "behavior" and "chain" in (m.get("clip") or {})]
        return chain

    def clock(self, seconds):
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.replay.now += spatial.MOTION_WAKE
            self.sp.motion_step()
            self.replay.until(self.replay.now)

    def ended(self, chain):
        [(phase, at)] = [(phase, at) for b, phase, at in self.answers if b == chain and phase in c1.ENDED]
        return phase, at

    def test_a_held_chain_released_with_request_end_plays_its_steps_after_the_hold_and_completes(self):
        chain = self.start(HELD_THINK)
        self.clock(5)
        self.assertIn(chain, self.sp.active)  # the hold has no end of its own
        self.registry.set_role_focus(role("done"), generation=3)
        self.clock(spatial.MOTION_WAKE)
        self.assertEqual([(m["reason"], m.get("condition")) for m in self.replay.c1
                          if m["event"] == "behavior_cancel" and m["behavior_id"] == chain], [("exit", "request_end")])
        released = self.replay.now
        self.clock(3)
        phase, at = self.ended(chain)
        self.assertEqual(phase, "completed")
        self.assertAlmostEqual(at, released + 1.0, delta=spatial.MOTION_WAKE + 1e-6)  # think1_end's length

    def test_a_timed_chain_plays_its_loop_for_hold_s_and_tells_spatial_each_step_it_starts(self):
        chain = self.start(TIMED_THINK)
        dispatched = next(m["t"] for m in self.replay.c1 if m["event"] == "behavior" and m["behavior_id"] == chain)
        self.clock(14)
        phase, at = self.ended(chain)
        self.assertEqual(phase, "completed")
        self.assertAlmostEqual(at, dispatched + 12.0, delta=spatial.MOTION_WAKE + 1e-6)  # 1 s, 5 cycles of 2 s, 1 s
        self.assertEqual([e["attrs"]["clip"] for e in self.replay.store.export() if e["kind"] == "motion.state"
                          and e["attrs"]["behavior_id"] == chain and e["attrs"]["phase"] == "started"],
                         ["think1_start", "think1_loop", "think1_end"])


class BodyStateReplayTest(unittest.TestCase):
    def test_a_new_body_state_is_an_input_of_the_motion_lane_as_agentd_writes_it(self):
        """POST /behavior/body_state writes a new body_state as an input: a refusal repeated after it is written again."""
        from test_body_state import STATE
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        run = motion_replay.Replay([{"kind": "spatial.began", "producer_epoch": 7, "attrs": {}}], None, root)
        self.addCleanup(run.store.db.close)
        run.begin({"seed": 1, "epoch": 7, "preset": "balanced", "stage": "normal"})
        refused = {"behavior_type": "perform", "trigger_source": "routine", "trigger_event": "idle.t1", "priority": 2,
                   "channels": ["body"], "reason": "busy"}
        run.lane.write("behavior.refused", new_trace_id(), None, refused)
        run.handle(1, {"kind": "body.state", "attrs": dict(STATE)})
        self.assertIsNotNone(run.lane.write("behavior.refused", new_trace_id(), None, refused))
        self.assertEqual([e["kind"] for e in run.store.export() if e["kind"] == "body.state"], ["body.state"])


class UserInputReplayTest(unittest.TestCase):
    """What the user does that moves her: the body given back after the user's play, a panel she looks at, typing."""

    def replay_run(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        run = motion_replay.Replay([{"kind": "spatial.began", "producer_epoch": 7, "attrs": {}}], None, root)
        self.addCleanup(run.store.db.close)
        run.begin({"seed": 1, "epoch": 7, "preset": "balanced", "stage": "normal"})
        return run

    def test_a_body_state_that_gives_the_body_back_ends_the_user_s_play(self):
        from test_body_state import STATE
        run = self.replay_run()
        run.spatial.user_play(True)
        run.handle(1, {"kind": "body.state", "attrs": dict(STATE, holder="user")})
        self.assertTrue(run.spatial._user_play)
        run.handle(2, {"kind": "body.state", "attrs": dict(STATE, rev=2, holder=None)})
        self.assertFalse(run.spatial._user_play)

    def test_the_routine_draws_from_a_random_of_its_own(self):
        director = self.replay_run().spatial.director
        self.assertIsNot(director.routine.rng, director.rng)

    def test_a_panel_look_and_a_typing_glance_replay_to_the_same_decisions(self):
        from test_body_state import STATE
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        r = Recording(root)
        self.addCleanup(r.store.db.close)
        r.spatial.set_capabilities("demo", {"observe": None})
        r.run(12, {2041: lambda: r.spatial.body_report(dict(STATE, facing_yaw=0)),
                   5041: lambda: r.spatial.panel("comm", True, "right"),
                   8041: r.spatial.user_typing})
        r.export(root / "recorded.ndjson")
        events = motion_replay.read(root / "recorded.ndjson")
        self.assertEqual(validate_stream(events), [])
        self.assertEqual([(e["attrs"]["look"], e["attrs"]["why"]) for e in events if e["kind"] == "motion.panel"],
                         [("look.left", None)])
        self.assertEqual([e["attrs"]["behavior_type"] for e in events if e["kind"] == "behavior.dispatched"][-1],
                         "observe")
        result = motion_replay.replay(events, str(FIXTURES))
        self.assertEqual((result["differences"], result["replayed_decisions"]), ([], result["recorded"]))
        self.assertEqual([e["kind"] for e in result["replayed"] if e["kind"] in ("motion.panel", "user.typing")],
                         ["motion.panel", "user.typing"])


class ChainRecordingTest(unittest.TestCase):
    def test_the_choice_a_chain_s_completed_sends_replays_from_that_receipt(self):
        """The trace holds the choice that waited for the chain's end before the completed receipt that sent it."""
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        r = Recording(root)
        self.addCleanup(r.store.db.close)
        pack = think_pack(root, TIMED_THINK)
        r.spatial.set_capabilities("think", {"perform": None, "perform/chain": None})
        r.spatial.use_motion(MotionChooser(pack, SEEDS))
        r.run(5, {3041: lambda: r.registry.set_role_focus(role("thinking"), generation=3)})
        [chain] = [b for b, m in r.running.items() if "chain" in (m.get("clip") or {})]
        r.run(30, {18582: lambda: r.spatial.motion({"kind": "event", "key": "user.greet"}),
                   19091: lambda: r.receipt(chain, "completed")})  # between two wakes of the motion clock
        r.export(root / "recorded.ndjson")
        events = motion_replay.read(root / "recorded.ndjson")
        at = next(i for i, e in enumerate(events) if e["kind"] == "behavior.receipt" and e["attrs"]["phase"] == "completed"
                  and e["attrs"]["behavior_id"] == chain)
        self.assertEqual([(e["kind"], e["t_wall"]) for e in events[at - 2:at]],
                         [("motion.chosen", events[at]["t_wall"]), ("behavior.dispatched", events[at]["t_wall"])])
        (root / "packs").mkdir()
        (root / "packs" / "think").symlink_to(pack)
        (root / "packs" / "demo").symlink_to(FIXTURES / "demo")
        self.assertEqual(motion_replay.replay(events, str(root / "packs"))["differences"], [])


class ReloadReplayTest(unittest.TestCase):
    def test_a_new_version_of_her_package_replays_as_a_reload_that_keeps_the_user_s_play(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        r = Recording(root)
        self.addCleanup(r.store.db.close)
        r.run(14, {3041: lambda: r.registry.set_role_focus(role("thinking"), generation=3),
                   6041: r.play,
                   8041: lambda: r.spatial.reload_motion(MotionChooser(FIXTURES / "demo", SEEDS)),
                   10041: lambda: r.registry.set_role_focus(role("done"), generation=3)})
        r.export(root / "recorded.ndjson")
        events = motion_replay.read(root / "recorded.ndjson")
        self.assertEqual([e["attrs"]["pack"] for e in events if e["kind"] == "motion.chooser"], ["demo", "demo"])
        self.assertIn("user_play", [e["attrs"]["reason"] for e in events if e["kind"] == "behavior.refused"])
        self.assertEqual(motion_replay.replay(events, str(FIXTURES))["differences"], [])

    def test_the_new_chooser_s_frames_replay_from_its_first_wake_through_a_clip_end(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        r = Recording(root)
        self.addCleanup(r.store.db.close)
        r.run(40, {8041: lambda: r.spatial.reload_motion(MotionChooser(FIXTURES / "demo", SEEDS))})
        r.export(root / "recorded.ndjson")
        events = motion_replay.read(root / "recorded.ndjson")
        reload = max(i for i, e in enumerate(events) if e["kind"] == "motion.chooser")
        # an idle tier's one-shot and its return to the base, both on the new chooser's frames
        self.assertIn("return to base", [e["attrs"].get("why") for e in events[reload:] if e["kind"] == "motion.chosen"])
        result = motion_replay.replay(events, str(FIXTURES))
        self.assertEqual((result["differences"], result["replayed_decisions"]), ([], result["recorded"]))


class HiddenReplayTest(unittest.TestCase):
    def test_her_frames_replay_from_the_first_wake_after_she_is_shown_through_a_clip_end(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        r = Recording(root)
        self.addCleanup(r.store.db.close)
        r.run(50, {12041: r.hide(True), 19777: r.hide(False)})
        r.export(root / "recorded.ndjson")
        events = motion_replay.read(root / "recorded.ndjson")
        shown = next(i for i, e in enumerate(events) if e["kind"] == "signal.changed" and e["attrs"]["key"] == "hidden"
                     and e["attrs"]["value"] is False)
        self.assertIn("return to base", [e["attrs"].get("why") for e in events[shown:] if e["kind"] == "motion.chosen"])
        result = motion_replay.replay(events, str(FIXTURES))
        self.assertEqual((result["differences"], result["replayed_decisions"]), ([], result["recorded"]))


if __name__ == "__main__":
    unittest.main()
