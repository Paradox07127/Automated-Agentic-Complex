"""chain_edit on an authored package: what an edit of a motion chain changes of her links, and what it refuses."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

NOTHING_DRAWN = {"events": {}, "idle_tiers": [], "motion_library": {}, "activities": {}, "speech_gestures": {"interval_seconds": [180, 360]}}


class ChainProposalTest(unittest.TestCase):
    """chain_edit.change on a package of three standing clips, a→b→c, and two loops: game_loop the game's, own_loop imported,
    and hub_loop, the base loop she stands in."""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        names = ["a", "b", "c", "game_loop", "own_loop", "hub_loop"]
        documents = {
            "presentation.json": {"id": "demo", "interaction": {"data": []}, "animation": {
                "data": [{"file": "animation/pose-families.json"}], "palette_contract": {"file": "animation/palette-contract.json"}}},
            "actor/manifest.json": {"clips": [{"name": n, "length": 1.0, "loop": n.endswith("_loop")} for n in names]},
            "animation/palette-contract.json": {"clips": [{"name": n, "loop": n.endswith("_loop")} for n in names]},
            "animation/supplemental-clips.json": {"clips": []},
            "animation/intent-motion-map.json": {**NOTHING_DRAWN, "clips": {"a": {"next": "b"}, "b": {"next": "c"}}},
            "animation/motion-bindings.json": {"overview": "hub_loop", "relax": "hub_loop", "from_overview": "hub_loop"},
            "animation/pose-families.json": {"schema": "endfield-pose-families/v1", "hub": "dialog", "bases": {"dialog": "hub_loop"},
                                             "bridges": {}, "clips": {}},
            "interaction/blend-times.json": {"clips": {}},
            "interaction/motion-metadata.json": {"clips": {n: {"stance_start": "stand", "stance_end": "stand"} for n in names}},
            "animation/actions.json": {"actions": []},
            "interaction/actions.json": {"actions": []},
        }
        self.shipped = documents
        for name, document in documents.items():
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text(json.dumps(document), encoding="utf-8")
        self.graph = dict(edges=[], chains={n: {} for n in names},
                          clips=[{"name": n, "origin": "imported" if n == "own_loop" else "game"} for n in names])
        (self.root / "animation/motion-graph.json").write_text(json.dumps(self.graph), encoding="utf-8")

    def package(self):
        return SimpleNamespace(id="demo", key_text="k", root=self.root, version=1, native_entry={
            "presentation": {"file": "presentation.json"}, "actor_archive": {"file": "actor/manifest.json"}},
            resolve=lambda entry: self.root / entry["file"])

    def change(self, links, *edits):
        """The links after edits, else the refusal's reasons."""
        from agentic_complex_build.motion_import import chain_edit
        with mock.patch.object(chain_edit, "graph", lambda *a: self.graph):
            try:
                return chain_edit.change(self.package(), links, list(edits))
            except chain_edit.Refused as error:
                return [p["reason"] for p in error.problems]

    def test_an_imported_clip_takes_a_new_hold_and_the_package_s_own_value_is_no_change(self):
        self.assertEqual(self.change({}, {"op": "set", "clip": "own_loop", "hold": 3.0}), {"own_loop": {"hold_seconds": 3.0}})
        self.assertEqual(self.change({"own_loop": {"hold_seconds": 3.0}}, {"op": "set", "clip": "own_loop", "hold": None}), {})
        self.assertEqual(self.change({}, {"op": "set", "clip": "game_loop", "hold": 3.0}), ["game_clip:game_loop"])

    def test_the_links_edits_start_from_are_not_checked_again_and_those_that_wait_for_a_clip_stay(self):
        stances = {"b": ("stand", "sit"), "game_loop": ("sit", "sit"), "own_loop": ("sit", "sit"), "c": ("sit", "stand")}
        metadata = {"clips": {n: {"stance_start": start, "stance_end": end} for n, (start, end) in stances.items()}}
        (self.root / "interaction/motion-metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
        links = {"gone": {"next": "b"}, "c": {"exit": "gone"}}
        for op, clip in (("insert", "game_loop"), ("replace", "own_loop")):
            links = self.change(links, {"op": op, "chain": "a", "index": 2, "clip": clip})
        # game_loop, which nothing leads to now, still sits down on c: its chain alone does not come back to where it starts.
        self.assertEqual(links, {"gone": {"next": "b"}, "c": {"exit": "gone"}, "b": {"next": "own_loop"},
                                 "game_loop": {"next": "c"}, "own_loop": {"next": "c"}})
        self.assertEqual(self.change(links, {"op": "set", "clip": "own_loop", "hold": 2}), {**links, "own_loop": {"next": "c", "hold_seconds": 2}})

    def test_a_link_that_a_new_version_of_her_package_closes_into_a_cycle_waits(self):
        """agentd leaves it out as long as her package leads the other way; a change made meanwhile may not delete it."""
        links = {"b": {"next": "a"}, "own_loop": {"hold_seconds": 3}}
        self.assertEqual(self.change(links, {"op": "set", "clip": "own_loop", "hold": 4}), {"b": {"next": "a"}, "own_loop": {"hold_seconds": 4}})
        # Of two that agentd would leave out together the one made now counts.
        self.assertEqual(self.change(links, {"op": "insert", "chain": "a", "index": 1, "clip": "game_loop"}),
                         {"own_loop": {"hold_seconds": 3}, "a": {"next": "game_loop"}, "game_loop": {"next": "b"}})
        self.assertEqual(self.change(links, {"op": "insert", "chain": "a", "index": 2, "clip": "game_loop"}),
                         {"own_loop": {"hold_seconds": 3}, "b": {"next": "game_loop"}, "game_loop": {"next": "c"}})

    def test_a_link_to_a_clip_that_is_gone_stays_when_another_of_its_clip_goes(self):
        """A new version has no clip gone and leads own_loop on to b; the edit ends the cycle that left own_loop's hold out."""
        clips = {"own_loop": {"next": "c"}, "c": {"next": "b"}}
        (self.root / "animation/intent-motion-map.json").write_text(json.dumps({**NOTHING_DRAWN, "clips": clips}), encoding="utf-8")
        links = {"b": {"next": "own_loop"}, "own_loop": {"next": "gone", "hold_seconds": 3}}
        kept = self.change(links, {"op": "replace", "chain": "own_loop", "index": 2, "clip": "game_loop"})
        self.assertEqual(kept["own_loop"], {"next": "gone"})
        self.assertEqual(kept["c"], {"next": "game_loop"})

    def test_a_clip_that_would_be_no_motion_of_its_own_any_more_is_not_taken(self):
        """The renderer refuses an action row whose first clip starts no chain."""
        from agentic_complex_build.motion_import import chain_edit
        rows = {"actions": [{"id": "sway", "clips": ["own_loop"]}]}
        (self.root / "animation/actions.json").write_text(json.dumps(rows), encoding="utf-8")
        edits = [{"op": "insert", "chain": "a", "index": 3, "clip": clip} for clip in ("own_loop", "game_loop", "b")]
        self.assertEqual(chain_edit.taken(self.package(), {}, edits), [False, True, False])
        self.assertEqual([self.change({}, edit) for edit in edits],
                         [["chain_key_lost:own_loop"], {"c": {"next": "game_loop"}}, ["cycle:b"]])

    def test_inserting_a_clip_the_chain_already_plays_is_a_cycle(self):
        self.assertEqual(self.change({}, {"op": "insert", "chain": "a", "index": 3, "clip": "b"}), ["cycle:b"])

    def test_append_extends_a_plain_chain_and_after_a_held_loop_leads_on_to_its_exit(self):
        edit = {"op": "insert", "chain": "a", "index": 3, "clip": "game_loop"}
        self.assertEqual(self.change({}, edit), {"c": {"next": "game_loop"}})
        self.assertEqual(self.edited({"a": {"next": "b"}, "b": {"next": "own_loop"}, "own_loop": {"hold_policy": "while_requested", "exit": "c"}}, edit),
                         {"own_loop": {"exit": "game_loop"}, "game_loop": {"next": "c"}})

    def edited(self, clips, *edits):
        path = self.root / "animation/intent-motion-map.json"
        path.write_text(json.dumps({**NOTHING_DRAWN, "clips": clips}), encoding="utf-8")
        return self.change({}, *edits)

    def test_a_change_the_renderer_refuses_to_load_is_refused(self):
        """The rules of the renderer's motion_graph.cpp read: a package that breaks one does not load."""
        held = {"hold_policy": "while_requested"}
        insert = lambda chain, clip: {"op": "insert", "chain": chain, "index": 1, "clip": clip}
        for rows, edit, reason in (
                ({"own_loop": dict(held, idle_variants=["b"]), "b": {"next": "own_loop"}}, insert("b", "c"), "variant_return:b"),
                ({"own_loop": dict(held, exit="b"), "game_loop": dict(held, exit="c")}, insert("b", "game_loop"), "held_reentry:own_loop"),
                ({"own_loop": {"complete_on_enter": True}}, insert("own_loop", "c"), "resting_loop:own_loop"),
                ({}, insert("hub_loop", "c"), "resting_loop:hub_loop"),
                ({"own_loop": {"complete_on_enter": True}}, {"op": "set", "clip": "own_loop", "hold": 3.0}, "resting_loop:own_loop")):
            with self.subTest(reason=reason, edit=edit):
                self.assertEqual(self.edited(rows, edit), [reason])


if __name__ == "__main__":
    unittest.main()
