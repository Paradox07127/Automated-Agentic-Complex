import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fake_body import Show  # noqa: E402
from c1 import CHAIN_MAX  # noqa: E402
from c1_files import check_message  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation.spatial import _reactions  # noqa: E402

PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a package's motion entries


class ChooserTest(unittest.TestCase):
    def test_a_clip_the_manifest_lacks_is_never_drawn(self):
        self.assertNotIn("ghost", Show(MotionChooser(PACK)).run(240))

    def test_clips_of_a_small_weight_all_come_up(self):
        clips = [f"small{i}" for i in range(18)]
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "pack"
            shutil.copytree(PACK, pack)
            add_clips(pack, {c: (1.0, False, "stand", "stand", {"interruptible": True}) for c in clips})
            edit(pack, "animation/pose-families.json", lambda d: d["clips"].update({c: d["clips"]["nod"] for c in clips}))
            edit(pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0].update(
                pool=[{"clip": c, "weight": .25} for c in clips]))
            self.assertEqual(set(clips) - set(Show(MotionChooser(pack)).run(9000)), set())

    def test_a_listed_small_act_comes_up_by_the_weight_written_for_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "pack"
            shutil.copytree(PACK, pack)
            add_clips(pack, {c: (1.0, False, "stand", "stand", {"interruptible": True}) for c in ("often", "seldom", "plain")})
            edit(pack, "animation/intent-motion-map.json", lambda m: (
                m["activities"].update(fidget={"*": ["often", "seldom", "plain"]}),
                m["motion_library"].update({c: {"reviewed": True, "contexts": ["activity.fidget"], "context_weights": {"activity.fidget": w}}
                                            for c, w in (("often", 3), ("seldom", .5))})))
            clips, weights, _ = MotionChooser(pack).pack.shot_pool("fidget", None, lambda clip: True)
            self.assertEqual(dict(zip(clips, weights)), {"often": 3, "seldom": .5, "plain": 1})

    def test_a_mood_adds_its_own_idle_motions_now_and_then_and_takes_none_away(self):
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "pack"
            shutil.copytree(PACK, pack)
            add_clips(pack, {c: (1.0, False, "stand", "stand", {"interruptible": True}) for c in ("sigh", "jump")})
            edit(pack, "animation/pose-families.json", lambda d: d["clips"].update({c: d["clips"]["nod"] for c in ("sigh", "jump")}))
            edit(pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
                {c: {"reviewed": True, "contexts": [key]} for c, key in (("sigh", "mood.low"), ("jump", "mood.lively"))}))
            idle = {c for c, _ in MotionChooser(pack).pack.base_pool("idle.t1")}
            for mood, own in (("normal", None), ("down", "sigh"), ("low", "sigh"), ("lively", "jump"), ("happy", None)):
                with self.subTest(mood=mood):
                    show = Show(MotionChooser(pack))
                    show.send(kind="activity", activity="idle", mood=mood)
                    show.run(3600)
                    at = [t for t, clip in show.body.shown if clip == own]
                    shown = {clip for _, clip in show.body.shown}
                    self.assertEqual(shown & {"sigh", "jump"}, {own} - {None})
                    self.assertLessEqual(idle, shown | {"ghost"})
                    if own:
                        self.assertTrue(4 <= len(at) <= 12, at)
                        self.assertGreaterEqual(min(b - a for a, b in zip(at, at[1:])), 295)

    def test_an_idle_motion_that_is_the_only_one_left_still_comes_up_again(self):
        left = lambda: Show(MotionChooser(PACK))  # noqa: E731
        idle = {c for c, _ in left().chooser.pack.base_pool("idle.t1")}
        for clip in sorted(idle):
            with self.subTest(clip):
                show = left()
                show.chooser.set_unplayable(idle - {clip})
                self.assertGreater(show.run(1800).count(clip), 10)

    def test_an_optional_file_that_does_not_read_costs_only_its_own_feature(self):
        for name in ("composites", "affordance-uses"):
            for text in ("{", "[]", None):
                with self.subTest(file=name, text=text), tempfile.TemporaryDirectory() as tmp:
                    pack = Path(tmp) / "pack"
                    shutil.copytree(PACK, pack)
                    edit(pack, "presentation.json", lambda d: d["interaction"]["data"].append({"file": f"interaction/{name}.json"}))
                    (pack / "interaction" / f"{name}.json").unlink(missing_ok=True)
                    if text is not None:
                        (pack / "interaction" / f"{name}.json").write_text(text, encoding="utf-8")
                    self.assertTrue(Show(MotionChooser(pack)).run(60))


ROWS = {"animation": [{"id": "idle_nod", "section": "idle", "clips": ["nod"]},
                      {"id": "idle_shrug", "section": "idle", "clips": ["shrug"]},
                      {"id": "idle_stretch", "section": "idle", "clips": ["stretch"], "required_reason": "rest"},
                      {"id": "idle_ghost", "section": "idle", "clips": ["ghost"]},
                      {"id": "react_wave", "section": "react", "clips": ["wave"]},
                      {"id": "react_cheer", "section": "react", "clips": ["cheer"]},
                      {"id": "talk_point", "section": "talk", "clips": ["point"]}],
        "interaction": [{"id": "touch_tap", "section": "touch", "clips": ["tap"]},
                        {"id": "touch_pat", "section": "touch", "clips": ["pat_react"]}]}


def edit(pack, name, change):
    """Rewrites the JSON file name of pack after change(document)."""
    path = pack / name
    doc = json.loads(path.read_text(encoding="utf-8"))
    change(doc)
    path.write_text(json.dumps(doc), encoding="utf-8")


def add_clips(pack, clips):
    """Adds clips to pack: name -> (length, loop, stance start, stance end, intent-motion-map row or None, ...)."""
    edit(pack, "actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
    edit(pack, "animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in clips.items()))
    edit(pack, "interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in clips.items()}))
    edit(pack, "animation/intent-motion-map.json", lambda d: d["clips"].update(
        {n: r[4] for n, r in clips.items() if r[4] is not None}))


def prefs_pack(root):
    """The demo pack in root with action rows, a motion graph, `crouch` (it starts on the floor, which `kneel` on the
    graph's edges from the idle bases reaches) in the idle tier and a `user.hover` pool of `glance`."""
    pack = Path(root) / "prefs"
    shutil.copytree(PACK, pack)
    added = {"crouch": (1.0, False, "floor", "stand", {"interruptible": True}),
             "glance": (1.0, False, "stand", "stand", {"interruptible": True}),
             "kneel": (1.0, False, "stand", "floor", None)}
    add_clips(pack, added)

    def motion_map(m):
        m["idle_tiers"][0]["pool"].append({"clip": "crouch"})
        m["events"]["user.hover"] = {"pool": [{"clip": "glance"}], "interrupt": "user"}
    edit(pack, "animation/intent-motion-map.json", motion_map)
    edit(pack, "animation/pose-families.json", lambda d: d["clips"].update({c: d["clips"]["nod"] for c in added}))
    for section, section_rows in ROWS.items():
        edit(pack, f"{section}/actions.json", lambda d, r=section_rows: d.update(actions=r))
    edges = [{"from": b, "to": "kneel", "kind": "start", "blend_s": 0.25} for b in ("base_loop", "relax_loop")]
    (pack / "animation" / "motion-graph.json").write_text(json.dumps(
        {"schema": "endfield-motion-graph/v1", "chains": {}, "clips": [], "edges": edges}), encoding="utf-8")
    return pack


def poses(clips):
    """The pose family rows of clips, each a clip's last column."""
    return {n: dict(zip(("start", "end", "start_cm", "end_cm"), r[-1])) for n, r in clips.items()}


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
    add_clips(pack, FAMILY_CLIPS)
    edit(pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"].append(
        {"after_s": [2, 3], "interval_s": [2, 3], "stance": "sit", "pool": [{"clip": "sit_read"}]}))
    rows = {**dict.fromkeys(("nod", "tap", "wave"), [("dialog", "dialog", 0, 0)]), "sit_enter": [("dialog", "sit", 0, 0)],
            "sit_loop": [("sit", "sit", 0, 0)], **FAMILY_CLIPS}
    (pack / "animation" / "pose-families.json").write_text(json.dumps({
        "bases": {"dialog": "base_loop", "relax": "relax_loop"}, "hub": "dialog", "bridges": {},
        "family_gaps_cm": {"dialog": {"relax": 10.0}, "relax": {"dialog": 10.0}}, "clips": poses(rows)}), encoding="utf-8")
    return pack


ARMED_CLIPS = {  # name -> (length, loop, stance start, stance end, intent-motion-map row)
    "draw": (1.0, False, "stand", "stand", {"next": "armed_loop", "exit": "stow"}),
    "armed_loop": (2.0, True, "stand", "stand", {"hold_seconds": 8, "next": "stow", "exit": "stow"}),
    "stow": (1.0, False, "stand", "stand", {})}


def armed_pack(root, shown=5):
    """The demo pack in root whose guard draws a weapon, holds it and puts it away; `shown`: the loop's weapon event."""
    pack = Path(root) / "armed"
    shutil.copytree(PACK, pack)
    add_clips(pack, ARMED_CLIPS)
    edit(pack, "animation/intent-motion-map.json", lambda m: m["activities"].update(guard={"*": ["draw"]}))
    edit(pack, "animation/pose-families.json", lambda d: d["clips"].update({c: d["clips"]["nod"] for c in ARMED_CLIPS}))
    edit(pack, "presentation.json", lambda d: d["interaction"]["data"].append(
        {"file": "interaction/weapon-visibility-events.json"}))
    (pack / "interaction" / "weapon-visibility-events.json").write_text(json.dumps({"clips": [
        {"name": "armed_loop", "loop": True, "length": 2.0, "events": [{"time": 0.0, "parameter": shown}]}]}), encoding="utf-8")
    return pack


class ArmedGuardTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)

    def test_a_guard_holds_the_weapon_until_it_ends_also_while_a_tool_runs(self):
        for state in (None, "running_tool"):
            with self.subTest(state):
                show = Show(MotionChooser(armed_pack(tempfile.mkdtemp(dir=self.root))))
                self.assertTrue(show.chooser.offers("guard"))
                show.send(kind="intent", intent="idle", state=state, display_session="s" if state else None)
                show.send(kind="activity", activity="guard")
                self.assertEqual(show.run(30)[-2:], ["draw", "armed_loop"])
                show.send(kind="activity", activity="idle")
                self.assertEqual(show.run(6)[0], "stow")

    def test_a_fidget_is_any_small_act_of_hers_and_a_weapon_shown_in_one_is_put_away(self):
        pack = armed_pack(self.root)
        edit(pack, "animation/intent-motion-map.json", lambda m: (
            m["activities"].update(fidget={"*": ["draw", "wave"]}),
            m["motion_library"].update(nod={"reviewed": True, "contexts": ["activity.fidget"]})))
        show = Show(MotionChooser(pack))
        for _ in range(12):
            show.send(kind="activity", activity="fidget", mood="normal")
            shown = show.run(12)
            self.assertTrue("draw" not in shown or "stow" in shown, shown)
            show.send(kind="activity", activity="idle")
            show.run(6)
        self.assertEqual({p.clip for p in show.plays if p.kind == ("activity", "fidget")}, {"draw", "wave", "nod"})

    def test_a_guard_without_a_weapon_in_hand_is_not_offered(self):
        self.assertFalse(MotionChooser(armed_pack(self.root, shown=0)).offers("guard"))


class WhenTest(unittest.TestCase):
    """When a motion may begin: what plays is what the renderer reported."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.show = Show(MotionChooser(acting_pack(root)))

    def test_a_reaction_waits_for_the_motion_that_plays_to_end(self):
        self.show.send(kind="event", key="user.greet")
        self.show.run(0.5)
        self.show.send(kind="event", key="click.single")
        self.assertIn(self.show.run(2.0)[-1], ("tap", "nod"))  # the wave has 2 s

    def test_her_work_loop_ends_through_its_end_clip_once_the_work_ends(self):
        self.show.send(kind="intent", intent="explain", state="running_tool", display_session="s")
        self.assertEqual(self.show.run(9)[-2:], ["doze_start", "doze_loop"])
        self.show.send(kind="intent", intent="celebrate", state="done", display_session="s")
        self.assertEqual(self.show.run(5)[:1], ["doze_end"])
        self.assertIn("cheer", [c for _, c in self.show.body.shown])

    def test_her_work_loop_goes_on_after_she_spoke_while_the_work_lasts(self):
        self.show.send(kind="intent", intent="explain", state="running_tool", display_session="s")
        self.show.run(9)
        self.show.send(kind="voice", on=True)
        self.assertNotIn("doze_start", self.show.run(9))
        self.show.send(kind="voice", on=False)
        self.assertEqual(self.show.run(9)[-2:], ["doze_start", "doze_loop"])

    def test_she_leaves_the_loop_of_a_long_motion_whose_way_out_lost_a_clip(self):
        """The user removes an imported motion that their own links put after the clips a renderer's chain has room for."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        left = Path(root) / "left"
        shutil.copytree(pack, left)
        add_clips(pack, {"mine": (1.0, False, "stand", "stand", {})})
        out = ["doze_end", "wave", "nod", "tap", "point", "shrug", "stretch", "cheer", "mine"]
        links = {clip: {"next": then} for clip, then in zip(out, out[1:])}
        show = Show(MotionChooser(pack, links=links))
        show.send(kind="intent", intent="explain", state="running_tool", display_session="s")
        self.assertEqual(show.run(9)[-1], "doze_loop")
        old, show.chooser = show.chooser, MotionChooser(left, links=links)
        show.chooser.carry(old)
        show.body.pack = show.chooser.pack
        show.send(kind="intent", intent="idle")
        self.assertIn("doze_end", show.run(30))
        self.assertIn(show.body.clip(), show.chooser.pack.idle_bases)

    def test_a_motion_of_her_own_waits_while_she_answers(self):
        self.show.gate = "speech"
        self.show.send(kind="activity", activity="relax")
        self.assertNotIn("muse_start", self.show.run(60))
        self.show.gate = None
        self.assertIn("muse_start", self.show.run(5))

    def test_nothing_moves_her_body_while_the_stage_is_another_s(self):
        self.show.gate = "stage"
        self.show.send(kind="event", key="user.greet")
        self.assertEqual(self.show.run(30), ["base_loop"])
        self.show.gate = None
        self.assertEqual(self.show.run(1)[-1:], ["wave"])

    def test_a_reaction_that_waited_a_minute_is_dropped(self):
        self.show.gate = "stage"
        self.show.send(kind="event", key="user.greet")
        self.show.run(61)
        self.show.gate = None
        self.assertNotIn("wave", self.show.run(5))

    def test_her_entrance_may_begin_in_a_pose_nothing_leads_her_into(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = prefs_pack(root)
        edit(pack, "animation/pose-families.json", lambda d: d["clips"].pop("crouch"))
        edit(pack, "animation/intent-motion-map.json", lambda m: m["events"].update(
            {key: {"pool": [{"clip": "crouch"}], "interrupt": "mid"} for key in ("character.enter", "user.greet")}))
        for key, shown in (("character.enter", True), ("user.greet", False)):
            with self.subTest(key):
                show = Show(MotionChooser(pack))
                show.send(kind="event", key=key)
                self.assertEqual("crouch" in show.run(1), shown)

    def test_a_motion_the_renderer_never_showed_does_not_count_as_shown(self):
        self.show.refuse = lambda play: True
        self.show.send(kind="event", key="user.greet")
        self.assertEqual(self.show.chooser.drawn, [])
        self.show.refuse = lambda play: False
        self.assertEqual(self.show.run(1)[-1:], ["wave"])

    def test_her_whole_body_makes_a_sentence_s_gesture_once_the_motion_that_plays_is_over(self):
        self.show.send(kind="event", key="user.greet")
        self.show.send(kind="voice", on=True)
        self.show.send(kind="clause", intent="explain")
        self.assertEqual(self.show.run(2.5), ["base_loop", "wave", "base_loop", "point"])
        self.assertEqual(self.show.body.over_her, [])

    def test_a_gesture_that_waited_goes_with_its_sentence(self):
        for over in ({"kind": "clause_end", "intent": "explain"}, {"kind": "voice", "on": False}):
            with self.subTest(over["kind"]):
                self.show.send(kind="event", key="user.greet")
                self.show.send(kind="voice", on=True)
                self.show.send(kind="clause", intent="explain")
                self.show.send(**over)
                self.assertNotIn("point", self.show.run(8))
                self.show.send(kind="voice", on=False)

    def test_a_gesture_of_another_stance_begins_with_her_step_into_it(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/pose-families.json", lambda doc: doc.update(hub="relax"))
        edit(pack, "animation/motion-graph.json", lambda doc: doc.update(edges=[]))
        show = Show(MotionChooser(pack))
        show.chooser.pack.contexts["intent.explain"] = ["wave"]
        show.send(kind="clause", intent="explain")  # a clause is announced before its sound begins
        self.assertEqual(show.run(3), ["relax_loop", "rise", "wave"])

    def test_a_gesture_she_has_no_way_into_or_that_seats_her_is_left_out(self):
        self.show.chooser.pack.contexts["intent.think"] = ["muse_loop", "sit_enter", "wave"]
        self.show.send(kind="voice", on=True)
        for _ in range(6):
            self.show.send(kind="clause", intent="think")
            self.show.run(4)
        self.assertEqual({c for _, c in self.show.body.shown}, {"base_loop", "wave"})

    def test_an_idle_motion_leaves_the_loop_an_activity_holds(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            doze_start={"reviewed": True, "contexts": ["idle.t1"]}))
        show = Show(MotionChooser(pack))
        show.send(kind="activity", activity="idle")
        show.run(600)
        shown = show.body.shown
        ends = [(b - a, clip) for (a, loop), (b, clip) in zip(shown, shown[1:]) if loop == "doze_loop"]
        self.assertGreater(len(ends), 1)
        self.assertEqual(set(ends), {(8, "doze_end")})

    def test_a_gesture_in_speech_shows_the_loop_in_its_middle_once(self):
        self.show.chooser.pack.contexts["intent.think"] = ["doze_start"]
        self.show.send(kind="voice", on=True)
        self.show.send(kind="clause", intent="think")
        self.show.run(8)
        self.assertEqual(self.show.body.shown[2:6],
                         [[0, "lean_in"], [1, "doze_start"], [2, "doze_loop"], [4, "doze_end"]])

    def test_she_speaks_on_the_stance_her_gestures_were_made_on(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/pose-families.json", lambda doc: doc.update(hub="relax"))
        show = Show(MotionChooser(pack))
        self.assertEqual(show.body.clip(), "relax_loop")
        show.send(kind="voice", on=True)
        self.assertEqual(show.run(8)[-2:], ["rise", "base_loop"])
        show.send(kind="voice", on=False)
        self.assertEqual(show.run(20)[-1], "relax_loop")

    def test_a_wave_that_loops_is_her_greeting_in_a_seat_too(self):
        chooser = self.show.chooser
        chooser.pack.events["user.greet"].pool = [("doze_start", 1)]
        self.assertEqual(chooser.greet_seated().steps, ["doze_start", "doze_loop", "doze_end"])

    def test_a_greeting_in_her_seat_comes_as_often_as_its_list_says(self):
        chooser = self.show.chooser
        chooser.pack.contexts["intent.greet"] = ["cheer"]
        for key in ("user.greet", "intent.greet"):
            self.assertEqual(chooser.set_motion_overrides({"user.greet": [], "intent.greet": [], key: [
                {"clip": "wave", "weight": 1}, {"clip": "tap", "weight": 30}]}, {}), [])
            greeted = [chooser.greet_seated().clip for _ in range(300)]
            self.assertTrue(0 < greeted.count("wave") < 30, (key, greeted.count("wave")))

    def test_of_the_gestures_that_wait_the_newest_sentence_s_comes_next(self):
        contexts = self.show.chooser.pack.contexts
        contexts["intent.think"], contexts["intent.greet"] = ["doze_start"], ["wave"]
        self.show.send(kind="voice", on=True)
        for intent in ("think", "greet", "explain"):
            self.show.send(kind="clause", intent=intent)
        self.show.run(8)
        shown = [clip for _, clip in self.show.body.shown]
        self.assertEqual([c for c in shown if c in ("doze_start", "wave", "point")], ["doze_start", "point"])

    def test_a_sentence_s_gesture_comes_from_her_table_for_its_feeling(self):
        """The feeling of the line, else the one its intent stands for, and a greeting is one whatever she feels."""
        contexts = self.show.chooser.pack.contexts
        contexts.update({"talk.sad": ["shrug"], "talk.happy": ["cheer"], "talk.explain": ["point"], "intent.greet": ["wave"], "intent.explain": ["nod"]})
        self.show.send(kind="voice", on=True)
        for intent, emotion, clip in (("explain", "sad", "shrug"), ("celebrate", None, "cheer"), ("offer", None, "point"),
                                      ("none", "happy", "cheer"), ("greet", "sad", "wave"), ("none", None, None)):
            with self.subTest(intent=intent, emotion=emotion):
                self.show.chooser.gesture_at, self.show.chooser.drawn = None, []
                self.show.send(kind="clause", intent=intent, emotion=emotion)
                shown = [c for c in self.show.run(4) if c != "base_loop"]
                self.assertEqual(shown[:1], [clip] if clip else [])
        self.show.chooser.gesture_at, self.show.chooser.drawn = None, ["wave"]
        self.show.send(kind="clause", intent="greet", emotion="sad")
        self.assertEqual([c for c in self.show.run(4) if c != "base_loop"][:1], ["wave"], "her only greeting, though she just made it")

    def spoken(self, lists=None, rounds=8):
        """Her gestures through sentences of feelings, greetings and nods, with the lists the user made of hers."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        rows = {"wave": ["intent.greet", "talk.happy"], "nod": ["intent.acknowledge", "talk.happy"], "cheer": ["intent.greet", "talk.happy"],
                "shrug": ["talk.sad", "talk.explain"], "point": ["talk.explain", "talk.sad"], "tap": ["talk.sad"]}
        edit(pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            {c: {"reviewed": True, "contexts": keys, "weight": 1 + i} for i, (c, keys) in enumerate(rows.items())}))
        show = Show(MotionChooser(pack))
        pools = {key: [{"clip": c, "weight": w} for c, w in clips] for key, clips in (lists(show.chooser.pack) if lists else {}).items()}
        self.assertEqual(show.chooser.set_motion_overrides(pools, {}), [])
        show.send(kind="voice", on=True)
        for _ in range(rounds):
            for intent, emotion in (("greet", "happy"), ("none", "sad"), ("none", "happy"), ("acknowledge", None), ("explain", None)):
                show.send(kind="clause", intent=intent, emotion=emotion)
                show.run(5)
        return [clip for _, clip in show.body.shown if clip != "base_loop"]

    def test_the_gestures_of_a_character_the_user_left_as_she_is_come_in_a_fixed_order(self):
        """The draws of a version that let the user change no gesture."""
        self.assertEqual(self.spoken(rounds=4), ["wave", "tap", "cheer", "nod", "shrug", "wave", "tap", "cheer", "nod", "point",
                                                 "wave", "tap", "nod", "nod", "point", "wave", "shrug", "nod", "nod", "point"])
        own = lambda pack: {p["key"]: pack.base_pool(p["key"]) for p in pack.pools() if p["kind"] in ("intent", "speech")}  # noqa: E731
        self.assertEqual(self.spoken(own), self.spoken())

    def test_a_gesture_list_the_user_changed_is_the_one_she_draws_from(self):
        mine = {"intent.greet": [("doze_start", 1)], "talk.happy": [("tap", 1)], "intent.acknowledge": [("tap", 1)]}
        self.assertLessEqual({"wave", "cheer", "nod"}, {*self.spoken()})
        self.assertEqual({"wave", "cheer", "nod", "doze_start", "tap"} & {*self.spoken(lambda _: mine)}, {"doze_start", "tap"})

    def test_a_gesture_list_takes_no_motion_she_has_no_way_into_as_she_speaks_or_that_leaves_her_seated(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        add_clips(pack, {"leap": (1.0, False, "stand", "stand", {}), "perch": (1.0, False, "stand", "stand", {"next": "perch_loop"}),
                         "perch_loop": (1.0, True, "stand", "sit", {"hold_policy": "while_requested", "next": "base_loop"})})
        edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(
            leap={"start": "other", "end": "dialog"}, perch={"start": "dialog", "end": "dialog"}))
        edit(pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(nod={"reviewed": True, "contexts": ["talk.happy"]}))
        show = Show(MotionChooser(pack))
        mine = {"talk.happy": [{"clip": c, "weight": 1} for c in ("leap", "perch", "tap")]}
        self.assertEqual([(a["clip"], a["reason"]) for a in show.chooser.set_motion_overrides(mine, {})],
                         [("leap", "excluded_family"), ("perch", "no_return")])
        self.assertEqual([(a["clip"], a["reason"]) for a in show.chooser.set_motion_overrides({"idle.t1": mine["talk.happy"]}, {})],
                         [("leap", "excluded_family")], "a pause has time to stand up from one")

    def test_a_greeting_her_package_names_by_intent_alone_gives_way_to_the_user_s(self):
        chooser = self.show.chooser
        primary = "wave"
        chooser.pack.entries[primary].intents = ["greet"]
        self.assertEqual([p["clips"] for p in chooser.pack.pools() if p["key"] == "intent.greet"], [{primary: 1}])
        self.assertEqual(chooser.set_motion_overrides({"intent.greet": [{"clip": "tap", "weight": 1}]}, {}), [])
        self.show.send(kind="voice", on=True)
        self.show.send(kind="clause", intent="greet")
        self.assertEqual([c for c in self.show.run(4) if c != "base_loop"][:1], ["tap"])
        chooser.set_motion_overrides({"intent.greet": [{"clip": "tap", "weight": 1}], "user.greet": []}, {})
        self.assertEqual(chooser.greet_seated().clip, "tap")

    def test_a_character_without_a_table_keeps_the_gestures_of_the_intent(self):
        self.show.chooser.pack.contexts.update({"intent.explain": ["wave"], "speech.gesture": ["cheer"]})
        self.show.send(kind="voice", on=True)
        self.show.send(kind="clause", intent="explain", emotion="sad")
        self.assertIn("wave", self.show.run(3))

    def test_the_state_of_a_session_makes_her_neither_nod_nor_explain_a_failure(self):
        contexts = self.show.chooser.pack.contexts
        contexts.update({"intent.acknowledge": ["nod"], "intent.greet": ["wave"], "talk.think": ["nod", "shrug"], "talk.sad": ["nod"], "talk.explain": ["wave", "point"]})
        self.show.chooser.pack.entries["wave"].intents = ["greet", "apologize"]
        for state, intent, clips in (("thinking", "think", {"shrug"}), ("running_tool", "explain", {"point"}), ("error", "apologize", set())):
            with self.subTest(state=state):
                shown = set()
                for _ in range(8):
                    self.show.send(kind="intent", intent=intent)
                    shown |= {*self.show.run(6)}
                    self.show.send(kind="intent", intent="idle")
                    self.show.run(1)
                self.assertEqual(shown & {"nod", "wave", "shrug", "point"}, clips)

    def test_no_gesture_follows_itself_while_her_table_has_another(self):
        pack = self.show.chooser.pack
        pack.contexts.update({"talk.sad": ["shrug"], "talk.explain": ["shrug", "nod"], "speech.gesture": ["wave"]})
        pack.gesture_interval_s = [1, 1]
        self.show.send(kind="voice", on=True)
        self.show.send(kind="clause", intent="none", emotion="sad")
        self.show.run(40)
        shown = [clip for _, clip in self.show.body.shown if clip != "base_loop"]
        self.assertGreater(len(shown), 5)
        self.assertEqual({*shown}, {"shrug", "nod"})
        self.assertTrue(all(a != b for a, b in zip(shown, shown[1:])), shown)

    def test_a_gesture_that_is_her_only_one_comes_with_a_sentence_and_not_again_and_again(self):
        pack = self.show.chooser.pack
        pack.contexts.update({"talk.happy": ["nod"], "talk.explain": ["nod"]})
        pack.gesture_interval_s = [1, 1]
        self.show.send(kind="voice", on=True)
        for _ in range(2):
            self.show.send(kind="clause", intent="none", emotion="happy")
            self.show.run(20)
        self.assertEqual([clip for _, clip in self.show.body.shown if clip != "base_loop"], ["nod", "nod"])

    def test_she_makes_her_table_s_gestures_in_no_seat_and_with_empty_hands(self):
        for busy, shows in (("seat", False), ("weapon", True)):
            with self.subTest(busy):
                root = tempfile.mkdtemp()
                self.addCleanup(shutil.rmtree, root)
                show = Show(MotionChooser(armed_pack(root)))
                pack = show.chooser.pack
                pack.contexts.update({"talk.sad": ["wave"], "talk.explain": ["wave"]})
                pack.gesture_interval_s = [2, 2]
                if busy == "seat":
                    show.sit()
                else:
                    show.send(kind="activity", activity="guard")
                    show.run(5)
                show.send(kind="voice", on=True)
                show.send(kind="clause", intent="explain", emotion="sad")
                clips = show.run(12)
                self.assertEqual("wave" in clips, shows)
                if shows:  # she puts the weapon away first
                    self.assertLess(clips.index("stow"), clips.index("wave"))

    def test_her_gestures_in_a_long_speech_keep_the_pack_s_pause_between_them(self):
        pack = self.show.chooser.pack
        pack.contexts["speech.gesture"], pack.gesture_interval_s = ["wave", "cheer"], [5, 5]
        self.show.send(kind="voice", on=True)
        self.show.run(60)
        shown = [(at, clip) for at, clip in self.show.body.shown if clip != "base_loop"]
        self.assertGreater(len(shown), 5)
        for (at, clip), (then, _) in zip(shown, shown[1:]):
            self.assertAlmostEqual(then - at - pack.lengths[clip], 5, delta=0.01)


RELAX = ("relax", "relax", 0, 0)
ACTING_CLIPS = {  # as FAMILY_CLIPS: a third base family, clips that move between families and a held chain
    "far_loop": (2.0, True, "stand", "stand", None, ("far", "far", 0, 0)),
    "lean_in": (1.0, False, "stand", "stand", None, ("dialog", "relax", 0, 0)),
    "lean_out": (1.0, False, "stand", "stand", None, ("relax", "dialog", 0, 0)),
    "far_in": (1.0, False, "stand", "stand", None, ("dialog", "far", 0, 0)),
    "doze_start": (1.0, False, "stand", "stand", {"next": "doze_loop", "exit": "doze_end"}, RELAX),
    "doze_loop": (2.0, True, "stand", "stand", {"hold_policy": "while_requested", "exit": "doze_end"}, RELAX),
    "doze_end": (1.0, False, "stand", "stand", {}, RELAX),
    "rise": (1.5, False, "stand", "stand", {"next": "base_loop"}, ("relax", "dialog", 0, 0)),
}


def acting_pack(root):
    """families_pack with the base family `far` (far_loop) and a motion graph whose edges carry her between families:
    base_loop -> lean_in (to relax), relax_loop -> lean_out (to the dialog hub), base_loop -> far_in (to far), and
    relax_loop -> base_loop, a blend over their 10 cm gap; nothing leaves far. The session's thinking and the relax
    activity draw the muse chain (a start, a loop and an end clip), the session's tool and the doze activity the doze
    chain (a start, a loop held while asked for and its exit, all in the relax family), rise is a directed move from
    relax_loop to base_loop, and the intent `uncertain` maps to sit_sp, a seated clip that no leg from standing reaches."""
    pack = families_pack(root)
    add_clips(pack, ACTING_CLIPS)

    def families(doc):
        doc["bases"]["far"] = "far_loop"
        doc["family_gaps_cm"] = {"dialog": {"relax": 10.0, "far": 30.0}, "relax": {"dialog": 10.0, "far": 30.0},
                                 "far": {"dialog": 30.0, "relax": 30.0}}
        doc["clips"].update(poses(ACTING_CLIPS))

    def motion_map(m):
        m["events"]["session.thinking"] = {"pool": [{"clip": "muse_start"}], "interrupt": "mid"}
        m["events"]["session.tool"] = {"pool": [{"clip": "doze_start"}], "interrupt": "mid"}
        m["activities"] = {"relax": {"*": ["muse_start"]}, "doze": {"*": ["doze_start"]}}
        m["clips"]["sit_sp"]["intents"] = ["uncertain"]
    edit(pack, "animation/pose-families.json", families)
    edit(pack, "animation/intent-motion-map.json", motion_map)
    edit(pack, "interaction/motion-metadata.json", lambda d: d["clips"]["rise"].update(transition_from="relax_loop"))
    edges = [("base_loop", "lean_in", "base", 0.4, 0.0), ("relax_loop", "lean_out", "end", 0.3, 0.0),
             ("base_loop", "far_in", "start", 0.2, 0.0), ("relax_loop", "base_loop", "base", 0.6, 10.0)]
    (pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "clips": [], "edges": [
        {"from": a, "to": b, "kind": kind, "blend_s": blend, "runtime_gap_cm": gap} for a, b, kind, blend, gap in edges]}),
        encoding="utf-8")
    return pack


class SeatActTest(unittest.TestCase):
    """What she does on her seat is the routine's act; the clips of her affordance-uses.json show it."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack = families_pack(root)
        edit(self.pack, "interaction/affordance-uses.json", lambda d: next(
            u for u in d["uses"] if u["surface"] == "seat").update(variants=[{"id": "read", "clip": "sit_read"}, {"id": "tea", "clip": "sit_sp"}]))

    def held(self, act, seconds):
        """(clip, seconds) of each clip she shows on her seat."""
        show = Show(MotionChooser(self.pack))
        show.sit(act)
        show.run(seconds)
        shown = [*show.body.shown[2:], [show.now, None]]
        return [(clip, after - at) for (at, clip), (after, _) in zip(shown, shown[1:])]

    def test_a_reading_sit_shows_the_reading_clip_and_nothing_cuts_it(self):
        clips = self.held("read", 600)
        self.assertEqual([c for c, _ in clips[:2]], ["sit_loop", "sit_read"])
        reads = [s for c, s in clips[:-1] if c == "sit_read"]
        self.assertGreater(len(reads), 3)
        self.assertTrue(all(19 <= s <= 66 for s in reads), reads)
        self.assertGreater(sum(reads), 300)

    def test_once_she_stands_again_her_standing_idle_motions_go_on(self):
        show = Show(MotionChooser(self.pack))
        show.sit()
        show.run(120)
        show.stand()
        self.assertTrue({"nod", "shrug", "stretch"} & set(show.run(60)))

    def test_an_act_without_a_clip_of_hers_leaves_her_own_seated_clips(self):
        self.assertNotIn("sit_sp", [c for c, _ in self.held("still", 120)])
        self.assertIn("sit_sp", [c for c, _ in self.held("tea", 120)])


class RestTest(unittest.TestCase):
    """What she does of her own as nothing asks for her, over an hour."""

    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)

    def shown(self, show, seconds=3600):
        """[clip, seconds] of what her body shows, a loop's rounds as one."""
        show.run(seconds)
        rows = []
        for (at, clip), (after, _) in zip(show.body.shown, [*show.body.shown[1:], [show.now, None]]):
            if rows and rows[-1][0] == clip:
                rows[-1][1] += after - at
            else:
                rows.append([clip, after - at])
        return rows

    def napping(self, name, stances={}):
        """acting_pack whose doze activity has a second chain, name, like doze's; stances: {part: (at its start, at its end)}."""
        pack, parts = acting_pack(self.root), ("start", "loop", "end")
        doze = {part: ACTING_CLIPS[f"doze_{part}"] for part in parts}
        add_clips(pack, {f"{name}_{part}": (*row[:2], *stances.get(part, row[2:4]), {k: v.replace("doze", name) for k, v in row[4].items()})
                         for part, row in doze.items()})
        edit(pack, "animation/pose-families.json", lambda d: d["clips"].update({f"{name}_{part}": d["clips"][f"doze_{part}"] for part in parts}))
        edit(pack, "animation/intent-motion-map.json", lambda m: m["activities"].update(doze={"*": ["doze_start", f"{name}_start"]}))
        return pack

    def test_a_small_act_now_and_then_breaks_the_loop_she_stands_or_sits_in(self):
        pack = Path(self.root) / "seat"  # her seat has a clip of hers and no idle tier
        shutil.copytree(PACK, pack)
        add_clips(pack, {"sit_sp": (2.0, False, "sit", "sit", {})})
        edit(pack, "interaction/affordance-uses.json", lambda d: d["uses"][0].update(variants=[{"id": "gesture", "clip": "sit_sp"}]))
        for seat in (None, "tea", "read"):
            acts = {}
            for calm in (False, True):
                with self.subTest(seat=seat, calm=calm):
                    show = Show(MotionChooser(pack))
                    show.calm = calm
                    if seat:
                        show.sit(seat)
                    show.send(kind="activity", activity="relax", mood="normal")
                    rows = self.shown(show)
                    acts[calm] = [c for c, _ in rows if c in ("nod", "shrug", "stretch", "sit_sp")]
                    if not calm:
                        self.assertLess(max(s for _, s in rows), 180)
                        self.assertTrue(40 <= len(acts[calm]) <= 90, len(acts[calm]))  # as many seconds between them, too
                        self.assertTrue(seat or all(a != b for a, b in zip(acts[calm], acts[calm][1:])))
            with self.subTest(seat=seat):
                self.assertAlmostEqual(3 * len(acts[True]), len(acts[False]), delta=16)

    def test_the_wait_after_a_small_act_is_of_the_calm_there_is_as_it_ends(self):
        def wait(before, after):
            show = Show(MotionChooser(PACK))
            show.calm = before
            acts = lambda: [at for at, clip in show.body.shown if clip in ("nod", "shrug", "stretch")]  # noqa: E731
            while not acts():
                show.run(.1)
            show.calm = after
            show.run(300)
            return acts()[1] - acts()[0]
        for after in (False, True):
            with self.subTest(after=after):
                self.assertAlmostEqual(wait(not after, after), wait(after, after), delta=1)

    def test_a_pose_she_has_kept_for_minutes_gives_way_to_another_through_its_clips(self):
        pack = self.napping("nap")
        edit(pack, "animation/intent-motion-map.json", lambda m: m["activities"]["relax"]["*"].append("nap_start"))
        for activity, poses_of in (("doze", ("doze", "nap")), ("idle", ("muse", "nap"))):
            with self.subTest(activity):
                show = Show(MotionChooser(pack))
                show.send(kind="activity", activity=activity)
                rows = self.shown(show)
                clips, loops = [c for c, _ in rows], [(c, s) for c, s in rows if c in [f"{p}_loop" for p in poses_of]]
                self.assertGreater(len(loops), 8)
                self.assertLess(max(s for _, s in loops), 185)
                self.assertGreater(min(s for _, s in loops[:-1]), 18)
                self.assertTrue(all(p.goes_on for p in show.plays if activity == "idle" and p.steps[0] == "nap_end"))
                for name in poses_of:
                    at = [i for i, c in enumerate(clips[:-1]) if c == f"{name}_loop"]
                    self.assertEqual({(clips[i - 1], clips[i + 1]) for i in at}, {(f"{name}_start", f"{name}_end")})
                    if (activity, name) == ("idle", "nap"):  # it ends in the base she relaxes in: no other clip leads back there
                        self.assertEqual({clips[i + 2] for i in at if i + 2 < len(clips)}, {"relax_loop"})
                self.assertTrue(activity == "idle" or all(a[0] != b[0] for a, b in zip(loops, loops[1:])), loops)

    def test_an_idle_motion_begins_in_her_pose_or_after_the_clip_that_leads_there(self):
        """Of an hour at rest, as often one as the other, and never one she would have to jump to."""
        own = {"sway": RELAX, "beckon": ("dialog", "dialog", 0, 0), "leap": ("other", "relax", 60, 0)}
        pack = acting_pack(self.root)
        add_clips(pack, {c: (1.0, False, "stand", "stand", {}) for c in own})
        edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(poses({c: [r] for c, r in own.items()})))
        edit(pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0].update(pool=[{"clip": c} for c in own]))
        show = Show(MotionChooser(pack))
        clips = [c for c, _ in self.shown(show)]
        self.assertEqual(clips.count("leap"), 0)
        self.assertGreater(min(clips.count("sway"), clips.count("beckon")), 20)
        self.assertEqual({clips[i - 1] for i, c in enumerate(clips) if c == "beckon"} - {"base_loop"}, {"rise"})
        show.chooser.set_unplayable({"sway", "beckon"})
        self.assertNotIn("leap", [c for c, _ in self.shown(show)], "her only one left")

    def test_the_two_copies_of_a_relax_motion_never_follow_each_other(self):
        pack, copies = acting_pack(self.root), ("A_actor_x_relax_sp_01", "SourceUI_A_actor_x_ui_relax_sp_01")
        add_clips(pack, {c: (1.0, False, "stand", "stand", {}) for c in (*copies, "sway")})
        edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(poses({c: [RELAX] for c in (*copies, "sway")})))
        edit(pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0].update(pool=[{"clip": c} for c in (*copies, "sway")]))
        drawn = [c in copies for c, _ in self.shown(Show(MotionChooser(pack))) if c in copies or c == "sway"]
        self.assertGreater(len(drawn), 40)
        self.assertFalse(any(a and b for a, b in zip(drawn, drawn[1:])))

    def test_a_pose_in_another_posture_is_no_other_pose_of_her_activity(self):
        pack = self.napping("squat", {"start": ("stand", "sit"), "loop": ("sit", "sit"), "end": ("sit", "stand")})
        show = Show(MotionChooser(pack))
        show.send(kind="activity", activity="doze")
        self.assertEqual(len({c for c, _ in self.shown(show) if c in ("doze_loop", "squat_loop")}), 1)


class MotionRuleTest(unittest.TestCase):
    """The motion rules of AGENTS.md (Character behaviour), each in one story of what she shows."""

    def show(self, change=lambda pack: None):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        change(pack)
        return Show(MotionChooser(pack))

    @staticmethod
    def work(show, state, intent="idle"):
        show.send(kind="intent", intent=intent, state=state, display_session="s" if state else None)

    def test_a_loop_plays_after_its_start_clip(self):
        show = self.show()
        self.work(show, "thinking")
        show.run(6)
        self.assertEqual(show.body.shown, [[0, "base_loop"], [0, "muse_start"], [1, "muse_loop"]])

    def test_a_loop_with_an_end_clip_is_left_through_it(self):
        show = self.show()
        self.work(show, "thinking")
        show.run(5)
        self.work(show, "done")
        self.assertEqual(show.run(9), ["muse_end", "base_loop", "cheer", "base_loop"])

    def test_a_clip_played_once_ends_before_the_next_starts_and_what_waited_follows_in_turn(self):
        show = self.show()
        show.send(kind="event", key="user.greet")
        show.run(0.5)
        for key in ("look.left", "pat.head"):
            show.send(kind="event", key=key)
        show.run(3.4)
        self.assertEqual([x for x in show.body.shown if x[1] != "base_loop"], [[0, "wave"], [2, "look_left"], [3, "pat_react"]])

    def test_she_moves_between_her_base_poses_only_by_the_clips_that_lead_there(self):
        show = self.show()
        show.send(kind="activity", activity="doze")
        self.assertEqual(show.run(6), ["base_loop", "lean_in", "doze_start", "doze_loop"])
        show.send(kind="activity", activity="idle")
        self.assertEqual(show.run(5)[:3], ["doze_end", "rise", "base_loop"])

    def test_an_idle_motion_out_of_a_loop_she_holds_begins_and_ends_by_the_clips_that_lead_there(self):
        clips = {"rest_loop": (2.0, True, "stand", "stand", {"hold_policy": "while_requested"}, ("dialog", "dialog", 0, 0)),
                 "hop_in": (1.0, False, "stand", "stand", {"next": "hop"}, ("dialog", "other", 0, 49.6)),
                 "hop": (1.0, False, "stand", "stand", {}, ("other", "other", 49.6, 49.6)),
                 "hop_out": (1.0, False, "stand", "stand", {"next": "base_loop"}, ("other", "dialog", 49.6, 0))}

        def held(pack):
            add_clips(pack, clips)
            edit(pack, "animation/pose-families.json", lambda d: d["clips"].update(poses(clips)))
            edit(pack, "interaction/motion-metadata.json", lambda d: [
                d["clips"][via].update(transition_from=source) for via, source in (("hop_in", "base_loop"), ("hop_out", "hop"))])
            edit(pack, "animation/intent-motion-map.json", lambda m: (
                m["activities"].update(relax={"*": ["rest_loop"]}), m["idle_tiers"][0].update(pool=[{"clip": "hop"}])))
        show = self.show(held)
        show.send(kind="activity", activity="relax")
        shown = show.run(300)
        ways = {tuple(shown[i - 2:i + 3]) for i, clip in enumerate(shown[:-2]) if clip == "hop"}
        self.assertEqual(ways, {("rest_loop", "hop_in", "hop", "hop_out", "rest_loop")})

    def test_a_clip_in_a_stance_she_has_no_way_into_is_left_out(self):
        show = self.show()
        self.work(show, None, "uncertain")
        self.assertNotIn("sit_sp", show.run(20))

    def test_a_base_pose_without_a_way_out_is_kept(self):
        def closed(pack):
            edit(pack, "interaction/motion-metadata.json", lambda d: d["clips"]["rise"].pop("transition_from"))
            edit(pack, "animation/motion-graph.json", lambda d: d.update(edges=[e for e in d["edges"] if e["from"] != "relax_loop"]))
        show = self.show(closed)
        self.assertEqual(show.run(4)[-1], "relax_loop")
        show.attending = True
        self.assertEqual(show.run(20), [])


class MotionSettingsTest(unittest.TestCase):
    """The user's action switches, motion overrides and framing."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.root = Path(root)
        self.pack = prefs_pack(self.root)

    def clips(self, show):
        return set(show.run(240))

    def test_what_the_user_took_out_of_a_list_stays_out_when_what_they_put_in_is_missing(self):
        chooser = MotionChooser(self.pack)
        chooser.pack.entries["wave"].intents = ["greet"]
        mine = {key: [{"clip": "gone", "weight": 1}] for key in ("idle.t1", "user.greet", "intent.greet")}
        self.assertEqual({a["key"]: a["reason"] for a in chooser.set_motion_overrides(mine, {})}, dict.fromkeys(mine, "unknown_clip"))
        show = Show(chooser)
        show.send(kind="event", key="user.greet")
        show.send(kind="voice", on=True)
        show.send(kind="clause", intent="greet")
        show.send(kind="voice", on=False)
        self.assertFalse({"nod", "shrug", "stretch", "wave"} & self.clips(show))
        self.assertIsNone(chooser.greet_seated())

    def test_a_loop_the_user_s_own_link_leads_into_still_answers_a_click(self):
        add_clips(self.pack, {"sway_loop": (1.0, True, "stand", "stand", {}), "uncharted": (1.0, False, "stand", "stand", None)})
        edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update(sway_loop=d["clips"]["nod"]))
        for start in ("wave", "uncharted"):  # the second has no row in her package's table
            with self.subTest(start):
                chooser = MotionChooser(self.pack, links={start: {"next": "sway_loop"}})
                self.assertEqual(chooser.pack.next_clip(start), "sway_loop")
                self.assertEqual(chooser.set_motion_overrides({"click.single": [{"clip": "sway_loop", "weight": 1}]}, {}), [])
                self.assertEqual([row["clip"] for row in _reactions(chooser, True, "stand")["click"]], ["sway_loop"])

    def test_a_motion_whose_name_no_message_holds_leaves_the_reactions_and_her_other_motions_alone(self):
        long = "long_" * 13
        add_clips(self.pack, {"curl": (1.0, False, "stand", "stand", {"next": long}), long: (1.0, False, "stand", "stand", {})})
        edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update({c: d["clips"]["nod"] for c in ("curl", long)}))
        edit(self.pack, "animation/intent-motion-map.json", lambda m: (
            m["events"]["pat.head"]["pool"].append({"clip": "curl"}), m["idle_tiers"][0]["pool"].append({"clip": long, "weight": 20})))
        chooser = MotionChooser(self.pack)
        chooser.set_motion_overrides({"click.single": [{"clip": c, "weight": 1} for c in ("curl", "tap")]}, {})
        reactions = _reactions(chooser, True, "stand")
        self.assertEqual(check_message({"event": "snapshot", "epoch": 1, "seq": 1, "turn_generation": 0, "character": "demo", "behaviors": [],
                                        "reactions": reactions}), [])
        self.assertEqual([[row["clip"] for row in reactions[trigger]] for trigger in ("click", "pat")], [["tap"], ["pat_react"]])
        self.assertTrue({"nod", "shrug", "stretch"} <= (shown := self.clips(Show(chooser))) and long not in shown, shown)

    def test_a_reaction_no_message_holds_leaves_the_others_alone(self):
        row = [f"row_{i}" for i in range(CHAIN_MAX + 2)]
        add_clips(self.pack, {"brief": (1.0, False, "stand", "stand", {"next": "nod"}),
                              **{c: (1.0, False, "stand", "stand", {"next": to} if to else {}) for c, to in zip(row, [*row[1:], None])}})
        edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update({c: d["clips"]["nod"] for c in ("brief", *row)}))
        chooser = MotionChooser(self.pack, links={"brief": {"hold_seconds": 0}})
        chooser.set_motion_overrides({"click.single": [{"clip": c, "weight": 1} for c in (row[0], "brief", "tap")]}, {})
        reactions = _reactions(chooser, True, "stand")
        self.assertEqual(check_message({"event": "snapshot", "epoch": 1, "seq": 1, "turn_generation": 0, "character": "demo", "behaviors": [],
                                        "reactions": reactions}), [])
        self.assertEqual([r["clip"] for r in reactions["click"]], ["brief", "tap"])

    def test_a_chain_the_user_changed_lasts_as_long_as_it_plays(self):
        add_clips(self.pack, {"sway": (1.0, True, "stand", "stand", {"hold_seconds": 1, "next": "nod"})})
        edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update(sway=d["clips"]["nod"]))
        chooser = MotionChooser(self.pack, links={"shrug": {"next": "sway"}, "sway": {"hold_seconds": 5}})
        length = chooser.pack.durations["idle_shrug"]
        self.assertEqual(length, chooser.pack.lengths["shrug"] + 5 + chooser.pack.lengths["nod"])
        self.assertEqual(length, chooser.action_chain("idle_shrug", length)[1])

    def test_a_switched_off_action_s_clips_are_never_chosen(self):
        self.assertIn("nod", self.clips(Show(MotionChooser(self.pack))))
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_action_switches({"idle_nod": False, "no_such_row": False}), [])
        self.assertFalse(chooser.switches["idle_nod"])
        show = Show(chooser)
        clips = self.clips(show)
        self.assertNotIn("nod", clips)
        self.assertTrue({"shrug", "stretch"} <= clips, clips)
        chooser.set_action_switches({})
        self.assertIn("nod", self.clips(show))

    def test_a_required_row_stays_on_and_one_that_lacks_a_clip_is_never_on(self):
        """The cases of the renderer's pc_motion_graph_switch (core/tests/motion_graph_tests.cpp)."""
        row = {"section": "talk", "trigger": "manual"}
        edit(self.pack, "animation/actions.json", lambda d: d.update(actions=[
            {"id": "one", "name": "One", "clips": ["nod"], **row},
            {"id": "two", "name": "Two", "clips": ["shrug"], "required_reason": "pack", **row},
            {"id": "three", "name": "Three", "clips": ["stretch"], "default_enabled": False, **row},
            {"id": "four", "name": "Four", "clips": ["gone"], "required_reason": "pack", **row}]))
        chooser = MotionChooser(self.pack)
        for asked, on, adjusted in (({}, ["one", "two"], []),
                                    ({"one": False, "two": False, "three": True, "four": False}, ["two", "three"], [("two", "required")]),
                                    ({"four": True}, ["one", "two"], [("four", "missing")])):
            with self.subTest(asked=asked):
                self.assertEqual([(a["id"], a["reason"]) for a in chooser.set_action_switches(asked)], adjusted)
                self.assertEqual([i for i in ("one", "two", "three", "four") if chooser.switches[i]], on)

    def test_a_section_with_every_motion_off_stays_off_and_leaves_her_in_her_rest_loop(self):
        edit(self.pack, "animation/actions.json", lambda d: [r.pop("required_reason", None) for r in d["actions"]])
        said = {"talk": {"kind": "clause", "intent": "explain"}, "react": {"kind": "event", "key": "session.done"},
                "touch": {"kind": "event", "key": "pat.head"}}
        rows = MotionChooser(self.pack).pack.actions
        for section in ("talk", "react", "idle", "touch"):
            with self.subTest(section=section):
                chooser = MotionChooser(self.pack)
                off = {r["id"]: False for r in rows if r["section"] == section and r["id"] not in chooser.pack.missing}
                self.assertEqual((chooser.set_action_switches(off), chooser.switches | off), ([], chooser.switches))
                clips = {c for r in rows if r["id"] in off for c in r["clips"]}
                show = Show(chooser)
                if section in said:
                    show.send(**said[section])
                show.run(240)
                self.assertFalse(clips & {c for p in show.plays for c in p.steps})
                # one start for each idle interval at most, none each frame
                self.assertLess(len(show.plays), 60)
                self.assertEqual(show.body.clip(), chooser.pack.overview)

    def test_bust_framing_leaves_out_what_the_pack_marks_and_its_lead_in_until_full(self):
        root = prefs_pack(self.root / "marks")

        def metadata(d):
            d["clips"]["stretch"].update(stance_end="move", fits_bust=True)
            d["clips"]["nod"]["fits_bust"] = False
        edit(root, "interaction/motion-metadata.json", metadata)
        edit(root, "animation/intent-motion-map.json", lambda d: d["clips"]["shrug"].update(next="nod"))
        chooser = MotionChooser(root)
        chooser.set_framing("bust")
        show = Show(chooser)
        clips = self.clips(show)
        self.assertIn("stretch", clips)
        self.assertFalse({"nod", "shrug"} & clips)
        chooser.set_framing("full")
        self.assertIn("nod", self.clips(show))
