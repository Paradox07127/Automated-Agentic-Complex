import json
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


def replay(chooser, seconds):
    """The choices made over seconds of frames."""
    return [c for _ in range(round(seconds * 60)) for c in chooser.tick(FRAME)]


class ChooserTest(unittest.TestCase):
    def test_a_clip_the_manifest_lacks_is_never_drawn(self):
        self.assertNotIn("ghost", {c["clip"] for c in replay(MotionChooser(PACK), 240)})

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
                    self.assertTrue(replay(MotionChooser(pack), 60))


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
                chooser = MotionChooser(armed_pack(tempfile.mkdtemp(dir=self.root)))
                replay(chooser, 1)
                self.assertTrue(chooser.offers("guard"))
                chooser.handle_intent("idle", state, "s" if state else None)
                chooser.set_activity("guard")
                replay(chooser, 30)
                self.assertEqual(chooser.current, "armed_loop")
                chooser.set_activity("idle")
                self.assertIn("stow", [c["clip"] for c in replay(chooser, 6)])

    def test_a_guard_without_a_weapon_in_hand_is_not_offered(self):
        self.assertFalse(MotionChooser(armed_pack(self.root, shown=0)).offers("guard"))


class PoseFamilyTest(unittest.TestCase):
    def test_a_move_that_is_not_urgent_leaves_a_loop_through_its_end_clip(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = families_pack(root)
        for item in ({"kind": "sit"}, {"kind": "event", "key": "user.greet"}):
            with self.subTest(item["kind"]):
                chooser = MotionChooser(pack)
                replay(chooser, 1)
                chooser.report_playhead("muse_loop", 0.5)
                self.assertEqual([(c["clip"], c["why"]) for c in chooser.send(item)],
                                 [("muse_end", "next of muse_loop")])
                start = chooser.t_s
                [after] = replay(chooser, 1.5)
                self.assertEqual(after["clip"], "sit_enter" if item["kind"] == "sit" else "wave")
                self.assertGreaterEqual(after["t_s"] - start, 1.0 - FRAME)  # muse_end plays out first



SEEDS = (*range(40), 1664)  # 1664: a request waits while a path's bridge plays
STEPS = 60  # inputs of each sequence
SETTLE = 20 * 60  # quiet frames after them, in which what waits for her free body starts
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
        chooser, out = MotionChooser(self.pack), []
        replay(chooser, 1)
        chooser.send({"kind": "sit", "act": act})
        for _ in range(seconds * 60):
            chooser.tick(FRAME)
            if chooser.seated:
                clip = chooser.playhead()[0]
                if not out or out[-1][0] != clip:
                    out.append([clip, 0])
                out[-1][1] += FRAME
        return out

    def test_a_reading_sit_shows_the_reading_clip_and_nothing_cuts_it(self):
        clips = self.held("read", 600)
        self.assertEqual([c for c, _ in clips[:2]], ["sit_loop", "sit_read"])
        reads = [s for c, s in clips[:-1] if c == "sit_read"]
        self.assertGreater(len(reads), 3)
        self.assertTrue(all(19 <= s <= 66 for s in reads), reads)
        self.assertGreater(sum(reads), 300)

    def test_an_act_without_a_clip_of_hers_leaves_her_own_seated_clips(self):
        self.assertNotIn("sit_sp", [c for c, _ in self.held("still", 120)])
        self.assertIn("sit_sp", [c for c, _ in self.held("tea", 120)])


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


class MotionSettingsTest(unittest.TestCase):
    """The user's action switches, motion overrides and framing."""

    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.root = Path(root)
        self.pack = prefs_pack(self.root)

    def clips(self, chooser):
        return {c["clip"] for c in replay(chooser, 240)}

    def test_a_switched_off_action_s_clips_are_never_chosen(self):
        self.assertIn("nod", self.clips(MotionChooser(self.pack)))
        chooser = MotionChooser(self.pack)
        self.assertEqual(chooser.set_action_switches({"idle_nod": False, "no_such_row": False}), [])
        self.assertFalse(chooser.switches["idle_nod"])
        clips = self.clips(chooser)
        self.assertNotIn("nod", clips)
        self.assertTrue({"shrug", "stretch"} <= clips, clips)
        chooser.set_action_switches({})
        self.assertIn("nod", self.clips(chooser))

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
                sent = chooser.send(said[section]) if section in said else []
                chosen = [c["clip"] for c in sent + replay(chooser, 240)]
                self.assertFalse(clips & set(chosen))
                # one start for each idle interval at most, none each frame
                self.assertLess(len(chosen), 60)
                self.assertEqual(chooser.current, chooser.pack.overview)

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
        clips = self.clips(chooser)
        self.assertIn("nod", clips)
        self.assertFalse({"glance", "shrug", "crouch"} & clips)
        chooser.set_framing("full")
        self.assertIn("crouch", self.clips(chooser))

    def test_bust_framing_follows_the_packs_marks(self):
        root = prefs_pack(self.root / "marks")

        def metadata(d):
            d["clips"]["stretch"].update(stance_end="move", fits_bust=True)
            d["clips"]["nod"]["fits_bust"] = False
        edit(root, "interaction/motion-metadata.json", metadata)
        edit(root, "animation/intent-motion-map.json", lambda d: d["clips"]["shrug"].update(next="nod"))
        chooser = MotionChooser(root)
        chooser.set_framing("bust")
        clips = self.clips(chooser)
        self.assertIn("stretch", clips)
        self.assertFalse({"nod", "shrug"} & clips)


if __name__ == "__main__":
    unittest.main()
