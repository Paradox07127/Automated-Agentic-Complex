"""GET /characters/<id>/motion-groups on the demo pack with hand-made clips."""
import json
from pathlib import Path
import shutil
import tempfile
import unittest

import support
from motion.chooser import MotionChooser  # noqa: E402
from infra.schema import problems  # noqa: E402
from test_c6_fixtures import schema  # noqa: E402
import test_spatial  # noqa: E402

HOLD = {"interruptible": True}
ADDED = {  # test_motion_chooser.add_clips' rows, one for each kind of group the route answers
    "hero_battle_stance": (2.0, True, "stand", "stand", HOLD),  # an exclusion rule
    "hero_dialog_single_kneel": (2.0, False, "stand", "floor", HOLD),  # a token rule, no return
    "hero_dialog_single_sitnod": (2.0, False, "sit", "sit", HOLD),  # a token rule, to the sit tier
    "sway_loop": (3.0, True, "stand", "stand", HOLD),  # a loop in the idle stance
    "blink": (1.0, False, "stand", "stand", HOLD),  # a short standing one-shot
    "pose_start": (1.0, False, "stand", "stand", {**HOLD, "next": "pose_hold"}),  # a start/loop/end chain
    "pose_hold": (2.0, True, "stand", "stand", {**HOLD, "next": "pose_end", "hold_seconds": 2.0}),
    "pose_end": (1.0, False, "stand", "stand", HOLD),
    "long_kneel": (6.0, False, "stand", "stand", HOLD),  # no rule
    "hero_surprise": (6.0, False, "stand", "stand", HOLD),  # a meaning word, reaction keys
    "hero_battle_wave": (2.0, False, "stand", "stand", HOLD),  # a meaning word an exclusion rule beats
}


def groups_pack(root):
    """The demo pack in root as `hero`, with the ADDED clips, a sit idle tier of sit_loop and a motion graph they are
    not wired in."""
    pack = Path(root) / "hero"
    shutil.copytree(test_spatial.PACK, pack)
    test_spatial.add_clips(pack, ADDED)
    test_spatial.edit(pack, "presentation.json", lambda d: d.update(id="hero"))
    test_spatial.edit(pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"].append(
        {"after_s": [5, 10], "stance": "sit", "pool": [{"clip": "sit_loop"}]}))
    clips = json.loads((pack / "actor/manifest.json").read_text(encoding="utf-8"))["clips"]
    (pack / "animation/motion-graph.json").write_text(json.dumps({
        "schema": "endfield-motion-graph/v1", "character": "hero", "edges": [],
        "clips": [{"name": c["name"], "group": "unwired" if c["name"] in ADDED else "idle", "loop": c["loop"],
                   "length_s": c["length"]} for c in clips],
        "chains": {c["name"]: [{"clip": c["name"]}] for c in clips if c["name"] not in ("relax_loop", "pose_hold", "pose_end")}}),
        encoding="utf-8")
    return pack


class MotionGroupsRouteTest(test_spatial.ServerCase):
    def test_the_click_pool_is_the_one_a_click_draws_from(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = groups_pack(root)
        test_spatial.edit(pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            blink={"reviewed": True, "contexts": ["click.single"], "weight": 1}))
        chooser = MotionChooser(pack)
        self.server.character = "hero"
        self.server.spatial.use_motion(chooser)
        _, body = self.request("GET", "/characters/hero/motion-groups")
        shown = [row["clip"] for row in body["pools"]["click.single"]["pack"]]
        self.assertEqual(shown, [clip for clip, _ in chooser.pool("click.single")])
        self.assertNotIn("blink", shown)

    def test_the_body_fits_the_c6_schema(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.server.character = "hero"
        self.server.spatial.use_motion(MotionChooser(groups_pack(root)))
        status, body = self.request("GET", "/characters/hero/motion-groups")
        self.assertEqual((status, list(problems(schema("motion-groups.json"), body))), (200, []))
        places = {row["clip"]: (row["reason"],) for row in body["excluded"]}
        places.update((clip, ("unclassified",)) for clip in body["unclassified"])
        for pool in ("idle.t1", "idle.t2"):
            places.update((row["clip"], (pool, row["why"])) for row in body["pools"][pool]["proposal"])
            places.update((row["clip"], (pool, row["reason"])) for row in body["pools"][pool]["rejected"])
        self.assertEqual({clip: places.get(clip) for clip in ADDED}, {
            "hero_battle_stance": ("battle",), "hero_battle_wave": ("battle",),
            "hero_dialog_single_kneel": ("idle.t1", "no_return"), "sway_loop": ("idle.t1", "no_return"),
            "hero_dialog_single_sitnod": ("idle.t2", "token:dialog_single"),
            "pose_start": ("idle.t1", "no_return"), "pose_hold": ("in_chain",), "pose_end": ("in_chain",),
            "long_kneel": ("unclassified",), "blink": None, "hero_surprise": None})
        self.assertEqual({row["clip"] for row in body["pools"]["click.single"]["rejected"]}, {"blink", "hero_surprise"})


if __name__ == "__main__":
    unittest.main()
