import json
from pathlib import Path
import random
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fake_body import Show  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402

PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a package's motion entries
class ChooserTest(unittest.TestCase):
    def test_a_clip_the_manifest_lacks_is_never_drawn(self):
        self.assertNotIn("ghost", Show(MotionChooser(PACK)).run(240))

    def test_an_optional_file_that_does_not_read_costs_only_its_own_feature(self):
        for name in ("composites", "locomotion", "directional-locomotion", "affordance-uses"):
            for text in ("{", "[]", None):
                with self.subTest(file=name, text=text), tempfile.TemporaryDirectory() as tmp:
                    pack = Path(tmp) / "pack"
                    shutil.copytree(PACK, pack)
                    presentation = json.loads((pack / "presentation.json").read_text(encoding="utf-8"))
                    rows = presentation["interaction"]["data"]
                    if not any(r["file"] == f"interaction/{name}.json" for r in rows):
                        rows.append({"file": f"interaction/{name}.json"})
                    (pack / "presentation.json").write_text(json.dumps(presentation), encoding="utf-8")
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

    def test_of_the_gestures_that_wait_the_newest_sentence_s_comes_next(self):
        contexts = self.show.chooser.pack.contexts
        contexts["intent.think"], contexts["intent.greet"] = ["doze_start"], ["wave"]
        self.show.send(kind="voice", on=True)
        for intent in ("think", "greet", "explain"):
            self.show.send(kind="clause", intent=intent)
        self.show.run(8)
        shown = [clip for _, clip in self.show.body.shown]
        self.assertEqual([c for c in shown if c in ("doze_start", "wave", "point")], ["doze_start", "point"])

    def test_her_gestures_in_a_long_speech_keep_the_pack_s_pause_between_them(self):
        pack = self.show.chooser.pack
        pack.contexts["speech.gesture"], pack.gesture_interval_s = ["wave", "cheer"], [5, 5]
        self.show.send(kind="voice", on=True)
        self.show.run(60)
        shown = [(at, clip) for at, clip in self.show.body.shown if clip != "base_loop"]
        self.assertGreater(len(shown), 5)
        for (at, clip), (then, _) in zip(shown, shown[1:]):
            self.assertAlmostEqual(then - at - pack.lengths[clip], 5, delta=0.01)


SEEDS = range(40)
STEPS = 60  # inputs of each sequence
EVENTS = ("user.greet", "click.single", "session.done", "pat.head", "look.left", "session.thinking")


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


class MotionRuleTest(unittest.TestCase):
    """The motion rules of AGENTS.md (Character behaviour) on random but repeatable inputs: a motion plays its start clip
    before its loop, a missing transition is never replaced by sliding, a loop with an end clip leaves through it, a clip
    that cannot be split finishes before the next starts, and what waited for it starts then."""

    def play(self, pack, seed):
        rng = random.Random(seed)
        show, ops, seated = Show(MotionChooser(pack), lambda play: rng.random() < 0.05), [], False
        for _ in range(STEPS):
            x = rng.random()
            if x < 0.45:
                show.gate, show.attending = rng.choice((None, None, None, "speech", "stage")), rng.choice((False, False, True, None))
                ops.append(("run", rng.uniform(0, 5), show.gate, show.attending))
                show.run(ops[-1][1])
                continue
            if x < 0.65:
                item = {"kind": "event", "key": rng.choice(EVENTS)}
            elif x < 0.77:
                item = {"kind": "intent", "intent": rng.choice(("think", "explain", "idle", "listen", "uncertain")),
                        "state": rng.choice((None, "thinking", "running_tool", "done", "idle")), "display_session": "s"}
            elif x < 0.87:
                item = {"kind": "activity", "activity": rng.choice(("relax", "doze", "idle")), "mood": None}
            elif x < 0.92:
                item = {"kind": "voice", "on": rng.random() < 0.5}
            else:
                item = {"kind": "clause", "intent": "explain"}
            ops.append(item)
            show.send(**item)
        show.gate, show.attending = None, False
        show.send(kind="voice", on=False)
        show.send(kind="intent", intent="idle", state=None, display_session=None)
        show.run(30)
        return show, ops

    def test_each_clip_starts_where_the_motion_rules_let_it_start(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        seen = dict.fromkeys(("loops", "ends", "one_shots", "moves"), 0)
        for seed in SEEDS:
            show, ops = self.play(pack, seed)
            p, broken = show.chooser.pack, []
            for (at, cur), (after, clip) in zip(show.body.shown, show.body.shown[1:]):
                if p.loop(clip) and clip not in p.idle_bases and any(p.next_clip(x) == clip for x in p.rules):
                    seen["loops"] += 1
                    if p.next_clip(cur) != clip:
                        broken.append(("loop without its start", cur, clip))
                if p.posture(cur) != p.start_posture(clip) and not self.authored(p, cur, clip):
                    broken.append(("slid into another stance", cur, clip))
                if p.loop(cur) and cur in p.entries and p.entries[cur].exit:
                    seen["ends"] += 1
                    if clip != p.entries[cur].exit:
                        broken.append(("loop left without its end", cur, clip))
                if not p.loop(cur):
                    seen["one_shots"] += 1
                    if after - at < (p.goes_on_at(cur) or p.lengths[cur]) - 1e-6:
                        broken.append(("one-shot cut", cur, round(after - at, 3), clip))
                seen["moves"] += clip in ("lean_in", "lean_out")
            if show.chooser.asks:
                broken.append(("still waits", show.chooser.asks))
            self.assertEqual(broken, [], f"seed {seed}: {ops}")
        self.assertTrue(all(seen.values()), seen)  # each rule's case came up

    @staticmethod
    def authored(p, frm, clip):
        """A chain step, or a motion-graph edge from frm."""
        e = p.entries.get(frm)
        return p.next_clip(frm) == clip or e is not None and e.exit == clip or clip in p.edges.get(frm, {})


class MotionSettingsTest(unittest.TestCase):
    """The user's action switches, motion overrides and framing."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.root = Path(root)
        self.pack = prefs_pack(self.root)

    def clips(self, show):
        return set(show.run(240))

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

    def test_bust_framing_skips_travel_including_its_lead_in_until_full(self):
        root = prefs_pack(self.root / "travel")

        def metadata(d):
            d["clips"]["glance"]["stance_end"] = "air"
            d["clips"]["crouch"].update(stance_start="stand", stance_end="move")
            d["clips"]["nod"].update(stance_end="move", root_motion={"yaw": [0, 90], "x": [0, 0], "z": [0, 0]})
        edit(root, "interaction/motion-metadata.json", metadata)
        edit(root, "animation/intent-motion-map.json", lambda d: d["clips"]["shrug"].update(next="glance"))
        chooser = MotionChooser(root)
        chooser.set_framing("bust")
        show = Show(chooser)
        clips = self.clips(show)
        self.assertIn("nod", clips)
        self.assertFalse({"glance", "shrug", "crouch"} & clips)
        chooser.set_framing("full")
        self.assertIn("crouch", self.clips(show))

    def test_bust_framing_follows_the_packs_marks(self):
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


if __name__ == "__main__":
    unittest.main()
