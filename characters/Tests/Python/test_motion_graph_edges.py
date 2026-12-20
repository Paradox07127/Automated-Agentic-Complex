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


def built(clips=CLIPS, moves=None):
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
    return graph("demo", documents, {n: {"length": r[0], "loop": r[1]} for n, r in clips.items()}, None, {})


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

    def test_an_imported_clip_takes_a_new_hold_and_blend(self):
        stage = self.chain({"op": "set", "clip": "own_loop", "hold": 3.0},
                           {"op": "blend", "clip": "own_loop", "seconds": 0.5})
        motion = json.loads((stage / "animation/intent-motion-map.json").read_text(encoding="utf-8"))
        blends = json.loads((stage / "interaction/blend-times.json").read_text(encoding="utf-8"))
        self.assertEqual(motion["clips"]["own_loop"]["hold_seconds"], 3.0)
        self.assertEqual(blends["clips"]["own_loop"]["blend_in_s"], 0.5)

    def test_inserting_a_clip_the_chain_already_plays_is_a_cycle(self):
        self.assertEqual(self.chain({"op": "insert", "chain": "a", "index": 3, "clip": "b"}), ["cycle:b"])

    def test_a_clip_goes_on_the_end_of_a_chain_that_ends_on_a_plain_clip(self):
        stage = self.chain({"op": "insert", "chain": "a", "index": 3, "clip": "game_loop"})
        self.assertTrue((stage / "animation/intent-motion-map.json").is_file())

    def test_nothing_goes_past_a_held_loop_the_chain_leaves_by_its_exit(self):
        """The chain shown goes on from the held loop's exit, so a clip after the loop is not on the end of it."""
        (self.root / "animation/intent-motion-map.json").write_text(json.dumps({"clips": {
            "a": {"next": "b"}, "b": {"next": "own_loop"}, "own_loop": {"hold_policy": "while_requested", "exit": "c"}}}), encoding="utf-8")
        self.assertEqual(self.chain({"op": "insert", "chain": "a", "index": 3, "clip": "game_loop"}), ["bad_index"])


if __name__ == "__main__":
    unittest.main()
