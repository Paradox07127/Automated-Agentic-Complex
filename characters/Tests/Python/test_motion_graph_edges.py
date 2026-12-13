"""motion_graph.graph on an authored pack without frames: the edges it writes are the moves the runtime makes."""
from pathlib import Path
import sys
import unittest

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

    def test_a_standing_clip_that_rests_goes_back_to_her_bases(self):
        edges = {(e["from"], e["to"]): e["kinds"] for e in built()["edges"]}
        self.assertEqual(edges[("nod", "base_loop")], ["end"])

    def test_an_air_loop_without_an_exit_has_no_way_down_and_says_so(self):
        """The runtime does not blend her from the air down to her base: no edge stands for that, a note does."""
        doc = built()
        self.assertEqual([(e["from"], e["to"]) for e in doc["edges"] if e["from"] == "fly_loop"], [])
        self.assertIn("fly_loop: a chain rests in air with no exit back to standing", doc["unmapped"])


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


if __name__ == "__main__":
    unittest.main()
