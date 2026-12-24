"""chain_edit on an authored package: what an edit of a motion chain writes, and what it refuses."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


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
        self.shipped = documents
        for name, document in documents.items():
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text(json.dumps(document), encoding="utf-8")
        self.graph = dict(chains={n: {} for n in names},
                          clips=[{"name": n, "origin": "imported" if n == "own_loop" else "game"} for n in names])

    def chain(self, *edits):
        from agentic_complex_build.motion_import import chain_edit
        package = SimpleNamespace(id="demo", key_text="k", root=self.root, version=1, shipped=self.shipped.get, native_entry={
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

    def test_an_imported_clip_takes_a_new_hold(self):
        stage = self.chain({"op": "set", "clip": "own_loop", "hold": 3.0})
        motion = json.loads((stage / "animation/intent-motion-map.json").read_text(encoding="utf-8"))
        self.assertEqual(motion["clips"]["own_loop"]["hold_seconds"], 3.0)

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
        rows = json.loads((stage / "animation/intent-motion-map.json").read_text(encoding="utf-8"))["clips"]
        shutil.rmtree(stage)
        return rows

    def test_chains_reached_edit_by_edit_are_put_back_together(self):
        stances = {"b": ("stand", "sit"), "game_loop": ("sit", "sit"), "own_loop": ("sit", "sit"), "c": ("sit", "stand")}
        metadata = {"clips": {n: {"stance_start": start, "stance_end": end} for n, (start, end) in stances.items()}}
        (self.root / "interaction/motion-metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
        shipped = {"a": {"next": "b"}, "b": {"next": "c"}}
        rows = shipped
        for op, clip in (("insert", "game_loop"), ("replace", "own_loop")):
            rows = self.edited(rows, {"op": op, "chain": "a", "index": 2, "clip": clip})
        # game_loop, which nothing leads to now, still sits down on c: its chain alone does not come back to where it starts.
        self.assertEqual(rows["game_loop"], {"next": "c"})
        state = [{"op": "set", "clip": clip, "next": row["next"]} for clip, row in rows.items() if row != shipped.get(clip)]
        self.assertEqual(self.edited(shipped, *state), ["no_return:game_loop"])
        self.assertEqual(self.edited(shipped, {"op": "restore"}, *state), rows)

    def test_a_change_the_renderer_refuses_to_load_is_refused(self):
        """The rules of the renderer's motion_graph.cpp read: a package that breaks one does not load."""
        held = {"hold_policy": "while_requested"}
        insert = lambda chain, clip: {"op": "insert", "chain": chain, "index": 1, "clip": clip}
        for rows, edit, reason in (
                ({"own_loop": dict(held, next="b", exit="b")}, {"op": "set", "clip": "own_loop", "next": "c"}, "held_exit:own_loop"),
                ({"own_loop": dict(held, idle_variants=["b"]), "b": {"next": "own_loop"}}, insert("b", "c"), "variant_return:b"),
                ({"own_loop": dict(held, exit="b"), "game_loop": dict(held, exit="c")}, insert("b", "game_loop"), "held_reentry:own_loop"),
                ({"own_loop": {"complete_on_enter": True}}, insert("own_loop", "c"), "resting_loop:own_loop"),
                ({"own_loop": {"complete_on_enter": True}}, {"op": "set", "clip": "own_loop", "hold": 3.0}, "resting_loop:own_loop")):
            with self.subTest(reason=reason, edit=edit):
                self.assertEqual(self.edited(rows, edit), [reason])


if __name__ == "__main__":
    unittest.main()
