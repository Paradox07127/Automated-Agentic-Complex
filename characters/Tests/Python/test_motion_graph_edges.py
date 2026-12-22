"""motion_graph.graph on an authored pack without frames: the edges it writes are the moves the runtime makes."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from agentic_complex_build.motion_graph import graph  # noqa: E402

CLIPS = {  # name -> (length, loop, stance start, stance end, intent-motion-map row)
    "base_loop": (4.0, True, "stand", "stand", {}),
    "relax_loop": (4.0, True, "stand", "stand", {}),
    "nod": (1.0, False, "stand", "stand", {}),
    "fly_start": (1.0, False, "stand", "air", {"next": "fly_loop"}),
    "fly_loop": (2.0, True, "air", "air", {"hold_policy": "while_requested"}),
}


def built(clips=CLIPS, moves=None, meta=None, **sections):
    documents = {
        "animation/intent-motion-map.json": {"crossfade_seconds": 0.25, "clips": {n: r[4] for n, r in clips.items()},
                                             "activities": {"fly": {"*": ["fly_start"]}, "fidget": {"*": ["nod"]}}},
        "animation/motion-bindings.json": {"overview": "base_loop", "relax": "relax_loop", "from_overview": "nod"},
        "interaction/motion-metadata.json": {"clips": {n: {"stance_start": r[2], "stance_end": r[3]}
                                                       for n, r in clips.items()}},
        "palette": {"clips": [{"name": n, "loop": r[1]} for n, r in clips.items()]},
    }
    for move, source in (moves or {}).items():
        documents["interaction/motion-metadata.json"]["clips"][move]["transition_from"] = source
    documents["animation/intent-motion-map.json"].update(sections.pop("mapping", {}))
    documents.update(sections)
    return graph("demo", documents, {n: {"length": r[0], "loop": r[1]} for n, r in clips.items()}, None, {}, meta)


class RestingEdgeTest(unittest.TestCase):
    def test_directed_arrival_preserves_the_idle_chain_switch(self):
        clips = dict(CLIPS, settle=(0.7, False, "stand", "stand", {"next": "base_loop"}))
        chains = built(clips, {"settle": "relax_loop"})["chains"]
        self.assertEqual([step["clip"] for step in chains["base_loop"]], ["base_loop"])
        self.assertEqual([step["clip"] for step in chains["settle"]], ["settle", "base_loop"])
        self.assertNotIn("fly_loop", chains)

    def test_an_air_loop_without_an_exit_has_no_way_down(self):
        """The runtime does not blend her from the air down to her base: no edge stands for that, a note does."""
        doc = built()
        self.assertEqual([(e["from"], e["to"]) for e in doc["edges"] if e["from"] == "fly_loop"], [])

    def test_a_weight_transfer_clip_is_generated(self):
        doc = built(meta={"nod": {"curve_provenance": {"kind": "authored-weight-transfer"}}})
        self.assertEqual({c["name"]: c["origin"] for c in doc["clips"]}["nod"], "generated")

    def test_a_seated_detour_blends_as_the_chooser_plays_it(self):
        """Back to a seat's loop over at least SEAT_RETURN, back to another held loop over at least the detour's own blend; each
        over the pose gap when that takes longer."""
        from agentic_complex_build.motion_graph import RUNTIME
        from motion import chooser
        self.assertEqual([(chooser.f32(cm), chooser.f32(s)) for cm, s in RUNTIME["blend_curve"][0]], chooser.BLEND_CURVE)
        self.assertEqual(set(RUNTIME["excluded_families"][0]), chooser.EXCLUDED_FAMILIES)
        clips = dict(CLIPS, sit_loop=(4.0, True, "sit", "sit", {"hold_policy": "while_requested"}), sit_nod=(1.0, False, "sit", "sit", {}))
        seat = {"interaction/affordance-uses.json": {"uses": [{"id": "chair", "surface": "seat", "loop": "sit_loop"}]}}
        for name, uses, gap, into, back in (("seat", seat, 1.0, 0.5, 0.8), ("seat", seat, 40.0, 0.9, 0.9),
                                            ("held", {}, 1.0, 0.5, 0.5), ("held", {}, 40.0, 0.9, 0.9)):
            with self.subTest(loop=name, gap=gap):
                row = {"start": "sit", "end": "sit", "start_cm": gap, "end_cm": gap}
                doc = built(clips, mapping={"events": {"session.done@sit": {"pool": [{"clip": "sit_nod"}]}}}, **uses, **{
                    "animation/pose-families.json": {"hub": "stand", "bases": {"stand": "base_loop", "sit": "sit_loop"}, "clips": {"sit_nod": row}},
                    "interaction/blend-times.json": {"clips": {"sit_nod": {"blend_in_s": 0.5}}}})
                blends = {(e["from"], e["to"]): e["blend_s"] for e in doc["edges"]}
                self.assertEqual(blends["sit_loop", "sit_nod"], into)
                self.assertEqual(blends["sit_nod", "sit_loop"], back)


class ChainEditExitTest(unittest.TestCase):
    def test_a_new_exit_keeps_the_stance_even_when_the_clip_has_a_next(self):
        """An interrupted clip leaves by its exit, so setting a standing clip's exit to an air loop breaks the stance as setting
        its next would."""
        from agentic_complex_build.motion_import.chain_edit import apply, problems_of
        clips = {n: {"loop": r[1]} for n, r in CLIPS.items()}
        metadata = {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in CLIPS.items()}
        before = {"nod": {"next": "relax_loop"}, "fly_loop": {}}
        for key in ("exit", "next"):
            with self.subTest(key=key):
                entries = {n: dict(e) for n, e in before.items()}
                apply({"op": "set", "clip": "nod", key: "fly_loop"}, entries, {}, clips, {}, set())
                found = problems_of({"clips": entries}, before, metadata, None, [], {}, clips, ({"chains": {}}, {"chains": {}}))
                self.assertIn("stance_breaks:nod>fly_loop", found)

    def test_a_pooled_clip_s_chain_follows_its_source_return_before_its_next(self):
        from agentic_complex_build.motion_families import check_families
        families = {"hub": "stand", "bridges": [], "bases": ["stand"],
                    "clips": {"wave": {"start": "stand", "end": "lean"}, "base_loop": {"start": "stand", "end": "stand"}}}
        mapping = {"clips": {"wave": {"next": "wave"}}}
        self.assertEqual(check_families(families, mapping, {"wave": {"stance_start": "stand"}}, {"wave"}, {"wave": "base_loop"}), {})
        # Without the source return the chain follows next back to wave, which ends leaning.
        with self.assertRaisesRegex(ValueError, "pool_chain_end_off_base:wave"):
            check_families(families, mapping, {"wave": {"stance_start": "stand"}}, {"wave"}, {})


class ChainProposalTest(unittest.TestCase):
    """chain_edit.chain_package on a package of three standing clips, a→b→c, and two loops: game_loop the game's, own_loop imported."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        names = ["a", "b", "c", "game_loop", "own_loop"]
        documents = {
            "presentation.json": {"animation": {"data": [], "palette_contract": {"file": "animation/palette-contract.json"}}},
            "actor/manifest.json": {"clips": [{"name": n, "length": 1.0, "loop": n.endswith("_loop")} for n in names]},
            "animation/palette-contract.json": {"clips": [{"name": n} for n in names]},
            "animation/intent-motion-map.json": {"clips": {"a": {"next": "b"}, "b": {"next": "c"}}},
            "interaction/blend-times.json": {"clips": {}},
            "interaction/motion-metadata.json": {"clips": {n: {"stance_start": "stand", "stance_end": "stand"} for n in names}},
            "animation/actions.json": {"actions": []},
            "interaction/actions.json": {"actions": []},
        }
        for name, document in documents.items():
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text(json.dumps(document), encoding="utf-8")
        self.graph = dict(chains={n: {} for n in names},
                          clips=[{"name": n, "origin": "imported" if n == "own_loop" else "game"} for n in names])

    def chain(self, *edits):
        from agentic_complex_build.motion_import import chain_edit
        package = SimpleNamespace(id="demo", key_text="k", root=self.root, version=1, native_entry={
            "presentation": {"file": "presentation.json"}, "actor_archive": {"file": "actor/manifest.json"}})
        stage = self.root / "stage"
        proposal = dict(schema=chain_edit.SCHEMA, character="demo", package_key="k", edits=list(edits))
        with mock.patch.object(chain_edit, "pack_graph", lambda *a, **k: self.graph):
            try:
                chain_edit.chain_package(package, stage, proposal)
            except chain_edit.Refused as error:
                self.assertFalse(stage.exists())
                return [p["reason"] for p in error.problems]
        return stage

    def test_a_game_clip_keeps_the_game_s_hold_and_blend(self):
        self.assertEqual(self.chain({"op": "set", "clip": "game_loop", "hold": 3.0}), ["game_clip:game_loop"])
        self.assertEqual(self.chain({"op": "blend", "clip": "game_loop", "seconds": 0.5}), ["game_clip:game_loop"])
        self.assertEqual(self.chain({"op": "set", "clip": "game_loop", "hold": None}), ["game_clip:game_loop"])

    def test_an_imported_clip_takes_a_new_hold_and_blend(self):
        stage = self.chain({"op": "set", "clip": "own_loop", "hold": 3.0},
                           {"op": "blend", "clip": "own_loop", "seconds": 0.5})
        motion = json.loads((stage / "animation/intent-motion-map.json").read_text(encoding="utf-8"))
        blends = json.loads((stage / "interaction/blend-times.json").read_text(encoding="utf-8"))
        self.assertEqual(motion["clips"]["own_loop"]["hold_seconds"], 3.0)
        self.assertEqual(blends["clips"]["own_loop"]["blend_in_s"], 0.5)

    def test_inserting_a_clip_the_chain_already_plays_is_a_cycle(self):
        self.assertEqual(self.chain({"op": "insert", "chain": "a", "index": 3, "clip": "b"}), ["cycle:b"])

    def test_append_extends_a_plain_chain_and_after_a_held_loop_leads_on_to_its_exit(self):
        edit = {"op": "insert", "chain": "a", "index": 3, "clip": "game_loop"}
        path = self.root / "animation/intent-motion-map.json"
        plain = path.read_text(encoding="utf-8")
        path.write_text(json.dumps({"clips": {
            "a": {"next": "b"}, "b": {"next": "own_loop"}, "own_loop": {"hold_policy": "while_requested", "exit": "c"}}}), encoding="utf-8")
        clips = json.loads((self.chain(edit) / "animation/intent-motion-map.json").read_text(encoding="utf-8"))["clips"]
        self.assertEqual((clips["own_loop"], clips["game_loop"]), ({"hold_policy": "while_requested", "exit": "game_loop"}, {"next": "c"}))
        shutil.rmtree(self.root / "stage")

        path.write_text(plain, encoding="utf-8")
        stage = self.chain(edit)
        result = json.loads((stage / "animation/intent-motion-map.json").read_text(encoding="utf-8"))
        self.assertEqual(result["clips"]["c"]["next"], "game_loop")

    def edited(self, clips, *edits):
        """The clips' rows the edits write over the rows `clips`, else the refusal's reasons."""
        path = self.root / "animation/intent-motion-map.json"
        path.write_text(json.dumps({"clips": clips}), encoding="utf-8")
        stage = self.chain(*edits)
        if isinstance(stage, list):
            return stage
        self.addCleanup(shutil.rmtree, stage, ignore_errors=True)
        return json.loads((stage / "animation/intent-motion-map.json").read_text(encoding="utf-8"))["clips"]

    def test_what_follows_a_held_loop_is_its_exit_and_the_next_it_had(self):
        held = {"hold_policy": "while_requested"}
        clips = self.edited({"a": {"next": "own_loop"}, "own_loop": dict(held, next="b", exit="b")},
                            {"op": "replace", "chain": "a", "index": 2, "clip": "c"})
        self.assertEqual(clips["own_loop"], dict(held, next="c", exit="c"))

    def test_a_held_loop_placed_in_a_chain_exits_to_what_follows(self):
        held = {"hold_policy": "while_requested"}
        chain = {"a": {"next": "b"}, "b": {"next": "c"}}
        edit = {"op": "replace", "chain": "a", "index": 1, "clip": "own_loop"}
        self.assertEqual(self.edited(dict(chain, own_loop=dict(held, exit="b")), edit)["own_loop"], dict(held, exit="c"))
        self.assertEqual(self.edited(dict(chain, own_loop=dict(held, next="b", exit="b")), edit)["own_loop"], dict(held, next="c", exit="c"))
        placed_last = self.edited({"a": {"next": "b"}, "own_loop": dict(held, next="c", exit="c")}, dict(edit, op="insert", index=2))
        self.assertEqual(placed_last["own_loop"], dict(held, next="c", exit="c"))

    def test_the_segments_after_a_held_loop_are_edited_where_the_graph_shows_them(self):
        held = {"hold_policy": "while_requested"}
        (self.root / "animation/actions.json").write_text(json.dumps({"actions": [{"id": "x", "clips": ["a"], "required_clips": ["own_loop", "b"]}]}),
                                                          encoding="utf-8")
        chain = {"a": {"next": "own_loop"}, "own_loop": dict(held, exit="b")}
        self.assertEqual(self.edited(chain, {"op": "replace", "chain": "a", "index": 2, "clip": "c"}),
                         dict(chain, own_loop=dict(held, exit="c"), c={}))
        row, = json.loads((self.root / "stage/animation/actions.json").read_text(encoding="utf-8"))["actions"]
        self.assertEqual((row["required_clips"], row["duration"]), (["own_loop", "c"], 3.0))
        self.assertEqual(self.edited(dict(chain, b={"next": "c"}), {"op": "insert", "chain": "a", "index": 3, "clip": "game_loop"})["b"],
                         {"next": "game_loop"})

    def test_a_change_the_renderer_refuses_to_load_is_refused(self):
        """The rules of the renderer's motion_graph.cpp read: a package that breaks one does not load."""
        held = {"hold_policy": "while_requested"}
        for rows, edit, reason in (
                ({"own_loop": dict(held, next="b", exit="b")}, {"clip": "own_loop", "next": "c"}, "held_exit:own_loop"),
                ({"own_loop": dict(held, idle_variants=["b"]), "b": {"next": "own_loop"}}, {"clip": "b", "next": "c"}, "variant_return:b"),
                ({"own_loop": dict(held, exit="b"), "game_loop": dict(held, exit="c")}, {"clip": "b", "next": "game_loop"}, "held_reentry:own_loop"),
                ({"own_loop": {"complete_on_enter": True}}, {"clip": "own_loop", "next": "c"}, "resting_loop:own_loop"),
                ({"own_loop": {"complete_on_enter": True}}, {"clip": "own_loop", "hold": 3.0}, "resting_loop:own_loop")):
            with self.subTest(reason=reason, edit=edit):
                self.assertEqual(self.edited(rows, dict(edit, op="set")), [reason])

    def test_a_fault_the_package_already_had_does_not_refuse_an_edit(self):
        faulty = {"own_loop": {"hold_policy": "while_requested", "next": "b", "exit": "c"}}
        self.assertEqual(self.edited(faulty, {"op": "set", "clip": "own_loop", "hold": 3.0})["own_loop"], dict(faulty["own_loop"], hold_seconds=3.0))


if __name__ == "__main__":
    unittest.main()
