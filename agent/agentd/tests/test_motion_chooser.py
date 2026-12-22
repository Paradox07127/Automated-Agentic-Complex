"""The motion chooser on a small synthetic pack: idle tiers, events and the edges they play on, no-repeat draws and the
five random streams."""
import json
import math
from pathlib import Path
import random
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.chooser import EPS, SEAMLESS_CM, MotionChooser, f32  # noqa: E402

PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a package's motion entries
FRAME = 1 / 60


def replay(chooser, seconds, inputs=()):
    """Inputs at the frame their t_s (from now) rounds up to, then the frame's tick; the choices made."""
    inputs, made = sorted(inputs, key=lambda i: i["t_s"]), []
    for n in range(round(seconds * 60)):
        while inputs and math.ceil(inputs[0]["t_s"] * 60 - 1e-6) <= n:
            made += chooser.send(inputs.pop(0))
        made += chooser.tick(FRAME)
    return made


class ChooserTest(unittest.TestCase):
    def test_a_clip_the_manifest_lacks_is_never_drawn(self):
        self.assertNotIn("ghost", {c["clip"] for c in replay(MotionChooser(PACK), 240)})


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


SEEDS = (*range(40), 1664)  # 1664: a request waits while a path's bridge plays
STEPS = 60  # inputs of each sequence
SETTLE = 20 * 60  # quiet frames after them, in which what waits for her free body starts
EVENTS = ("user.greet", "click.single", "session.done", "pat.head", "look.left", "session.thinking")


HELD_CLIPS = {  # name -> (length, loop, intent-motion-map row, motion metadata row)
    "doze_start": (1.0, False, {"next": "doze_loop", "exit": "doze_end"}, {}),
    "doze_loop": (2.0, True, {"hold_policy": "while_requested", "exit": "doze_end"}, {}),
    "doze_end": (1.0, False, {}, {}),
    "rise": (1.5, False, {"next": "base_loop"}, {"transition_from": "relax_loop"}),
}


def acting_pack(root):
    """transitions_pack where the session's thinking and the relax activity draw the muse chain (a start, a loop and an
    end clip), the session's tool and the doze activity the doze chain (a start, a loop held while asked for and its
    exit, all in the relax family), rise a directed move from relax_loop to base_loop, and the intent `uncertain` maps
    to sit_sp, a seated clip that no leg from standing reaches."""
    pack = transitions_pack(root)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["events"]["session.thinking"] = {"pool": [{"clip": "muse_start"}], "interrupt": "mid"}
        m["events"]["session.tool"] = {"pool": [{"clip": "doze_start"}], "interrupt": "mid"}
        m["activities"] = {"relax": {"*": ["muse_start"]}, "doze": {"*": ["doze_start"]}}
        m["clips"]["sit_sp"]["intents"] = ["uncertain"]
        m["clips"].update({n: r[2] for n, r in HELD_CLIPS.items()})
    edit("animation/intent-motion-map.json", motion_map)
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in HELD_CLIPS.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in HELD_CLIPS.items()))
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": "stand", "stance_end": "stand", **r[3]} for n, r in HELD_CLIPS.items()}))
    edit("animation/pose-families.json", lambda d: d["clips"].update(
        {n: {"start": "relax", "end": "dialog" if n == "rise" else "relax", "start_cm": 0, "end_cm": 0}
         for n in HELD_CLIPS}))
    return pack


class Sequence:
    """One seed's random inputs to a chooser, held back as Spatial holds them: an intent, the Director's activity or a
    sit goes in once no path's move blends and what plays is a loop or played out, a stand after a sit on the base the
    renderer stood her up on; admit refuses a choice now and then at once. Each clip the playhead starts is kept with
    what played then, the clip the chooser leaves for it, the moves over a pose gap noted for it, whether it is a loop
    the renderer cut before and the events whose clips that call drew."""

    def __init__(self, pack, seed):
        self.rng, self.chooser = random.Random(seed), MotionChooser(pack)
        self.ops, self.starts, self.queued, self.seated = [], [], [], False
        self.fresh, self.handing, self.notes, self.cut, self.plans = set(), set(), [], set(), set()
        c = self.chooser
        play, note = c._play, c._note_blend
        transition = play.transition

        def started(clip, duration, start_time=None):
            if play.target != clip and (play.active != clip or play.target is not None):
                cur = play.target or play.active
                self.starts.append({"op": self.ops[-1], "active": play.active, "time": play.time, "target": play.target,
                                    "fresh": cur in self.fresh, "handing": cur in self.handing, "clip": clip,
                                    "from": c._leaving(), "noted": self.notes, "again": clip in self.cut,
                                    "drawn": [tag[1] for tag in c._draws.values() if tag[0] == "event"]})
                self.notes, self.cut = [], self.cut - {clip}
                self.fresh.add(clip)
            return transition(clip, duration, start_time)

        def noted(frm, clip, fa, fb, gap, blend):
            self.notes.append((frm, clip, blend))
            return note(frm, clip, fa, fb, gap, blend)
        play.transition, c._note_blend = started, noted

    def frame(self):
        """A new frame: what started before it played; a path's bridge (but a directed move, which plays to its end)
        and the seat's enter hand over within their last crossfade."""
        c = self.chooser
        self.fresh.clear()
        self.handing = {x for x in (c.bridging and c.bridging[0] not in c.pack.landings and c.bridging[0],
                                    c._seat and c._seat.enter) if x}

    def free(self):
        c, p = self.chooser, self.chooser.pack
        clip, time, blend = c.playhead()
        return not c.moving and blend is None and (p.loop(clip) or time >= f32((p.goes_on_at(clip) or p.lengths[clip])
                                                                               - EPS))

    def receipt(self, choices):
        """Admit's answer to the last choice: now and then refused busy at once, else often taken. Only a plan no
        earlier call named is refused: refused() puts the playhead back only from a start of the plan's own call."""
        if not choices:
            return
        plan, x = choices[-1]["plan"], self.rng.random()
        fresh = plan not in self.plans
        self.plans.update(choice["plan"] for choice in choices)
        if x < 0.1 and fresh:
            self.ops.append(("refused", plan))
            self.chooser.refused(plan, "busy")
        elif x < 0.7:
            self.chooser.commit(plan)

    def send(self, item):
        if item["kind"] in ("intent", "activity", "sit"):
            self.queued.append(item)
        else:
            self.receipt(self.chooser.send(item))
        while self.queued and self.free():
            self.receipt(self.chooser.send(self.queued.pop(0)))

    def interrupt(self, clip, resume=False):
        """The renderer left what the chooser chose for clip; a chain's loop cut so is kept until it starts again."""
        c, p = self.chooser, self.chooser.pack
        if p.loop(c.current) and any(p.next_clip(x) == c.current for x in p.rules):
            self.cut.add(c.current)
        c.interrupt(clip, 0.0, resume)

    def play(self):
        c, r, p = self.chooser, self.rng, self.chooser.pack
        for _ in range(STEPS):
            x = r.random()
            if x < 0.45:
                n, gate, attending = r.randint(1, 180), r.choice((None, None, None, "speech", "stage")), \
                    r.choice((False, False, True, None))
                self.ops.append(("tick", n, gate, attending))
                for _ in range(n):
                    self.frame()
                    self.receipt(c.tick(FRAME, gate, attending=attending))
                    while self.queued and self.free():
                        self.receipt(c.send(self.queued.pop(0)))
                continue
            self.frame()
            if x < 0.65:
                item = {"kind": "event", "key": r.choice(EVENTS)}
            elif x < 0.73:
                item = {"kind": "intent", "intent": r.choice(("think", "explain", "idle", "listen", "uncertain")),
                        "state": r.choice((None, "thinking", "running_tool", "idle"))}
            elif x < 0.8:
                item = {"kind": "activity", "activity": r.choice(("relax", "doze", "idle")), "mood": None}
            elif x < 0.87:
                item, self.seated = {"kind": "stand" if self.seated else "sit"}, not self.seated
            elif x < 0.94:
                item = {"kind": "voice", "on": r.random() < 0.5}
            else:  # the renderer's base layer left what the chooser chose for one of her bases, also coming back
                item = {"kind": "interrupt", "clip": r.choice(sorted(p.idle_bases | p.families.base_clips)),
                        "resume": r.random() < 0.3}
            self.ops.append(item)
            if item["kind"] == "interrupt":
                self.interrupt(item["clip"], item["resume"])
                continue
            if item["kind"] == "stand":
                self.interrupt(p.normal)
            self.send(item)
        self.ops.append(("tick", SETTLE, None, False))
        for _ in range(SETTLE):
            self.frame()
            c.tick(FRAME)
        return self


class MotionRuleTest(unittest.TestCase):
    """The motion rules of AGENTS.md (Character behaviour) on random but repeatable input sequences: a motion plays its
    start clip before its loop, also after the renderer cut it, a missing transition is never replaced by sliding (a
    blend to another place without a path is noted), a clip that cannot be split finishes before the next starts, and
    what waited for it starts then. A failure names its seed; Sequence(acting_pack(root), seed).play() replays it."""

    def test_each_clip_starts_where_the_motion_rules_let_it_start(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        seen = {"loops": 0, "again": 0, "skipped": 0, "noted": 0, "moves": 0, "user": 0}
        for seed in SEEDS:
            s = Sequence(pack, seed).play()
            c = s.chooser
            p, f = c.pack, c.pack.families
            bases = p.idle_bases | f.base_clips | {p.relax, p.normal}
            broken = []
            for st in s.starts:
                clip, cur, frm = st["clip"], st["target"] or st["active"], st["from"]
                leaving = [x for x in (st["active"], st["target"]) if x]
                # the user's own event, which cuts at once, drew a clip in the call that starts this one
                user = any(c._urgent(key) for key in st["drawn"])
                # a chain's loop that is no base starts after a clip before it in its chain, also one cut before
                before = [x for x in p.rules if p.next_clip(x) == clip]
                if p.loop(clip) and clip not in bases and before:
                    seen["loops"] += 1
                    seen["again"] += st["again"]
                    if not set(leaving) & set(before):
                        broken.append(("loop without its start", leaving, clip))
                # a clip starts in the stance she is in, or an authored clip or edge from what she plays carries her
                if not any(p.posture(x) == p.start_posture(clip) or self.authored(p, x, clip) for x in leaving):
                    broken.append(("slid into another stance", leaving, clip))
                # a start away from the place she leaves, over a pose gap, is authored or is a blend noted in `blends`
                gap = f.gap_cm(frm, clip)
                if c._family(frm) != c._start_family(clip) and gap is not None and gap > SEAMLESS_CM \
                        and not self.authored(p, frm, clip):
                    seen["noted"] += 1
                    if (frm, clip) not in {(a, b) for a, b, blend in st["noted"] if blend is not None}:
                        broken.append(("slid to another place unnoted", frm, clip, round(gap, 1)))
                seen["moves"] += clip in p.landings
                # a one-shot plays out (a path's bridge or her seat's enter to its last crossfade) but for the user
                end = p.goes_on_at(cur) or p.lengths[cur]
                played = st["target"] is None and st["time"] >= f32(end - (p.crossfade if st["handing"] else 0) - EPS)
                if not p.loop(cur) and not played and not st["fresh"]:
                    seen["user"] += user
                    if not user:
                        broken.append(("one-shot cut", cur, round(st["time"], 3), clip))
            seen["skipped"] += sum(1 for b in s.chooser.blends if b["skipped"])
            # what waited for a one-shot, a bridge or a move to play out starts once her body is free
            if c.pending is not None and not c._body_busy():
                broken.append(("still waits", c.pending, c.playhead()))
            self.assertEqual(broken, [], f"seed {seed}: {s.ops}")
        self.assertTrue(all(seen.values()), seen)  # each rule's case came up

    @staticmethod
    def authored(p, frm, clip):
        """A chain step, a motion-graph edge from frm or from the base of its family, or a move with a landing."""
        e, base = p.entries.get(frm), p.families.bases.get(p.families.family(frm))
        return p.next_clip(frm) == clip or e is not None and (e.exit == clip or clip in (e.idle_variants or [])) \
            or clip in p.edges.get(frm, {}) or clip in p.edges.get(base, {}) \
            or clip in {via for (source, _), via in p.moves.items() if source == frm} or p.landings.get(frm) == clip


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

    def test_a_pick_the_renderer_rejected_after_it_was_sent_is_undone(self):
        chooser = MotionChooser(PACK)
        pick = self.first_pick(chooser)
        chooser.commit(pick["plan"])
        replay(chooser, 0.5)
        chooser.refused(pick["plan"], "busy", "base_loop", 0.0)
        self.assertDrawsAsUntouched(chooser)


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

    def test_an_off_chain_s_start_clip_is_never_chosen(self):
        self.assertIn("shrug", self.clips(MotionChooser(self.pack)))
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_motion_overrides({"shrug": False, "to_relax": False, "nope": False}, {}, {}),
                         [{"kind": "chain", "key": "nope", "reason": "unknown_chain"},
                          {"kind": "chain", "key": "to_relax", "reason": "required"}])
        clips = self.clips(chooser)
        self.assertNotIn("shrug", clips)
        self.assertIn("nod", clips)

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


class RestSpellTest(unittest.TestCase):
    """While a session works the Director alternates think and relax: under relax she plays her idle tiers as if idle,
    under think the session's pool."""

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


class EventKeysTest(unittest.TestCase):
    """agentd owns the event keys and their play rules; a pack only fills their pools."""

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

    def test_a_run_of_clicks_reacts_once_and_the_next_run_again(self):
        clicks = [1, 4, 7, 10, 13, 18.5, 19, 19.5]  # a click run of 12 s, a stop of 5.5 s, a new run
        choices = replay(MotionChooser(self.pack), 25, [{"kind": "event", "key": "click.repeat", "t_s": t}
                                                        for t in clicks])
        self.assertEqual(self.picks(choices, "click.repeat"), [(1.0, "click.repeat"), (18.5, "click.repeat")])


if __name__ == "__main__":
    unittest.main()
