"""Proposed pool members for the clips a pack does not draw, and GET /characters/<id>/motion-groups, on the demo pack with
one hand-made clip per rule kind."""
import io
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from api.handler import Handler  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from motion.groups import propose  # noqa: E402
import support  # noqa: E402
from test_c6_fixtures import mismatches  # noqa: E402

PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"
FIXTURES = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "fixtures"
# name -> (length, loop, stance start, stance end, next, the graph group)
ADDED = {
    "hero_battle_stance": (2.0, True, "stand", "stand", None, "unwired"),  # an exclusion rule
    "hero_dialog_single_bow": (2.0, False, "stand", "stand", None, "unwired"),  # a token rule
    "hero_dialog_single_kneel": (2.0, False, "stand", "floor", None, "unwired"),  # a token rule, no return
    "hero_dialog_single_sitnod": (2.0, False, "sit", "sit", None, "unwired"),  # a token rule, to the sit tier
    "sway_loop": (3.0, True, "stand", "stand", None, "unwired"),  # a loop in the idle stance
    "blink": (1.0, False, "stand", "stand", None, "unwired"),  # a short standing one-shot
    "pose_start": (1.0, False, "stand", "stand", "pose_hold", "unwired"),  # a start/loop/end chain
    "pose_hold": (2.0, True, "stand", "stand", "pose_end", "unwired"),
    "pose_end": (1.0, False, "stand", "stand", None, "unwired"),
    "long_kneel": (6.0, False, "stand", "stand", None, "unwired"),  # no rule
    "hero_surprise": (6.0, False, "stand", "stand", None, "unwired"),  # a meaning word, reaction keys
    "hero_sit_think": (3.0, True, "sit", "sit", None, "unwired"),  # meaning words on a seated clip
    "hero_battle_wave": (2.0, False, "stand", "stand", None, "unwired"),  # a meaning word an exclusion rule beats
}
DEMO_GROUPS = {"base_loop": "base", "relax_loop": "base", "to_relax": "base", "point": "speech", "sit_enter": "seat",
               "sit_loop": "seat", "think_loop": "session.thinking", "pat_react": "click", "look_left": "click",
               "tap": "click", "wave": "click", "cheer": "session.done"}


def groups_pack(root):
    """The demo pack in root as `hero`, with the ADDED clips, a sit idle tier of sit_loop and a hand-made motion graph."""
    pack = Path(root) / "hero"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        for name, (_, _, _, _, nxt, _) in ADDED.items():
            m["clips"][name] = {"interruptible": True, **({"next": nxt} if nxt else {})}
        m["clips"]["pose_hold"]["hold_seconds"] = 2.0
        m["idle_tiers"].append({"after_s": [5, 10], "stance": "sit", "pool": [{"clip": "sit_loop"}]})
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in ADDED.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in ADDED.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in ADDED.items()}))
    edit("presentation.json", lambda d: (d.update(id="hero"), d["animation"]["data"].append({"file": "animation/motion-graph.json"})))
    manifest = json.loads((pack / "actor" / "manifest.json").read_text(encoding="utf-8"))["clips"]
    groups = dict(DEMO_GROUPS, **{n: r[5] for n, r in ADDED.items()})
    members = {"relax_loop", "pose_hold", "pose_end"}
    graph = {"schema": "endfield-motion-graph/v1", "character": "hero",
             "clips": [{"name": c["name"], "group": groups.get(c["name"], "idle"), "loop": c["loop"],
                        "length_s": c["length"]} for c in manifest],
             "chains": {c["name"]: [{"clip": c["name"]}] for c in manifest if c["name"] not in members}}
    (pack / "animation" / "motion-graph.json").write_text(json.dumps(graph), encoding="utf-8")
    return pack, graph


class ProposeTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack, self.graph = groups_pack(root)
        self.chooser = MotionChooser(self.pack)

    def test_a_handoff_is_not_suggested_as_a_random_gesture(self):
        metadata = self.pack / "interaction/motion-metadata.json"
        order = self.pack / "animation/intent-motion-map.json"
        doc = json.loads(metadata.read_text(encoding="utf-8"))
        doc["clips"]["blink"]["transition_from"] = "base_loop"
        metadata.write_text(json.dumps(doc), encoding="utf-8")
        doc = json.loads(order.read_text(encoding="utf-8"))
        doc["clips"]["blink"]["next"] = "nod"
        order.write_text(json.dumps(doc), encoding="utf-8")
        out = propose(MotionChooser(self.pack).pack, self.graph)
        self.assertIn({"clip": "blink", "reason": "wired"}, out["excluded"])
        self.assertFalse(any(r["clip"] == "blink" for pool in out["pools"].values() for r in pool["proposal"]))

    def test_a_click_key_lists_the_context_clips_the_chooser_draws(self):
        order = self.pack / "animation/intent-motion-map.json"
        doc = json.loads(order.read_text(encoding="utf-8"))
        doc["events"]["click.head"] = {"pool": [{"clip": "tap"}], "interrupt": "user"}
        doc.setdefault("motion_library", {})["pat_react"] = {"reviewed": True, "contexts": ["click.head"],
                                                             "context_weights": {"click.head": 3}}
        order.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(self.pack)
        out = propose(chooser.pack, self.graph)
        self.assertEqual(out["pools"]["click.head"]["pack"], [{"clip": "pat_react", "weight": 3}])
        self.assertEqual(chooser.pool("click.head"), [("pat_react", 3)])

    def test_every_proposal_passes_the_chooser_s_pool_check(self):
        out = propose(self.chooser.pack, self.graph)
        for key, pool in out["pools"].items():
            rows = pool["pack"] + [{"clip": r["clip"], "weight": r["weight"]} for r in pool["proposal"]]
            self.assertEqual(self.chooser.set_motion_overrides({}, {key: rows}, {}), [], key)


class MotionGroupsRouteTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack, self.graph = groups_pack(root)
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI, events_token="events-token")
        self.addCleanup(self.server.server_close)
        self.server.server_port = 48810
        self.server.character = "hero"
        self.server.spatial.use_motion(MotionChooser(self.pack))

    def request(self, path, token=support.UI):
        auth = "" if token is None else f"Authorization: Bearer {token}\r\n"
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile = io.BytesIO(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\n{auth}\r\n".encode())
        handler.wfile = io.BytesIO()
        handler.handle_one_request()
        headers, body = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(body)

    def test_the_body_matches_the_c6_fixture(self):
        loose = json.loads((FIXTURES / "loose-fields.json").read_text(encoding="utf-8"))
        fixture = json.loads((FIXTURES / "motion-groups.json").read_text(encoding="utf-8"))
        body = self.request("/characters/hero/motion-groups")[1]
        self.assertEqual(mismatches(fixture, body, loose["nullable"].get("motion-groups.json", []),
                                    loose["free_keys"].get("motion-groups.json", [])), [])

    def test_a_switch_that_drops_the_chooser_mid_request_does_not_fail_it(self):
        from observation.spatial import Spatial
        chooser = self.server.spatial.chooser
        with mock.patch.object(Spatial, "chooser", create=True, new_callable=mock.PropertyMock, side_effect=[chooser, None]):
            self.assertEqual(self.request("/characters/hero/motion-groups"), (200, propose(chooser.pack, self.graph)))


if __name__ == "__main__":
    unittest.main()
