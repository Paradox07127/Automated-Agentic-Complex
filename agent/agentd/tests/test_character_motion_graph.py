"""GET /characters/<id>/motion-graph answers the installed pack's animation/motion-graph.json."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from brain.characters import Repository
from character_library import Library
import support
from test_character_binding import BindingCase
from test_character_library import fixture
import test_server as helpers

GRAPH = {"schema": "endfield-motion-graph/v1", "character": "fixture", "crossfade_s": 0.25,
         "groups": [{"id": "base", "title": "基础站姿与桥接", "parent": None}],
         "clips": [{"name": "idle", "loop": True, "length": 1.0, "uses": []}],
         "edges": [{"from": "idle", "to": "idle", "gap": 0.0}], "chains": {"idle": [{"clip": "idle"}]},
         "counts": {"clips": 1, "edges": 1, "chains": 1}}


def with_graph(root, graph):
    """The fixture package source with graph written to animation/motion-graph.json."""
    fixture(root)
    path = root / "animation/motion-graph.json"
    path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes((json.dumps(graph, ensure_ascii=False, indent=2) + "\n").encode())


class MotionGraphRouteTest(BindingCase):
    def install(self, graph):
        source, library = self.state_dir / "source", self.state_dir / "library"
        if graph is None:
            fixture(source)
        else:
            with_graph(source, graph)
        Library(library).install(support.pack(source))
        self.server.characters = Repository(library / "current.json")

    def test_a_graph_that_is_not_json_is_a_conflict(self):
        source, library = self.state_dir / "source", self.state_dir / "library"
        with_graph(source, GRAPH); (source / "animation/motion-graph.json").write_text("{", encoding="utf-8")
        Library(library).install(support.pack(source))
        self.server.characters = Repository(library / "current.json")
        for path in ("/characters/fixture/motion-graph", "/characters/fixture/motion-groups"):
            with self.subTest(path=path):
                status, body = self.request("GET", path)
                self.assertEqual((status, body["error"].split(":")[0]), (409, "invalid_json"))

    def test_only_the_ui_token_reads_it(self):
        self.install(GRAPH)
        for token in (None, helpers.HOOK, helpers.EVENTS):
            self.assertEqual(self.request("GET", "/characters/fixture/motion-graph", token=token),
                             (401, {"error": "unauthorized"}))
        self.assertEqual(self.request("GET", "/characters/fixture/motion-graph", token=support.UI)[0], 200)

    def test_it_tells_whether_the_user_changed_the_chains(self):
        source, library = self.state_dir / "source", Library(self.state_dir / "library")
        with_graph(source, GRAPH)
        name = "animation/intent-motion-map.json"
        (source / name).write_text(json.dumps({"clips": {"idle": {}}}), encoding="utf-8")
        library.install(support.pack(source))
        self.server.characters = Repository(library.root / "current.json")
        self.assertIs(self.request("GET", "/characters/fixture/motion-graph")[1]["chains_edited"], False)
        stage = self.state_dir / "stage"
        (stage / "animation").mkdir(parents=True)
        (stage / name).write_text(json.dumps({"clips": {"idle": {"next": "idle"}}}), encoding="utf-8")
        library.publish_overlay("fixture", stage, built_from=library.package("fixture").key_text)
        self.assertIs(self.request("GET", "/characters/fixture/motion-graph")[1]["chains_edited"], True)


if __name__ == "__main__":
    unittest.main()
