"""The Director's priority table: at each poll the first level that holds decides what her body does; an intent that
was refused waits for its reason to clear; a session change waits for the transition clip that plays."""
from contextlib import nullcontext
import json
from pathlib import Path
import random
import shutil
import tempfile
import time
import unittest
import unittest.mock

import support  # noqa: F401

import c1  # noqa: E402
from character import director, routine  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.guide import Guide  # noqa: E402
from character.routine import Routine  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation import spatial  # noqa: E402
from observation.body_state import BodyState  # noqa: E402
from test_guide import FakeClient, FakeTimer, observed  # noqa: E402
from test_motion_chooser import transitions_pack  # noqa: E402
import test_server  # noqa: E402
from test_spatial import PACK, T0, Prefer, Quiet, SpatialCase, local_pack, situation, traced  # noqa: E402
from test_trace_format import sample  # noqa: E402
from traces.trace_format import validate_event  # noqa: E402

THINKING = {"session": "codex:A", "state": "thinking"}


class DirectedCase(SpatialCase):
    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage

    def directed(self, **over):
        """The Director's activity layer on: her facts are self.facts, her Behavior publishes to the registry."""
        self.facts = {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0,
                      "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "scene": None,
                      "meeting": False, "fullscreen": False, "typing": False, **over}
        self.spatial.director.facts = lambda: dict(self.facts)
        self.behavior = Behavior(self.registry.set_activity, clock=lambda: self.now)
        self.spatial.director.behavior = self.behavior

    def enter(self, stage):
        self.stage = stage
        self.spatial.stage_event(f"stage.{stage}")


class LevelTest(DirectedCase):
    """One case per level, top to bottom: her routine wants an activity at each poll, and only what the winning level
    allows goes out; nothing is refused."""

    def test_only_the_level_that_holds_acts(self):
        def held():
            self.spatial.user_play(True)
            return THINKING

        def give_way():
            self.enter("quiet")  # the quiet stage's walk to the edge waits behind the give-way
            return {"fullscreen": True}

        def offstage():
            self.stage = "offstage"
            return THINKING

        def returned():
            self.spatial._return_wait = (self.now, None, False)  # Spatial's return waits for the chooser
            return THINKING

        def attend():
            return {"session": "codex:A", "state": "awaiting_approval", "needs_user": True, "related": ["codex:A"]}

        def quiet():
            self.enter("quiet")
            return {}

        def hard():  # a card waits
            self.directed(focus_state="thinking", busy_since=self.now, pending=1)
            return THINKING

        def think():  # a label and a pool only: her routine plays on
            self.directed(focus_state="thinking", busy_since=self.now)
            return THINKING

        # an observe where an eyes row would keep it off its channels, else a walk
        cases = [("held", held, "observe", []), ("give_way", give_way, "observe", ["idle"]),
                 ("offstage", offstage, "observe", []), ("returned", returned, "observe", []),
                 ("speech", lambda: {**THINKING, "user_speaking": True}, "walk", ["listen"]),
                 ("attend", attend, "walk", ["attend_session"]), ("quiet", quiet, "observe", ["short_walk"]),
                 ("hard", hard, "walk", ["accompany"]), ("think", think, "walk", ["accompany", "short_walk"]),
                 ("routine", dict, "walk", ["short_walk"]), ("idle", dict, None, [])]
        for case, arrange, wanted, sent in cases:
            level = "routine" if case == "think" else case
            with self.subTest(case=case):
                self.setUp()
                over = arrange()
                for _ in range(3):
                    self.do(wanted, **over)
                self.assertEqual([m["type"] for m in self.sent], sent)
                self.assertEqual(self.spatial.diag()["refused"], {})
                self.assertEqual(self.spatial.director.level, level)

    def levels(self):
        events = [e for e in self.written if e["kind"] == "director.level"]
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        for event in events:
            self.assertEqual(validate_event({**base, "kind": "director.level", "attrs": event["attrs"]}), [])
        return [(e["attrs"]["from"], e["attrs"]["to"], e["attrs"]["reason"]) for e in events]

    def test_each_level_change_is_traced_once(self):
        self.written = traced(self.spatial)
        self.do("walk")
        for _ in range(5):
            self.step(1, user_speaking=True)
        self.step(1, user_speaking=False)
        # the listen row replaced her walk
        self.assertEqual(self.levels(), [(None, "routine", "routine:walk"), ("routine", "speech", "user_speaking"),
                                         ("speech", "idle", "nothing_runs")])

    def test_a_user_play_that_never_started_gives_her_body_back(self):
        self.written = traced(self.spatial)
        self.spatial.user_play(True)  # the shell asked for it; no renderer played it or told of it
        self.step(1)
        self.step(spatial.LOCAL_BUSY_MAX - 1)
        self.assertEqual((self.spatial.director.level, self.sent), ("held", []))
        self.do("walk")
        self.assertEqual([m["type"] for m in self.sent], ["short_walk"])
        self.assertEqual(self.levels(), [(None, "held", "body_taken"), ("held", "routine", "stale_hold")])
        self.spatial.user_play(True)
        self.spatial.motion_state({"origin": "user", "phase": "started", "clip": "pose", "behavior_id": None,
                                   "resting": False, "busy": True})
        for _ in range(12):  # a play the renderer said it started holds her for as long as it plays
            self.do("walk", 5)
        self.assertEqual(self.spatial.director.level, "held")


class SeatTest(DirectedCase):
    """Seated, a session that works or needs the user keeps her in her seat."""

    def setUp(self):
        super().setUp()
        self.use(Prefer())  # her sit on the floor
        self.directed()

    def sit(self):
        self.do("quiet_sit")
        [sit] = self.sent
        self.assertEqual((sit["type"], sit["target"]), ("sit", None))
        return sit

    def seated(self, seconds, check=lambda: None, **over):
        """A poll every 5 s for seconds; she sits at each and no sit gets behavior_cancel."""
        for _ in range(round(seconds / 5)):
            self.step(5, **over)
            self.assertEqual(self.spatial.posture(), "sit")
            check()
        sits = {m["behavior_id"] for m in self.sent if m["type"] == "sit"}
        self.assertEqual([c for c in self.cancels() if c[0] in sits], [])

    def test_seated_through_a_long_busy_session_she_thinks_in_her_seat(self):
        self.sit()
        self.facts.update(focus_state="thinking", busy_since=self.now)
        self.seated(300, **THINKING)
        self.assertEqual(self.registry.activity, "think")
        self.assertValid()

    def test_seated_through_a_busy_session_her_renewed_sit_keeps_her_routine_from_starting_another(self):
        self.sit()
        self.facts.update(focus_state="thinking", busy_since=self.now)
        routine = self.spatial.director.routine
        with unittest.mock.patch.object(routine, "end", wraps=routine.end) as end:
            self.seated(700, **THINKING)  # past the sit's renewal 30 s before its 600 s lifetime
        self.assertGreaterEqual(len([m for m in self.sent if m["type"] == "sit"]), 2)
        self.assertEqual(end.call_args_list, [])  # the renewed sit is still her routine's: no next one is drawn
        self.assertValid()

    def test_seated_with_an_air_posture_a_long_busy_session_does_not_fly(self):
        self.spatial.offers = lambda name: True  # a package with an air posture
        self.sit()
        self.step(200)
        self.facts.update(focus_state="thinking", busy_since=self.now - 150)
        shown = []
        self.seated(100, lambda: shown.append(self.registry.activity), **THINKING)
        self.assertNotIn("fly", shown)
        self.assertIn("think", shown)
        self.assertValid()

    def test_standing_with_an_air_posture_a_long_busy_session_flies(self):
        self.spatial.offers = lambda name: True
        self.facts.update(focus_state="thinking", busy_since=self.now - routine.FLY_AFTER)
        self.step(1, **THINKING)
        self.assertEqual(self.registry.activity, "fly")

    def test_seated_a_session_that_needs_the_user_turns_her_to_the_user_in_her_seat(self):
        self.sit()
        needs = {"session": "codex:A", "state": "awaiting_approval", "needs_user": True, "related": ["codex:A"]}
        self.step(1, **needs)
        [attend] = [m for m in self.sent if m["type"] == "attend_session"]
        self.assertEqual(attend["target"], {"kind": "session", "display_session": "codex:A", "window_id": None})
        self.seated(300, **needs)
        self.assertValid()


class SeatedThinkTest(DirectedCase):
    """A busy session is a label and a pool: her routine still sits her down, and seated she thinks in her seat."""

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(local_pack(root)))
        self.spatial.offers = lambda name: False  # a package without an air or boss posture
        self.spatial._enter = False  # no entrance
        self.flush()
        self.use(Prefer())  # her sit on the floor

    def run_clock(self, seconds):
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()

    def test_standing_through_a_long_busy_session_her_routine_sits_her_down_to_think(self):
        self.directed(focus_state="thinking", busy_since=self.now - 600)
        self.step(1, **THINKING)
        self.assertEqual(self.registry.activity, "think")
        self.do("quiet_sit")
        self.assertIn(("sit", None), [(m["type"], m["target"]) for m in self.sent])
        for _ in range(10):
            self.run_clock(1)
            self.step(0)
        self.assertEqual(self.spatial.posture(), "sit")
        self.assertEqual((self.registry.activity, self.spatial.chooser.directed), ("think", "think"))
        self.assertIn("session.thinking@sit seat posturePick",
                      [m["trigger"]["event"] for m in self.sent if "within" in m])
        self.assertValid()


class RoutineLoopEndTest(DirectedCase):
    """Her routine's activity whose time is up ends where the loop she plays comes to a boundary, not mid-loop."""

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(local_pack(root)))
        self.spatial._enter = False  # no entrance
        self.flush()
        self.use(Prefer())  # her sit on the floor

    run_clock = SeatedThinkTest.run_clock

    def test_a_sit_whose_time_is_up_stands_where_her_seat_hands_over_from_its_loop(self):
        self.directed()
        chooser = self.spatial.chooser
        quiet_sit = routine.ACTS["quiet_sit"]._replace(duration=(20.0, 20.0))
        with unittest.mock.patch.dict(routine.ACTS, quiet_sit=quiet_sit):
            self.do("quiet_sit")
        sit, = [m["behavior_id"] for m in self.sent if m["type"] == "sit"]
        until = self.now + 20
        while self.now < until - 1:
            self.run_clock(1)
            self.step(0)
        while self.now < until or not (chooser.loop_left() or 0) > 1.0:  # the poll that ends it falls mid-loop
            self.run_clock(spatial.MOTION_WAKE)
        left = chooser.loop_left()
        self.step(0)
        ended = lambda: sit not in self.spatial.active or sit in [c[0] for c in self.cancels()]  # noqa: E731
        self.assertFalse(ended(), "not mid-loop")
        self.assertTrue(self.routine.over("quiet_sit"), "her routine says the sit is over")
        start, wakes = self.now, 0
        while not ended():
            self.assertLess(self.now - start, left + 1, "it ends at her seat's hand-over")
            self.run_clock(spatial.MOTION_WAKE)
            wakes += 1
            if wakes % 10 == 0:  # her polls go on meanwhile
                self.step(0)
        self.assertGreaterEqual(self.now - start, left - 1e-6)
        self.assertLess(self.now - start, left + spatial.MOTION_WAKE + 1e-6)
        self.assertEqual([c[1] for c in self.cancels() if c[0] == sit], ["expired"])


class SessionRestTest(DirectedCase):
    """While a session works she thinks for a spell, then relaxes for one, in turn; a session that needs the user takes
    over at once."""

    def setUp(self):
        super().setUp()
        self.spatial.offers = lambda name: False  # no fly or guard
        self.directed(focus_state="thinking", busy_since=self.now)

    def runs(self, seconds, **over):
        """A poll each second for seconds: the runs of the activity shown, as [name, first poll, last poll]."""
        runs = []
        for _ in range(seconds):
            self.step(1, **over)
            if runs and runs[-1][0] == self.registry.activity:
                runs[-1][2] = self.now
            else:
                runs.append([self.registry.activity, self.now, self.now])
        return runs

    def test_a_long_busy_session_alternates_think_and_relax_spells(self):
        runs = self.runs(900, **THINKING)
        names = [run[0] for run in runs]
        self.assertEqual(names[0], "think")
        self.assertEqual(set(names), {"think", "relax"})
        self.assertGreaterEqual(min(names.count("think"), names.count("relax")), 2, names)
        for name, first, last in runs[:-1]:  # the last spell is cut by the end of the run
            low, high = director.THINK_SPELL if name == "think" else director.REST_SPELL
            self.assertTrue(low <= last + 1 - first <= high + 1, (name, first, last))
        self.assertIn(self.spatial.director.level, ("routine", "idle"))  # her routine is not held back

    def test_a_session_that_needs_the_user_during_a_relax_spell_takes_over_at_once(self):
        for _ in range(int(director.THINK_SPELL[1]) + 1):
            self.step(1, **THINKING)
        self.assertEqual(self.registry.activity, "relax")
        self.facts.update(focus_state="awaiting_approval", busy_since=None, pending=1)
        sent = len(self.sent)
        self.step(1, session="codex:A", state="awaiting_approval", needs_user=True, related=["codex:A"])
        self.assertEqual((self.spatial.director.level, self.registry.activity), ("attend", "wait"))
        self.assertIn("attend_session", [m["type"] for m in self.sent[sent:]])


class SessionRestMotionTest(DirectedCase):
    """Through Spatial and the chooser: a long busy session plays her idle tiers in its relax spells and the session's
    pool in its think spells."""

    def test_a_long_busy_session_plays_idle_tiers_and_the_session_pool(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(local_pack(root)))
        self.spatial.offers = lambda name: False
        self.spatial._enter = False
        self.flush()
        self.directed(focus_state="thinking", busy_since=self.now)
        self.step(1, **THINKING)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "codex:A"}, False)
        for _ in range(600):  # a poll each second between the motion clock's wakes
            for _ in range(round(1 / spatial.MOTION_WAKE)):
                self.now += spatial.MOTION_WAKE
                self.spatial.motion_step()
                self.flush()
            self.step(0)
        whys = [c["why"] for c in self.spatial.chooser.choices]
        self.assertTrue(any(why.startswith("idle.t") for why in whys), whys)
        self.assertTrue(any(why.startswith("session.") for why in whys), whys)


def landing(pack):
    """pack's motion graph gets an authored exit from her air loop down to her base."""
    (pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": [
        {"from": "fly_loop", "to": "base_loop", "kind": "exit", "blend_s": 0.9, "runtime_gap_cm": 54.0}]}),
        encoding="utf-8")
    path = pack / "presentation.json"
    doc = json.loads(path.read_text(encoding="utf-8"))
    doc["animation"]["data"].append({"file": "animation/motion-graph.json"})
    path.write_text(json.dumps(doc), encoding="utf-8")
    return pack


class AirWayBackTest(DirectedCase):
    """She takes off only where the chooser has a way back down to standing."""

    def flies(self, pack):
        self.setUp()
        self.spatial.use_motion(MotionChooser(pack))
        self.spatial._enter = False  # no entrance
        self.flush()
        self.directed(focus_state="thinking", busy_since=self.now - routine.FLY_AFTER)
        shown = []
        for _ in range(5):
            self.step(1, **THINKING)
            shown.append(self.registry.activity)
        return "fly" in shown

    def test_fly_is_drawn_only_with_a_way_down(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        self.assertFalse(self.flies(local_pack(root / "stuck")), "no way down: she stays standing")
        self.assertTrue(self.flies(landing(local_pack(root / "lands"))))


class OneShotTest(DirectedCase):
    """A one-shot shows while the chooser plays the chain it drew for it, and no longer."""

    def pack(self, root, seconds):
        """local_pack with a react activity whose one clip plays `seconds`."""
        pack = local_pack(root)

        def edit(name, change):
            path = pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        edit("actor/manifest.json", lambda d: d["clips"].append({"name": "cheer_long", "length": seconds,
                                                                  "loop": False}))
        edit("animation/palette-contract.json", lambda d: d["clips"].append({"name": "cheer_long", "loop": False}))
        edit("animation/intent-motion-map.json", lambda d: (d["clips"].update(cheer_long={"interruptible": True}),
                                                            d["activities"].update(react={"*": ["cheer_long"]})))
        return pack

    def shown(self, pack, seconds):
        """The activity shown at each poll for seconds after a fresh result, a poll each second with the motion clock's
        wakes between them."""
        self.spatial.use_motion(MotionChooser(pack))
        self.spatial._enter = False
        self.flush()
        self.directed()
        self.step(1)
        self.behavior.event("dispatch_done")
        shown = []
        for _ in range(seconds):
            for _ in range(round(1 / spatial.MOTION_WAKE)):
                self.now += spatial.MOTION_WAKE
                self.spatial.motion_step()
                self.flush()
            self.step(0)
            shown.append(self.registry.activity)
        return shown

    def test_a_react_shows_until_its_clip_has_played(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        shown = self.shown(self.pack(root / "long", 13.0), 20)
        self.assertIn("cheer_long", [m["clip"]["id"] for m in self.sent if m["type"] == "perform"])
        self.assertTrue(12 <= shown.count("react") <= 14, shown)
        self.assertEqual(shown[-1], "relax")

    def test_a_react_the_chooser_draws_nothing_for_shows_one_poll(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        self.assertEqual(self.shown(local_pack(root / "none"), 10).count("react"), 1)


class FidgetDetourTest(DirectedCase):
    """Her routine's fidget over the relax loop she holds: a detour from that loop and back to it."""

    def pack(self, root):
        """local_pack with a held relax chain lounge_start, lounge_loop, lounge_end and a fidget activity fidget_a."""
        pack = local_pack(root)
        clips = {"lounge_start": (1.0, False, {"next": "lounge_loop"}),
                 "lounge_loop": (2.0, True, {"hold_policy": "while_requested", "exit": "lounge_end"}),
                 "lounge_end": (1.0, False, {}), "fidget_a": (1.5, False, {})}

        def edit(name, change):
            path = pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        edit("actor/manifest.json", lambda d: d["clips"].extend(
            {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
        edit("animation/palette-contract.json", lambda d: d["clips"].extend(
            {"name": n, "loop": r[1]} for n, r in clips.items()))
        edit("animation/intent-motion-map.json", lambda d: (
            d["clips"].update({n: r[2] for n, r in clips.items()}),
            d["activities"].update(relax={"*": ["lounge_start"]}, fidget={"*": ["fidget_a"]})))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            {n: {"stance_start": "stand", "stance_end": "stand"} for n in clips}))
        return pack

    def run_for(self, seconds):
        """The activity shown at each poll for seconds, a poll each second with the motion clock's wakes between."""
        shown = []
        for _ in range(seconds):
            for _ in range(round(1 / spatial.MOTION_WAKE)):
                self.now += spatial.MOTION_WAKE
                self.spatial.motion_step()
                self.flush()
            self.step(0)
            shown.append(self.registry.activity)
        return shown

    def test_a_fidget_over_her_held_relax_loop_plays_back_to_it_without_its_exit_or_start(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        chooser = MotionChooser(self.pack(root))
        self.spatial.use_motion(chooser)
        self.spatial._enter = False
        self.flush()
        urges = []
        self.routine.urge = lambda relaxing: urges.pop(0) if urges and relaxing else None
        self.directed()
        self.run_for(10)
        self.assertEqual(chooser.current, "lounge_loop")
        start = len(chooser.choices)
        urges.append("fidget")
        shown = self.run_for(10)
        clips = [c["clip"] for c in chooser.choices[start:]]
        self.assertIn("fidget", shown)
        self.assertEqual(shown[-1], "relax")
        self.assertIn("fidget_a", clips)
        self.assertNotIn("lounge_start", clips)
        self.assertNotIn("lounge_end", clips)
        self.assertEqual(clips[clips.index("fidget_a") + 1], "lounge_loop", clips)


class OffstageTest(DirectedCase):
    def test_half_an_hour_offstage_proposes_nothing_again(self):
        self.stage = "offstage"
        self.step(1, **THINKING)
        first = (len(self.sent), sum(self.spatial.diag()["refused"].values()))
        for _ in range(1800):
            self.step(1)
        self.assertEqual((len(self.sent), sum(self.spatial.diag()["refused"].values())), first)


class Port:
    """A BodyPort that runs nothing and answers each submit with `refuse` (None admits it)."""

    def __init__(self):
        self.active, self.records, self.capabilities = {}, {}, None
        self.switches = dict(spatial.DEFAULT_SWITCHES)
        self.stage_now, self.taken, self.refuse = "normal", False, None
        self.one_shot = False  # a one-shot perform of the chooser plays on her base layer
        self.busy = set()  # _key of the proposals refused busy that still wait
        self.unsupported_types = set()  # (type, target, variant, asked) of the proposals refused unsupported
        self.body_state = BodyState()
        self.submits = []

    def stage(self):
        return self.stage_now

    def submit(self, spec, s, now, lapsed=(), renews=None):
        self.submits.append(spec)
        if self.refuse is None:
            return True, None, f"b-{len(self.submits)}"
        if self.refuse in ("user_play", "local"):
            self.taken = True  # what Spatial refuses for holds her body
        if self.refuse == "busy":
            self.busy.add(director._key(spec))
        if self.refuse == "unsupported":
            self.unsupported_types.add((spec["type"], json.dumps(spec["target"]), spec.get("variant"),
                                        director._asked(spec)))
        return False, self.refuse, None

    def cancel(self, record, reason, source):
        pass

    def capable(self, kind, target, variant=None):
        return True

    def forbidden(self, kind, target, typing):
        return False

    def unsupported(self, kind, target, variant=None, asked=None):
        return (kind, json.dumps(target), variant, asked) in self.unsupported_types

    def speaking(self, s):
        return bool(s["speaking"] or s["voicing"])

    def gives_way(self, s):
        return False

    def window_state(self, window_id):
        return None, 0

    def busy_on(self, kind, target, now, key=None):
        return any(k[0] == kind and key in (None, k) for k in self.busy)

    def running_key(self, key):
        return False

    def body_taken(self):
        return self.taken

    def returning(self):
        return False

    def performing(self):
        return self.one_shot

    def posture(self):
        return "stand"

    def offers(self, name):
        return False

    def loop_left(self):
        return None

    def set_activity(self, name, mood):
        pass

    def fidget(self, mood):
        return False

    def acting(self, name):
        return False

    def gesture(self, intent):
        pass

    def face_user(self, s, face):
        pass

    def release_stale_hold(self, held_s):
        return False

    def trace_level(self, previous, level, reason):
        pass


class RefusalTest(unittest.TestCase):
    """A refused intent is not proposed again while what decided it holds, and is once its reason clears."""

    def make(self, reason, **over):
        self.port, self.now = Port(), T0
        self.director = director.Director(self.port, random.Random(0), Quiet(), None, "balanced")
        self.s = situation(**{**THINKING, **over})
        self.port.refuse = reason

    def poll(self, seconds=1.0, **over):
        self.now += seconds
        self.s.update(over)
        self.director.poll(dict(self.s), self.now)
        return len(self.port.submits)

    def test_each_reason_holds_its_intent_until_it_clears(self):
        def busy():
            self.port.busy.clear()  # her body came free

        def user_play():
            self.port.taken = False

        def switches():
            self.port.switches = {**self.port.switches, "hold_window_edge": False}

        def stage():
            self.port.stage_now = "quiet"

        def switch():
            self.port.unsupported_types.clear()  # a character or package switch: Spatial forgets its answers
            self.director.forget()

        cases = [("busy", {}, busy), ("unsupported", {}, switch), ("user_play", {}, user_play),
                 ("local", {}, user_play), ("speech", {"voicing": True}, lambda: self.s.update(voicing=False)),
                 ("switch_off", {}, switches),
                 ("stage", {}, stage), ("stale", {}, lambda: self.s.update(session="codex:B"))]
        for reason, over, clear in cases:
            with self.subTest(reason=reason), \
                    self.assertLogs("character.director", "WARNING") if reason == "stage" else nullcontext():
                self.make(reason, **over)
                self.assertEqual(self.poll(), 1)
                for _ in range(3600):
                    self.assertEqual(self.poll(), 1, "inputs unchanged, however long")
                clear()
                self.assertEqual(self.poll(), 2)
                if reason != "stale":  # a refusal without a condition waits for another intent
                    self.assertEqual(self.port.submits[0], self.port.submits[1])

    def test_an_admitted_row_is_not_sent_again_while_it_holds(self):
        self.make(None)
        for _ in range(5):
            self.assertEqual(self.poll(), 1)
        self.assertEqual(self.poll(user_speaking=True), 2)
        self.assertEqual(self.poll(user_speaking=False), 3, "the row that holds again is a new run of it")


def body(holder=None, floor_seat=True, tops=(), edges=(), rev=1, walk=(0, 1000)):
    """A renderer's body_state for window 101: tops (window_id, sit, climb), edges (window_id, side, reach), walk the
    (left, right) ends she walks between."""
    return {"rev": rev, "at_ms": rev, "holder": holder, "blocks": [],
            "places": {"floor_seat": floor_seat,
                       "window_tops": [{"window_id": w, "generation": 1, "sit": sit, "climb": climb, "why": None}
                                       for w, sit, climb in tops],
                       "edges": [{"window_id": w, "generation": 1, "side": side, "reach": reach, "why": None}
                                 for w, side, reach in edges],
                       "walk": {"left_pt": walk[0], "right_pt": walk[1], "free_left": 100, "free_right": 100}}}


class BodyStateTest(DirectedCase):
    """With the renderer's body_state the Director reads who holds her body and where she can go; without one it
    decides as before."""

    def test_a_drag_the_users_play_or_her_local_reaction_in_the_body_state_holds_every_level(self):
        for holder in ("drag", "user", "local"):
            with self.subTest(holder=holder):
                self.setUp()
                self.spatial.body_state.update(body(holder))
                self.do("walk")
                self.assertEqual((self.sent, self.spatial.director.level), ([], "held"))
                self.spatial.body_state.update(body(None, rev=2))
                self.do("walk")
                self.assertEqual([m["type"] for m in self.sent], ["short_walk"])

    def test_a_short_walk_steps_to_a_side_with_room_and_walks_back_every_third_time(self):
        state = body()
        state["places"]["walk"].update(free_left=0, free_right=100)
        self.spatial.body_state.update(state)
        for n in range(6):
            self.do("walk")
            walk = self.sent[-1]
            target = walk["target"]
            self.assertEqual((walk["type"], target["kind"], target["side"], target["returns"]),
                             ("short_walk", "step", "right", n % 3 == 2))
            self.assertTrue(0.5 <= target["strides"] <= 3.3)
            self.receipt(walk["behavior_id"], "completed")
        self.assertValid()
        state = body(rev=2)
        state["places"]["walk"].update(free_left=0, free_right=0)
        self.spatial.body_state.update(state)
        self.do("walk")
        self.assertEqual(len(self.sent), 6, "no side has room for a step")

    def test_a_walk_refused_busy_goes_again_at_the_poll_the_body_state_reports_her_free(self):
        self.spatial.body_state.update(body("seat"))
        self.busy = {"short_walk"}
        self.do("walk")
        self.assertEqual(self.receipts(self.sent[0]["behavior_id"]), [("rejected", "busy")])
        self.busy = set()
        self.routine.wanted = "walk"
        for _ in range(60):
            self.step()
        self.assertEqual(len(self.sent), 1, "nothing is offered while she is held, however long")
        self.spatial.body_state.update(body(None, rev=2))
        self.step()
        self.assertEqual([m["type"] for m in self.sent], ["short_walk"] * 2, "at the first poll she is free")
        self.assertValid()

    def test_edge_holds_climbs_and_sits_go_only_where_the_body_state_says_she_reaches(self):
        for wanted, reach, kind in (("window_edge", body(edges=[(101, "right", True)]), "hold_window_edge"),
                                    ("window_top", body(tops=[(101, False, True)]), "climb_window_top"),
                                    ("quiet_sit", body(floor_seat=True), "sit")):
            with self.subTest(kind=kind):
                self.setUp()
                self.use(Prefer("window", "left"))
                closed = body(floor_seat=False, tops=[(101, False, False)], edges=[(101, "left", False)])
                self.spatial.body_state.update(closed)
                self.do(wanted)
                self.assertEqual([m for m in self.sent if m["type"] == kind], [])
                self.spatial.body_state.update({**reach, "rev": 2})
                self.do(wanted, 20)
                [sent] = [m for m in self.sent if m["type"] == kind]
                if kind == "hold_window_edge":
                    self.assertEqual(sent["target"]["side"], "right")

    def test_after_the_user_drops_her_no_sit_or_climb_starts_for_a_while_but_a_walk_does(self):
        for wanted, kind in (("quiet_sit", "sit"), ("window_top", "climb_window_top")):
            with self.subTest(kind=kind):
                self.setUp()
                self.use(Prefer())
                tops = [(101, True, True)]
                for rev, holder in enumerate(("drag", "local", None), 1):
                    self.spatial.body_report(body(holder, tops=tops, rev=rev))
                self.do(wanted)
                self.assertEqual([m for m in self.sent if m["type"] in director.SEATED], [])
                self.do("walk")
                self.assertEqual([m["type"] for m in self.sent], ["short_walk"])
                self.receipt(self.sent[-1]["behavior_id"], "completed")
                self.do(wanted, director.AFTER_DROP_STAND)
                self.assertEqual([m["type"] for m in self.sent if m["type"] in director.SEATED], [kind])

    def test_a_renderer_that_reports_its_capabilities_again_leaves_the_body_state_unknown(self):
        self.spatial.body_state.update(body("drag"))
        self.assertEqual(self.spatial.running(), [])  # no behavior open, so no connection_lost receipt comes
        self.spatial.set_capabilities("aster", {"sit": None})
        self.assertFalse(self.spatial.body_state.known)
        self.do("walk")
        self.assertEqual([m["type"] for m in self.sent], ["short_walk"])


def scene(x=400, front=None, her="free"):
    """A Companion window scene: windows 101 and 202 away from her, 101 at x; front: the focused one's id."""
    windows = [{"window_id": w, "generation": 1, "display_id": 1, "order": n, "edges": [],
                "frame": {"x": x if w == 101 else 1200, "y": 0, "w": 300, "h": 200}} for n, w in enumerate((101, 202))]
    her_box = {"x": 2000, "y": 350, "w": 100, "h": 300}
    return {"display_id": 1, "y_down": False, "play": True, "body": dict(her_box), "visual": dict(her_box), "her": her,
            "attached_visible": None, "window_drag": False, "windows": windows, "pointed": [],
            "front": front and {"window_id": front, "generation": 1, "fraction": 0.0}}


class WindowHoldCase(DirectedCase):
    def look(self, **over):
        """The Companion's next window scene."""
        self.seq = getattr(self, "seq", 0) + 1
        self.spatial.window_scene.post(self.seq, scene(**over), "companion")


class BlockedTargetTest(WindowHoldCase):
    def test_a_blocked_target_is_held_while_its_window_stays_and_lifts_once_it_moves_or_she_is_moved(self):
        for reason in ("no_room", "target_gone"):
            for lift in ({"x": 500}, {"her": "dragging"}):
                with self.subTest(reason=reason, lift=lift):
                    self.setUp()
                    self.use(Prefer("window"))
                    self.look()
                    self.do("observe")
                    [observe] = self.sent
                    self.receipt(observe["behavior_id"], "blocked", reason)
                    count = len(self.sent)
                    for _ in range(900):
                        self.look()
                        self.do("observe")
                    self.assertNotIn(observe["target"],
                                     [m["target"] for m in self.sent[count:] if m["type"] == "observe"])
                    self.look(**lift)
                    self.do("observe")
                    self.assertEqual((self.sent[-1]["type"], self.sent[-1]["target"]), ("observe", observe["target"]))


class CoveredWalkTest(WindowHoldCase):
    def stay(self, seconds, **over):
        self.look(front=over.get("window_id", self.s["window_id"]))
        self.step(**over)
        for _ in range(seconds - 1):
            self.look(front=self.s["window_id"])
            self.step()

    def walks(self, window_id):
        return [m for m in self.sent if m["type"] == "short_walk" and m["target"]["window_id"] == window_id]

    def test_a_walk_a_window_covered_keeps_its_window_until_it_is_focused_again(self):
        self.use(Prefer("idle", fraction=0.0))  # every focus-walk draw wins
        self.stay(15, window_id=101)
        self.stay(11, window_id=202)
        [walk] = self.walks(202)
        record = self.spatial.active[walk["behavior_id"]]
        with self.spatial._lock:  # as Spatial ends a walk that took her behind a window
            self.spatial._end(record, "covered")
            self.spatial._cancel(record, "covered", "end_walk_for_cover")
        self.flush()
        self.assertTrue(self.spatial.director._target_held("short_walk", record["behavior"]["target"]))
        self.stay(900)
        self.assertTrue(self.spatial.director._target_held("short_walk", record["behavior"]["target"]),
                        "held while the window stays as it was")
        self.stay(15, window_id=101)
        for walk in self.walks(101):  # she arrives: no walk cuts one under way
            if walk["behavior_id"] in self.spatial.active:
                self.receipt(walk["behavior_id"], "completed")
        self.stay(11, window_id=202)
        self.assertEqual(len(self.walks(202)), 2, "the user focused it again")


class TransitionWaitTest(SpatialCase):
    """A session change while a transition clip plays waits for that clip to finish."""

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.stage = lambda: "normal"
        self.spatial.use_motion(MotionChooser(transitions_pack(root)))
        self.spatial._enter = False  # no entrance

    def run_clock(self, seconds):
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()

    def clips(self):
        played = [m["clip"]["id"] for m in self.sent if m["type"] == "perform"]
        return [c for i, c in enumerate(played) if i == 0 or played[i - 1] != c]

    def test_a_session_change_during_a_bridge_waits_for_its_end(self):
        self.run_clock(1)
        self.spatial.motion_intent({"intent": "think", "state": None, "display_session": "codex:A"}, False)
        self.run_clock(0.5)
        self.assertEqual(self.spatial.chooser.playhead()[0], "lean_in")
        self.spatial.motion_intent({"intent": "idle", "state": "awaiting_approval", "display_session": "codex:A"},
                                   False)
        self.run_clock(2)
        clips = self.clips()
        at = clips.index("lean_in")
        self.assertEqual(clips[at:at + 2], ["lean_in", "relax_loop"], "the bridge plays to its end")
        self.assertEqual(self.spatial.chooser.last_input[1], "awaiting_approval", "then the session change goes in")
        self.assertValid()

    def test_a_session_change_during_a_bridge_waits_for_the_clip_it_hands_over_to_to_blend_in(self):
        self.run_clock(1)
        self.spatial.motion_intent({"intent": "think", "state": None, "display_session": "codex:A"}, False)
        self.run_clock(0.5)
        self.spatial.motion_intent({"intent": "idle", "state": "awaiting_approval", "display_session": "codex:A"},
                                   False)
        chooser, at = self.spatial.chooser, []
        send = chooser.send
        chooser.send = lambda item: at.append(chooser.playhead()) or send(item)
        self.run_clock(2)
        self.assertEqual(chooser.last_input[1], "awaiting_approval")
        self.assertEqual((at[0][0], at[0][2]), ("relax_loop", None), "relax_loop had blended in when it went in")

    def test_the_quiet_stage_or_an_activity_during_a_bridge_waits_for_its_end(self):
        for kind, change in (("quiet", lambda: self.spatial.stage_event("stage.quiet")),
                             ("activity", lambda: self.spatial.set_activity("relax", None))):
            with self.subTest(kind=kind):
                self.setUp()
                self.run_clock(1)
                self.spatial.motion_intent({"intent": "think", "state": None, "display_session": "codex:A"}, False)
                self.run_clock(0.5)
                chooser, moving = self.spatial.chooser, []
                self.assertTrue(chooser.moving)
                send = chooser.send
                chooser.send = lambda item: moving.append((item["kind"], chooser.moving)) or send(item)
                change()
                self.run_clock(2)
                self.assertEqual(moving, [(kind, False)], "it goes in once the bridge has handed over")
                clips = self.clips()
                self.assertEqual(clips[clips.index("lean_in"):][:2], ["lean_in", "relax_loop"])


def local(hour):
    return time.mktime((2026, 10, 19, hour, 0, 0, 0, 0, -1))


NEEDS = {"session": "codex:A", "state": "awaiting_approval", "needs_user": True, "related": ["codex:A"]}


class RenewalOwnershipTest(DirectedCase):
    """A renewal takes the place of what it renews in her rows and plan, and a rejected one gives it back."""

    def test_a_renewed_typing_row_still_gives_way_to_a_session_that_needs_the_user(self):
        self.step(1, typing=True)
        for _ in range(590):  # past the row's renewal RENEW before its 600 s lifetime
            self.step(1)
        self.assertGreaterEqual(len([m for m in self.sent if m["type"] == "accompany"]), 2)
        self.step(1, typing=False, **NEEDS)
        self.assertIn("attend_session", [m["type"] for m in self.sent])
        self.assertNotIn("busy", self.spatial.diag()["refused"])

    def test_a_rejected_seat_renewal_leaves_her_routine_its_seat(self):
        self.use(Prefer())  # her sit on the floor
        self.directed(focus_state="thinking", busy_since=self.now)
        self.do("quiet_sit")
        [sit] = self.sent
        self.busy = {"sit"}  # the renderer rejects the renewal busy: the old sit runs on
        routine = self.spatial.director.routine
        with unittest.mock.patch.object(routine, "end", wraps=routine.end) as end:
            while len([m for m in self.sent if m["type"] == "sit"]) < 2:
                self.step(1, **THINKING)
            [renewal] = [m for m in self.sent if m["type"] == "sit"][1:]
            self.assertEqual(self.receipts(renewal["behavior_id"]), [("rejected", "busy")])
            for _ in range(3):
                self.step(1)
        self.assertEqual(end.call_args_list, [])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.director._plan["ids"], [sit["behavior_id"]])


class ActivityLevelTest(DirectedCase):
    """Only the levels that let her take up another activity give the chooser one, and a one-shot shows only where
    her routine has her."""

    def setUp(self):
        super().setUp()
        self.directed()
        self.given = []
        self.spatial.set_activity = lambda name, mood: self.given.append(name)

    def test_held_give_way_offstage_return_and_speech_give_the_chooser_nothing_new(self):
        def held():
            self.spatial.user_play(True)
            return {}

        def offstage():
            self.stage = "offstage"
            return {}

        def returned():
            self.spatial._return_wait = (self.now, None, False)
            return {}

        cases = [("held", held), ("give_way", lambda: {"fullscreen": True}), ("offstage", offstage),
                 ("returned", returned), ("speech", lambda: {"speaking": True}),
                 ("speech", lambda: {"user_speaking": True})]
        for level, arrange in cases:
            with self.subTest(level=level):
                self.setUp()
                self.step(1)
                self.assertEqual(self.given, ["relax"])
                over = arrange()
                self.facts.update(focus_state="thinking", busy_since=self.now)
                self.behavior.event("dispatch_done")  # a fresh result
                for _ in range(3):
                    self.step(1, **over)
                self.assertEqual(self.spatial.director.level, level)
                self.assertEqual(self.given, ["relax"])
                self.assertNotEqual(self.registry.activity, "react")

    def test_a_one_shot_ends_when_a_session_needs_the_user(self):
        self.step(1)
        self.behavior.event("dispatch_done")
        self.step(1)
        self.assertEqual(self.registry.activity, "react")
        self.facts.update(focus_state="awaiting_approval", needs_user=True, pending=1)
        self.step(1, **NEEDS)
        self.assertEqual((self.spatial.director.level, self.registry.activity), ("attend", "wait"))
        self.behavior.event("dispatch_done")
        self.step(1)
        self.assertEqual(self.registry.activity, "wait")

    def test_no_fly_starts_while_a_level_above_the_hard_schedule_holds(self):
        self.spatial.offers = lambda name: True
        self.facts.update(focus_state="thinking", busy_since=self.now - 400)
        self.spatial.user_play(True)
        for _ in range(3):
            self.step(1, **THINKING)
        self.assertEqual(self.spatial.director.level, "held")
        self.assertNotEqual(self.registry.activity, "fly")
        self.spatial.user_play(False)
        self.step(1, **THINKING)
        self.assertEqual(self.registry.activity, "fly")

    def test_fullscreen_without_attention_starts_no_fly(self):
        self.spatial.offers = lambda name: True
        self.facts.update(focus_state="thinking", busy_since=self.now - 400, fullscreen=False)  # no ActivityContext
        for _ in range(3):
            self.step(1, fullscreen=True, **THINKING)
        self.assertNotEqual(self.registry.activity, "fly")

    def test_a_character_switch_gives_her_activity_to_the_new_character_again(self):
        self.step(1)
        shown = []
        self.behavior.show = lambda *args: shown.append(args[0])
        self.spatial.use_motion(None)
        self.step(1)
        self.assertEqual(shown, ["relax"])


class SentRowTest(DirectedCase):
    """A row or rest sent for its inputs is sent again once the renderer rejected or lost it, or it ran out."""

    def test_a_row_the_renderer_rejected_busy_goes_again_once_her_body_is_free(self):
        self.busy = {"attend_session"}
        self.step(1, **NEEDS)
        [attend] = [m for m in self.sent if m["type"] == "attend_session"]
        self.assertEqual(self.receipts(attend["behavior_id"]), [("rejected", "busy")])
        self.busy = set()
        for _ in range(15):
            self.step(1)
        self.assertEqual(len([m for m in self.sent if m["type"] == "attend_session"]), 2)

    def test_a_row_a_lost_renderer_ended_goes_again(self):
        self.step(1, typing=True)
        [row] = self.sent
        self.receipt(row["behavior_id"], "cancelled", "connection_lost")
        self.step(1)
        self.assertEqual([m["type"] for m in self.sent], ["accompany", "accompany"])


class BlockedRowTest(WindowHoldCase):
    def test_a_row_blocked_on_its_window_goes_again_once_the_window_moves(self):
        self.look()
        self.step(1, **NEEDS)
        [attend] = [m for m in self.sent if m["type"] == "attend_session"]
        self.assertEqual(attend["target"]["window_id"], 101)
        self.receipt(attend["behavior_id"], "blocked", "target_gone")
        for _ in range(30):
            self.look()
            self.step(1)
        self.assertEqual(len([m for m in self.sent if m["type"] == "attend_session"]), 1, "while the window stays")
        self.look(x=500)
        self.step(1)
        self.assertEqual(len([m for m in self.sent if m["type"] == "attend_session"]), 2)


class OffstageRowTest(DirectedCase):
    def test_offstage_renews_no_event_row(self):
        self.step(1, typing=True)
        [row] = self.sent
        self.stage = "offstage"
        for _ in range(620):
            self.step(1)
        self.assertEqual(self.sent, [row])

    def test_giving_way_offstage_offers_no_event_row(self):
        for why in ("fullscreen", "holder"):
            with self.subTest(why=why):
                self.setUp()
                self.stage = "offstage"
                if why == "holder":
                    self.spatial.body_state.update(body("give_way"))
                with self.assertNoLogs("character.director", "WARNING"):
                    for _ in range(5):
                        self.step(1, fullscreen=why == "fullscreen", **NEEDS)
                self.assertEqual(self.spatial.director.level, "give_way")
                self.assertEqual(self.sent, [])


class NightRestTest(DirectedCase):
    """At night user_now's absence is a rest: on the quiet stage after the walk to the edge, and only where she can sit."""

    def setUp(self):
        super().setUp()
        self.now = local(1)

    def away(self):
        self.directed(presence="afk", presence_s=200.0)

    def test_on_the_quiet_stage_she_rests_after_the_walk_to_the_edge(self):
        self.step(0, idle_s=10.0)
        self.enter("quiet")
        self.away()
        for _ in range(3):
            self.step(1, idle_s=200.0)
        [walk] = self.sent
        self.assertEqual((walk["type"], walk["target"]), ("short_walk", director.EDGE))
        self.receipt(walk["behavior_id"], "completed")
        self.step(1)
        self.assertEqual([(m["type"], m["trigger"]["event"]) for m in self.sent[1:]], [("sit", "rest")])
        self.assertNotIn(walk["behavior_id"], [c[0] for c in self.cancels()])

    def test_no_rest_sit_where_the_body_state_has_no_floor_seat(self):
        self.spatial.body_state.update(body(floor_seat=False))
        self.away()
        for _ in range(3):
            self.step(1, idle_s=200.0)
        self.assertEqual([m for m in self.sent if m["type"] == "sit"], [])


class SleepTest(DirectedCase):
    """Her sleep and her rest sit are one decision."""

    def test_tired_and_away_her_sleep_and_her_rest_go_together(self):
        self.now = local(2)  # her energy is under TIRED at this hour
        away = routine.SLEEP_AFTER_TIRED + 100
        self.directed(presence="afk", presence_s=away)
        self.step(1, absence={"id": "1-1", "since": self.now - away})
        self.assertEqual(self.registry.activity, "sleep")
        self.assertEqual([m["trigger"]["event"] for m in self.sent if m["type"] == "sit"], ["rest"])

    def test_away_while_a_session_waits_for_the_user_she_does_not_sleep(self):
        away = routine.SLEEP_AFTER + 100
        self.directed(focus_state="awaiting_input", needs_user=True, presence="afk", presence_s=away)
        self.step(1, session="codex:A", state="awaiting_input", needs_user=True,
                  absence={"id": "1-1", "since": self.now - away})
        self.assertNotEqual(self.registry.activity, "sleep")

    def rest_sits(self):
        return [m for m in self.sent if (m["type"], m["trigger"]["event"]) == ("sit", "rest")]

    def test_at_night_a_present_user_without_input_does_not_put_her_to_rest(self):
        self.now = local(1)
        self.directed()  # user_now: present, as over a video, a call or a fullscreen game
        for _ in range(3):
            self.step(1, idle_s=routine.QUIET + 55)
        self.assertNotEqual(self.registry.activity, "sleep")
        self.assertEqual(self.rest_sits(), [])

    def test_at_night_she_rests_as_soon_as_her_routine_sleeps_for_the_absence(self):
        self.now = local(1)
        away = 183.0  # user_now's absence starts at the last input and shows once HID idle passes AWAY_AFTER
        self.directed(presence="afk", presence_s=away)
        self.step(1, idle_s=away, absence={"id": "1-1", "since": self.now - away})
        self.assertEqual(self.registry.activity, "sleep")
        self.assertEqual(len(self.rest_sits()), 1)

    def test_an_absence_user_now_no_longer_vouches_for_does_not_put_her_to_rest(self):
        self.now = local(14)
        away = routine.SLEEP_AFTER + 100
        self.directed(presence="unknown", presence_s=away)  # the beats stopped: presence is unknown, the absence stays
        self.step(1, idle_s=away, absence={"id": "1-1", "since": self.now - away})
        self.assertNotEqual(self.registry.activity, "sleep")
        self.assertEqual(self.rest_sits(), [])


class RoutineRefusalTest(unittest.TestCase):
    def test_an_activity_refused_before_it_started_leaves_her_needs_as_they_were(self):
        port, now = Port(), T0
        port.refuse = "busy"
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, "balanced")
        needs = dict(made.routine.needs)
        made.poll(situation(), now + 1)
        self.assertGreaterEqual(len(port.submits), 1)
        self.assertEqual((made.routine.plan, made.routine.recent()), (None, []))
        self.assertEqual(made.routine.needs["social"], needs["social"])

    def test_a_refused_activity_is_not_offered_again_until_what_she_saw_changes(self):
        port, now = Port(), T0
        port.refuse = "stale"  # a refusal that names no condition
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, "balanced")
        s = situation(activity="editing_code")
        for _ in range(60):
            now += 1
            made.poll(dict(s), now)
        self.assertEqual(len(port.submits), 1, "no retry on a clock")
        made.poll(dict(s, activity="reading"), now + 1)
        self.assertEqual(len(port.submits), 2, "the user's activity changed")

    def test_an_activity_refused_busy_is_drawn_again_once_her_body_is_free(self):
        port, now = Port(), T0
        port.refuse = "busy"
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, "balanced")
        for _ in range(60):
            now += 1
            made.poll(situation(), now)
        self.assertEqual(len(port.submits), 1, "no retry while her body is busy")
        port.busy.clear()
        port.refuse = None
        made.poll(situation(), now + 1)
        self.assertEqual(len(port.submits), 2)

    def test_a_routine_with_nothing_on_offer_draws_again_once_a_need_is_up(self):
        port, now = Port(), T0
        port.busy.add(("idle",))  # her idle is held back: nothing but her needs puts an activity on offer
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, "balanced")
        made.routine.needs.update(boredom=0.0, comfort=1.0, social=0.0)
        for _ in range(5):
            now += 60
            made.poll(situation(), now)
        self.assertEqual(port.submits, [])
        for _ in range(25):
            now += 60
            made.poll(situation(), now)
        self.assertTrue(port.submits, "a need rose to its floor")


class RoutineClockTest(unittest.TestCase):
    def test_each_poll_charges_her_needs_with_what_she_did_since_the_last(self):
        port, now = Port(), T0
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, "balanced")
        made.poll(situation(), now)
        comfort = made.routine.needs["comfort"]
        port.taken = True  # her body is held, seated, for an hour
        port.active = {"b-held": {"behavior": {"type": "sit"}}}
        for _ in range(60):
            now += 60
            made.poll(situation(), now)
        port.taken, port.active = False, {}
        made.poll(situation(), now + 1)
        self.assertGreater(made.routine.needs["comfort"], comfort, "an hour seated eases her unrest")


class EntranceWaitTest(unittest.TestCase):
    def test_her_routine_starts_nothing_until_her_entrance_has_played(self):
        port, now = Port(), T0
        port.one_shot = True  # her entrance plays
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, "balanced")
        for _ in range(30):
            now += 1
            made.poll(situation(), now)
        self.assertEqual(port.submits, [])
        port.one_shot = False
        made.poll(situation(), now + 1)
        self.assertEqual(len(port.submits), 1)


class CoveredSeatTest(DirectedCase):
    def test_a_window_that_covers_her_climb_keeps_her_off_that_window_top(self):
        for how in ("end_window_seat", "cancelled"):
            with self.subTest(how=how):
                self.setUp()
                self.use(Prefer("window"))
                self.do("window_top")
                [climb] = self.sent
                self.assertEqual((climb["type"], climb["target"]["window_id"]), ("climb_window_top", 101))
                if how == "end_window_seat":
                    self.spatial.end_window_seat()
                    self.flush()
                    self.assertEqual(self.cancels(), [(climb["behavior_id"], "covered", None)])
                else:
                    self.receipt(climb["behavior_id"], "cancelled", "covered")
                for _ in range(5):
                    self.do("window_top", 30)
                self.assertEqual([m for m in self.sent if m["type"] == "climb_window_top"], [climb])


class TargetScopeTest(DirectedCase):
    def test_a_side_with_no_room_keeps_the_other_side_and_the_window(self):
        self.spatial.body_state.update(body(edges=[(101, "left", True), (101, "right", True)]))
        self.use(Prefer("window", "left"))
        self.do("window_edge")
        [hold] = self.sent
        self.assertEqual(hold["target"]["side"], "left")
        self.receipt(hold["behavior_id"], "blocked", "no_room")
        self.do("window_edge", 30)
        self.assertIn("right", [m["target"]["side"] for m in self.sent if m["type"] == "hold_window_edge"])
        self.do("observe", 30)
        self.assertIn(101, [m["target"]["window_id"] for m in self.sent if m["type"] == "observe"])


class ReactionTest(DirectedCase):
    def setUp(self):
        super().setUp()
        self.spatial.set_capabilities("aster", {})

    def test_reading_does_not_take_her_off_the_window_she_sits_on(self):
        self.use(Prefer("window"))
        self.do("quiet_sit")
        [sit] = self.sent
        self.assertEqual(sit["target"]["window_id"], 101)
        for _ in range(8):
            self.step(1, activity="reading")
        self.assertEqual([m for m in self.sent if m["type"] == "sit" and m["target"] is None], [])
        self.assertIn(sit["behavior_id"], self.spatial.active)

    def test_a_sit_variant_the_host_does_not_report_falls_back_to_the_plain_sit(self):
        self.spatial.set_capabilities("aster", {"sit": None, "sit/tea": "unavailable"})
        self.use(Prefer())
        self.do("tea")
        [sit] = self.sent
        self.assertNotIn("variant", sit)


class EdgeWalkTest(DirectedCase):
    def test_an_edge_walk_rejected_busy_does_not_park_her_and_goes_again(self):
        self.busy = {"short_walk"}
        self.enter("quiet")
        for _ in range(3):
            self.step(1)
        [walk] = self.sent
        self.assertEqual(self.receipts(walk["behavior_id"]), [("rejected", "busy")])
        self.assertFalse(self.spatial.diag()["parked"])
        self.busy = set()
        for _ in range(12):
            self.step(1)
        self.assertEqual(len([m for m in self.sent if m["type"] == "short_walk"]), 2)

    def test_seated_by_the_chooser_alone_she_does_not_walk_to_the_edge(self):
        self.spatial.posture = lambda: "sit"
        self.enter("quiet")
        for _ in range(3):
            self.step(1)
        self.assertEqual(self.sent, [])
        self.assertTrue(self.spatial.diag()["parked"])


class ReceiptLevelTest(DirectedCase):
    def test_the_director_hears_of_an_end_and_its_reason_once_spatial_has_taken_the_receipt(self):
        heard, on_ended = [], self.spatial.director.on_ended

        def hear(record, *args):
            heard.append((record["behavior"]["type"], args[:-1], self.spatial.busy_on("short_walk", record["behavior"]["target"], self.now)))
            on_ended(record, *args)
        self.spatial.director.on_ended = hear
        self.busy = {"short_walk"}
        self.do("walk")
        self.assertEqual(heard, [("short_walk", ("busy",), True)])

    def test_a_blocked_walk_sends_nothing_in_its_place_while_her_body_is_held(self):
        self.use(Prefer("window"))
        self.do("walk")
        [walk] = self.sent
        self.spatial.body_state.update(body("drag"))
        self.receipt(walk["behavior_id"], "blocked", "no_room")
        self.assertEqual(self.sent, [walk])

    def test_a_blocked_walk_sends_nothing_in_its_place_while_a_window_covers_her(self):
        self.use(Prefer("window"))
        self.do("walk")
        [walk] = self.sent
        self.spatial.window_scene.covering = lambda: True  # a window covered her since the last poll
        self.receipt(walk["behavior_id"], "blocked", "no_room")
        self.assertEqual(self.sent, [walk])


class GiveWayClearTest(DirectedCase):
    """A give-way to a covering window starts at the poll that sees the cover and ends once no window has covered her
    for GIVE_WAY_CLEAR; meanwhile she stays where she gave way."""

    def cover(self, on):
        self.spatial.window_scene.covering = lambda: on

    def test_she_stays_given_way_until_no_window_has_covered_her_for_a_while(self):
        self.written = traced(self.spatial)
        self.cover(True)
        self.do("walk")
        self.assertEqual((self.spatial.director.level, self.sent), ("give_way", []))
        self.cover(False)
        for _ in range(int(spatial.GIVE_WAY_CLEAR) - 1):
            self.do("walk")
            self.assertEqual((self.spatial.director.level, self.sent), ("give_way", []))
        self.cover(True)  # covered again before the wait is over: it starts again
        self.do("walk")
        self.cover(False)
        for _ in range(int(spatial.GIVE_WAY_CLEAR) - 1):
            self.do("walk")
            self.assertEqual((self.spatial.director.level, self.sent), ("give_way", []))
        self.do("walk")
        self.assertEqual(self.spatial.director.level, "routine")
        self.assertEqual([m["type"] for m in self.sent], ["short_walk"])
        self.assertEqual([(e["attrs"]["from"], e["attrs"]["to"]) for e in self.written if e["kind"] == "director.level"],
                         [(None, "give_way"), ("give_way", "routine")])

    def test_a_cover_that_comes_and_goes_every_few_seconds_does_not_switch_her_back_and_forth(self):
        self.written = traced(self.spatial)
        self.do("walk")
        for second in range(60):
            self.cover(second % 4 < 2)
            self.step(1)
        self.assertEqual([(e["attrs"]["from"], e["attrs"]["to"]) for e in self.written if e["kind"] == "director.level"],
                         [(None, "routine"), ("routine", "give_way")])

    def test_a_give_way_starts_at_the_poll_that_sees_the_cover(self):
        self.do("walk")
        self.cover(True)
        self.step(1)
        self.assertEqual(self.spatial.director.level, "give_way")


class RoutineOutcomeTest(DirectedCase):
    """An activity whose behavior the renderer refused or blocked never ran: her needs and recent ones are as before."""

    def test_a_walk_rejected_busy_or_blocked_is_withdrawn(self):
        for phase, reason in (("rejected", "busy"), ("blocked", "no_room")):
            with self.subTest(phase=phase):
                self.setUp()
                self.use(Prefer("window"))
                self.busy = {"short_walk"} if phase == "rejected" else set()
                self.do("walk")
                [walk] = self.sent
                if phase == "blocked":
                    self.receipt(walk["behavior_id"], phase, reason)
                self.assertEqual(self.receipts(walk["behavior_id"])[-1], (phase, reason))
                self.assertEqual((self.routine.plan, self.routine.recent()), (None, []))

    def test_a_yawn_a_level_above_cut_leaves_her_drowsy_until_one_plays(self):
        self.now = local(23)
        self.directed()
        self.routine.needs["drowsy"] = 1.0
        self.step(1)
        self.assertEqual(self.registry.activity, "yawn")
        self.step(1, user_speaking=True)
        self.assertNotEqual(self.registry.activity, "yawn")
        self.assertEqual(self.routine.needs["drowsy"], 1.0, "the yawn never played")
        self.step(1, user_speaking=False)
        self.assertEqual(self.registry.activity, "yawn")
        self.step(1)
        self.assertLess(self.routine.needs["drowsy"], 0.1)


class FocusWalkPlanTest(DirectedCase):
    def test_her_routine_does_not_replace_the_focus_walk_of_the_same_poll(self):
        self.use(Prefer("idle", fraction=0.0))  # every focus-walk draw wins
        for _ in range(15):
            self.step(1, window_id=101)
        for _ in range(10):
            self.step(1, window_id=202)
        self.assertEqual(self.sent, [])
        self.routine.wanted = "quiet_sit"
        self.spatial.director._waiting = None
        self.step(1)
        [walk] = self.sent
        self.assertEqual((walk["type"], walk["trigger"]["event"]), ("short_walk", "focus_change"))
        self.assertIn(walk["behavior_id"], self.spatial.active)
        self.step(1)
        self.assertEqual(self.sent, [walk], "her routine plays the walk as its own")


    def test_a_focus_walk_waits_for_a_one_shot_of_hers_to_play_out_without_a_refusal(self):
        self.use(Prefer("idle", fraction=0.0))  # every focus-walk draw wins
        for _ in range(15):
            self.step(1, window_id=101)
        for _ in range(10):
            self.step(1, window_id=202)
        self.routine.wanted = "quiet_sit"
        self.spatial.director._waiting = None
        self.spatial.performing = lambda: True  # her greeting plays
        for _ in range(3):
            self.step(1)
        self.assertEqual(self.sent, [])
        self.assertEqual(self.spatial.diag()["refused"], {})
        del self.spatial.performing
        self.step(1)
        [walk] = self.sent
        self.assertEqual((walk["type"], walk["trigger"]["event"]), ("short_walk", "focus_change"))


class UnplacedTargetTest(DirectedCase):
    """A target on no window that the renderer blocked waits for where she can go to change."""

    def test_an_edge_walk_blocked_in_one_quiet_segment_goes_in_the_next(self):
        self.enter("quiet")
        for _ in range(3):
            self.step(1)
        [walk] = self.sent
        self.receipt(walk["behavior_id"], "blocked", "path_blocked")
        self.assertTrue(self.spatial.diag()["parked"])
        self.enter("normal")
        self.step(1)
        self.enter("quiet")
        for _ in range(3):
            self.step(1)
        self.assertEqual([m["target"] for m in self.sent], [director.EDGE] * 2)
        self.assertFalse(self.spatial.diag()["edge_pending"])

    def test_a_floor_sit_blocked_goes_again_once_the_body_state_reports_other_places(self):
        self.spatial.body_state.update(body())
        self.do("quiet_sit")
        [sit] = self.sent
        self.assertEqual(sit["target"], None)
        self.receipt(sit["behavior_id"], "blocked", "no_room")
        for _ in range(5):
            self.do("quiet_sit", 30)
        self.assertEqual([m for m in self.sent if m["type"] == "sit"], [sit])
        self.spatial.body_state.update(body(edges=[(101, "left", True)], rev=2))
        self.do("quiet_sit", 30)
        self.assertEqual(len([m for m in self.sent if m["type"] == "sit"]), 2)

    def test_a_floor_sit_blocked_stays_held_while_only_the_walk_ends_sway(self):
        self.spatial.body_state.update(body())
        self.do("quiet_sit")
        [sit] = self.sent
        self.receipt(sit["behavior_id"], "blocked", "no_room")
        swayed = body(rev=2)
        swayed["places"]["walk"]["free_left"] = 101
        self.spatial.body_state.update(swayed)
        self.do("quiet_sit", 30)
        self.assertEqual([m for m in self.sent if m["type"] == "sit"], [sit])


class NeedsUserTest(DirectedCase):
    def test_a_session_that_needs_the_user_is_attended_whatever_state_her_body_shows(self):
        self.step(1, session="codex:A", state="done", related=["codex:A"], needs_user=True)
        self.assertEqual(self.spatial.director.level, "attend")


class TypingNodTest(DirectedCase):
    """While the user types on, now and then she nods over her upper body: the pack's acknowledge clip on the overlay."""

    def setUp(self):
        super().setUp()
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        pack = root / "nod"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["clips"]["nod"]["intents"] = ["acknowledge"]
        path.write_text(json.dumps(table), encoding="utf-8")
        self.spatial.use_motion(MotionChooser(pack))
        self.spatial._enter = False
        self.at = {}  # behavior_id -> clock time the fake renderer got it
        self.flush()

    def flush(self):
        super().flush()
        for message in self.sent:
            self.at.setdefault(message["behavior_id"], self.now)

    def type_for(self, seconds, **over):
        """A poll each second over seconds with the motion clock's wakes between them."""
        for _ in range(seconds):
            for _ in range(round(1 / spatial.MOTION_WAKE)):
                self.now += spatial.MOTION_WAKE
                self.spatial.motion_step()
                self.flush()
            self.step(0, **{"typing": True, **over})

    def nods(self):
        return [m for m in self.sent if m["type"] == "perform" and m.get("layer") == "overlay"]

    def test_sustained_typing_gets_a_nod_now_and_then_over_her_upper_body(self):
        start = self.now
        self.type_for(400)
        nods = self.nods()
        self.assertTrue(4 <= len(nods) <= 8, [self.at[m["behavior_id"]] - start for m in nods])
        for nod in nods:
            self.assertEqual((nod["clip"], nod["channels"], nod["trigger"]["source"]),
                             ({"id": "nod"}, ["head", "left_hand", "right_hand"], "user"))
        times = [self.at[m["behavior_id"]] for m in nods]
        full = 60.0 / routine.NOD_RATE  # her nod need fills over this much typing
        self.assertTrue(full - 2 <= times[0] - start <= full + 2, times)
        self.assertTrue(all(full - 2 <= b - a <= full + 2 for a, b in zip(times, times[1:])), times)
        self.assertEqual([m["type"] for m in self.sent if "full_body" in m["channels"] and m["type"] != "perform"], [])
        self.assertEqual(self.spatial.chooser.semantic, "idle")
        self.assertValid()

    def test_none_in_the_first_twenty_seconds_of_a_typing_run(self):
        for _ in range(4):
            self.type_for(19)
            self.type_for(6, typing=False)
        self.assertEqual(self.nods(), [])

    def test_none_while_she_speaks_hides_gives_way_or_the_user_meets(self):
        def hidden():
            self.stage = "offstage"
            return {}

        def meeting():
            self.enter("quiet")
            return {"activity": "meeting"}

        def in_a_call():  # user_now's meeting, as the server's situation() carries it
            self.directed(meeting=True)
            return {}

        cases = [("speaking", lambda: {"speaking": True}), ("voicing", lambda: {"voicing": True}),
                 ("user_speaking", lambda: {"user_speaking": True}), ("hidden", hidden),
                 ("fullscreen", lambda: {"fullscreen": True}), ("meeting", meeting), ("in_a_call", in_a_call)]
        for case, arrange in cases:
            with self.subTest(case=case):
                self.setUp()
                self.type_for(200, **arrange())
                self.assertEqual(self.nods(), [])


class ComputerUseGlanceTest(DirectedCase):
    """A computer-use call of the user's own session on an app whose front window is on her screen: one short glance of
    her eyes and head at it, again for the same app only once its window changed; no speech, no point, no unit."""

    def setUp(self):
        super().setUp()
        support.enable_plugins(self, "screen_reading")
        frame = {"x": 100, "y": 100, "w": 300, "h": 400}
        windows = [{"window_id": w, "generation": 1, "display_id": d, "order": i, "frame": dict(frame), "edges": []}
                   for i, (w, d) in enumerate(((101, 1), (202, 1), (303, 2)))]
        box = {"x": 380, "y": 600, "w": 60, "h": 160}
        self.spatial.window_scene.post(1, {"display_id": 1, "y_down": True, "play": False, "body": box,
                                           "visual": dict(box), "her": "free", "attached_visible": None,
                                           "window_drag": False, "front": None, "windows": windows, "pointed": []},
                                       "shell")

    def glances(self):
        self.flush()
        return [(m["type"], m["target"], m["channels"], m["trigger"]) for m in self.sent]

    def glance(self, window_id):
        return ("observe", {"kind": "window", "window_id": window_id, "side": None}, ["eyes", "head"],
                {"source": "session", "event": "computer_use"})

    def test_a_call_on_an_app_in_front_on_her_screen_takes_her_eyes_and_head_to_its_window(self):
        self.spatial.computer_use("com.apple.Notes", 202)
        self.assertEqual(self.glances(), [self.glance(202)])
        self.assertLessEqual(self.sent[0]["expires_at_ms"] - self.now * 1000, 5000)
        self.assertValid()

    def test_the_same_app_draws_a_second_glance_only_once_its_window_changed(self):
        self.spatial.computer_use("com.apple.Notes", 202)
        self.step(5)
        self.spatial.computer_use("com.apple.Notes", 202)
        self.spatial.computer_use("com.apple.TextEdit", 101)
        self.assertEqual(self.glances(), [self.glance(202), self.glance(101)])
        self.step(60)
        self.spatial.computer_use("com.apple.Notes", 202)  # no time brings the same fact back
        self.assertEqual(len(self.glances()), 2)
        self.spatial.computer_use("com.apple.Notes", 101)
        self.assertEqual(self.glances()[-1], self.glance(101))
        self.assertEqual(len(self.sent), 3)

    def test_none_while_hidden_with_screen_reading_off_or_off_her_screen(self):
        def hidden():
            self.spatial.avatar_visible = lambda: False

        def reading_off():
            support.enable_plugins(self, "screen_reading")
            unittest.mock.patch.dict("infra.plugins.resolved", screen_reading=False).start()
            self.addCleanup(unittest.mock.patch.stopall)

        for case, arrange, window_id in (("hidden", hidden, 202), ("reading_off", reading_off, 202),
                                         ("other_display", lambda: None, 303), ("unlisted", lambda: None, 404),
                                         ("not_in_front", lambda: None, None)):
            with self.subTest(case=case):
                self.setUp()
                arrange()
                self.spatial.computer_use("com.apple.Notes", window_id)
                self.assertEqual(self.glances(), [])


# a control at window-local (20, 30), 40 x 20 points: its middle at (140, 140) on the screen in window 101's frame
CONTROL = {"x": 20, "y": 30, "width": 40, "height": 20}
FRAMES = {101: {"x": 100, "y": 100, "w": 300, "h": 400}, 202: {"x": 700, "y": 100, "w": 250, "h": 400}}
CLEAR = 30 + director.GUIDE_GAP  # her middle line beside a window's side: half her 60-point body and the gap
RIGHT_OF_101, LEFT_OF_101, LEFT_OF_202 = 400 + CLEAR, 100 - CLEAR, 700 - CLEAR  # where she stands beside them


def bounds(frame):
    """A window's scene frame as its observation's bounds give it."""
    return {"x": frame["x"], "y": frame["y"], "width": frame["w"], "height": frame["h"]}


def declared_point_pack(root):
    """The demo pack in root whose intent-motion-map.json declares wave as the clip her point starts with."""
    pack = Path(root) / "declared"
    shutil.copytree(PACK, pack)
    path = pack / "animation" / "intent-motion-map.json"
    table = json.loads(path.read_text(encoding="utf-8"))
    path.write_text(json.dumps({**table, "point_clip": "wave"}), encoding="utf-8")
    return pack


class GuideTest(DirectedCase):
    """A place on a window she points the user to: her eyes and head go to it, she walks to the side of its window when
    it is on her screen and in her reach, and her pack's flat point plays once she stands there; her speech, the user's
    typing and a focus change end none of it."""

    def setUp(self):
        super().setUp()
        self.spatial.body_state.update(body())  # she walks on 1000 points of her screen
        self.seq = 0
        self.scene(510)

    def scene(self, middle, display_id=1, displays=None, pointed=None, her="free", frames=None, y_down=True):
        """The shell's window scene: her body 60 points wide around x middle, on display_id; windows 101 and 202 on
        the displays `displays` names, else on hers, at the frames `frames` names, else FRAMES'; pointed: {window id:
        frame} of the windows only her annotations bring into it, on her display; her: free, dragging, dropped or
        attached; y_down: its y runs down, else up."""
        self.seq += 1
        box = {"x": middle - 30, "y": 600, "w": 60, "h": 160}
        listed = {**FRAMES, **(frames or {})}
        windows =[{"window_id": w, "generation": 1, "display_id": (displays or {}).get(w, display_id), "order": i,
                    "frame": dict(frame), "edges": []} for i, (w, frame) in enumerate(listed.items())]
        far = [{"window_id": w, "generation": 1, "display_id": display_id, "order": len(windows) + i,
                "frame": dict(frame), "edges": []} for i, (w, frame) in enumerate((pointed or {}).items())]
        self.spatial.window_scene.post(self.seq, {"display_id": display_id, "y_down": y_down, "play": False, "body": box,
                                                  "visual": dict(box), "her": her, "attached_visible": None,
                                                  "window_drag": False, "front": None, "windows": windows,
                                                  "pointed": far}, "shell")

    def point(self, window_id=101, rect=CONTROL, bounds=None):
        """Guide's place on window_id; bounds: the window's {x, y, width, height} its observation gave, else none."""
        self.spatial.director.guided({"window_id": window_id, "rect": dict(rect),
                                      "target": {"pid": 4, "window_id": window_id,
                                                 **({"bounds": dict(bounds)} if bounds else {})}})

    def guided(self):
        return [m for m in self.sent if m["trigger"] == {"source": "user", "event": "guide"}]

    def test_a_glance_at_a_reachable_window_does_not_start_a_walk(self):
        self.spatial.director.guided({"window_id": 101, "rect": dict(CONTROL), "gesture": "look",
                                      "target": {"pid": 4, "window_id": 101}})
        self.step()
        self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe"])
        self.assertValid()

    def test_a_pointed_place_takes_the_guide_level_her_eyes_go_to_it_and_she_walks_to_its_window(self):
        self.point()
        self.step()
        self.assertEqual(self.spatial.director.level, "guide")
        look, walk = self.guided()
        self.assertEqual((look["type"], look["target"], look["channels"]),
                         ("observe", {"kind": "point", "x": 140, "y": 140, "display_id": 1}, ["eyes", "head"]))
        # she stands right of window 101: she walks to its right side, the one she reaches without crossing it
        self.assertEqual((walk["type"], walk["target"]), ("short_walk", {"kind": "point", "x": RIGHT_OF_101, "y": 140,
                                                                         "display_id": 1}))
        self.assertEqual([sorted(m["exit"]) for m in (look, walk)], [["target_gone", "user_drag"]] * 2)
        self.step()
        self.assertEqual(len(self.sent), 2, "nothing goes out again while the pointed place stays")
        self.assertValid()

    def test_a_place_within_a_body_width_of_her_or_half_her_screen_away_takes_her_eyes_only(self):
        for middle, rect in ((150, CONTROL), (680, CONTROL)):  # 10 points from her; 540 of 1000 points away
            with self.subTest(middle=middle):
                self.setUp()
                self.scene(middle)
                self.point(rect=rect)
                self.step()
                self.assertEqual([m["type"] for m in self.guided()], ["observe"])

    def test_she_stands_outside_its_windows_side_her_body_and_a_gap_clear_of_it(self):
        frame = FRAMES[101]
        for middle in (510, 300):  # right of window 101; in front of it, nearer its left side
            with self.subTest(middle=middle):
                self.setUp()
                self.scene(middle)
                self.point()
                self.step()
                [walk] = [m for m in self.guided() if m["type"] == "short_walk"]
                left, right = walk["target"]["x"] - 30, walk["target"]["x"] + 30  # her body, 60 points wide
                self.assertTrue(left > frame["x"] + frame["w"] or right < frame["x"], (left, right))

    def test_inside_its_window_she_walks_to_the_side_nearer_the_place(self):
        self.scene(300)  # in front of window 101, 160 points right of the place
        self.point()
        self.step()
        self.assertEqual([m["target"]["x"] for m in self.guided() if m["type"] == "short_walk"], [LEFT_OF_101])

    def test_a_place_on_another_screen_takes_her_eyes_only(self):
        self.scene(510, displays={101: 2})
        self.point()
        self.step()
        [look] = self.guided()
        self.assertEqual((look["type"], look["target"]["display_id"]), ("observe", 2))

    def test_a_window_outside_her_scene_takes_her_eyes_to_the_window(self):
        self.point(window_id=303)
        self.step()
        [look] = self.guided()
        self.assertEqual((look["type"], look["target"]), ("observe", {"kind": "window", "window_id": 303,
                                                                       "side": None}))

    def test_a_window_only_her_annotations_bring_into_the_scene_is_walked_to(self):
        self.scene(510, pointed={303: FRAMES[101]})
        self.point(window_id=303)
        self.step()
        look, walk = self.guided()
        self.assertEqual(look["target"], {"kind": "point", "x": 140, "y": 140, "display_id": 1})
        self.assertEqual((walk["type"], walk["target"]["x"]), ("short_walk", RIGHT_OF_101))

    def test_a_window_the_scene_has_where_it_was_before_it_moved_is_walked_to_once_the_scene_has_it_moved(self):
        moved = {**FRAMES[101], "y": 520}  # moved down behind the others: the scene has not read it again yet
        self.point(bounds=bounds(moved))
        self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe"])
        self.scene(510, frames={101: moved})
        self.step()
        [walk] = [m for m in self.guided() if m["type"] == "short_walk"]
        self.assertEqual(walk["target"], {"kind": "point", "x": RIGHT_OF_101, "y": 560, "display_id": 1})

    def pointing_pack(self):
        """Her pack with a flat point; the places she arrives at, in self.arrivals."""
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial._enter = False
        self.arrivals = []
        self.spatial.director.arrived = lambda place, on_way=False, unit=False, why=None: None if on_way \
            else self.arrivals.append(place)
        return unittest.mock.patch.object(director, "POINTS", ("absent", "point"))

    def test_a_window_the_scene_does_not_list_takes_her_eyes_only_until_the_scene_had_time_to_bring_it(self):
        with self.pointing_pack():
            self.point(window_id=303)
            self.step()
            self.step(director.GUIDE_SCENE / 2)
            self.assertEqual(([m["type"] for m in self.guided()], self.arrivals), (["observe"], []))
            self.step(director.GUIDE_SCENE / 2)
            self.assertEqual([m["type"] for m in self.guided()], ["observe", "perform"])
            self.assertEqual(len(self.arrivals), 1)

    def test_a_window_the_scene_brings_while_she_waits_is_walked_to_with_no_point_first(self):
        with self.pointing_pack():
            self.point(window_id=303)
            self.step()
            self.scene(510, pointed={303: FRAMES[101]})
            self.step(director.GUIDE_SCENE / 2)
        moves = [m for m in self.guided() if m["type"] != "observe"]
        self.assertEqual([(m["type"], (m["target"] or {}).get("x")) for m in moves], [("short_walk", RIGHT_OF_101)])
        self.assertEqual(self.arrivals, [])

    def test_her_routines_walk_gives_way_to_the_pointing(self):
        for middle, kind in ((510, "short_walk"), (150, "perform")):
            with self.subTest(middle=middle):
                self.setUp()
                self.scene(middle)
                with self.pointing_pack():
                    self.do("walk")
                    [walk] = [m for m in self.sent if m["type"] == "short_walk"]
                    self.point()
                    self.step()
                    taken = [m for m in self.guided() if m["type"] != "observe"]
                self.assertEqual([(m["type"], m["replaces"]) for m in taken], [(kind, walk["behavior_id"])])
                self.assertNotIn(walk["behavior_id"], self.spatial.active)
                self.assertEqual(self.arrivals, [] if kind == "short_walk" else [ArrivedTest.place(self)])

    def test_her_speech_the_users_typing_and_a_focus_change_end_none_of_it(self):
        self.point()
        self.step()
        ids = [m["behavior_id"] for m in self.guided()]
        self.step(user_speaking=True)
        self.step(user_speaking=False, speaking=True, voicing=True, voice_started=True, line_id="l-1")
        self.spatial.user_typing()
        self.flush()
        self.step(typing=True)
        self.step(window_id=202)
        self.assertEqual([c for c in self.cancels() if c[0] in ids], [])
        self.assertEqual(self.spatial.director.level, "guide")
        self.assertEqual(set(ids) <= set(self.spatial.active), True)
        self.assertEqual(len(self.sent), 2, "no listen, think, accompany or typing glance takes her eyes")

    def test_once_the_pointing_clears_its_behaviors_end_and_the_level_before_it_holds_again(self):
        self.step(user_speaking=True)
        self.assertEqual(self.spatial.director.level, "speech")
        self.point()
        self.step()
        self.assertEqual(self.spatial.director.level, "guide")
        ids = [m["behavior_id"] for m in self.guided()]
        self.spatial.director.guided(None)
        self.step()
        self.assertEqual(sorted(c[0] for c in self.cancels()), sorted(ids))
        self.assertEqual(self.spatial.director.level, "speech")
        self.assertValid()

    def test_held_given_way_or_hidden_she_takes_no_guide_level(self):
        def held():
            self.spatial.body_state.update(body("drag", rev=2))
            return {}

        def hidden():
            self.stage = "offstage"
            return {}

        for case, arrange in (("held", held), ("give_way", lambda: {"fullscreen": True}), ("offstage", hidden)):
            with self.subTest(case=case):
                self.setUp()
                over = arrange()
                self.point()
                self.step(**over)
                self.assertEqual((self.spatial.director.level, self.guided()), (case, []))

    def test_on_the_quiet_stage_she_still_looks_and_walks(self):
        self.enter("quiet")
        self.point()
        self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe", "short_walk"])

    def test_a_next_place_within_a_quarter_of_her_screen_of_her_turns_her_head_only(self):
        self.point()
        self.step()
        walk = self.guided()[1]
        self.receipt(walk["behavior_id"], "completed")
        self.scene(400)
        self.point(rect={**CONTROL, "x": 120})  # its middle 160 points from her
        self.step()
        self.assertEqual([m["type"] for m in self.guided()[2:]], ["observe"])
        self.point(window_id=202)  # 340 points from her
        self.step()
        self.assertEqual([(m["type"], m["target"]["x"]) for m in self.guided()[3:]],
                         [("observe", 740), ("short_walk", LEFT_OF_202)])

    def test_a_next_place_while_she_still_walks_to_the_last_ends_that_walk_and_she_walks_to_the_new_one(self):
        self.point()
        self.step()
        walk = self.guided()[1]
        self.point(window_id=202, rect={**CONTROL, "x": 200})  # its middle 410 points from her
        self.step()
        self.assertIn((walk["behavior_id"], "expired", None), self.cancels())
        self.assertNotIn(walk["behavior_id"], self.spatial.active)
        self.assertEqual([(m["type"], m["target"]["x"]) for m in self.guided()[2:] if m["type"] == "short_walk"],
                         [("short_walk", LEFT_OF_202)])

    def test_once_she_stands_and_looks_her_packs_flat_point_plays_once(self):
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial._enter = False
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            self.assertEqual([m["type"] for m in self.guided()], ["observe", "short_walk"])
            self.step()
            self.assertEqual(len(self.guided()), 2, "no point while she walks")
            self.receipt(self.guided()[1]["behavior_id"], "completed")
            self.step()
            point = self.guided()[2]
            self.assertEqual((point["type"], point["clip"], point["layer"], point["channels"]),
                             ("perform", {"id": "point"}, "base", ["full_body"]))
            self.step()
            self.receipt(point["behavior_id"], "completed")
            self.step()
            self.assertEqual(len(self.guided()), 3, "one point for one place")
        self.assertValid()

    def test_a_point_the_renderer_answered_unsupported_is_not_proposed_for_the_next_place(self):
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial._enter = False
        self.unsupported = {"point"}
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            self.receipt(self.guided()[1]["behavior_id"], "completed")
            self.step()
            point = self.guided()[2]
            self.assertEqual((point["type"], self.receipts(point["behavior_id"])),
                             ("perform", [("rejected", "unsupported")]))
            for _ in range(2):  # a next place, then the same again
                self.spatial.director.guided(None)
                self.step()
                self.point()
                for _ in range(3):
                    self.step()
                    for walk in [m for m in self.guided() if m["behavior_id"] in self.spatial.active
                                 and m["type"] == "short_walk"]:
                        self.receipt(walk["behavior_id"], "completed")
            self.assertEqual([m["type"] for m in self.guided()].count("perform"), 1)
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.assertEqual([scope for scope in self.spatial.director._latched if scope[0] == "unsupported"], [])

    def test_a_pack_without_a_flat_point_plays_none(self):
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial._enter = False
        self.scene(150)
        self.point()
        for _ in range(3):
            self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe"])

    def test_a_pack_whose_clips_have_no_flat_point_plays_the_point_it_declares(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(declared_point_pack(root)))
        self.spatial._enter = False
        self.scene(150)
        with unittest.mock.patch.object(director, "POINTS", ("absent",)):
            self.point()
            self.step()
        point = self.guided()[1]
        self.assertEqual((point["type"], point["clip"], point["layer"]), ("perform", {"id": "wave"}, "base"))


def ink_pack(root):
    """The demo pack in root whose intent-motion-map.json declares to_relax as the clip her ink chain starts with: it
    goes on to relax_loop, which it holds."""
    pack = Path(root) / "ink"
    shutil.copytree(PACK, pack)
    path = pack / "animation" / "intent-motion-map.json"
    table = json.loads(path.read_text(encoding="utf-8"))
    path.write_text(json.dumps({**table, "ink_clip": "to_relax"}), encoding="utf-8")
    return pack


class ArrivedTest(DirectedCase):
    """Director.arrived: told once per place, when she stands where she stays looking at it, so an act waits for her."""

    scene, point, guided = GuideTest.scene, GuideTest.point, GuideTest.guided

    def setUp(self):
        super().setUp()
        self.spatial.body_state.update(body())
        self.seq = 0
        self.scene(510)
        self.arrivals = []
        self.spatial.director.arrived = lambda place, on_way=False: None if on_way else self.arrivals.append(place)

    def place(self, window_id=101, rect=CONTROL):
        return {"window_id": window_id, "rect": dict(rect), "target": {"pid": 4, "window_id": window_id}}

    def test_standing_near_and_looking_she_arrives_once_for_the_place(self):
        self.scene(150)
        self.point()
        self.step()
        self.assertEqual(self.arrivals, [self.place()])
        self.point()
        self.step()
        self.step()
        self.assertEqual(len(self.arrivals), 1)
        self.point(rect={**CONTROL, "y": 90})
        self.step()
        self.assertEqual(self.arrivals[1:], [self.place(rect={**CONTROL, "y": 90})])

    def test_seated_she_arrives_once_she_looks_from_her_seat(self):
        self.spatial.posture = lambda: "sit"
        self.point()
        self.step()
        self.step()
        self.assertEqual(self.arrivals, [self.place()])

    def test_holding_a_window_edge_near_the_place_she_arrives_once_she_looks_from_there(self):
        self.use(Prefer("window", "right"))
        self.spatial.body_state.update(body(edges=[(101, "right", True)], rev=2))
        self.do("window_edge", 20)
        [hold] = [m for m in self.sent if m["type"] == "hold_window_edge"]
        self.scene(150)
        self.point()
        self.step()
        self.step()
        self.assertIn(hold["behavior_id"], self.spatial.active)
        self.assertEqual(self.arrivals, [self.place()])

    def test_with_a_walk_she_arrives_once_it_ends(self):
        self.point()
        self.step()
        walk = self.guided()[1]
        self.step()
        self.assertEqual(self.arrivals, [], "not while she walks")
        self.receipt(walk["behavior_id"], "completed")
        self.step()
        self.assertEqual(self.arrivals, [self.place()])

    def test_with_her_packs_point_she_arrives_as_it_goes_out(self):
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial._enter = False
        self.scene(150)
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            self.assertEqual(([m["type"] for m in self.guided()], self.arrivals), (["observe", "perform"], [self.place()]))

    def test_held_given_way_or_hidden_she_never_arrives(self):
        def held():
            self.spatial.body_state.update(body("drag", rev=2))
            return {}

        def hidden():
            self.stage = "offstage"
            return {}

        for case, arrange in (("held", held), ("give_way", lambda: {"fullscreen": True}), ("offstage", hidden)):
            with self.subTest(case=case):
                self.setUp()
                self.scene(150)
                over = arrange()
                self.point()
                self.step(**over)
                self.step(**over)
                self.assertEqual(self.arrivals, [])


SIT_EXIT = 1.5  # seconds of rising_pack's seat exit


def rising_pack(root):
    """The demo pack in root with an exit on its seat use: sit_exit, which starts seated and ends standing."""
    pack = Path(root) / "rising"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")
    edit("actor/manifest.json", lambda d: d["clips"].append({"name": "sit_exit", "length": SIT_EXIT, "loop": False}))
    edit("animation/palette-contract.json", lambda d: d["clips"].append({"name": "sit_exit", "loop": False}))
    edit("interaction/motion-metadata.json",
         lambda d: d["clips"].update(sit_exit={"stance_start": "sit", "stance_end": "stand"}))
    edit("interaction/affordance-uses.json", lambda d: d["uses"][0].update(exit="sit_exit"))
    return pack


class GuideRiseTest(DirectedCase):
    """Seated on the floor, a place she would walk to stands her up through her seat's exit first; she walks once she
    stands and points once she is there, and stays standing through the places that follow. Near the place, or where she
    cannot stand up, she looks from her seat and has arrived."""

    scene, point, guided = GuideTest.scene, GuideTest.point, GuideTest.guided
    place = ArrivedTest.place
    run_clock = SeatedThinkTest.run_clock

    def setUp(self):
        super().setUp()
        self.spatial.body_state.update(body())
        self.seq = 0
        self.scene(510)
        self.directed()
        self.arrivals, self.on_way = [], []
        self.spatial.director.arrived = lambda place, on_way=False: (self.on_way if on_way else self.arrivals).append(
            place)

    def seat(self, pack=None, target=None):
        """Her routine sits her down, on the floor or on target, with pack's chooser (rising_pack's by default), and her
        seat's enter plays."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(pack or rising_pack(root)))
        self.spatial._enter = False  # no entrance
        self.flush()
        self.use(Prefer(*([target] if target else [])))
        self.do("quiet_sit")
        [sit] = [m for m in self.sent if m["type"] == "sit"]
        self.assertEqual(sit["target"], target)
        self.run_clock(2)
        self.step(0)
        self.assertEqual(self.spatial.posture(), "sit")
        return sit["behavior_id"]

    def rises(self, sit):
        return [c[1] for c in self.cancels() if c[0] == sit]

    def test_seated_a_place_she_would_walk_to_stands_her_up_then_she_walks_and_points(self):
        sit = self.seat()
        del self.unity[sit]  # the renderer answers her sit's end once it has stood her up through the seat's exit
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            self.assertEqual([m["type"] for m in self.guided()], ["observe"])
            self.assertEqual(self.rises(sit), ["expired"], "her sit ends: the renderer stands her up")
            self.assertEqual((self.on_way, self.arrivals), ([self.place()], []))
            self.step(0)
            self.assertEqual(len(self.guided()), 1, "no walk while she is still seated")
            self.run_clock(0.5)
            self.step(0)
            self.assertEqual(len(self.guided()), 1, "no walk before the renderer stood her up")
            self.receipt(sit, "cancelled")
            self.step(0)
            walk = self.guided()[1]
            self.assertEqual((walk["type"], walk["target"]["x"]), ("short_walk", RIGHT_OF_101))
            self.assertEqual(self.arrivals, [], "not while she walks")
            self.receipt(walk["behavior_id"], "completed")
            self.step()
            point = self.guided()[2]
            self.assertEqual((point["type"], point["clip"]), ("perform", {"id": "point"}))
            self.assertEqual((self.on_way, self.arrivals), ([self.place()] * 2, [self.place()]))
        self.assertValid()

    def test_seated_near_the_place_or_half_her_screen_from_it_she_looks_from_her_seat(self):
        for middle in (150, 680):
            with self.subTest(middle=middle):
                self.setUp()
                sit = self.seat()
                self.scene(middle)
                self.point()
                self.step()
                self.step()
                self.assertEqual([m["type"] for m in self.guided()], ["observe"])
                self.assertEqual((self.rises(sit), self.spatial.posture()), ([], "sit"))
                self.assertEqual((self.on_way, self.arrivals), ([], [self.place()]))

    def test_where_she_cannot_stand_up_she_looks_from_her_seat_and_has_arrived(self):
        def no_exit():
            return self.seat(PACK)

        def on_a_window():
            self.spatial.body_state.update(body(tops=[(101, True, True)], rev=2))
            return self.seat(target={"kind": "window", "window_id": 101, "side": None})

        def seated_by_the_renderer():
            self.seat()
            sit = next(r for r in self.spatial.active.values() if r["behavior"]["type"] == "sit")
            self.spatial.cancel(sit, "expired", "test")
            self.flush()
            self.spatial.body_state.update(body("seat", rev=2))
            self.step(0)
            return sit["behavior"]["behavior_id"]

        def entering():
            sit = self.seat()
            self.spatial.active[sit]["phase"] = "prepared"  # her seat's enter still plays
            return sit

        def one_shot_over_it():
            sit = self.seat()
            self.spatial.performing = lambda: True
            return sit

        cases = (no_exit, on_a_window, seated_by_the_renderer, entering, one_shot_over_it)
        for arrange in cases:
            with self.subTest(case=arrange.__name__):
                self.setUp()
                sit = arrange()
                before = self.rises(sit)
                self.point()
                self.step()
                self.step()
                self.assertEqual([m["type"] for m in self.guided()], ["observe"])
                self.assertEqual((self.rises(sit), self.spatial.posture()), (before, "sit"))
                self.assertEqual((self.on_way, self.arrivals), ([], [self.place()]))

    def test_through_the_places_of_one_task_she_stands_up_once_and_stays_standing(self):
        sit = self.seat()
        self.point()
        self.step()
        self.run_clock(0.5)
        self.step(0)
        self.receipt(self.guided()[1]["behavior_id"], "completed")
        self.step()
        self.point(window_id=202)
        self.step()
        self.spatial.director.guided(None)  # a gap between two acts of one task
        self.step()
        self.assertEqual(self.spatial.director.level, "idle")
        self.do("quiet_sit")
        self.do("quiet_sit", 5)
        self.point(rect={**CONTROL, "y": 90})
        self.step()
        self.spatial.director.guided(None)
        self.step()
        self.assertEqual(self.rises(sit), ["expired"])
        self.assertEqual([m["type"] for m in self.sent if m["type"] in director.SEATED], ["sit"], "no sit between them")
        self.assertEqual(self.spatial.posture(), "stand")
        self.step(director.GUIDE_STAND)
        self.do("quiet_sit")
        self.assertEqual([m["type"] for m in self.sent if m["type"] in director.SEATED], ["sit"] * 2,
                         "her routine sits her down again once the task is a while over")
        self.assertValid()

    def test_once_the_pointing_ends_she_does_not_walk_back(self):
        self.seat()
        self.point()
        self.step()
        self.run_clock(0.5)
        self.step(0)
        walk = self.guided()[1]
        self.receipt(walk["behavior_id"], "completed")
        self.step()
        count = len(self.sent)
        self.spatial.director.guided(None)
        for _ in range(5):
            self.run_clock(1)
            self.step(0)
        self.assertEqual([m["type"] for m in self.sent[count:]
                          if m["type"] in ("short_walk", "hold_window_edge") + director.SEATED], [])

    # an act's wait (Guide.before_act) on her polls

    def wait(self, event, seconds):
        """Guide's wait on the test clock: the motion clock's wakes and a poll each second run meanwhile, and the renderer
        ends her guide walk once it walked WALK_S."""
        if event.is_set():
            return True
        self.now = round(self.now + seconds, 3)
        self.spatial.motion_step()
        self.flush()
        if self.now - self.polled >= 1.0 - 1e-9:
            self.polled = self.now
            self.step(0)
        walk = next((m for m in self.guided() if m["type"] == "short_walk"), None)
        if walk is not None and walk["behavior_id"] in self.unity:
            self.walked = self.walked if self.walked is not None else self.now
            if self.now - self.walked >= WALK_S:
                self.receipt(walk["behavior_id"], "completed")
        return event.is_set()

    def act(self):
        """Guide's act on window 101's control 3, wired to her Director as agentd wires it: seconds it waited."""
        FakeTimer.made = []
        guide = Guide(lambda event, data: None, timer=FakeTimer, clock=lambda: self.now, wait=self.wait)
        guide.client = FakeClient(observed(window_id=101))
        guide.observe({"pid": 4, "window_id": 101})
        guide.on_change(self.spatial.director.guided)
        self.spatial.director.arrived = guide.arrived
        guide.attend(lambda: True)
        self.polled, self.walked, start = self.now, None, self.now
        self.assertTrue(guide.before_act("snap-1", "3"))
        return self.now - start

    def test_an_act_waits_while_she_stands_up_and_walks_but_no_longer_than_its_longer_wait(self):
        self.seat()
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            waited = self.act()
            self.assertEqual([m["type"] for m in self.guided()], ["observe", "short_walk", "perform"])
        self.assertTrue(1.5 < waited < 6.0, waited)
        self.setUp()
        self.seat()
        self.spatial.body_state.update(body("seat", rev=2))  # the renderer never stands her up
        self.assertAlmostEqual(self.act(), 6.0, places=3)
        self.assertEqual([m["type"] for m in self.guided()], ["observe"])


WALK_S = 2.0  # seconds her guide walk takes in GuideRiseTest's act
# a synthetic character's floating unit, as composites.json declares one
UNIT = {"entity": "unit", "dock": [0.3, 1.2, 0.0], "idleClip": None, "pressClip": None, "pressSeconds": 0.2}
UNIT_RECT = {"kind": "rect", "x": 120, "y": 130, "w": 40, "h": 20, "display_id": 1}  # CONTROL in window 101's frame


def unit_pack(root, base=PACK, composites=json.dumps({"entities": [], "bindings": [], "unit": UNIT}), listed=True):
    """base's pack in root with interaction/composites.json, listed in its presentation.json unless listed is False:
    composites as that file's text, by default one that declares UNIT; None leaves the file out."""
    pack = Path(root) / "unit"
    shutil.copytree(base, pack)
    if composites is not None:
        (pack / "interaction" / "composites.json").write_text(composites, encoding="utf-8")
    if listed:
        path = pack / "presentation.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["interaction"]["data"].append({"file": "interaction/composites.json"})
        path.write_text(json.dumps(doc), encoding="utf-8")
    return pack


class UnitTest(DirectedCase):
    """Where she cannot get to a pointed place herself, her pack's floating unit goes there when the renderer can send
    it: it points there while the place holds, or for an act presses there and flies back, and its arrival is hers for
    the act; she still looks at the place. Where she walks or points herself, on another screen, or without a unit or
    the renderer's dispatch_unit, nothing changes."""

    scene, point, guided = GuideTest.scene, GuideTest.point, GuideTest.guided
    place = ArrivedTest.place
    run_clock = SeatedThinkTest.run_clock

    def setUp(self):
        super().setUp()
        self.spatial.body_state.update(body())
        self.seq = 0
        self.scene(680)  # 540 of her 1000 points from CONTROL: farther than she walks
        self.directed()
        self.heard = []  # (place, on_way, unit, why) of each Director.arrived
        self.spatial.director.arrived = lambda place, on_way=False, unit=False, why=None: self.heard.append(
            (place, on_way, unit, why))
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.loaded(unit_pack(self.root))

    def loaded(self, pack, capabilities=None):
        """pack's chooser, its entrance over, and the renderer's report, dispatch_unit running unless capabilities say,
        with its body_state."""
        self.spatial.use_motion(MotionChooser(pack))
        self.spatial._enter = False
        self.spatial.set_capabilities("demo", {"dispatch_unit": None} if capabilities is None else capabilities)
        self.spatial.body_state.update(body())
        self.flush()

    def units(self):
        return [m for m in self.guided() if m["type"] == "dispatch_unit"]

    def unit_state(self, behavior_id, phase="arrived"):
        return self.spatial.unit_state({"behavior_id": behavior_id, "phase": phase, "at_ms": int(self.now * 1000),
                                        "point": [96, 106]})

    def test_out_of_her_walk_it_flies_to_the_place_and_points_there_while_she_looks(self):
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            self.step()
        look, unit = self.guided()
        self.assertEqual((look["type"], look["target"]), ("observe", {"kind": "point", "x": 140, "y": 140,
                                                                       "display_id": 1}))
        self.assertEqual((unit["type"], unit["target"], unit["channels"], unit["act"], unit["returns"]),
                         ("dispatch_unit", UNIT_RECT, ["companion"], "point", False))
        self.assertEqual((unit["ttl_s"], unit["hold_s"], self.spatial.records[unit["behavior_id"]]["spec"]["lifetime"]),
                         (director.UNIT_TTL, director.UNIT_POINT_HOLD, director.UNIT_TTL))
        self.assertEqual(c1.check_message(unit), [])
        self.assertEqual(self.heard, [(self.place(), True, False, None)], "Guide hears she set out, not that she arrived")
        self.assertValid()

    def test_live_press_wakes_for_a_late_distant_window_without_waiting_a_routine_tick(self):
        # Consume wake requests immediately, without advancing the routine clock.
        place = self.place(window_id=303)
        with unittest.mock.patch.object(self.spatial, "wake", lambda: self.step(0)):
            self.spatial.director.guided({**place, "gesture": "look"})
            self.assertEqual([item["type"] for item in self.guided()], ["observe"])
            self.spatial.director.guided({**place, "gesture": "live", "act": True})
            self.assertEqual(self.units(), [])
            self.scene(680, pointed={303: FRAMES[101]})
            self.scene(680, pointed={303: FRAMES[101]})
            self.assertEqual([(m["act"], m["target"]) for m in self.units()], [("press", UNIT_RECT)])
            self.spatial.director.guided(None)
            self.assertFalse(any(r["behavior"]["type"] == "dispatch_unit" for r in self.spatial.active.values()))
        self.assertValid()

    def test_live_guide_sends_an_available_unit_instead_of_walking_to_each_out_of_reach_step(self):
        self.scene(510)
        self.spatial.director.guided({**self.place(), "gesture": "live"})
        self.step()
        self.step()
        self.assertEqual([item["type"] for item in self.guided()], ["observe", "dispatch_unit"])
        self.assertEqual(self.units()[0]["target"], UNIT_RECT)
        self.assertValid()

    def live_place(self):
        self.spatial.director.guided({**self.place(), "gesture": "live"})

    def test_giving_way_a_live_place_takes_her_eyes_and_her_unit_in_one_poll_and_nothing_of_her_body(self):
        low = {101: {**FRAMES[101], "y": 500}}  # CONTROL's middle at y 540, beside her body
        for why in ("fullscreen", "covered"):
            for middle, frames in ((150, low), (510, None), (680, None)):  # in her reach, where she walks, beyond
                with self.subTest(why=why, middle=middle), \
                        unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
                    self.setUp()
                    self.scene(middle, frames=frames)
                    if why == "covered":
                        self.spatial.body_state.update(body("give_way", rev=2))
                    self.live_place()
                    self.step(fullscreen=why == "fullscreen")
                    self.assertEqual(self.spatial.director.level, "give_way")
                    look, unit = self.guided()
                    self.assertEqual((look["type"], look["channels"], unit["type"]),
                                     ("observe", ["eyes", "head"], "dispatch_unit"))
                    self.step()
                    self.step()
                    self.assertEqual([m["type"] for m in self.sent if m["type"] in ("short_walk", "perform")], [])
                    self.assertEqual(self.spatial.director.level, "give_way")

    def test_giving_way_without_a_unit_a_live_place_takes_her_eyes_only(self):
        self.loaded(unit_pack(self.root + "/plain", composites=None, listed=False))
        self.live_place()
        self.step(fullscreen=True)
        self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe"])

    def test_giving_way_a_live_place_keeps_her_eyes_from_the_typing_glance(self):
        self.live_place()
        self.step(fullscreen=True)
        self.spatial.user_typing()
        self.flush()
        self.step(typing=True)
        self.step()
        self.assertEqual([m["trigger"] for m in self.sent if m["type"] == "observe"],
                         [{"source": "user", "event": "guide"}])

    def test_held_hidden_or_returning_a_live_place_takes_nothing_of_the_guide(self):
        def held():
            self.spatial.body_state.update(body("drag", rev=2))
            return "held", {}

        def offstage():
            self.stage = "offstage"
            return "offstage", {}

        def giving_way_offstage():
            self.stage = "offstage"
            return "give_way", {"fullscreen": True}

        def returned():
            self.spatial._return_wait = (self.now, None, False)
            return "returned", {}

        for arrange in (held, offstage, giving_way_offstage, returned):
            with self.subTest(case=arrange.__name__):
                self.setUp()
                level, over = arrange()
                self.live_place()
                self.step(**over)
                self.step()
                self.assertEqual((self.spatial.director.level, self.guided()), (level, []))

    def test_a_live_place_she_points_to_herself_only_beside_her_body_and_standing_still(self):
        low = {101: {**FRAMES[101], "y": 500}}  # CONTROL's middle at y 540 where y runs down, 860 where it runs up
        mid = {101: {**FRAMES[101], "y": 400}}  # at y 440 where y runs down, 760 where it runs up

        def walking():
            self.do("walk")
            self.assertEqual([m["type"] for m in self.sent], ["short_walk"])

        def seated():
            self.use(Prefer())
            self.do("quiet_sit")
            self.run_clock(2)
            self.step(0)
            self.assertEqual(self.spatial.posture(), "sit")

        cases = {"in_reach": (dict(frames=low), None, ["observe", "perform"]),
                 "in_reach_y_up": (dict(frames=mid, y_down=False), None, ["observe", "perform"]),
                 "too_high": (dict(), None, ["observe", "dispatch_unit"]),
                 "too_high_y_down": (dict(frames=mid), None, ["observe", "dispatch_unit"]),
                 "too_high_y_up": (dict(frames=low, y_down=False), None, ["observe", "dispatch_unit"]),
                 "far": (dict(middle=680, frames=low), None, ["observe", "dispatch_unit"]),
                 "other_screen": (dict(frames=low, displays={101: 2}), None, ["observe"]),
                 "far_other_screen": (dict(middle=680, displays={101: 2}), None, ["observe"]),
                 "walking": (dict(frames=low), walking, ["observe", "dispatch_unit"]),
                 "seated": (dict(frames=low), seated, ["observe", "dispatch_unit"])}
        for case, (scene, arrange, sent) in cases.items():
            with self.subTest(case=case), unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
                self.setUp()
                self.scene(**{"middle": 150, **scene})
                if arrange is not None:
                    arrange()
                self.live_place()
                self.step()
                self.step()
                self.assertEqual(self.spatial.director.level, "guide")
                self.assertEqual([m["type"] for m in self.guided()], sent)

    def test_out_of_her_walk_on_a_window_only_her_annotations_bring_into_the_scene_it_flies_there(self):
        self.scene(680, pointed={303: FRAMES[101]})
        self.point(window_id=303)
        self.step()
        self.step()
        [unit] = self.units()
        self.assertEqual(unit["target"], UNIT_RECT)

    def test_a_window_the_scene_has_where_it_was_before_it_moved_gets_its_unit_once_the_scene_has_it_moved(self):
        moved = {**FRAMES[101], "x": 0}  # moved left behind the others: the scene has not read it again yet
        self.point(bounds=bounds(moved))
        self.step()
        self.step(director.GUIDE_SCENE / 2)
        self.assertEqual(self.units(), [])
        self.scene(680, frames={101: moved})
        self.step(director.GUIDE_SCENE / 4)
        [unit] = self.units()
        self.assertEqual(unit["target"], {**UNIT_RECT, "x": 20})

    def test_a_window_the_scene_never_has_where_it_moved_to_gets_no_unit_and_no_walk(self):
        self.point(bounds=bounds({**FRAMES[101], "x": 0}))
        for _ in range(4):
            self.step(director.GUIDE_SCENE / 2)
        self.assertEqual([m["type"] for m in self.guided() if m["type"] in ("dispatch_unit", "short_walk")], [])

    def test_where_the_scenes_y_runs_up_the_observations_y_down_does_not_hold_a_window_back(self):
        self.scene(680, y_down=False)
        # window 101 where it is, its top 700 points down from the top of a main display 1200 points tall
        self.point(bounds={"x": 100, "y": 700, "width": 300, "height": 400})
        self.step()
        self.step()
        self.assertEqual(len(self.units()), 1)

    def sent_at(self, message):
        return self.spatial.records[message["behavior_id"]]["since"]

    def test_where_she_walks_or_points_herself_or_on_another_screen_none_goes(self):
        cases = {"walks": lambda: self.scene(510), "near": lambda: self.scene(150),
                 "other_screen": lambda: self.scene(680, displays={101: 2})}
        for case, arrange in cases.items():
            with self.subTest(case=case):
                self.setUp()
                arrange()
                self.point()
                self.step()
                self.step()
                self.assertEqual(self.units(), [])
                self.assertEqual([m["type"] for m in self.guided()][0], "observe")

    def test_without_a_unit_or_the_renderers_dispatch_unit_she_only_looks(self):
        bad = {"no_composites": dict(composites=None, listed=False),
               "not_listed": dict(composites=json.dumps({"unit": UNIT}), listed=False),
               "listed_but_missing": dict(composites=None),
               "no_unit_key": dict(composites=json.dumps({"entities": []})),
               "unit_not_an_object": dict(composites=json.dumps({"unit": "unit"})),
               "unit_without_entity": dict(composites=json.dumps({"unit": {"dock": [0, 1, 0]}})),
               "unreadable": dict(composites="{"),
               "not_an_object": dict(composites="[]")}
        for case, pack in bad.items():
            with self.subTest(case=case):
                self.setUp()
                root = tempfile.mkdtemp()
                self.addCleanup(shutil.rmtree, root)
                self.loaded(unit_pack(root, **pack))
                self.point()
                self.step()
                self.assertEqual([m["type"] for m in self.guided()], ["observe"])
        for case, capabilities in {"unreported": {}, "unavailable": {"dispatch_unit": "no unit here"}}.items():
            with self.subTest(case=case):
                self.setUp()
                self.loaded(unit_pack(self.root + "/" + case), capabilities)
                self.point()
                self.step()
                self.assertEqual([m["type"] for m in self.guided()], ["observe"])

    def test_a_unit_asked_before_the_renderer_reported_goes_out_once_it_has(self):
        self.spatial.capabilities = None  # a renderer that has not reported yet, as after a character switch
        self.point()
        self.step()
        self.assertEqual(self.units(), [])
        self.spatial.set_capabilities("demo", {"dispatch_unit": None})
        self.step()
        self.assertEqual([m["target"] for m in self.units()], [UNIT_RECT])

    def test_a_unit_place_on_another_screen_sends_no_unit(self):
        self.scene(680, displays={101: 2})
        self.spatial.director.guided({**self.place(), "gesture": "unit"})
        self.step()
        self.step()
        self.assertEqual(self.units(), [])

    def test_seated_where_she_cannot_stand_up_it_goes_to_a_place_she_would_walk_to(self):
        self.scene(510)
        self.use(Prefer())
        self.do("quiet_sit")
        self.run_clock(2)
        self.step(0)
        self.assertEqual(self.spatial.posture(), "sit")
        self.point()
        self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe", "dispatch_unit"])
        self.assertEqual(self.units()[0]["target"], UNIT_RECT)

    def test_once_the_pointing_ends_it_is_called_back_at_once(self):
        self.point()
        self.step()
        [unit] = self.units()
        self.spatial.director.guided(None)  # the turn ends, is cancelled, or she is hidden: no poll may come
        self.flush()
        self.assertEqual([c for c in self.cancels() if c[0] == unit["behavior_id"]],
                         [(unit["behavior_id"], "expired", None)])
        self.assertNotIn(unit["behavior_id"], self.spatial.active)

    def test_a_new_place_calls_the_last_one_back_and_sends_its_own(self):
        self.point()
        self.step()
        [first] = self.units()
        self.point(rect={**CONTROL, "y": 90})
        self.step()
        second = self.units()[1]
        self.assertEqual(self.cancels()[-1], (first["behavior_id"], "replaced", None))
        self.assertEqual((second["target"]["y"], second["replaces"]), (190, None))
        self.scene(150)
        self.point(rect={**CONTROL, "y": 150})  # one she points to herself
        self.step()
        self.assertEqual((len(self.units()), self.cancels()[-1]), (2, (second["behavior_id"], "replaced", None)))
        self.assertEqual([r for r in self.spatial.active.values() if r["behavior"]["type"] == "dispatch_unit"], [])

    def test_an_act_on_its_place_once_its_window_moved_off_where_it_was_sends_no_unit_and_the_poll_goes_on(self):
        where = bounds(FRAMES[101])
        self.point(bounds=where)
        self.step()
        [unit] = self.units()
        self.step(director.GUIDE_SCENE)
        self.scene(680, frames={101: {**FRAMES[101], "x": 600}})  # the scene has it where it went, the place where it was
        self.spatial.director.guided({"window_id": 101, "rect": dict(CONTROL),
                                      "target": {"pid": 4, "window_id": 101, "bounds": where}, "act": True})
        self.step()
        self.assertEqual(self.units(), [unit])
        self.assertNotIn(unit["behavior_id"], self.spatial.active)

    def test_while_the_place_holds_it_is_renewed_before_it_runs_out(self):
        self.point()
        self.step()
        [unit] = self.units()
        self.step(director.UNIT_TTL - director.UNIT_RENEW - 1)
        self.assertEqual(len(self.units()), 1)
        self.step()
        renewal = self.units()[1]
        self.assertEqual((renewal["replaces"], renewal["target"], renewal["act"]),
                         (unit["behavior_id"], unit["target"], "point"))
        self.assertEqual([r["behavior"]["behavior_id"] for r in self.spatial.active.values()
                          if r["behavior"]["type"] == "dispatch_unit"], [renewal["behavior_id"]])

    def test_for_an_act_it_presses_there_and_its_arrival_is_hers(self):
        self.point()
        self.step()
        [shown] = self.units()
        self.spatial.director.guided({**self.place(), "act": True})  # Guide frames an act on the place it showed
        self.step()
        press = self.units()[1]
        self.assertEqual(self.cancels()[-1], (shown["behavior_id"], "replaced", None))
        self.assertEqual((press["act"], press["returns"], press["hold_s"], press["target"]),
                         ("press", True, director.UNIT_PRESS_HOLD, UNIT_RECT))
        self.assertEqual(c1.check_message(press), [])
        self.assertEqual(self.unit_state(shown["behavior_id"]), (False, "after_terminal"))
        self.assertEqual(self.unit_state(press["behavior_id"], "acted"), (True, None))
        self.assertEqual([h for h in self.heard if h[2]], [], "neither the last one's arrival nor an acted")
        self.assertEqual(self.unit_state(press["behavior_id"]), (True, None))
        self.assertEqual(self.heard[-1], ({**self.place(), "act": True}, False, True, None))
        self.assertEqual(self.unit_state("b-0-0"), (False, "unknown_behavior"))
        self.receipt(press["behavior_id"], "completed")
        self.assertEqual(self.unit_state(press["behavior_id"]), (False, "after_terminal"))

    def test_a_blocked_one_lets_her_act_go_and_she_points_herself_from_then_on(self):
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            [unit] = self.units()
            self.receipt(unit["behavior_id"], "blocked", "occluded")
            self.assertEqual(self.heard[-1], (self.place(), False, True, "occluded"))
            self.step()
            self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe", "dispatch_unit", "perform"])
        self.assertEqual(self.heard[-1], (self.place(), False, False, None))

    def test_one_done_while_the_place_holds_leaves_it_to_her_and_she_points_herself(self):
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.point()
            self.step()
            [unit] = self.units()
            self.step(director.UNIT_TTL - director.UNIT_RENEW)
            renewal = self.units()[1]
            self.receipt(renewal["behavior_id"], "completed")  # the renderer let its renewal end early
            self.step()
            self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe", "dispatch_unit", "dispatch_unit", "perform"])
        self.assertEqual(self.heard[-1], (self.place(), False, False, None), "she arrives as she points")
        self.assertEqual([h for h in self.heard if h[2]], [], "a unit that was done tells no act it did not get there")

    def test_an_acts_unit_done_once_its_place_is_gone_leaves_nothing_to_send(self):
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.spatial.director.guided({**self.place(), "act": True})
            self.step()
            [press] = self.units()
            self.spatial.director.guided(None)  # the act ran; its done comes before the next poll
            self.receipt(press["behavior_id"], "completed")
            count = len(self.sent)
            self.step()
            self.step()
        self.assertEqual(self.sent[count:], [])

    def test_an_acts_unit_done_while_its_place_still_holds_sends_her_nowhere(self):
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.spatial.director.guided({**self.place(), "act": True})
            self.step()
            [press] = self.units()
            self.receipt(press["behavior_id"], "completed")  # it pressed and flew back; the act's box lingers
            count = len(self.sent)
            self.step()
            self.step()
        self.assertEqual([m["type"] for m in self.sent[count:] if m["type"] != "observe"], [])

    def test_where_she_cannot_walk_as_she_stands_one_goes_to_a_place_out_of_her_reach(self):
        def no_room(middle):
            self.spatial.body_state.update(body(rev=2, walk=(middle, middle)))

        def kept_in_place(middle):
            self.spatial.set_switches({**spatial.DEFAULT_SWITCHES, "stay_in_place": True})
            self.flush()

        def on_a_window(middle):
            self.scene(middle, her="attached")

        def seated_for_good(middle):
            self.use(Prefer())
            self.do("quiet_sit")
            self.run_clock(2)
            self.step(0)
            self.assertEqual(self.spatial.posture(), "sit")

        for arrange in (no_room, kept_in_place, on_a_window, seated_for_good):
            for middle, sent in ((510, ["observe", "dispatch_unit"]), (150, ["observe"])):
                with self.subTest(case=arrange.__name__, middle=middle):
                    self.setUp()
                    self.scene(middle)
                    arrange(middle)
                    self.point()
                    self.step()
                    self.step()
                    self.assertEqual([m["type"] for m in self.guided()], sent)

    def test_where_she_would_stand_beside_its_window_is_out_of_her_walk_it_goes_in_her_place(self):
        self.scene(300)  # in front of window 101: she would stand left of it, past where she may walk
        self.spatial.body_state.update(body(rev=2, walk=(60, 1000)))
        self.point()
        self.step()
        self.step()
        self.assertEqual([m["type"] for m in self.guided()], ["observe", "dispatch_unit"])

    def test_dragged_or_just_dropped_none_goes(self):
        for her in ("dragging", "dropped"):
            with self.subTest(her=her):
                self.setUp()
                self.spatial.set_switches({**spatial.DEFAULT_SWITCHES, "stay_in_place": True})
                self.scene(510, her=her)
                self.point()
                self.step()
                self.step()
                self.assertEqual(self.units(), [])

    def test_each_unit_state_is_traced_with_whether_it_was_taken(self):
        written = traced(self.spatial)
        self.point()
        self.step()
        [unit] = self.units()
        self.unit_state(unit["behavior_id"])
        self.unit_state("b-0-0", "acted")
        events = [e for e in written if e["kind"] == "behavior.unit_state"]
        self.assertEqual([e["attrs"] for e in events],
                         [{"behavior_id": unit["behavior_id"], "phase": "arrived", "applied": True, "why": None},
                          {"behavior_id": "b-0-0", "phase": "acted", "applied": False, "why": "unknown_behavior"}])
        self.assertEqual(events[0]["trace_id"], self.spatial.records[unit["behavior_id"]]["behavior"]["trace_id"])
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        for event in events:
            self.assertEqual(validate_event({**base, "kind": event["kind"], "attrs": event["attrs"]}), [])

    def test_after_a_no_unit_answer_none_goes_again_until_a_character_is_loaded(self):
        self.point()
        self.step()
        [unit] = self.units()
        self.receipt(unit["behavior_id"], "blocked", "no_unit")
        self.point(rect={**CONTROL, "y": 90})
        self.step()
        self.point(rect={**CONTROL, "x": 10})
        self.step()
        self.assertEqual(len(self.units()), 1)
        self.loaded(unit_pack(self.root + "/again"))
        self.point(rect={**CONTROL, "y": 150})
        self.step()
        self.assertEqual(len(self.units()), 2)

    def test_an_act_out_of_her_reach_waits_for_her_units_arrival(self):
        FakeTimer.made = []
        guide = Guide(lambda event, data: None, timer=FakeTimer, clock=lambda: self.now, wait=self.wait)
        guide.client = FakeClient(observed(window_id=101))
        guide.observe({"pid": 4, "window_id": 101})
        guide.on_change(self.spatial.director.guided)
        self.spatial.director.arrived = guide.arrived
        guide.attend(lambda: True)
        self.polled, start = self.now, self.now
        self.assertTrue(guide.before_act("snap-1", "3"))
        [press] = self.units()
        self.assertEqual(press["act"], "press")
        self.assertAlmostEqual(self.now - start, 1.0 + FLIGHT_S, places=3)

    def test_a_unit_that_got_to_a_shown_place_is_logged_as_called_back_once_the_pointing_ends(self):
        for end in ("cleared", "gone"):
            with self.subTest(end=end):
                self.setUp()
                FakeTimer.made = []
                guide = Guide(lambda event, data: None, timer=FakeTimer, clock=lambda: self.now, wait=self.wait)
                guide.client = FakeClient(observed(window_id=101))
                guide.observe({"pid": 4, "window_id": 101})
                guide.on_change(self.spatial.director.guided)
                self.spatial.director.arrived = guide.arrived
                self.assertTrue(guide.show("snap-1", "3"))
                self.step()
                self.step()
                [unit] = self.units()
                self.assertEqual(self.unit_state(unit["behavior_id"]), (True, None))
                with self.assertLogs("character.guide", "INFO") as logged:
                    if end == "cleared":
                        guide.clear("hidden")
                    else:
                        guide.gone("g1-pointer", "user")
                    self.flush()
                    self.receipt(unit["behavior_id"], "interrupted")
                said = [line for line in logged.output if "her unit" in line]
                self.assertEqual(said, ["INFO:character.guide:guide act: her unit is called back from there: interrupted"])

    def test_an_act_that_did_not_run_calls_its_unit_back_at_once(self):
        for ran in (True, False):
            with self.subTest(ran=ran):
                self.setUp()
                FakeTimer.made = []
                guide = Guide(lambda event, data: None, timer=FakeTimer, clock=lambda: self.now, wait=self.wait)
                guide.client = FakeClient(observed(window_id=101))
                guide.observe({"pid": 4, "window_id": 101})
                guide.on_change(self.spatial.director.guided)
                self.spatial.director.arrived = guide.arrived
                guide.attend(lambda: True)
                self.polled = self.now
                guide.before_act("snap-1", "3")
                [press] = self.units()
                guide.after_act(ran)
                self.flush()
                called = [c for c in self.cancels() if c[0] == press["behavior_id"]]
                self.assertEqual(called, [] if ran else [(press["behavior_id"], "expired", None)])

    def wait(self, event, seconds):
        """Guide's wait on the test clock: a poll each second, and the renderer's unit arrives FLIGHT_S after it went."""
        if event.is_set():
            return True
        self.now = round(self.now + seconds, 3)
        if self.now - self.polled >= 1.0 - 1e-9:
            self.polled = self.now
            self.step(0)
        unit = next(iter(self.units()), None)
        if unit is not None and round(self.now - self.sent_at(unit), 3) >= FLIGHT_S \
                and self.spatial.records[unit["behavior_id"]]["phase"] == "running":
            self.unit_state(unit["behavior_id"])
        return event.is_set()


FLIGHT_S = 1.2  # seconds her unit takes to its place in UnitTest's act
INK = {"stroke": "ink", "color": "#1c1a17"}  # a synthetic character's annotate style, as composites.json declares one


class AnnotateStyleTest(test_server.FeedServerCase):
    """The guide's lists carry the annotate style the current character's composites.json declares; without one, or
    with a malformed one, they carry none."""

    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.server.guide.client = FakeClient(observed())
        self.server.guide.client.call("desktop_observe", {})

    def pack(self, name, **pack):
        root = Path(self.root) / name
        root.mkdir()
        return MotionChooser(unit_pack(root, **pack))

    def shown(self, element_id):
        self.server.guide.show("snap-1", element_id)
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "annotations"][-1]

    def test_a_declared_style_goes_with_each_list_and_the_next_characters_none_after_a_switch(self):
        self.server.spatial.use_motion(self.pack("ink", composites=json.dumps({"unit": UNIT, "annotate": INK})))
        self.assertEqual(self.shown("2")["style"], INK)
        self.server.spatial.use_motion(self.pack("plain"))
        self.assertNotIn("style", self.shown("3"))
        self.server.spatial.use_motion(None)
        self.assertNotIn("style", self.shown("4"))

    def test_a_pack_without_a_style_or_with_a_malformed_one_has_none(self):
        bad = {"no_composites": dict(composites=None, listed=False),
               "not_listed": dict(composites=json.dumps({"annotate": INK}), listed=False),
               "no_annotate_key": dict(composites=json.dumps({"unit": UNIT})),
               "not_an_object": dict(composites=json.dumps({"annotate": "ink"})),
               "unknown_stroke": dict(composites=json.dumps({"annotate": {**INK, "stroke": "chalk"}})),
               "no_stroke": dict(composites=json.dumps({"annotate": {"color": INK["color"]}})),
               "no_color": dict(composites=json.dumps({"annotate": {"stroke": "ink"}})),
               "short_color": dict(composites=json.dumps({"annotate": {**INK, "color": "#1c1a1"}})),
               "named_color": dict(composites=json.dumps({"annotate": {**INK, "color": "black"}})),
               "not_hex": dict(composites=json.dumps({"annotate": {**INK, "color": "#1c1a1g"}})),
               "unreadable": dict(composites="{"),
               "file_not_an_object": dict(composites="[]")}
        for case, pack in bad.items():
            with self.subTest(case=case):
                chooser = self.pack(case, **pack)
                self.assertIsNone(chooser.pack.annotate)
                self.server.spatial.use_motion(chooser)
                self.assertNotIn("style", self.shown("2"))
        self.assertEqual(self.pack("upper", composites=json.dumps({"annotate": {**INK, "color": "#1C1A17"}}))
                         .pack.annotate, {**INK, "color": "#1C1A17"})


class InkTest(DirectedCase):
    """A pack with an ink chain: she plays it, holding its loop, in place of her point, and also while her unit flies to
    the place; places that follow keep the one drawing, and once no place holds she ends its hold."""

    scene, guided = GuideTest.scene, GuideTest.guided
    place, loaded, units = ArrivedTest.place, UnitTest.loaded, UnitTest.units

    def setUp(self):
        super().setUp()
        self.seq = 0
        self.directed()
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.loaded(unit_pack(self.root, base=ink_pack(self.root)))

    def drawings(self):
        return [m for m in self.guided() if m["type"] == "perform"]

    def test_in_her_reach_she_draws_in_place_of_her_point(self):
        self.scene(150)
        self.spatial.director.guided(self.place())
        self.step()
        [drawing] = self.drawings()
        self.assertEqual((drawing["clip"], drawing["layer"]),
                         ({"id": "to_relax", "chain": ["relax_loop"], "hold": "relax_loop"}, "base"))
        self.assertIn("request_end", drawing["exit"])
        self.assertValid()

    def test_she_draws_while_her_unit_flies_to_the_place(self):
        self.scene(680)
        self.spatial.director.guided({**self.place(), "gesture": "live"})
        self.step()
        self.step()
        self.assertEqual(len(self.units()), 1)
        self.assertEqual([m["clip"]["id"] for m in self.drawings()], ["to_relax"])
        self.assertValid()

    def test_a_place_that_follows_keeps_the_one_drawing(self):
        self.scene(680)
        self.spatial.director.guided({**self.place(), "gesture": "live"})
        self.step()
        self.spatial.director.guided({**self.place(202), "gesture": "live"})
        self.step()
        self.step()
        self.assertEqual(len(self.drawings()), 1)
        self.assertEqual(self.cancels(), [c for c in self.cancels() if c[0] != self.drawings()[0]["behavior_id"]])

    def test_once_no_place_holds_her_drawing_ends_its_hold(self):
        self.scene(680)
        self.spatial.director.guided({**self.place(), "gesture": "live"})
        self.step()
        [drawing] = self.drawings()
        self.spatial.director.guided(None)
        self.step()
        self.assertIn((drawing["behavior_id"], "exit", "request_end"), self.cancels())
        self.assertIn(drawing["behavior_id"], self.spatial.active, "it runs until the renderer's receipt ends it")
        self.step()
        self.assertEqual(len(self.drawings()), 1, "nothing draws again once no place holds")

    def test_her_drawing_is_renewed_while_places_hold(self):
        self.scene(680)
        self.spatial.director.guided({**self.place(), "gesture": "live"})
        self.step()
        [first] = self.drawings()
        for _ in range(round(first["ttl_s"])):
            self.step()
        self.assertEqual([m.get("replaces") for m in self.drawings()][1:2], [first["behavior_id"]])
        self.assertNotIn(first["behavior_id"], [c[0] for c in self.cancels()])


if __name__ == "__main__":
    unittest.main()
