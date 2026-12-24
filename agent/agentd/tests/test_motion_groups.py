"""GET /characters/<id>/motion-groups and /motion-graph on the demo pack."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import support  # noqa: F401
from motion.chooser import EVENT_RULES, MotionChooser  # noqa: E402
from motion.edits import MotionEdits  # noqa: E402
from infra.schema import problems  # noqa: E402
from test_c6_fixtures import schema  # noqa: E402
import test_spatial  # noqa: E402

GRAPH = {"schema": "endfield-motion-graph/v1", "character": "hero", "edges": [], "clips": [], "chains": {}, "poses": {}}


def groups_pack(root):
    """The demo pack in root as `hero`, with a `blink` and a motion graph."""
    pack = Path(root) / "hero"
    shutil.copytree(test_spatial.PACK, pack)
    test_spatial.add_clips(pack, {"blink": (1.0, False, "stand", "stand", {"interruptible": True})})
    test_spatial.edit(pack, "presentation.json", lambda d: d.update(id="hero"))
    (pack / "animation/motion-graph.json").write_text(json.dumps(GRAPH), encoding="utf-8")
    return pack


class MotionGroupsRouteTest(test_spatial.ServerCase):
    def setUp(self):
        super().setUp()
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.pack = groups_pack(self.root)
        self.server.motion_edits = MotionEdits(self.root / "edits")
        self.server.characters = SimpleNamespace(package=lambda cid: SimpleNamespace(id=cid, root=self.pack, key_text="hero@1", native_entry={}))

    def test_the_click_pool_is_the_one_a_click_draws_from(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            blink={"reviewed": True, "contexts": ["click.single"], "weight": 1}))
        chooser = MotionChooser(self.pack)
        _, body = self.request("GET", "/characters/hero/motion-groups")
        shown = [row["clip"] for row in body["pools"]["click.single"]["pack"]]
        self.assertEqual(shown, [clip for clip, _ in chooser.pool("click.single")])
        self.assertNotIn("blink", shown)

    def test_every_pool_a_motion_can_join_is_listed_also_one_her_package_leaves_empty(self):
        status, body = self.request("GET", "/characters/hero/motion-groups")
        self.assertEqual((status, list(problems(schema("motion-groups.json"), body))), (200, []))
        self.assertLessEqual({*EVENT_RULES, "idle.t1"}, body["pools"].keys())
        empty = [key for key, pool in body["pools"].items() if not pool["pack"]]
        self.assertTrue(empty)
        self.assertEqual(body["pools"][empty[0]]["posture"], "stand")

    def test_the_graph_is_drawn_under_the_user_s_links_and_names_them(self):
        self.assertEqual(self.request("GET", "/characters/hero/motion-graph")[1]["chain_links"], {})
        self.server.motion_edits.put_links("hero", {"wave": {"next": "blink", "exit": None}, "nod": {"hold_seconds": 2}})
        asked = []
        def drawn(package, links):
            asked.append(links)
            return {**GRAPH, "chains": {"wave": []}}
        with mock.patch("character.motion_graph_routes.motion_graph", drawn):
            body = self.request("GET", "/characters/hero/motion-graph")[1]
        links = self.server.motion_edits.links("hero")
        self.assertEqual((body["chains"], body["chain_links"], asked), ({"wave": []}, links, [links]))

    def test_an_imported_dance_is_no_motion_of_hers(self):
        dance, own = "imported_vmd_short", {"name": "wave"}
        test_spatial.add_clips(self.pack, {dance: (8.0, False, "stand", "stand", {"interruptible": True})})
        test_spatial.edit(self.pack, "animation/actions.json", lambda d: d["actions"].append(
            {"id": "mmd_short", "section": "idle", "clips": [dance]}))
        graph = {**GRAPH, "clips": [own, {"name": dance}], "chains": {"wave": [], dance: []}, "poses": {"wave": {}, dance: {}}}
        test_spatial.edit(self.pack, "animation/motion-graph.json", lambda d: d.update(graph))
        chooser = MotionChooser(self.pack)
        chooser.set_action_switches({})
        self.assertNotIn("mmd_short", chooser.switches)
        body = self.request("GET", "/characters/hero/motion-graph")[1]
        self.assertEqual((body["clips"], body["chains"], body["poses"]), ([own], {"wave": []}, {"wave": {}}))


if __name__ == "__main__":
    unittest.main()
