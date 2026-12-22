"""The Director's priority table: at each poll the first level that holds decides what her body does; an intent that
was refused waits for its reason to clear; a session change waits for the transition clip that plays."""
import json
import math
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
from character.interactions import PRESETS  # noqa: E402
from character.routine import Routine  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from motion import stage as stages  # noqa: E402
from observation import spatial  # noqa: E402
from observation.body_state import BodyState  # noqa: E402
from observation.facing_decisions import GLANCE_LEASE, FacingDecisions  # noqa: E402
from test_guide import FakeClient, FakeTimer, observed  # noqa: E402
from test_motion_chooser import transitions_pack  # noqa: E402
from test_spatial import PACK, SWITCHES, T0, Prefer, SpatialCase, local_pack, perform, situation, traced, window  # noqa: E402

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
        self.behavior = Behavior(self.registry.set_activity, lambda *_: None, clock=lambda: self.now)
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


class FreedBodyTest(DirectedCase):
    """Her body comes free while her routine has it: the motion step that sees it starts her next activity before the
    chooser holds a loop that it would replace."""

    run_clock = SeatedThinkTest.run_clock

    def test_her_next_activity_goes_out_in_the_step_her_body_comes_free_and_no_loop_before_it(self):
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial._enter = False  # no entrance
        self.run_clock(spatial.MOTION_WAKE)
        self.do("walk")
        [walk] = [m for m in self.sent if m["type"] == "short_walk"]
        self.routine.wanted = "walk"
        self.run_clock(1)
        self.receipt(walk["behavior_id"], "completed")
        count = len(self.sent)
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["type"] for m in self.sent[count:]], ["short_walk"])
        self.run_clock(0.5)
        self.assertEqual([m["type"] for m in self.sent[count:]], ["short_walk"])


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


class StageWalkTest(DirectedCase):
    """On the ground the body_state reports, her own walks go to spots of it as well as to her sides."""

    STAGE = {"x_m": 0.0, "depth_m": 0.0, "near_m": -0.6, "far_m": 4.9, "width_m": 3.8, "z0_m": 3.1, "least_m": 0.1}

    def setUp(self):
        super().setUp()
        self.spatial.set_capabilities("aster", {"short_walk": None, "short_walk@stage": None})
        self.ground(self.STAGE)

    def ground(self, stage, rev=1, tops=()):
        state = body(rev=rev, tops=tops)
        self.spatial.body_state.update({**state, "places": {**state["places"], **({"stage": stage} if stage else {})}})

    def walks(self, count):
        """The targets of her next `count` walks, each of which arrives."""
        begun = len(self.sent)
        for _ in range(count):
            self.do("walk")
            self.receipt(self.sent[-1]["behavior_id"], "completed")
        self.assertEqual([m["type"] for m in self.sent[begun:]], ["short_walk"] * count)
        return [m["target"] for m in self.sent[begun:]]

    def test_half_her_walks_go_to_a_spot_of_the_ground_and_every_third_back_to_its_front_line(self):
        walks = self.walks(300)
        spots = [t for t in walks if t["kind"] == "stage"]
        self.assertTrue(120 <= len(spots) <= 180, len(spots))
        self.assertEqual({(t["kind"], t.get("depth")) for t in walks[director.RETURN_EVERY - 1::director.RETURN_EVERY]},
                         {("stage", 0)})
        self.assertTrue(all(-0.8 <= t["across"] <= 0.8 and 0 <= t["depth"] <= 2.5 for t in spots))
        self.assertGreater(max(t["depth"] for t in spots), 2)

    def test_a_spot_she_nearly_stands_on_is_drawn_once_more(self):
        self.spatial.director._steps = director.RETURN_EVERY - 1
        for across, taken in (((0.1, 0.6), 0.6), ((0.1, 0.2, 0.6), 0.2)):
            with self.subTest(across=across):
                self.setUp()
                self.spatial.director._steps, drawn = director.RETURN_EVERY - 1, iter(across)
                self.rng.uniform = lambda a, b: next(drawn) if a == -0.8 else (a + b) / 2
                self.assertEqual(self.walks(1), [{"kind": "stage", "across": taken, "depth": 0}])

    def test_without_ground_or_a_renderer_that_reports_the_target_she_walks_to_her_sides_only(self):
        for case, arrange in (("no_ground", lambda: self.ground(None)),
                              ("unreported", lambda: self.spatial.set_capabilities("aster", {"short_walk": None})),
                              ("refused", lambda: self.unsupported.add("short_walk@stage"))):
            with self.subTest(case=case):
                self.setUp()
                arrange()
                if case == "refused":
                    self.spatial.director._steps = director.RETURN_EVERY - 1
                    self.do("walk")
                    self.assertEqual([m["target"]["kind"] for m in self.sent], ["stage"])
                self.assertEqual({t["kind"] for t in self.walks(12)}, {"step"})

    def test_what_holds_her_walks_back_holds_a_spot_of_the_ground_back(self):
        for case, over in (("stay_in_place", {}), ("hold_free_walks", {}), ("typing", {"typing": True}),
                           ("fullscreen", {"fullscreen": True}), ("meeting", {})):
            with self.subTest(case=case):
                self.setUp()
                self.spatial.director._steps = director.RETURN_EVERY - 1  # her next walk is one to the ground
                self.directed(meeting=case == "meeting")
                self.spatial.set_switches({**SWITCHES, case: True} if not over and case != "meeting" else SWITCHES)
                for _ in range(5):
                    self.do("walk", **over)
                self.assertEqual([m for m in self.sent if m["type"] == "short_walk"], [])
                self.spatial.set_switches(SWITCHES)
                self.directed()
                self.step(spatial.GIVE_WAY_CLEAR + 1, typing=False, fullscreen=False)
                self.do("walk", spatial.GIVE_WAY_CLEAR + 1)
                self.assertEqual(self.sent[-1]["target"]["kind"], "stage")

    def test_a_blocked_spot_keeps_her_off_the_ground_until_what_is_around_her_or_its_size_changes(self):
        for case, stage, tops, lifts in (("walked", {"x_m": 0.6, "depth_m": 1.2}, (), False),
                                         ("window", {}, [(101, False, False)], True),
                                         ("zoomed", {"width_m": 5.0}, (), True)):
            with self.subTest(case=case):
                self.setUp()
                self.spatial.director._steps = director.RETURN_EVERY - 1
                self.do("walk")
                spot = self.sent[-1]
                self.assertEqual(spot["target"]["kind"], "stage")
                self.receipt(spot["behavior_id"], "blocked", "no_room")
                for _ in range(8):
                    if self.unity:
                        self.receipt(self.sent[-1]["behavior_id"], "completed")
                    self.do("walk")
                self.assertEqual({m["target"]["kind"] for m in self.sent[1:]}, {"step"})
                self.receipt(self.sent[-1]["behavior_id"], "completed")
                self.ground({**self.STAGE, **stage}, rev=2, tops=tops)
                self.assertEqual("stage" in {t["kind"] for t in self.walks(6)}, lifts)

    def test_a_ground_of_no_size_leaves_her_walks_to_her_sides(self):
        for broken in ({"z0_m": 0.0}, {"z0_m": -3.1}, {"z0_m": math.nan}, {"width_m": 0.0}, {"width_m": math.inf}):
            with self.subTest(broken=broken):
                self.setUp()
                self.spatial.director._steps = director.RETURN_EVERY - 1
                self.ground({**self.STAGE, **broken})
                self.assertEqual({t["kind"] for t in self.walks(6)}, {"step"})
                self.ground(self.STAGE, rev=2)
                self.assertIn("stage", {t["kind"] for t in self.walks(6)})

    def test_her_motions_stay_within_half_a_metre_of_her_while_she_is_kept_in_place(self):
        self.ground({**self.STAGE, "x_m": 1.2, "depth_m": 2.0})
        self.spatial.set_switches({**SWITCHES, "stay_in_place": True})
        stage = self.spatial.motion_stage()
        for x, z, held in ((0.499, 0, True), (-0.499, 0, True), (0.501, 0, False), (-0.501, 0, False),
                           (0, 0.499, True), (0, -0.499, True), (0, 0.501, False), (0, -0.501, False)):
            self.assertEqual(stages.inside(stage, x, z), held, (x, z))
        self.ground(None, rev=2)
        self.assertIsNone(self.spatial.motion_stage())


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

    def test_a_blocked_target_on_a_window_that_closed_is_not_kept(self):
        self.use(Prefer("window"))
        for window_id in range(1000, 1020):  # each window closes once she was blocked on it
            shown = scene()
            shown["windows"] = [{**shown["windows"][0], "window_id": window_id}]
            self.seq = getattr(self, "seq", 0) + 1
            self.spatial.window_scene.post(self.seq, shown, "companion")
            count = len(self.sent)
            self.do("observe", 120.0, window_id=window_id)
            [observe] = [m for m in self.sent[count:] if m["type"] == "observe"]
            self.assertEqual(observe["target"]["window_id"], window_id)
            self.receipt(observe["behavior_id"], "blocked", "no_room")
        held = [scope for scope in self.spatial.director._latched if scope[0] == "target"]
        self.assertEqual(len(held), 1, held)
        self.assertTrue(self.spatial.director._target_held("observe", observe["target"]))  # control: the open one stays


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


def local(hour):
    return time.mktime((2026, 10, 19, hour, 0, 0, 0, 0, -1))


class ActivityLevelTest(DirectedCase):
    """Only the levels that let her take up another activity give the chooser one, and a one-shot shows only where
    her routine has her."""

    def setUp(self):
        super().setUp()
        self.directed()
        self.given = []
        self.spatial.set_activity = lambda name, mood: self.given.append(name)

    def test_a_character_switch_gives_her_activity_to_the_new_character_again(self):
        self.step(1)
        shown = []
        self.behavior.show = lambda *args: shown.append(args[0])
        self.spatial.use_motion(None)
        self.step(1)
        self.assertEqual(shown, ["relax"])


class OneShotTest(DirectedCase):
    """Her one-shot shows over her activity for as long as the chooser has it waiting or playing."""

    def test_a_yawn_stays_up_while_the_chooser_plays_it(self):
        """Fails when the poll that asks whether the yawn still plays raises, or ends it while it plays."""
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        pack = root / "yawns"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["activities"] = {"yawn": {"*": ["stretch"]}}
        path.write_text(json.dumps(doc), encoding="utf-8")
        self.directed()
        self.spatial.use_motion(MotionChooser(pack))
        self.spatial._enter = False  # no entrance
        self.flush()
        self.spatial.director.routine.needs["drowsy"] = 1.0
        for _ in range(2):
            self.step(0.5)
            self.assertEqual((self.registry.activity, self.spatial.chooser.current), ("yawn", "stretch"))


class SleepTest(DirectedCase):
    """Her sleep and her rest sit are one decision."""

    def test_away_while_a_session_waits_for_the_user_she_does_not_sleep(self):
        away = routine.SLEEP_AFTER + 100
        self.directed(focus_state="awaiting_input", needs_user=True, presence="afk", presence_s=away)
        self.step(1, session="codex:A", state="awaiting_input", needs_user=True,
                  absence={"id": "1-1", "since": self.now - away})
        self.assertNotEqual(self.registry.activity, "sleep")


class EntranceWaitTest(unittest.TestCase):
    def test_her_routine_starts_nothing_until_her_entrance_has_played(self):
        port, now = Port(), T0
        port.one_shot = True  # her entrance plays
        made = director.Director(port, random.Random(0), Routine(rng=random.Random(0)), None, PRESETS["balanced"])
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


class GiveWayClearTest(DirectedCase):
    """A give-way to a covering window starts at the poll that sees the cover and ends once no window has covered her
    for GIVE_WAY_CLEAR; meanwhile she stays where she gave way."""

    def cover(self, on):
        self.spatial.window_scene.covering = lambda: on

    def test_a_cover_that_comes_and_goes_every_few_seconds_does_not_switch_her_back_and_forth(self):
        self.written = traced(self.spatial)
        self.do("walk")
        for second in range(60):
            self.cover(second % 4 < 2)
            self.step(1)
        self.assertEqual([(e["attrs"]["from"], e["attrs"]["to"]) for e in self.written if e["kind"] == "director.level"],
                         [(None, "routine"), ("routine", "give_way")])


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


class ScreenGlanceTest(DirectedCase):
    """A line of her own begins with a glance at the focus window: her eyes and head go to it and FacingDecisions' face
    turns her body toward it, at her idle level too; its end calls her eyes back and turns her body to the user."""

    def setUp(self):
        super().setUp()
        self.spatial.set_capabilities("aster", {"face": None})
        self.facing = FacingDecisions(clock=lambda: self.now)

    def glanced(self):
        """s with the face FacingDecisions holds now."""
        context = dict(fullscreen=False, state="idle", user_speaking=False, speaking=False, voicing=False,
                       session=None, presence="active", doing=None, attending=False)
        return {**self.s, "face_user": self.facing.apply(context, allowed=True, valid=lambda: True)}

    def test_its_eyes_and_body_go_out_together_for_the_lease_and_its_end_turns_her_back(self):
        self.step()
        self.assertEqual(self.spatial.director.level, "idle")
        self.facing.glance(22.5)
        with self.spatial._lock:
            self.assertTrue(self.spatial.director.glance(self.glanced(), self.now, 101))
        self.flush()
        observe, face = self.sent
        self.assertEqual((observe["type"], observe["target"], observe["channels"]),
                         ("observe", {"kind": "window", "window_id": 101, "side": None}, list(director.EYES)))
        self.assertEqual((face["type"], face["facing_yaw"]), ("face", 22.5))
        for behavior in (observe, face):
            self.assertEqual(behavior["expires_at_ms"], int((self.now + GLANCE_LEASE) * 1000))
        self.now += 1.0
        self.facing.glance_over()
        with self.spatial._lock:
            self.spatial.director.glance_over(self.glanced())
        self.flush()
        self.assertIn(observe["behavior_id"], [m["behavior_id"] for m in self.log if m["event"] == "behavior_cancel"])
        self.assertEqual((self.sent[-1]["type"], self.sent[-1]["facing_yaw"]), ("face", 0))


# a control at window-local (20, 30), 40 x 20 points: its middle at (140, 140) on the screen in window 101's frame
CONTROL = {"x": 20, "y": 30, "width": 40, "height": 20}
FRAMES = {101: {"x": 100, "y": 100, "w": 300, "h": 400}, 202: {"x": 700, "y": 100, "w": 250, "h": 400}}
CLEAR = 30 + director.GUIDE_GAP  # her middle line beside a window's side: half her 60-point body and the gap
RIGHT_OF_101, LEFT_OF_101, LEFT_OF_202 = 400 + CLEAR, 100 - CLEAR, 700 - CLEAR  # where she stands beside them


def bounds(frame):
    """A window's scene frame as its observation's bounds give it."""
    return {"x": frame["x"], "y": frame["y"], "width": frame["w"], "height": frame["h"]}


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

    def test_a_place_on_another_screen_within_her_walk_takes_her_there(self):
        self.scene(510, displays={101: 2})
        self.point()
        self.step()
        self.assertEqual([(m["type"], m["target"]["display_id"]) for m in self.guided()],
                         [("observe", 2), ("short_walk", 2)])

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


class AskedRiseTest(DirectedCase):
    """Seated where she can leave, a perform the user asked for stands her up first and goes out once she stands."""

    seat, rises, run_clock = GuideRiseTest.seat, GuideRiseTest.rises, SeatedThinkTest.run_clock

    def setUp(self):
        super().setUp()
        self.spatial.body_report(body())
        self.heard = []

    def asked(self, action="dialog_single_wave1"):
        return {**perform(self.generation), "asked": True, "behavior_id": f"b-ga-{action}",
                "expires_at_ms": int((self.now + 8) * 1000), "action": {"id": action, "length_s": 2.0},
                "receipt": lambda phase, reason: self.heard.append((action, phase, reason))}

    def rising(self):
        """Her sit, which the renderer still stands her up from for an asked perform."""
        sit = self.seat()
        del self.unity[sit]
        self.spatial.body_report(body("seat", rev=2))
        self.s.update(speaking=True, line_id="l-1")
        self.assertTrue(self.spatial.can_rise())
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.flush()
        self.assertEqual(self.rises(sit), ["expired"])
        return sit

    def performs(self):
        return [m for m in self.sent if "action" in m]

    def test_she_stands_up_first_and_it_goes_out_once(self):
        sit = self.rising()
        self.s.update(speaking=False)
        self.do(("quiet_sit", "walk"))
        self.assertEqual([m["type"] for m in self.sent].count("sit"), 1, "she does not sit down again meanwhile")
        self.assertEqual([m for m in self.sent if m["type"] == "short_walk"], [])
        self.receipt(sit, "cancelled")
        self.run_clock(0.5)
        self.step(0)
        self.assertEqual(self.performs(), [], "the renderer still has her in the seat")
        self.spatial.body_report(body(rev=3))
        self.routine.wanted = None
        self.run_clock(0.5)
        for _ in range(3):
            self.step()
        [sent] = self.performs()
        self.assertNotIn("asked", sent)
        self.assertEqual([h[1:] for h in self.heard], [("running", None)])
        self.assertValid()

    def test_what_comes_between_drops_it(self):
        def new_turn():
            self.generation += 1

        def character_switch():
            self.spatial.cancel_all("character_switch")

        def drag():
            self.spatial.body_report(body("drag", rev=3))
            self.spatial.body_report(body(rev=4))

        def too_late():
            self.now += 8

        for between, reason in ((new_turn, "stale"), (character_switch, "expired"), (drag, "user_drag"),
                                (too_late, "expired")):
            with self.subTest(between=between.__name__):
                self.setUp()
                sit = self.rising()
                between()
                self.step()
                self.assertEqual(self.heard, [("dialog_single_wave1", "rejected", reason)])
                self.receipt(sit, "cancelled")
                self.spatial.body_report(body(rev=5))
                self.run_clock(0.5)
                self.step()
                self.assertEqual(self.performs(), [])

    def test_asked_while_a_clip_plays_over_her_seat_she_stands_up_once_it_is_over(self):
        """Fails when the act waits for the clip only and is then refused for her seat."""
        sit = self.seat()
        del self.unity[sit]
        self.spatial.body_report(body("seat", rev=2))
        over = {**perform(self.generation), "behavior_id": "b-over", "chosen": True, "layer": "base", "within": sit,
                "clip": {"id": "seat_one_shot"}, "priority": 0}
        with self.spatial._lock:
            self.spatial.active["b-over"] = {**self.spatial.active[sit], "spec": over, "behavior": over, "length": None}
        self.assertTrue(self.spatial.can_rise())
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.now += 12  # longer than the act itself would wait
        self.step(0)
        self.assertEqual((self.rises(sit), self.heard), ([], []))
        with self.spatial._lock:
            del self.spatial.active["b-over"]
        self.step(0)
        self.assertEqual(self.rises(sit), ["expired"])
        self.receipt(sit, "cancelled")
        self.spatial.body_report(body(rev=3))
        self.routine.wanted = None
        self.run_clock(0.5)
        self.step()
        self.assertEqual(len(self.performs()), 1)

    def test_asked_while_she_walks_and_talks_it_waits_for_the_walk(self):
        """Fails when the act is refused for the walk, a posture her speech does not break."""
        self.spatial.set_capabilities("aster", {"short_walk": None, "short_walk@stage": None, "perform": None})
        walk = {**self.asked(), "behavior_id": "b-mv-1", "type": "short_walk", "target": {"kind": "stage", "depth": 3.0},
                "expires_at_ms": int((self.now + 60) * 1000), "exit": ["user_drag"]}
        del walk["action"], walk["receipt"]
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.receipt("b-mv-1", "running")
        self.s.update(speaking=True, line_id="l-1")
        self.assertEqual((self.spatial.holds_posture(), self.spatial.holds_posture(asked=True)), (True, False))
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.step(0)
        self.assertEqual((self.performs(), self.heard), ([], []))
        self.receipt("b-mv-1", "completed")
        self.step(0)
        self.assertEqual(len(self.performs()), 1)

    def test_no_clip_of_her_own_starts_while_an_asked_act_is_made(self):
        """Fails when the act, made a moment later, then waits for that clip."""
        self.seat()
        one_shot = {**perform(self.generation), "chosen": True, "layer": "base", "clip": {"id": "seat_one_shot"},
                    "priority": 0}
        s = {**self.s, "speaking": False}
        self.assertNotEqual(self.spatial.admit(one_shot, s, self.now)[1], "speech")
        self.spatial.asked_acting = lambda: True
        self.assertEqual(self.spatial.admit(one_shot, s, self.now), (False, "speech"))
        self.assertNotEqual(self.spatial.admit({**one_shot, "loop": True}, s, self.now)[1], "speech")

    def test_a_walk_asked_for_goes_first_and_the_act_after_it_once_she_is_there(self):
        """Fails when the act takes the place of the walk that waits, cuts it, or runs out of time on the way."""
        sit = self.seat()
        del self.unity[sit]
        self.spatial.body_report(body("seat", rev=2))
        self.spatial.set_capabilities("aster", {"short_walk": None, "short_walk@stage": None, "perform": None})
        walk = {**self.asked(), "behavior_id": "b-mv-1", "type": "short_walk", "target": {"kind": "stage", "depth": 3.0},
                "expires_at_ms": int((self.now + 60) * 1000), "exit": ["user_drag"]}
        del walk["action"], walk["receipt"]
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.flush()
        self.assertEqual(self.rises(sit), ["expired"])
        self.receipt(sit, "cancelled")
        self.spatial.body_report(body(rev=3))
        self.routine.wanted = None
        self.run_clock(0.5)
        self.step()
        self.assertEqual([m["behavior_id"] for m in self.sent if m["type"] == "short_walk"], ["b-mv-1"])
        self.receipt("b-mv-1", "running")
        self.run_clock(12)
        self.step()
        self.assertEqual((self.performs(), self.heard), ([], []))
        self.receipt("b-mv-1", "completed")
        self.step()
        self.assertEqual(len(self.performs()), 1)
        self.assertValid()

    def test_a_newer_one_takes_its_place(self):
        sit = self.rising()
        self.assertEqual(self.spatial.offer(self.asked("nod")), (True, None))
        self.assertEqual(self.heard, [("dialog_single_wave1", "rejected", "replaced")])
        self.receipt(sit, "cancelled")
        self.spatial.body_report(body(rev=3))
        self.run_clock(0.5)
        self.step()
        self.assertEqual([m["action"]["id"] for m in self.performs()], ["nod"])

    def test_a_seat_she_cannot_leave_or_a_perform_nobody_asked_for_keeps_her_seated(self):
        for case, target, pack in (("window", window(101), None), ("no_exit", None, PACK), ("unasked", None, None)):
            with self.subTest(case=case):
                self.setUp()
                self.spatial.body_report(body(tops=[(101, True, True)], rev=2))
                sit = self.seat(pack, target)
                self.s.update(speaking=True, line_id="l-1")
                self.assertEqual(self.spatial.can_rise(), case == "unasked")
                self.assertEqual(self.spatial.offer({**self.asked(), "asked": case != "unasked"}), (False, "posture"))
                self.assertIn(sit, self.spatial.active)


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

    def test_a_window_the_scene_never_has_where_it_moved_to_gets_no_unit_and_no_walk(self):
        self.point(bounds=bounds({**FRAMES[101], "x": 0}))
        for _ in range(4):
            self.step(director.GUIDE_SCENE / 2)
        self.assertEqual([m["type"] for m in self.guided() if m["type"] in ("dispatch_unit", "short_walk")], [])

    def sent_at(self, message):
        return self.spatial.records[message["behavior_id"]]["since"]

    def test_a_unit_place_on_another_screen_sends_no_unit(self):
        self.scene(680, displays={101: 2})
        self.spatial.director.guided({**self.place(), "gesture": "unit"})
        self.step()
        self.step()
        self.assertEqual(self.units(), [])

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


if __name__ == "__main__":
    unittest.main()
