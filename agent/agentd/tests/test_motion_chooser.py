"""The motion chooser on a small synthetic pack: idle tiers, events and the edges they play on, no-repeat draws and the
five random streams."""
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.chooser import MotionChooser, Pack, blend_seconds, f32  # noqa: E402

PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a package's motion entries
FRAME = 1 / 60


def replay(chooser, seconds, inputs=()):
    """Inputs at the frame their t_s (from now) rounds up to, then the frame's tick; the choices made."""
    inputs, start = sorted(inputs, key=lambda i: i["t_s"]), len(chooser.choices)
    for n in range(round(seconds * 60)):
        while inputs and math.ceil(inputs[0]["t_s"] * 60 - 1e-6) <= n:
            chooser.send(inputs.pop(0))
        chooser.tick(FRAME)
    return chooser.choices[start:]


def named(choices):
    """Each choice as {t_s, clip, why}."""
    return [{k: c[k] for k in ("t_s", "clip", "why")} for c in choices]


class ChooserTest(unittest.TestCase):
    def test_idle_tier_starts_after_its_enter_time_and_returns_to_the_base(self):
        choices = replay(MotionChooser(PACK), 20)
        self.assertEqual(choices[0]["why"], "idle.t1")
        self.assertIn(choices[0]["clip"], {"nod", "shrug", "stretch"})
        self.assertTrue(5 <= choices[0]["t_s"] <= 10 + FRAME, choices[0])
        self.assertEqual((choices[1]["clip"], choices[1]["why"]), ("base_loop", "return to base"))

    def test_tier_draws_repeat_no_family_of_the_last_two(self):
        tier = [c for c in replay(MotionChooser(PACK), 240) if c["why"] == "idle.t1"]
        self.assertGreaterEqual(len(tier), 6)
        for a, b, c in zip(tier, tier[1:], tier[2:]):
            self.assertEqual(len({a["clip"], b["clip"], c["clip"]}), 3, (a, b, c))

    def test_after_the_highest_tier_a_long_idle_climbs_the_tiers_again(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "tiers"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["idle_tiers"] = [{"after_s": after, "interval_s": interval, "no_repeat": 0,
                                "pool": [{"clip": a}, {"clip": b}]}
                               for after, interval, (a, b) in (([30, 31], [60, 60], ("nod", "shrug")),
                                                               ([60, 61], [60, 60], ("stretch", "tap")),
                                                               ([90, 91], [5, 10], ("wave", "look_left")))]
        path.write_text(json.dumps(table), encoding="utf-8")
        whys = [c["why"] for c in replay(MotionChooser(pack), 900)]
        for tier in ("idle.t1", "idle.t2", "idle.t3"):
            self.assertGreaterEqual(whys.count(tier), 2, (tier, whys))

    def test_a_tier_of_one_family_draws_it_again_each_interval(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "one"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["idle_tiers"] = [{"after_s": [5, 5], "interval_s": [20, 20], "pool": [{"clip": "nod"}]}]
        path.write_text(json.dumps(table), encoding="utf-8")
        picks = [c["clip"] for c in replay(MotionChooser(pack), 70) if c["why"] == "idle.t1"]
        self.assertGreaterEqual(len(picks), 3, picks)

    def test_idle_tiers_draw_on_after_146_hours_of_visible_frames(self):
        chooser = MotionChooser(PACK)
        chooser.clock = 2.0 ** 19
        tier = [c for c in replay(chooser, 600) if c["why"].startswith("idle.t")]
        self.assertGreaterEqual(len(tier), 10)

    def test_a_clip_the_manifest_lacks_is_never_drawn(self):
        self.assertNotIn("ghost", {c["clip"] for c in replay(MotionChooser(PACK), 240)})

    def test_an_event_plays_its_pool_and_returns_to_the_base(self):
        choices = replay(MotionChooser(PACK), 4.5, [{"kind": "event", "key": "user.greet", "t_s": 2}])
        self.assertEqual(named(choices), [{"t_s": 2.0, "clip": "wave", "why": "user.greet"},
                                   {"t_s": 4.0, "clip": "base_loop", "why": "return to base"}])

    def test_speech_lets_a_playing_one_shot_finish_before_the_base_changes(self):
        """wave is 2 s from t 2: speech from 2.3 leaves it to its end instead of cutting it there."""
        choices = replay(MotionChooser(PACK), 6, [{"kind": "event", "key": "user.greet", "t_s": 2},
                                                  {"kind": "text_line", "on": True, "t_s": 2.3},
                                                  {"kind": "text_line", "on": False, "t_s": 5}])
        self.assertEqual(named(choices)[0], {"t_s": 2.0, "clip": "wave", "why": "user.greet"})
        self.assertGreaterEqual(choices[1]["t_s"], 2.0 + 2.0 - 0.25 - FRAME, choices)

    def test_speech_lets_a_long_one_shot_finish_before_the_base_changes(self):
        """wave is 16 s from t 2: speech from 4 leaves it to its end, then moves her base."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "long"
        shutil.copytree(PACK, pack)
        path = pack / "actor" / "manifest.json"
        manifest = json.loads(path.read_text(encoding="utf-8"))
        next(c for c in manifest["clips"] if c["name"] == "wave")["length"] = 16.0
        path.write_text(json.dumps(manifest), encoding="utf-8")
        choices = replay(MotionChooser(pack), 20, [{"kind": "event", "key": "user.greet", "t_s": 2},
                                                   {"kind": "text_line", "on": True, "t_s": 4}])
        self.assertEqual(named(choices)[0], {"t_s": 2.0, "clip": "wave", "why": "user.greet"})
        self.assertGreater(len(choices), 1, named(choices))
        self.assertGreaterEqual(choices[1]["t_s"], 2.0 + 16.0 - 0.25 - FRAME, named(choices))

    def test_an_event_waits_for_a_playing_one_shot_and_then_plays(self):
        """wave is 2 s from t 2: session.done at 2.3 plays cheer once wave has played out, not over it."""
        choices = replay(MotionChooser(PACK), 7, [{"kind": "event", "key": "user.greet", "t_s": 2},
                                                  {"kind": "event", "key": "session.done", "t_s": 2.3}])
        self.assertEqual(named(choices)[0], {"t_s": 2.0, "clip": "wave", "why": "user.greet"})
        cheer = next(c for c in choices if c["clip"] == "cheer")
        self.assertGreaterEqual(cheer["t_s"], 2.0 + 2.0 - 0.25 - FRAME, choices)

    def test_a_repeated_session_intent_keeps_the_loop_it_queued(self):
        """A session state that arrives while the base blends back queues its held loop; the registry's identical
        repeat before the loop starts still lets it play."""
        think = {"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"}
        plays = []
        for repeat in (False, True):
            chooser = MotionChooser(PACK)
            while not chooser.choices or chooser.choices[-1]["why"] != "return to base":
                chooser.tick(FRAME)
            chooser.send(dict(think))
            replay(chooser, 0.05)
            if repeat:
                self.assertEqual(chooser.send(dict(think)), [])
            plays.append([(c["clip"], c["why"]) for c in replay(chooser, 6)])
        self.assertEqual(plays[0], [("think_loop", "session.thinking")])
        self.assertEqual(plays[1], plays[0])

    def test_speech_that_ends_shows_the_last_session_intent_again(self):
        """A session that awaits input keeps her from her idle tiers once she has spoken, whether or not the registry
        repeats its intent after the speech."""
        listen = {"kind": "intent", "intent": "listen", "state": "awaiting_input", "display_session": "s1"}
        plays = []
        for repeat in (False, True):
            chooser = MotionChooser(PACK)
            chooser.send(dict(listen))
            replay(chooser, 1, [{"kind": "voice", "on": True, "t_s": 0.1}, {"kind": "voice", "on": False, "t_s": 0.5}])
            if repeat:
                chooser.send(dict(listen))
            plays.append([(c["clip"], c["why"]) for c in replay(chooser, 30)])
            self.assertEqual(chooser.semantic, "listen")
        self.assertEqual(plays[1], plays[0])

    def test_each_agentd_process_draws_its_own_opening_idle_clips(self):
        """The chooser agentd builds for a character does not start at SEEDS: an agentd restart does not play the
        opening idle clips again in the order the last process played them."""
        script = "\n".join([
            "import json, sys, types",
            "from pathlib import Path",
            "sys.path[:0] = sys.argv[1:3]",
            "from test_motion_chooser import replay",
            "from daemon.character_switch import CharacterSwitchMixin",
            "package = types.SimpleNamespace(root=Path(sys.argv[3]), key=('demo', '1.0.0', 'demo', None), key_text='demo@1.0.0#0')",
            "server = types.SimpleNamespace(characters=types.SimpleNamespace(package=lambda cid: package))",
            "print(json.dumps(replay(CharacterSwitchMixin.motion_chooser(server, 'demo'), 120)))"])
        here = Path(__file__).resolve().parent
        runs = [json.loads(subprocess.run([sys.executable, "-I", "-c", script, str(here.parent), str(here), str(PACK)],
                                          capture_output=True, encoding="utf-8", check=True).stdout.splitlines()[-1])
                for _ in range(2)]
        self.assertGreaterEqual(len([c for c in runs[0] if c["why"] == "idle.t1"]), 3)
        self.assertNotEqual(runs[0], runs[1])


ROWS = {"animation": [{"id": "idle_nod", "section": "idle", "clips": ["nod"]},
                      {"id": "idle_shrug", "section": "idle", "clips": ["shrug"]},
                      {"id": "idle_stretch", "section": "idle", "clips": ["stretch"], "required_reason": "rest"},
                      {"id": "idle_ghost", "section": "idle", "clips": ["ghost"]},
                      {"id": "react_wave", "section": "react", "clips": ["wave"]},
                      {"id": "react_cheer", "section": "react", "clips": ["cheer"]}],
        "interaction": [{"id": "touch_tap", "section": "touch", "clips": ["tap"]},
                        {"id": "touch_pat", "section": "touch", "clips": ["pat_react"]}]}
CHAINS = ("nod", "shrug", "stretch", "wave", "think_loop", "to_relax", "sit_enter")


def prefs_pack(root, rows=ROWS):
    """The demo pack in root with action rows, a motion graph, `crouch` (it starts on the floor, which `kneel` on the
    graph's edges from the idle bases reaches) in the idle tier and a `user.hover` pool of `glance`."""
    pack = Path(root) / "prefs"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"].update(crouch={"interruptible": True}, glance={"interruptible": True})
        m["idle_tiers"][0]["pool"].append({"clip": "crouch"})
        m["events"]["user.hover"] = {"pool": [{"clip": "glance"}], "interrupt": "user"}
    added = [{"name": c, "length": 1.0, "loop": False} for c in ("crouch", "glance", "kneel")]
    edit("actor/manifest.json", lambda d: d["clips"].extend(added))
    edit("animation/palette-contract.json",
         lambda d: d["clips"].extend({"name": c["name"], "loop": False} for c in added))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        crouch={"stance_start": "floor", "stance_end": "stand"}, glance={"stance_start": "stand", "stance_end": "stand"},
        kneel={"stance_start": "stand", "stance_end": "floor"}))
    for section, section_rows in rows.items():
        edit(f"{section}/actions.json", lambda d, r=section_rows: d.update(actions=r))
    edit("presentation.json", lambda d: d["animation"]["data"].append({"file": "animation/motion-graph.json"}))
    edges = [{"from": b, "to": "kneel", "kind": "start", "blend_s": 0.25} for b in ("base_loop", "relax_loop")]
    (pack / "animation" / "motion-graph.json").write_text(json.dumps(
        {"schema": "endfield-motion-graph/v1", "chains": {c: {} for c in CHAINS}, "edges": edges}), encoding="utf-8")
    return pack


FAMILY_CLIPS = {  # name -> (length, loop, stance start, stance end, intent-motion-map row, pose family row)
    "muse_start": (1.0, False, "stand", "stand", {"next": "muse_loop", "exit": "muse_end"},
                   ("dialog", "other", 0, 49.6)),
    "muse_loop": (2.0, True, "stand", "stand", {"hold_seconds": 10, "next": "muse_end", "exit": "muse_end",
                                                "interruptible": True}, ("other", "other", 49.6, 49.6)),
    "muse_end": (1.0, False, "stand", "stand", {}, ("other", "dialog", 49.6, 0)),
    "sit_read": (4.0, True, "sit", "sit", {}, ("other", "other", 63.8, 63.8)),
    "sit_sp": (2.0, False, "sit", "sit", {}, ("other", "other", 14.9, 14.9)),
}


def families_pack(root):
    """The demo pack in root with pose-families.json: base_loop the dialog hub, a muse chain that leaves it by 49.6 cm,
    the seat in its own family and a seated idle tier of sit_read, a seated loop 63.8 cm from the seat's loop."""
    pack = Path(root) / "families"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"].update({name: row[4] for name, row in FAMILY_CLIPS.items()})
        m["idle_tiers"].append({"after_s": [2, 3], "interval_s": [2, 3], "stance": "sit",
                                "pool": [{"clip": "sit_read"}]})
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in FAMILY_CLIPS.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in FAMILY_CLIPS.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in FAMILY_CLIPS.items()}))
    edit("presentation.json", lambda d: d["animation"]["data"].append({"file": "animation/pose-families.json"}))
    rows = {n: r[5] for n, r in FAMILY_CLIPS.items()}
    rows.update({c: ("dialog", "dialog", 0, 0) for c in ("nod", "tap", "wave")},
                sit_enter=("dialog", "sit", 0, 0), sit_loop=("sit", "sit", 0, 0))
    (pack / "animation" / "pose-families.json").write_text(json.dumps({
        "bases": {"dialog": "base_loop", "relax": "relax_loop"}, "hub": "dialog", "bridges": {},
        "family_gaps_cm": {"dialog": {"relax": 10.0}, "relax": {"dialog": 10.0}},
        "clips": {c: {"start": r[0], "end": r[1], "start_cm": r[2], "end_cm": r[3]} for c, r in rows.items()}}),
        encoding="utf-8")
    return pack


class PoseFamilyTest(unittest.TestCase):
    """Switches the pose families measure: seated detours and leaving a loop for another chain."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack = families_pack(root)

    def test_pool_accepts_a_nonbase_gesture_only_with_a_complete_hub_round_trip(self):
        # The single gesture no longer ends on an idle pose. Use the demo
        # pack's two one-shots as its directed entrance and return.
        families = self.pack / "animation/pose-families.json"
        doc = json.loads(families.read_text(encoding="utf-8"))
        doc["clips"]["nod"]["end"] = "other"
        families.write_text(json.dumps(doc), encoding="utf-8")
        order = self.pack / "animation/intent-motion-map.json"
        doc = json.loads(order.read_text(encoding="utf-8"))
        doc["clips"]["tap"] = {"next": "nod"}
        doc["clips"]["wave"] = {"next": "base_loop"}
        order.write_text(json.dumps(doc), encoding="utf-8")
        meta = self.pack / "interaction/motion-metadata.json"
        doc = json.loads(meta.read_text(encoding="utf-8"))
        doc["clips"]["tap"]["transition_from"] = "base_loop"
        meta.write_text(json.dumps(doc), encoding="utf-8")
        self.assertEqual(MotionChooser(self.pack).pack.pool_rejection(["nod"], "stand"), "no_return")
        doc["clips"]["wave"]["transition_from"] = "nod"
        meta.write_text(json.dumps(doc), encoding="utf-8")
        self.assertIsNone(MotionChooser(self.pack).pack.pool_rejection(["nod"], "stand"))

    def test_awaiting_input_keeps_the_listening_pose_after_speech_with_or_without_a_repeat(self):
        listen = {"kind": "intent", "intent": "listen", "state": "awaiting_input", "display_session": "s1"}
        plays = []
        for repeat in (False, True):
            chooser = MotionChooser(self.pack)
            chooser.send(dict(listen))
            replay(chooser, 2, [{"kind": "voice", "on": True, "t_s": 1}])
            if repeat:
                self.assertEqual(chooser.send(dict(listen)), [])
            ended = replay(chooser, 3, [{"kind": "voice", "on": False, "t_s": 1}])
            plays.append([(c["clip"], c["why"]) for c in ended])
            self.assertEqual(chooser.current, "base_loop")
        self.assertNotIn(("relax_loop", "return to base"), plays[0])
        self.assertEqual(plays[1], plays[0])

    def test_seat_pick_waits_for_the_entire_directed_move_once(self):
        for name, extra in (("interaction/motion-metadata.json", {"transition_from": "sit_loop"}),
                            ("animation/intent-motion-map.json", {"next": "sit_read", "interruptible": False,
                                                                  "end_at_length": True})):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            doc["clips"]["sit_sp"].update(extra)
            path.write_text(json.dumps(doc), encoding="utf-8")
        for disabled in (False, True):
            with self.subTest(disabled=disabled):
                chooser = MotionChooser(self.pack)
                chooser.set_motion_overrides({}, {"idle.t2": [{"clip": "sit_read", "weight": 1}]}, {})
                if disabled:
                    chooser.disabled.add("sit_sp")
                replay(chooser, 1)
                chooser.send({"kind": "sit"})
                steps = [(i, c["clip"]) for i in range(1200) for c in chooser.tick(FRAME)]
                read = next(i for i, (_, clip) in enumerate(steps) if clip == "sit_read")
                if disabled:
                    self.assertNotIn("sit_sp", [clip for _, clip in steps])
                else:
                    self.assertEqual(steps[read - 1][1], "sit_sp")
                    self.assertAlmostEqual((steps[read][0] - steps[read - 1][0]) * FRAME, 2, delta=FRAME + 1e-5)
                self.assertEqual(steps[read + 1][1], "sit_loop")

    def test_a_seated_detour_blends_over_its_pose_gap_and_returns_over_at_least_0_8_s(self):
        """As HostSeat blends its own variants: into the clip over the gap from the seat's loop, back over that gap and
        at least offLoopReturnBlend."""
        for clip, into, back in (("sit_read", blend_seconds(f32(63.8)), blend_seconds(f32(63.8))),
                                 ("sit_sp", blend_seconds(f32(14.9)), f32(0.8))):
            with self.subTest(clip):
                chooser = MotionChooser(self.pack)
                self.assertEqual(chooser.set_motion_overrides({}, {"idle.t2": [{"clip": clip, "weight": 1}]}, {}), [])
                replay(chooser, 1)
                chooser.send({"kind": "sit"})
                blends = []
                for _ in range(round(20 * 60)):
                    blends += [(c["clip"], c["why"], chooser.playhead()[2]) for c in chooser.tick(FRAME)]
                detour = next(i for i, b in enumerate(blends) if b[0] == clip)
                self.assertEqual(blends[detour][1], "idle.t2 seat tierPick")
                self.assertEqual(blends[detour + 1][:2], ("sit_loop", "loop sit.seat"))
                self.assertAlmostEqual(blends[detour][2], into, places=5, msg="blend into %s" % clip)
                self.assertAlmostEqual(blends[detour + 1][2], back, places=5, msg="blend back from %s" % clip)

    def test_a_seated_detour_to_another_family_and_back_is_noted_as_a_blend_in_her_seated_stance(self):
        """sit_read is family other but stance sit, as the seat's loop: no path, so a blend each way, not skipped."""
        chooser = MotionChooser(self.pack)
        chooser.set_motion_overrides({}, {"idle.t2": [{"clip": "sit_read", "weight": 1}]}, {})
        replay(chooser, 1)
        chooser.send({"kind": "sit"})
        moves = [(c["clip"], c["why"]) for c in replay(chooser, 20)]
        detour = moves.index(("sit_read", "idle.t2 seat tierPick"))
        self.assertEqual(moves[detour + 1], ("sit_loop", "loop sit.seat"))
        self.assertEqual([(b["from"], b["to"], b["from_clip"], b["to_clip"], b["gap_cm"], b["skipped"])
                          for b in chooser.blends][:2],
                         [("sit", "other", "sit_loop", "sit_read", 63.8, False),
                          ("other", "sit", "sit_read", "sit_loop", 63.8, False)])

    def test_a_seat_s_enter_that_waits_for_a_one_shot_and_then_for_its_base_is_named_the_seat_s_enter(self):
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        chooser.report_playhead("muse_start", 0.2)  # it ends in family other, away from the enter's dialog
        self.assertEqual(chooser.send({"kind": "sit"}), [])
        self.assertEqual([(c["clip"], c["why"], c["kind"]) for c in replay(chooser, 3)][:3],
                         [("base_loop", "base before sit_enter", "blend"), ("sit_enter", "enter sit.seat", "seat"),
                          ("sit_loop", "loop sit.seat", "seat")])

    def test_a_tier_pick_refused_on_its_way_to_another_base_is_not_asked_again(self):
        path = self.pack / "animation" / "pose-families.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["clips"]["stretch"] = {"start": "relax", "end": "relax", "start_cm": 0, "end_cm": 0}
        path.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_motion_overrides({}, {"idle.t1": [{"clip": "stretch", "weight": 1}]}, {}), [])
        asked = []
        for _ in range(round(30 * 60)):
            for c in chooser.tick(FRAME):
                if c["clip"] == "relax_loop":
                    asked.append(c)
                    chooser.interrupt("base_loop", 0.0)  # the stage refused it: the renderer stays on base_loop
        self.assertTrue(asked)
        self.assertLessEqual(len(asked), 30 / 5 + 1)  # once a tier interval, not once a frame

    def test_a_chain_goes_on_when_the_renderer_s_chain_perform_does(self):
        """As ActorClipPlayer.playChain: a one-shot to its end, a loop timed by hold_seconds to its first cycle end from
        then."""
        path = self.pack / "animation" / "intent-motion-map.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["clips"]["muse_loop"]["hold_seconds"] = 9
        path.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_motion_overrides({}, {"idle.t1": [{"clip": "muse_start", "weight": 1}]}, {}), [])
        at = {}
        for c in replay(chooser, 60):
            at.setdefault(c["clip"], c["t_s"])
        self.assertAlmostEqual(at["muse_loop"] - at["muse_start"], 1.0, delta=FRAME)
        self.assertAlmostEqual(at["muse_end"] - at["muse_loop"], 10.0, delta=FRAME)

    def seated_pool(self, key):
        """A chooser on self.pack with the seated event pool `key` of sit_read and no seated idle tier."""
        path = self.pack / "animation" / "intent-motion-map.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["events"][key] = {"pool": [{"clip": "sit_read"}], "interrupt": "mid"}
        doc["idle_tiers"] = [t for t in doc["idle_tiers"] if t.get("stance") != "sit"]
        path.write_text(json.dumps(doc), encoding="utf-8")
        return MotionChooser(self.pack)

    def seated_picks(self, chooser, seconds, gate=None):
        picks = []
        for _ in range(round(seconds * 60)):
            picks += [c["why"] for c in chooser.tick(FRAME, gate) if c["why"].endswith("posturePick")]
        return picks

    def test_offstage_her_seat_draws_no_detour_until_she_is_back(self):
        chooser = self.seated_pool("rest.sleep@sit")
        replay(chooser, 1)
        chooser.send({"kind": "sit", "variant": "rest"})
        replay(chooser, 2)
        self.assertEqual(self.seated_picks(chooser, 20, gate="stage"), [])
        self.assertEqual(self.seated_picks(chooser, 10), ["rest.sleep@sit seat posturePick"])

    def test_a_seated_session_that_changes_plays_the_new_session_s_seated_clip(self):
        chooser = self.seated_pool("session.thinking@sit")
        replay(chooser, 1)
        chooser.send({"kind": "sit"})
        replay(chooser, 5)
        think = {"kind": "intent", "intent": "think", "state": "thinking"}
        chooser.send(dict(think, display_session="A"))
        self.assertEqual(self.seated_picks(chooser, 15), ["session.thinking@sit seat posturePick"])
        chooser.send(dict(think, display_session="B"))
        self.assertEqual(self.seated_picks(chooser, 20), ["session.thinking@sit seat posturePick"])

    def test_her_seated_think_does_not_play_again_what_her_session_played_within_this_sit(self):
        chooser = self.seated_pool("session.thinking@sit")
        replay(chooser, 1)
        chooser.send({"kind": "sit"})
        replay(chooser, 5)
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "A"})
        self.assertEqual(self.seated_picks(chooser, 15), ["session.thinking@sit seat posturePick"])
        chooser.send({"kind": "activity", "activity": "think", "mood": None})
        self.assertEqual(self.seated_picks(chooser, 20), [])

    def test_a_move_that_is_not_urgent_leaves_a_loop_through_its_end_clip(self):
        for item in ({"kind": "sit"}, {"kind": "event", "key": "user.greet"}):
            with self.subTest(item["kind"]):
                chooser = MotionChooser(self.pack)
                replay(chooser, 1)
                chooser.report_playhead("muse_loop", 0.5)
                self.assertEqual([(c["clip"], c["why"]) for c in chooser.send(item)],
                                 [("muse_end", "next of muse_loop")])
                start = chooser.t_s
                [after] = replay(chooser, 1.5)
                self.assertEqual(after["clip"], "sit_enter" if item["kind"] == "sit" else "wave")
                self.assertGreaterEqual(after["t_s"] - start, 1.0 - FRAME)  # muse_end plays out first


TRANSITIONS = {  # name -> (length, loop, pose family row): a third base family and clips that move between families
    "far_loop": (2.0, True, ("far", "far", 0, 0)),
    "lean_in": (1.0, False, ("dialog", "relax", 0, 0)),
    "lean_out": (1.0, False, ("relax", "dialog", 0, 0)),
    "far_in": (1.0, False, ("dialog", "far", 0, 0)),
}


def transitions_pack(root):
    """families_pack with the base family `far` (far_loop) and a motion graph whose edges carry her between families:
    base_loop -> lean_in (to relax), relax_loop -> lean_out (to the dialog hub), base_loop -> far_in (to far), and
    relax_loop -> base_loop, a blend over their 10 cm gap; nothing leaves far."""
    pack = families_pack(root)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def families(doc):
        doc["bases"]["far"] = "far_loop"
        doc["family_gaps_cm"] = {"dialog": {"relax": 10.0, "far": 30.0}, "relax": {"dialog": 10.0, "far": 30.0},
                                 "far": {"dialog": 30.0, "relax": 30.0}}
        doc["clips"].update({n: dict(zip(("start", "end", "start_cm", "end_cm"), r[2])) for n, r in TRANSITIONS.items()})
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in TRANSITIONS.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in TRANSITIONS.items()))
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": "stand", "stance_end": "stand"} for n in TRANSITIONS}))
    edit("animation/pose-families.json", families)
    edit("presentation.json", lambda d: d["animation"]["data"].append({"file": "animation/motion-graph.json"}))
    edges = [("base_loop", "lean_in", "base", 0.4, 0.0), ("relax_loop", "lean_out", "end", 0.3, 0.0),
             ("base_loop", "far_in", "start", 0.2, 0.0), ("relax_loop", "base_loop", "base", 0.6, 10.0)]
    (pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": [
        {"from": a, "to": b, "kind": kind, "blend_s": blend, "runtime_gap_cm": gap} for a, b, kind, blend, gap in edges]}),
        encoding="utf-8")
    return pack


class TransitionTest(unittest.TestCase):
    """Moves between pose families: a graph edge's clip, two over the hub, else a blend she notes."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack = transitions_pack(root)

    def test_conversation_plays_both_handoffs_and_a_pause_does_not_restart_the_return(self):
        chooser = MotionChooser(self.pack)
        chooser.set_motion_overrides({}, {"idle.t1": []}, {})

        def advance(seconds, **inputs):
            return [c["clip"] for _ in range(round(seconds*60)) for c in chooser.tick(FRAME, **inputs)]
        self.assertEqual(advance(6), ["lean_in", "relax_loop"])
        self.assertEqual(advance(2, attending=True), ["lean_out", "base_loop"])
        chooser.send({"kind": "voice", "on": True})
        advance(2)
        chooser.send({"kind": "voice", "on": False})
        self.assertEqual(advance(1), [])
        chooser.send({"kind": "voice", "on": True})
        self.assertEqual(advance(2), [])
        chooser.send({"kind": "voice", "on": False})
        self.assertEqual(advance(6), ["lean_in", "relax_loop"])

    def test_offstage_or_a_taken_body_cannot_start_the_standing_transition(self):
        chooser = MotionChooser(self.pack)
        for _ in range(360):
            chooser.tick(FRAME, gate="stage")
        self.assertEqual(chooser.current, "base_loop")
        for _ in range(30):
            chooser.tick(FRAME, attending=None)
        self.assertEqual(chooser.current, "base_loop")
        chooser.tick(FRAME)
        self.assertEqual(chooser.current, "lean_in")
        chooser.send({"kind": "voice", "on": True})
        self.assertEqual(chooser.current, "lean_in")
        moves = [c["clip"] for _ in range(180) for c in chooser.tick(FRAME)]
        self.assertEqual(moves[:3], ["relax_loop", "lean_out", "base_loop"])

    def test_a_path_takes_an_edge_else_two_over_the_hub_else_none(self):
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.path("base_loop", "relax_loop"), ["lean_in"])
        self.assertEqual(chooser.path("relax_loop", "base_loop"), ["lean_out"])  # not the edge that blends over the gap
        self.assertEqual(chooser.path("relax_loop", "far_loop"), ["lean_out", "far_in"])
        self.assertIsNone(chooser.path("far_loop", "relax_loop"))
        self.assertEqual(chooser.path("lean_in", "relax_loop"), [])

    def think(self, chooser, at=None):
        """Her base for a task from `at`, with the clips and blends that move her there."""
        replay(chooser, 1)
        if at is not None:
            chooser.report_playhead(at, 0.0)
        moves = []

        def take(choices):
            clip, _, blend = chooser.playhead()
            moves.extend((c["clip"], c["kind"], blend if c["clip"] == clip else None) for c in choices)
        take(chooser.send({"kind": "intent", "intent": "think"}))
        for _ in range(round(3 * 60)):
            take(chooser.tick(FRAME))
        return moves

    def test_a_move_to_another_family_plays_its_path_with_the_edge_s_blend_and_the_user_s_wins(self):
        self.assertEqual(self.think(MotionChooser(self.pack))[:2],
                         [("lean_in", "bridge", f32(0.4)), ("relax_loop", "base", f32(0.25))])
        chooser = MotionChooser(self.pack)
        chooser.set_motion_overrides({}, {}, {"lean_in": 1.5})
        self.assertEqual(self.think(chooser)[0], ("lean_in", "bridge", f32(1.5)))
        self.assertEqual(chooser.blends, [])

    def test_a_seat_s_enter_behind_a_bridge_starts_once_the_bridge_has_played(self):
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        chooser.report_playhead("relax_loop", 0.0)
        self.assertEqual([c["clip"] for c in chooser.send({"kind": "sit"})], ["lean_out"])
        self.assertEqual([(c["clip"], c["why"]) for c in replay(chooser, 3)],
                         [("base_loop", "base before sit_enter"), ("sit_enter", "enter sit.seat"),
                          ("sit_loop", "loop sit.seat")])

    def test_standing_up_while_her_seat_s_enter_waits_drops_that_enter_also_when_the_stand_s_move_is_refused(self):
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        chooser.report_playhead("relax_loop", 0.0)
        chooser.send({"kind": "sit"})
        replay(chooser, 0.5)
        [stand] = chooser.send({"kind": "stand"})
        chooser.refused(stand["plan"], "busy", "relax_loop", 0.0)
        later = []
        for _ in range(round(10 * 60)):
            for c in chooser.tick(FRAME):
                later.append((c["clip"], c["why"]))
                if c["clip"] == "sit_enter":
                    chooser.refused(c["plan"], "busy", "base_loop", 0.0)  # she stands: the renderer refuses it
        self.assertNotIn("sit_enter", [clip for clip, _ in later])
        self.assertNotIn("unclassified", [why for _, why in later])

    def test_a_two_leg_path_into_a_family_without_a_base_plays_both_legs(self):
        """nob has no base: from relax_loop lean_out carries her to the hub, nob_in from its base on to nob."""
        def edit(name, change):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")

        def families(doc):
            doc["clips"].update(nob_in={"start": "dialog", "end": "nob", "start_cm": 0, "end_cm": 0},
                                nob_act={"start": "nob", "end": "nob", "start_cm": 0, "end_cm": 0})
            for row in doc["family_gaps_cm"].values():
                row["nob"] = 30.0
            doc["family_gaps_cm"]["nob"] = {"dialog": 30.0, "relax": 30.0, "far": 30.0}
        clips = ("nob_in", "nob_act")
        edit("actor/manifest.json", lambda d: d["clips"].extend(
            {"name": c, "length": 1.0, "loop": False} for c in clips))
        edit("animation/palette-contract.json", lambda d: d["clips"].extend({"name": c, "loop": False} for c in clips))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            {c: {"stance_start": "stand", "stance_end": "stand"} for c in clips}))
        edit("animation/pose-families.json", families)
        edit("animation/motion-graph.json", lambda d: d["edges"].append(
            {"from": "base_loop", "to": "nob_in", "kind": "start", "blend_s": 0.2, "runtime_gap_cm": 0.0}))
        edit("animation/intent-motion-map.json", lambda d: d["events"].update(
            {"user.greet": {"pool": [{"clip": "nob_act"}], "interrupt": "mid"}}))
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        chooser.report_playhead("relax_loop", 0.0)
        choices = chooser.send({"kind": "event", "key": "user.greet"}) + replay(chooser, 4)
        self.assertEqual([(c["clip"], c["kind"]) for c in choices][:3],
                         [("lean_out", "bridge"), ("nob_in", "bridge"), ("nob_act", "pick")])
        self.assertEqual(chooser.blends, [])

    def test_a_move_without_a_path_blends_over_the_gap_and_notes_it(self):
        chooser = MotionChooser(self.pack)
        self.assertEqual(self.think(chooser, at="far_loop")[0], ("relax_loop", "blend", blend_seconds(f32(30))))
        self.assertEqual(chooser.blends, [{"from": "far", "to": "relax", "from_clip": "far_loop", "to_clip": "relax_loop",
                                           "gap_cm": 30.0, "blend_s": round(blend_seconds(f32(30)), 3),
                                           "skipped": False}])


STANCE_CLIPS = {  # name -> (length, loop, stance start, stance end, intent-motion-map row, pose family row)
    "perch_loop": (2.0, True, "air", "air", {"hold_policy": "while_requested"}, ("air", "air", 0, 0)),
    "lean_go": (1.0, False, "stand", "stand", {}, ("dialog", "lean", 0, 0)),
    "lean_hold": (1.0, False, "stand", "stand", {}, ("lean", "dialog", 30.0, 0)),
}


def stances_pack(root, edges, activities=None, events=None):
    """families_pack with perch_loop, a held loop in the air, lean_go and lean_hold, which start and end in `lean`, a
    family of no base, the motion graph of `edges` and the given activity lists and event pools."""
    pack = families_pack(root)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"].update({n: r[4] for n, r in STANCE_CLIPS.items()})
        m["activities"] = activities or {}
        m["events"].update(events or {})
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in STANCE_CLIPS.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in STANCE_CLIPS.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in STANCE_CLIPS.items()}))
    edit("animation/pose-families.json", lambda d: d["clips"].update(
        {n: dict(zip(("start", "end", "start_cm", "end_cm"), r[5])) for n, r in STANCE_CLIPS.items()}))
    edit("presentation.json", lambda d: d["animation"]["data"].append({"file": "animation/motion-graph.json"}))
    (pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": edges}), encoding="utf-8")
    return pack


def edge(frm, to, *kinds, blend=0.25, runtime_gap_cm=0.0, gap=0.0):
    return {"from": frm, "to": to, "kind": kinds[0], "kinds": list(kinds), "blend_s": blend,
            "runtime_gap_cm": runtime_gap_cm, "gap": gap}


class StanceTest(unittest.TestCase):
    """Moves between stances: only a leg that ends where the clip starts, in its stance, carries her there; else she
    stays in hers."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.root = Path(root)

    def started(self, chooser, item, seconds=5):
        replay(chooser, 1)
        return [c["clip"] for c in chooser.send(item) + replay(chooser, seconds)]

    def test_a_free_activity_uses_both_directed_legs_and_honours_a_disabled_entrance(self):
        pack = stances_pack(self.root, [], {"relax": {"*": ["sit_sp"]}})
        metadata = pack / "interaction/motion-metadata.json"
        order = pack / "animation/intent-motion-map.json"
        doc = json.loads(metadata.read_text(encoding="utf-8"))
        doc["clips"]["lean_go"].update(transition_from="base_loop", stance_end="sit")
        doc["clips"]["lean_hold"].update(transition_from="sit_sp", stance_start="sit")
        metadata.write_text(json.dumps(doc), encoding="utf-8")
        doc = json.loads(order.read_text(encoding="utf-8"))
        doc["clips"]["lean_go"]["next"] = "sit_sp"
        doc["clips"]["lean_hold"]["next"] = "base_loop"
        order.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(pack)
        chooser.disabled.add("lean_go")
        self.assertFalse(chooser.open("sit_sp"))
        chooser.disabled.remove("lean_go")
        self.assertTrue(chooser.open("sit_sp"))
        clips = self.started(chooser, {"kind": "activity", "activity": "relax", "mood": None}, seconds=6)
        self.assertEqual(clips[:4], ["lean_go", "sit_sp", "lean_hold", "base_loop"])

        seated = MotionChooser(pack)
        seated.set_motion_overrides({}, {"idle.t2": [{"clip": "sit_sp", "weight": 1}]}, {})
        clips = self.started(seated, {"kind": "sit"}, seconds=20)
        pick = clips.index("sit_sp")
        self.assertEqual(clips[pick + 1], "sit_loop")
        self.assertNotIn("lean_hold", clips)

    def test_a_standing_clip_that_ends_in_family_other_is_no_way_to_a_seated_clip_of_family_other(self):
        pack = stances_pack(self.root, [edge("base_loop", "muse_start", "start")], {"perch": {"*": ["sit_read"]}})
        chooser = MotionChooser(pack)
        clips = self.started(chooser, {"kind": "activity", "activity": "perch", "mood": None})
        self.assertNotIn("muse_start", clips)
        self.assertNotIn("sit_read", clips)
        self.assertTrue(chooser.ready())

    def test_the_builder_s_seat_start_and_end_edges_are_no_way_into_another_stance(self):
        """The window seat's fade, a drawn clip's start and a resting clip's way back are the runtime's own moves."""
        edges = [edge("base_loop", "sit_loop", "seat", runtime_gap_cm=14.9, gap=74.1),
                 edge("base_loop", "perch_loop", "start", runtime_gap_cm=0.0, gap=43.2),
                 edge("perch_loop", "base_loop", "end", runtime_gap_cm=54.0, gap=57.5)]
        pack = stances_pack(self.root, edges, {"perch": {"*": ["sit_loop"]}, "fly": {"*": ["perch_loop"]}})
        for activity, clip in (("perch", "sit_loop"), ("fly", "perch_loop")):
            with self.subTest(activity):
                chooser = MotionChooser(pack)
                self.assertNotIn(clip, self.started(chooser, {"kind": "activity", "activity": activity, "mood": None}))
                self.assertTrue(chooser.ready())
                self.assertIsNone(chooser.path("base_loop", clip))
        self.assertIsNone(MotionChooser(pack).path("perch_loop", "base_loop"))

    def test_a_held_activity_she_cannot_reach_holds_nothing(self):
        pack = stances_pack(self.root, [], {"fly": {"*": ["perch_loop"]}, "perch": {"*": ["sit_read"]}})
        for activity in ("fly", "perch"):
            with self.subTest(activity):
                chooser = MotionChooser(pack)
                # before her first idle tier is due
                self.assertEqual(self.started(chooser, {"kind": "activity", "activity": activity, "mood": None}, 3), [])
                self.assertTrue(chooser.ready())

    def test_an_air_activity_is_on_offer_only_with_a_way_back_to_standing(self):
        up = edge("base_loop", "perch_loop", "next")
        cases = [([up], {}, False), ([up, edge("perch_loop", "base_loop", "exit", runtime_gap_cm=54.0)], {}, True),
                 ([up], {"perch_loop": {"hold_policy": "while_requested", "exit": "lean_go"}}, True),
                 ([], {"perch_loop": {"hold_policy": "while_requested", "exit": "lean_go"}}, False),
                 ([up], {"perch_loop": {"hold_policy": "while_requested", "exit": "sit_read"}}, False)]
        for edges, rows, offered in cases:
            with self.subTest(edges=edges, rows=rows):
                root = self.root / str(len(list(self.root.iterdir())))
                pack = stances_pack(root, edges, {"fly": {"*": ["perch_loop"]}})
                path = pack / "animation" / "intent-motion-map.json"
                doc = json.loads(path.read_text(encoding="utf-8"))
                doc["clips"].update(rows)
                path.write_text(json.dumps(doc), encoding="utf-8")
                self.assertEqual(MotionChooser(pack).offers("fly"), offered)

    def test_an_air_activity_whose_start_she_may_not_draw_is_not_on_offer(self):
        """perch_loop starts in the monster form, which no desktop pool draws from."""
        pack = stances_pack(self.root, [edge("base_loop", "perch_loop", "next")], {"fly": {"*": ["perch_loop"]}})
        for name, change in (("animation/intent-motion-map.json", lambda d: d["clips"].update(
                perch_loop={"hold_policy": "while_requested", "exit": "lean_go"})),
                ("animation/pose-families.json", lambda d: d["clips"]["perch_loop"].update(start="boss"))):
            path = pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(pack)
        self.assertIn("perch_loop", chooser.pack.excluded)
        self.assertFalse(chooser.offers("fly"))

    def test_an_exact_clip_she_cannot_reach_does_not_own_her_body(self):
        chooser = MotionChooser(stances_pack(self.root, []))
        replay(chooser, 1)
        chooser._call(("input", {"kind": "exact"}), lambda: chooser.acquire_exact("sit_read"))
        replay(chooser, 1)
        self.assertEqual((chooser.exact_owned, chooser.ready(), chooser.playhead()[0]), (False, True, "base_loop"))

    def test_a_source_return_or_an_exit_among_an_edge_s_kinds_is_a_way_into_another_stance(self):
        pack = stances_pack(self.root, [edge("perch_loop", "base_loop", "end", "exit", runtime_gap_cm=54.0),
                                        edge("sit_read", "base_loop", "auto_return", runtime_gap_cm=63.8)])
        chooser = MotionChooser(pack)
        self.assertEqual(chooser.path("perch_loop", "base_loop"), ["base_loop"])
        self.assertEqual(chooser.path("sit_read", "base_loop"), ["base_loop"])

    def test_a_leg_with_no_runtime_gap_takes_the_measured_one(self):
        """lean_in carries her from base_loop to relax_loop over a 51 cm measured gap: no leg, she blends and notes it."""
        pack = transitions_pack(self.root)
        (pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": [
            edge("base_loop", "lean_in", "base", blend=0.4, runtime_gap_cm=None, gap=51.0)]}), encoding="utf-8")
        chooser = MotionChooser(pack)
        self.assertEqual(self.started(chooser, {"kind": "intent", "intent": "think"})[:1], ["relax_loop"])
        self.assertEqual([(b["to_clip"], b["skipped"]) for b in chooser.blends], [("relax_loop", False)])

    def test_a_chain_s_next_step_into_another_family_over_a_pose_gap_is_noted(self):
        pack = stances_pack(self.root, [], events={"user.greet": {"pool": [{"clip": "nod"}], "interrupt": "mid"}})
        path = pack / "animation" / "intent-motion-map.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["clips"]["nod"] = {"next": "lean_hold", "interruptible": True}
        path.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(pack)
        self.assertIn("lean_hold", self.started(chooser, {"kind": "event", "key": "user.greet"}))
        self.assertEqual([(b["from_clip"], b["to_clip"], b["gap_cm"], b["skipped"]) for b in chooser.blends],
                         [("nod", "lean_hold", 30.0, False)])

    def test_a_drawn_clip_of_a_family_without_a_base_takes_its_path(self):
        pack = stances_pack(self.root, [edge("base_loop", "lean_go", "start")],
                            events={"user.greet": {"pool": [{"clip": "lean_hold"}], "interrupt": "mid"}})
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        choices = chooser.send({"kind": "event", "key": "user.greet"}) + replay(chooser, 3)
        self.assertEqual([(c["clip"], c["kind"]) for c in choices][:2], [("lean_go", "bridge"), ("lean_hold", "pick")])
        self.assertEqual(chooser.blends, [])


def pooled(pack):
    """{idle tier or event pool key: the clips the chooser can draw there}."""
    chooser = MotionChooser(pack)
    p = chooser.pack
    keyed = [("idle.t%d" % (i + 1), t.pool) for i, t in enumerate(p.tiers)] + [(k, e.pool) for k, e in p.events.items()]
    return {key: {c for c, w in zip(*chooser._pool(key, fallback)) if w > 0} for key, fallback in keyed}


class FamilyPoolTest(unittest.TestCase):
    """Pose families leave every standing pool clip in its pool: `ponder` starts 30 cm from every base (family
    other), in the first idle tier and as user.greet's only clip."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack = families_pack(root)

        def edit(name, change):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")

        def motion_map(m):
            m["clips"]["ponder"] = {}
            m["idle_tiers"][0]["pool"].append({"clip": "ponder"})
            m["events"]["user.greet"]["pool"] = [{"clip": "ponder"}]
        edit("actor/manifest.json", lambda d: d["clips"].append({"name": "ponder", "length": 1.0, "loop": False}))
        edit("animation/palette-contract.json", lambda d: d["clips"].append({"name": "ponder", "loop": False}))
        edit("animation/intent-motion-map.json", motion_map)
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            ponder={"stance_start": "stand", "stance_end": "stand"}))
        edit("animation/pose-families.json", lambda d: d["clips"].update(
            ponder={"start": "other", "end": "dialog", "start_cm": 30.0, "end_cm": 0}))
        self.bare = Path(root) / "bare"
        shutil.copytree(self.pack, self.bare)
        path = self.bare / "presentation.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["animation"]["data"] = [r for r in doc["animation"]["data"] if r["file"] != "pose-families.json"]
        path.write_text(json.dumps(doc), encoding="utf-8")

    def test_pose_families_shrink_no_idle_tier_or_event_pool(self):
        self.assertEqual(pooled(self.pack), pooled(self.bare))
        self.assertIn("ponder", pooled(self.pack)["idle.t1"])

    def test_a_pooled_clip_away_from_every_base_is_reached_by_a_noted_blend(self):
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        [pick] = [c for c in chooser.send({"kind": "event", "key": "user.greet"}) if c["clip"] == "ponder"]
        self.assertEqual((pick["why"], chooser.playhead()[2]), ("user.greet", blend_seconds(f32(30))))
        self.assertEqual(chooser.blends, [{"from": "dialog", "to": "other", "from_clip": "base_loop", "to_clip": "ponder",
                                           "gap_cm": 30.0, "blend_s": round(blend_seconds(f32(30)), 3),
                                           "skipped": False}])

    def test_an_edge_into_a_clip_that_ends_where_she_stands_is_its_path(self):
        path = self.pack / "presentation.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["animation"]["data"].append({"file": "animation/motion-graph.json"})
        path.write_text(json.dumps(doc), encoding="utf-8")
        (self.pack / "animation" / "motion-graph.json").write_text(json.dumps(
            {"chains": {}, "edges": [edge("base_loop", "ponder", "bridge", blend=0.3)]}), encoding="utf-8")
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.path("base_loop", "ponder"), ["ponder"])
        replay(chooser, 1)
        [pick] = [c for c in chooser.send({"kind": "event", "key": "user.greet"}) if c["clip"] == "ponder"]
        self.assertEqual((pick["why"], chooser.playhead()[2]), ("user.greet", f32(0.3)))
        self.assertEqual(chooser.blends, [])


class RefusalTest(unittest.TestCase):
    """A choice admit or the renderer refused leaves the chooser as if it had never drawn it."""

    def tier(self, chooser, seconds):
        return [c for c in replay(chooser, seconds) if c["why"] == "idle.t1"]

    def first_pick(self, chooser):
        while True:
            pick = next((c for c in chooser.tick(FRAME) if c["why"] == "idle.t1"), None)
            if pick is not None:
                return pick

    def assertDrawsAsUntouched(self, chooser):
        """Its next tier picks are those of an untouched chooser, at the same gaps: the same draws and clocks."""
        untouched, after = self.tier(MotionChooser(PACK), 240), self.tier(chooser, 240)
        gaps = lambda picks: [round(b["t_s"] - a["t_s"], 2) for a, b in zip(picks, picks[1:5])]  # noqa: E731
        self.assertEqual([c["clip"] for c in after[:5]], [c["clip"] for c in untouched[:5]])
        self.assertEqual(gaps(after), gaps(untouched))

    def test_a_pick_admit_refused_is_undone(self):
        chooser = MotionChooser(PACK)
        pick = self.first_pick(chooser)
        chooser.refused(pick["plan"], "stage", "base_loop", 0.0)
        self.assertDrawsAsUntouched(chooser)

    def test_a_pick_the_renderer_rejected_after_it_was_sent_is_undone(self):
        chooser = MotionChooser(PACK)
        pick = self.first_pick(chooser)
        chooser.commit(pick["plan"])
        replay(chooser, 0.5)
        chooser.refused(pick["plan"], "busy", "base_loop", 0.0)
        self.assertDrawsAsUntouched(chooser)

    def test_a_refused_detour_of_her_held_seated_activity_keeps_the_session_event_it_plays(self):
        """perch holds sit_loop through sit_enter; the session's seated pool is sit_sp."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = families_pack(root)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["clips"].update(sit_enter={"next": "sit_loop"},
                              sit_loop={"hold_policy": "while_requested", "interruptible": True})
        table["activities"] = {"perch": {"*": ["sit_enter"]}}
        table["events"]["session.thinking@sit"] = {"pool": [{"clip": "sit_sp"}], "interrupt": "mid"}
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "perch", "mood": None})
        replay(chooser, 3)
        self.assertEqual(chooser.playhead()[0], "sit_loop")
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"})
        detour = next(c for _ in range(round(10 * 60)) for c in chooser.tick(FRAME) if c["clip"] == "sit_sp")
        chooser.refused(detour["plan"], "busy", "sit_loop", 0.0)
        self.assertIn("sit_sp", [c["clip"] for c in replay(chooser, 5)])

    def test_a_plan_refused_after_an_earlier_one_keeps_what_a_later_plan_drew_again(self):
        """The fidget's plan steps only the activity stream; the greeting's and the pat's each step the event stream."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "fidget"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"] = {"fidget": {"*": ["nod"]}}
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        [wave] = chooser.send({"kind": "event", "key": "user.greet"})
        [nod] = chooser.send({"kind": "activity", "activity": "fidget", "mood": None})
        chooser.refused(wave["plan"], "busy")
        [pat] = chooser.send({"kind": "event", "key": "pat.head"})
        stepped = chooser._rand["event"]
        chooser.refused(nod["plan"], "busy")
        self.assertEqual((pat["clip"], chooser._rand["event"]), ("pat_react", stepped))

    def test_a_refused_held_chain_is_not_asked_again_while_nothing_changes(self):
        chooser = MotionChooser(PACK)
        replay(chooser, 1)
        [think] = [c for c in chooser.send({"kind": "intent", "intent": "think", "state": "thinking"})
                   if c["clip"] == "think_loop"]
        chooser.refused(think["plan"], "busy", "base_loop", 0.0)
        self.assertNotIn("think_loop", [c["clip"] for c in replay(chooser, 5)])
        self.assertTrue(chooser.ready())

    def test_two_pending_draws_refused_in_turn_are_both_undone(self):
        chooser = MotionChooser(PACK)
        replay(chooser, 1)
        [wave] = chooser.send({"kind": "event", "key": "user.greet"})
        [pat] = chooser.send({"kind": "event", "key": "pat.head"})
        chooser.refused(wave["plan"], "busy", "base_loop", 0.0)
        chooser.refused(pat["plan"], "busy", "base_loop", 0.0)
        self.assertNotIn("wave", chooser.drawn)
        self.assertNotIn("pat_react", chooser.drawn)
        self.assertEqual([c["clip"] for c in chooser.send({"kind": "event", "key": "user.greet"})], ["wave"])

    def test_a_refused_pick_of_the_highest_tier_keeps_her_idle_climb(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "tiers"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["idle_tiers"] = [{"after_s": after, "interval_s": [60, 60], "no_repeat": 0, "pool": [{"clip": c}]}
                               for after, c in (([30, 31], "nod"), ([60, 61], "stretch"), ([90, 91], "wave"))]
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        top = next(c for _ in range(round(120 * 60)) for c in chooser.tick(FRAME) if c["why"] == "idle.t3")
        chooser.refused(top["plan"], "busy", "base_loop", 0.0)
        self.assertEqual(next(c["why"] for _ in range(round(90 * 60)) for c in chooser.tick(FRAME)), "idle.t3")

    def test_a_seated_detour_refused_without_the_renderer_s_clip_leaves_her_on_the_seat_s_loop(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        chooser = MotionChooser(families_pack(root))
        chooser.set_motion_overrides({}, {"idle.t2": [{"clip": "sit_read", "weight": 1}]}, {})
        replay(chooser, 1)
        chooser.send({"kind": "sit"})
        detour = next(c for _ in range(round(20 * 60)) for c in chooser.tick(FRAME) if c["clip"] == "sit_read")
        replay(chooser, 0.5)
        chooser.refused(detour["plan"], "busy")
        self.assertEqual(chooser.playhead()[0], "sit_loop")
        self.assertNotIn("loop sit.seat", [c["why"] for c in replay(chooser, 6)])  # no way back from a detour not played

    def test_a_pick_refused_after_a_later_choice_was_committed_stays_drawn(self):
        chooser = MotionChooser(PACK)
        pick = self.first_pick(chooser)
        chooser.commit(pick["plan"])
        back = next(c for _ in range(600) for c in chooser.tick(FRAME))
        chooser.commit(back["plan"])
        chooser.refused(pick["plan"], "busy", "base_loop", 0.0)
        self.assertNotEqual(self.tier(chooser, 60)[0]["clip"], pick["clip"])  # no-repeat moves on from it


class MotionSettingsTest(unittest.TestCase):
    """The user's action switches, motion overrides and framing, as the mac controller applies them."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.root = Path(root)
        self.pack = prefs_pack(self.root)

    def clips(self, chooser, seconds=240):
        return {c["clip"] for c in replay(chooser, seconds)}

    def test_a_switched_off_action_s_clips_are_never_chosen(self):
        self.assertIn("nod", self.clips(MotionChooser(self.pack)))
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_action_switches({"idle_nod": False, "no_such_row": False}), [])
        self.assertFalse(chooser.switches["idle_nod"])
        clips = self.clips(chooser)
        self.assertNotIn("nod", clips)
        self.assertTrue({"shrug", "stretch"} <= clips, clips)

    def test_the_last_row_on_in_a_section_stays_on(self):
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_action_switches({"react_wave": False, "react_cheer": False}),
                         [{"id": "react_wave", "reason": "last_in_section"}])
        self.assertEqual((chooser.switches["react_wave"], chooser.switches["react_cheer"]), (True, False))
        self.assertEqual(chooser.send({"kind": "event", "key": "user.greet"})[0]["clip"], "wave")
        # The row kept is the first one that was on before.
        self.assertEqual(chooser.set_action_switches({"react_wave": False, "react_cheer": True}), [])
        self.assertEqual(chooser.set_action_switches({"react_wave": False, "react_cheer": False}),
                         [{"id": "react_cheer", "reason": "last_in_section"}])

    def test_a_required_row_stays_on_and_a_missing_one_off(self):
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_action_switches({"idle_stretch": False, "idle_ghost": True}),
                         [{"id": "idle_stretch", "reason": "required"}, {"id": "idle_ghost", "reason": "missing"}])
        self.assertEqual((chooser.switches["idle_stretch"], chooser.switches["idle_ghost"]), (True, False))
        self.assertIn("stretch", self.clips(chooser))

    def test_an_off_chain_s_start_clip_is_never_chosen(self):
        self.assertIn("shrug", self.clips(MotionChooser(self.pack)))
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_motion_overrides({"shrug": False, "to_relax": False, "nope": False}, {}, {}),
                         [{"kind": "chain", "key": "nope", "reason": "unknown_chain"},
                          {"kind": "chain", "key": "to_relax", "reason": "required"}])
        clips = self.clips(chooser)
        self.assertNotIn("shrug", clips)
        self.assertIn("nod", clips)

    def test_a_pool_override_s_rows_are_the_only_ones_drawn(self):
        chooser = MotionChooser(self.pack)
        pool = [{"clip": "stretch", "weight": 1}, {"clip": "wave", "weight": 3}]
        self.assertEqual(chooser.set_motion_overrides({}, {"idle.t1": pool}, {}), [])
        tier = {c["clip"] for c in replay(chooser, 240) if c["why"] == "idle.t1"}
        self.assertEqual(tier, {"stretch", "wave"})
        self.assertEqual(chooser.pool("user.greet"), [("wave", 1)])

    def test_an_invalid_pool_keeps_valid_entries_and_reports_only_all_invalid(self):
        chooser = MotionChooser(self.pack)
        pools = {"idle.t1": [{"clip": "nod", "weight": 1}, {"clip": "sit_loop", "weight": 1}],
                 "user.greet": [{"clip": "sit_enter", "weight": 1}], "user.nope": [{"clip": "nod", "weight": 1}],
                 "click.single": [{"clip": "ghost", "weight": 1}], "activity.think": [{"clip": "nod", "weight": 1}]}
        self.assertEqual(chooser.set_motion_overrides({}, pools, {}),
                         [{"kind": "pool", "key": "activity.think", "reason": "unknown_pool"},
                          {"kind": "pool", "key": "click.single", "reason": "unknown_clip"},
                          {"kind": "pool", "key": "user.greet", "reason": "no_return"},
                          {"kind": "pool", "key": "user.nope", "reason": "unknown_pool"}])
        self.assertEqual(chooser.pool_overrides["idle.t1"], [("nod", 1)])
        self.assertEqual(chooser.pool("click.single"), [("tap", 1), ("nod", 1)])
        self.assertEqual({c["clip"] for c in replay(chooser, 240) if c["why"] == "idle.t1"}, {"nod"})

    def test_a_seated_pool_takes_a_clip_that_returns_to_the_seat_loop(self):
        """A seated detour plays back to the loop it left, so the seat loop's exit to standing does not count."""
        def edit(name, change):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        added = [{"name": c, "length": 1.0, "loop": False} for c in ("sit_fidget", "sit_exit", "sit_doze")]
        edit("actor/manifest.json", lambda d: d["clips"].extend(added))
        edit("animation/palette-contract.json", lambda d: d["clips"].extend(
            [{"name": "sit_fidget", "loop": False, "auto_return_clip": "sit_loop"}, {"name": "sit_exit", "loop": False},
             {"name": "sit_doze", "loop": False}]))
        edit("animation/intent-motion-map.json", lambda d: d["clips"].update(
            sit_loop={"exit": "sit_exit", "interruptible": True}, sit_doze={"next": "sit_exit", "interruptible": True}))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            sit_fidget={"stance_start": "sit", "stance_end": "sit"},
            sit_doze={"stance_start": "sit", "stance_end": "sit"},
            sit_exit={"stance_start": "sit", "stance_end": "stand"}))
        chooser = MotionChooser(self.pack)
        fidget = {"session.done@sit": [{"clip": "sit_fidget", "weight": 1}]}
        self.assertEqual(chooser.set_motion_overrides({}, fidget, {}), [])
        # A clip whose own chain stands up still may not draw.
        self.assertEqual(chooser.set_motion_overrides({}, {"rest.sleep@sit": [{"clip": "sit_doze", "weight": 1}]}, {}),
                         [{"kind": "pool", "key": "rest.sleep@sit", "reason": "no_return"}])

    def test_blend_in_is_the_clip_s_crossfade_in(self):
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_motion_overrides({}, {}, {"wave": 1.5, "ghost": 1.0}),
                         [{"kind": "blend_in", "key": "ghost", "reason": "unknown_clip"}])
        self.assertEqual(chooser.send({"kind": "event", "key": "user.greet"})[0]["clip"], "wave")
        self.assertEqual(chooser.playhead(), ("wave", 0.0, 1.5))
        # A later set without it restores the pack's.
        chooser = MotionChooser(self.pack)
        chooser.set_motion_overrides({}, {}, {"wave": 1.5})
        chooser.set_motion_overrides({}, {}, {})
        self.assertEqual(chooser.send({"kind": "event", "key": "user.greet"})[0]["clip"], "wave")
        self.assertAlmostEqual(chooser.playhead()[2], 0.2, places=6)

    def test_a_game_clip_keeps_the_pack_s_blend_in(self):
        path = self.pack / "animation" / "motion-graph.json"
        graph = json.loads(path.read_text(encoding="utf-8"))
        graph["clips"] = [{"name": "wave", "origin": "game"}, {"name": "nod", "origin": "imported"}]
        path.write_text(json.dumps(graph), encoding="utf-8")
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_motion_overrides({}, {}, {"wave": 1.5, "nod": 0.7}),
                         [{"kind": "blend_in", "key": "wave", "reason": "game_clip"}])
        self.assertEqual(chooser.send({"kind": "event", "key": "user.greet"})[0]["clip"], "wave")
        self.assertAlmostEqual(chooser.playhead()[2], 0.2, places=6)
        self.assertEqual(chooser.pack.blend_in["nod"], f32(0.7))

    def test_bust_framing_keeps_standing_gestures_but_not_floor_poses(self):
        self.assertIn("crouch", self.clips(MotionChooser(self.pack)))
        chooser = MotionChooser(self.pack)
        chooser.set_framing("bust")
        clips = self.clips(chooser)
        self.assertTrue({"nod", "shrug"} <= clips, clips)
        self.assertFalse({"kneel", "crouch"} & clips)

    def test_bust_framing_skips_travel_including_its_lead_in_until_full(self):
        root = prefs_pack(self.root / "travel")
        metadata = root / "interaction/motion-metadata.json"
        rows = json.loads(metadata.read_text(encoding="utf-8"))
        rows["clips"]["glance"]["stance_end"] = "air"
        rows["clips"]["crouch"].update(stance_start="stand", stance_end="move")
        rows["clips"]["nod"].update(stance_end="move", root_motion={"yaw": [0, 90], "x": [0, 0]})
        metadata.write_text(json.dumps(rows), encoding="utf-8")
        mapping = root / "animation/intent-motion-map.json"
        rows = json.loads(mapping.read_text(encoding="utf-8"))
        rows["clips"]["shrug"]["next"] = "glance"
        mapping.write_text(json.dumps(rows), encoding="utf-8")
        chooser = MotionChooser(root)
        chooser.set_framing("bust")
        clips = self.clips(chooser)
        self.assertIn("nod", clips)
        self.assertFalse({"glance", "shrug", "crouch"} & clips)
        chooser.set_framing("full")
        self.assertIn("crouch", self.clips(chooser))

    def test_required_row_does_not_force_a_floor_pose_in_the_bust(self):
        rows = {**ROWS, "animation": ROWS["animation"] + [
            {"id": "idle_crouch", "section": "idle", "clips": ["kneel", "crouch"], "required_reason": "rest"}]}
        chooser = MotionChooser(prefs_pack(self.root / "required", rows))
        chooser.set_framing("bust")
        self.assertNotIn("crouch", self.clips(chooser))
        chooser.set_framing("full")
        self.assertIn("crouch", self.clips(chooser))

    def test_a_held_loop_turned_off_gives_way_to_the_next_pick(self):
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking"})
        replay(chooser, 1)
        self.assertEqual(chooser.playhead()[0], "think_loop")
        chooser.set_motion_overrides({"think_loop": False}, {}, {})
        after = replay(chooser, 30)
        self.assertTrue(after, "the loop is left")
        self.assertNotIn("think_loop", {c["clip"] for c in after})
        self.assertNotEqual(chooser.playhead()[0], "think_loop")


class DirectedActivityTest(unittest.TestCase):
    """The Director gives the chooser her activity; an activity name anywhere else draws no clip."""

    def test_an_activity_the_director_did_not_give_draws_no_clip(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "activity"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"] = {"think": {"*": ["stretch"]}}
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        pools = lambda choices: [c.get("pool") for c in choices]  # noqa: E731
        given = chooser.send({"kind": "intent", "intent": "idle", "state": None, "activity": "think", "mood": None,
                              "display_session": None})
        self.assertNotIn("activity.think", pools(given + replay(chooser, 3)))
        given = chooser.send({"kind": "activity", "activity": "think", "mood": None})
        self.assertIn("activity.think", pools(given + replay(chooser, 3)))


class OneChoicePerInstantTest(unittest.TestCase):
    def test_a_send_that_moves_her_twice_proposes_only_where_she_goes(self):
        """An intent that sends her back to her base and an activity clip it starts with it: the base return never
        plays, so it is no choice."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "relax"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"] = {"relax": {"*": ["stretch"]}}
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        replay(chooser, 5)
        chooser.send({"kind": "quiet"})
        replay(chooser, 3)
        moves = chooser.send({"kind": "intent", "intent": "think"})
        self.assertEqual([c["clip"] for c in moves], ["stretch"])
        self.assertEqual(chooser.playhead()[0], "stretch")


class RestSpellTest(unittest.TestCase):
    """While a session works the Director alternates think and relax: under relax she plays her idle tiers as if idle,
    under think the session's pool."""

    def whys(self, activity, state="thinking"):
        chooser = MotionChooser(PACK)
        replay(chooser, 1)
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": activity, "mood": None})
        chooser.send({"kind": "intent", "intent": "think", "state": state, "display_session": "s1"})
        replay(chooser, 180)
        return [c["why"] for c in chooser.choices[start:]]

    def test_a_relax_spell_plays_the_idle_tiers_and_no_session_pool(self):
        whys = self.whys("relax")
        self.assertIn("idle.t1", whys)
        self.assertNotIn("session.thinking", whys)

    def test_a_think_spell_plays_the_session_pool_and_no_tier(self):
        whys = self.whys("think")
        self.assertIn("session.thinking", whys)
        self.assertNotIn("idle.t1", whys)

    def test_a_session_that_ends_plays_its_pool_under_relax(self):
        self.assertIn("session.done", self.whys("relax", "done"))

    def lounge_pack(self, more=None, fidget=None):
        """The demo pack with a relax activity that holds a standing loop with no idle variants; more: further clips,
        {name: (length, loop, its intent-motion-map entry)}; fidget: the fidget activity's pool."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "lounge"
        shutil.copytree(PACK, pack)
        clips = {"lounge_start": (1.0, False, {"next": "lounge_loop"}),
                 "lounge_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": True}), **(more or {})}
        activities = {"relax": {"*": ["lounge_start"]}, **({"fidget": {"*": fidget}} if fidget else {})}

        def edit(name, change):
            path = pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        edit("actor/manifest.json", lambda d: d["clips"].extend(
            {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
        edit("animation/palette-contract.json", lambda d: d["clips"].extend(
            {"name": n, "loop": r[1]} for n, r in clips.items()))
        edit("animation/intent-motion-map.json", lambda d: (d["clips"].update({n: r[2] for n, r in clips.items()}),
                                                              d.update(activities=activities)))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            {n: {"stance_start": "stand", "stance_end": "stand"} for n in more or {}}))
        return pack

    def fidgeting(self, pack):
        """pack's chooser on her held relax loop, the Director's fidget taken."""
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        replay(chooser, 4)
        self.assertTrue(chooser.fidget())
        return chooser

    def test_a_fidget_whose_chain_reaches_a_held_loop_is_no_detour_from_her_held_relax(self):
        held = {"fidget_start": (1.0, False, {"next": "fidget_hold"}),
                "fidget_hold": (2.0, True, {"hold_policy": "while_requested", "interruptible": True})}
        for pool, taken in ((["fidget_start"], False), (["nod"], True)):
            with self.subTest(pool=pool):
                chooser = MotionChooser(self.lounge_pack(held, pool))
                replay(chooser, 1)
                chooser.send({"kind": "activity", "activity": "relax", "mood": None})
                replay(chooser, 4)
                self.assertEqual(chooser.fidget(), taken)

    def test_her_fidget_acts_through_each_clip_of_its_chain_until_she_is_back_on_her_loop(self):
        chain = {"fidget_a": (1.0, False, {"next": "fidget_b"}), "fidget_b": (1.0, False, {})}
        chooser = self.fidgeting(self.lounge_pack(chain, ["fidget_a"]))
        for clip in ("fidget_a", "fidget_b"):
            for _ in range(round(10 * 60)):
                if chooser.current == clip:
                    break
                chooser.tick(FRAME)
            self.assertEqual((chooser.current, chooser.acting("fidget")), (clip, True))
        for _ in range(round(10 * 60)):
            if chooser.current == "lounge_loop":
                break
            chooser.tick(FRAME)
        self.assertEqual((chooser.current, chooser.acting("fidget")), ("lounge_loop", False))

    def test_a_refused_fidget_detour_keeps_the_directors_fidget_waiting(self):
        chooser = self.fidgeting(self.lounge_pack(fidget=["nod"]))
        nod = next(c for _ in range(round(10 * 60)) for c in chooser.tick(FRAME) if c["clip"] == "nod")
        chooser.refused(nod["plan"], "busy")
        self.assertEqual(chooser.fidget_due, (None,))
        self.assertTrue(chooser.acting("fidget"))

    def test_a_relax_spell_plays_the_idle_tiers_also_in_a_pack_with_a_held_relax_chain(self):
        chooser = MotionChooser(self.lounge_pack())
        replay(chooser, 1)
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"})
        replay(chooser, 30)
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        replay(chooser, 120)
        self.assertIn("idle.t1", [c["why"] for c in chooser.choices[start:]])

    def test_her_held_relax_loop_in_standby_plays_the_idle_tiers_at_the_pack_s_pacing(self):
        chooser = MotionChooser(self.lounge_pack())
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        choices = replay(chooser, 600)
        self.assertIn("lounge_loop", [c["clip"] for c in choices])
        tiers = [c for c in choices if c["why"].startswith("idle.t1")]
        # one at least each 30 s, the longest of the tier's interval
        self.assertGreaterEqual(len(tiers), 600 / 30 - 1, named(choices))
        self.assertEqual({b["clip"] for a, b in zip(choices, choices[1:]) if a in tiers}, {"lounge_loop"})

    def test_an_activity_after_the_session_went_quiet_plays_no_session_pool(self):
        chooser = MotionChooser(PACK)
        replay(chooser, 1)
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"})
        replay(chooser, 3)
        chooser.send({"kind": "quiet"})
        replay(chooser, 3)
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": "idle", "mood": None})
        replay(chooser, 5)
        self.assertNotIn("session.thinking", [c["why"] for c in chooser.choices[start:]])

    def test_a_think_spell_after_a_relax_spell_plays_the_session_pool_again(self):
        chooser = MotionChooser(PACK)
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "think", "mood": None})
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"})
        replay(chooser, 60)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        replay(chooser, 60)
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": "think", "mood": None})
        replay(chooser, 30)
        self.assertIn("session.thinking", [c["why"] for c in chooser.choices[start:]])

    def test_the_director_s_wait_outranks_a_working_session_s_pool_and_her_session_clip_plays_after_it(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "wait"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"] = {"wait": {"*": ["shrug"]}}
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"})
        replay(chooser, 5)
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": "wait", "mood": None})
        replay(chooser, 10)
        self.assertIn("activity.wait", [c.get("pool") for c in chooser.choices[start:]])
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": "think", "mood": None})
        replay(chooser, 10)
        self.assertIn("session.thinking", [c["why"] for c in chooser.choices[start:]])

    def test_a_one_shot_over_her_held_relax_plays_while_the_director_waits_for_it(self):
        """lounge_loop leaves at its cycle end; the Director gives her relax back once the one-shot is not acting."""
        pack = self.lounge_pack()
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"]["fidget"] = {"*": ["nod"]}
        table["clips"]["lounge_loop"]["interruptible"] = False
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        relax = {"kind": "activity", "activity": "relax", "mood": None}
        chooser.send(relax)
        replay(chooser, 10)
        pools = [c.get("pool") for c in chooser.send({"kind": "activity", "activity": "fidget", "mood": None})]
        for _ in range(round(20 * 60)):
            if chooser.directed == "fidget" and not chooser.acting("fidget"):
                pools += [c.get("pool") for c in chooser.send(relax)]
            pools += [c.get("pool") for c in chooser.tick(FRAME)]
        self.assertIn("activity.fidget", pools)

    def test_speech_from_a_fidget_detour_of_her_held_relax_leaves_the_loop_once_the_detour_played(self):
        pack = self.lounge_pack()
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"]["fidget"] = {"*": ["nod"]}
        path.write_text(json.dumps(table), encoding="utf-8")
        chooser = MotionChooser(pack)
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        replay(chooser, 4)
        self.assertTrue(chooser.fidget())
        while chooser.current != "nod":
            chooser.tick(FRAME)
        choices = replay(chooser, 8, [{"kind": "text_line", "on": True, "t_s": 0.1}])
        self.assertEqual(choices[0]["clip"], "lounge_loop", named(choices))
        self.assertNotEqual(choices[-1]["clip"], "lounge_loop", named(choices))

    def test_think_again_leaves_the_tiers_for_the_session_pool(self):
        chooser = MotionChooser(PACK)
        replay(chooser, 1)
        chooser.send({"kind": "activity", "activity": "relax", "mood": None})
        chooser.send({"kind": "intent", "intent": "think", "state": "thinking", "display_session": "s1"})
        replay(chooser, 60)
        start = len(chooser.choices)
        chooser.send({"kind": "activity", "activity": "think", "mood": None})
        replay(chooser, 30)
        self.assertIn("session.thinking", [c["why"] for c in chooser.choices[start:]])


class EventKeysTest(unittest.TestCase):
    """agentd owns the event keys and their play rules; a pack only fills their pools."""

    def test_an_override_fills_a_key_the_pack_lacks_with_the_key_s_rules(self):
        chooser = MotionChooser(PACK)
        self.assertEqual(chooser.pool("click.repeat"), [])
        self.assertEqual(chooser.set_motion_overrides({}, {"click.repeat": [{"clip": "tap", "weight": 2}]}, {}), [])
        self.assertEqual(chooser.pool("click.repeat"), [("tap", 2)])
        self.assertEqual(chooser.pack.events["click.repeat"].interrupt, "user")
        self.assertEqual(chooser.send({"kind": "event", "key": "click.repeat"})[0]["clip"], "tap")
        # A later set without it leaves the key empty again.
        chooser.set_motion_overrides({}, {}, {})
        self.assertEqual(chooser.pool("click.repeat"), [])

    def test_the_event_keys_are_c3_s_shared_list(self):
        from motion.chooser import EVENT_RULES
        shared = Path(__file__).resolve().parents[3] / "protocol" / "C3-host-ipc" / "event-pools.json"
        self.assertEqual(sorted(EVENT_RULES), json.loads(shared.read_text(encoding="utf-8"))["keys"])

    def test_the_reaction_table_gains_the_filled_trigger(self):
        from observation.spatial import _reactions
        chooser = MotionChooser(PACK)
        self.assertNotIn("pinch_annoyed", _reactions(chooser, True, None))
        chooser.set_motion_overrides({}, {"pinch.annoyed": [{"clip": "tap", "weight": 1}]}, {})
        self.assertEqual(_reactions(chooser, True, None)["pinch_annoyed"], [{"clip": "tap", "weight": 1, "layer": "base"}])

    def test_reactions_take_her_whole_body_standing_and_her_upper_body_otherwise(self):
        from observation.spatial import _reactions
        chooser = MotionChooser(PACK)
        standing, held = _reactions(chooser, True, None), _reactions(chooser, False, None)
        self.assertEqual({e["layer"] for rows in standing.values() for e in rows}, {"base"})
        self.assertEqual({e["layer"] for e in held["click"]}, {"overlay"})

    def test_a_pack_event_key_agentd_does_not_know_is_ignored_and_the_other_pools_draw(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        pack = root / "demo"
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        m = json.loads(path.read_text(encoding="utf-8"))
        m["events"]["user.nope"] = {"pool": [{"clip": "tap"}], "interrupt": "user"}
        path.write_text(json.dumps(m), encoding="utf-8")
        with self.assertLogs("motion.chooser", "WARNING"):
            chooser = MotionChooser(pack)
        self.assertNotIn("user.nope", chooser.pack.events)
        self.assertEqual(chooser.pool("click.single"), [("tap", 1), ("nod", 1)])
        self.assertEqual(chooser.send({"kind": "event", "key": "user.greet"})[0]["clip"], "wave")


class EdgeTest(unittest.TestCase):
    """An event clip plays when what it shows changes, not again while it holds: a session's state, the user's
    attention, a run of clicks. The pack rows carry the timing keys packages still have; agentd does not read them."""

    def setUp(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        self.pack = root / "edges"
        shutil.copytree(PACK, self.pack)
        path = self.pack / "animation" / "intent-motion-map.json"
        m = json.loads(path.read_text(encoding="utf-8"))
        m["events"].update({
            "session.tool": {"pool": [{"clip": "nod"}], "interrupt": "mid", "cooldown_s": 45, "repick_gap_s": [30, 60]},
            "session.input": {"pool": [{"clip": "shrug"}], "interrupt": "mid", "cooldown_s": 10,
                              "repick_gap_s": [10, 20]},
            "user.hover": {"pool": [{"clip": "stretch"}], "interrupt": "low", "cooldown_s": 60},
            "look.right": {"pool": [{"clip": "shrug"}], "interrupt": "user"},
            "click.repeat": {"pool": [{"clip": "tap"}], "interrupt": "user", "cooldown_s": 10}})
        m["motion_budget"] = {"idle_per_min": 4, "idle_gap_s": 10, "busy_per_min": 4, "seated_per_min": 1}
        del m["idle_tiers"]
        m["idle_fidget"]["interval_seconds"] = [100000, 100000]  # no fidget of her own in between
        path.write_text(json.dumps(m), encoding="utf-8")

    def picks(self, choices, prefix):
        return [(c["t_s"], c["why"]) for c in choices if c["why"].startswith(prefix)]

    def test_a_session_state_plays_one_clip_per_edge(self):
        chooser = MotionChooser(self.pack)
        tool = {"kind": "intent", "intent": "think", "state": "running_tool", "display_session": "s1"}
        held = [dict(tool, t_s=t) for t in range(1, 600, 30)]  # the hooks report the state it keeps
        self.assertEqual([why for _, why in self.picks(replay(chooser, 600, held), "session.")], ["session.tool"])
        waits = dict(tool, state="awaiting_input", t_s=0)
        self.assertEqual([why for _, why in self.picks(replay(chooser, 60, [waits]), "session.")], ["session.input"])
        self.assertEqual([why for _, why in self.picks(replay(chooser, 60, [dict(tool, t_s=0)]), "session.")],
                         ["session.tool"])
        idle = dict(tool, intent="idle", state=None, t_s=0)  # the turn ends and a new one runs a tool
        self.assertEqual([why for _, why in self.picks(replay(chooser, 60, [idle, dict(tool, t_s=5)]), "session.")],
                         ["session.tool"])

    def test_a_hover_reacts_once_per_region_and_at_once_on_another(self):
        hover = lambda t, region: {"kind": "event", "key": "user.hover", "region": region, "t_s": t}  # noqa: E731
        choices = replay(MotionChooser(self.pack), 150, [hover(1, "head_top"), hover(70, "head_top"),
                                                         hover(140, "head_top"), hover(141, "hand_l")])
        self.assertEqual(self.picks(choices, "user.hover"), [(1.0, "user.hover"), (141.0, "user.hover")])

    def test_a_look_reacts_when_her_side_changes(self):
        look = lambda t, side: {"kind": "event", "key": "look." + side, "t_s": t}  # noqa: E731
        choices = replay(MotionChooser(self.pack), 40, [look(1, "left"), look(10, "left"), look(20, "right"),
                                                        look(30, "left")])
        self.assertEqual([why for _, why in self.picks(choices, "look.")], ["look.left", "look.right", "look.left"])

    def test_a_look_reacts_again_once_what_she_looked_at_is_gone(self):
        chooser = MotionChooser(self.pack)
        replay(chooser, 1)
        look = {"kind": "event", "key": "look.right"}
        self.assertEqual([c["why"] for c in chooser.send(look)], ["look.right"])
        replay(chooser, 5)
        self.assertEqual(chooser.send(look), [])
        chooser.look_away()
        replay(chooser, 5)
        self.assertEqual([c["why"] for c in chooser.send(look)], ["look.right"])

    def test_a_run_of_clicks_reacts_once_and_the_next_run_again(self):
        clicks = [1, 4, 7, 10, 13, 18.5, 19, 19.5]  # a click run of 12 s, a stop of 5.5 s, a new run
        choices = replay(MotionChooser(self.pack), 25, [{"kind": "event", "key": "click.repeat", "t_s": t}
                                                        for t in clicks])
        self.assertEqual(self.picks(choices, "click.repeat"), [(1.0, "click.repeat"), (18.5, "click.repeat")])


class AbsentClipsLogTest(unittest.TestCase):
    def pack(self, name, change):
        """The demo pack (its table names `ghost`, which its manifest lacks) in a temporary directory, its table changed."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / name
        shutil.copytree(PACK, pack)
        path = pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        change(table)
        path.write_text(json.dumps(table), encoding="utf-8")
        return pack

    def test_only_clips_missing_from_the_manifest_are_logged_and_as_a_warning_naming_five(self):
        def drop_ghost(table):
            del table["clips"]["ghost"]
            for tier in table["idle_tiers"]:
                tier["pool"] = [r for r in tier["pool"] if r["clip"] != "ghost"]
        with self.assertNoLogs("motion.chooser", "INFO"):
            self.assertEqual(Pack(self.pack("whole", drop_ghost)).absent, set())
        ghosts = self.pack("ghosts", lambda table: table["clips"].update({f"ghost_{n}": {} for n in range(6)}))
        with self.assertLogs("motion.chooser", "INFO") as logged:
            self.assertEqual(Pack(ghosts).absent, {"ghost"} | {f"ghost_{n}" for n in range(6)})
        self.assertEqual([r.levelname for r in logged.records], ["WARNING"])


class PointClipTest(unittest.TestCase):
    """The clip her point starts with, as the pack's intent-motion-map.json declares it (point_clip)."""

    pack = AbsentClipsLogTest.pack

    def test_a_declared_point_clip_the_pack_has_is_kept_and_any_other_is_none(self):
        cases = {"wave": "wave", "ghost": None, None: None}  # one of its clips, one its manifest lacks, none declared
        for declared, kept in cases.items():
            with self.subTest(declared=declared):
                change = (lambda table: table.update(point_clip=declared)) if declared else (lambda table: None)
                self.assertEqual(Pack(self.pack(f"point-{declared}", change)).point_clip, kept)


if __name__ == "__main__":
    unittest.main()
