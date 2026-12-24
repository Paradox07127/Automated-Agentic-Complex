"""GET /characters/<id>/motion-graph on the demo pack."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import support  # noqa: F401
from fake_body import Show  # noqa: E402
from motion.chooser import EVENT_RULES, MotionChooser  # noqa: E402
from motion.edits import MotionEdits  # noqa: E402
from test_motion_chooser import armed_pack  # noqa: E402
import test_spatial  # noqa: E402

GRAPH = {"schema": "endfield-motion-graph/v1", "character": "hero", "edges": [], "clips": [], "chains": {}}


class MotionEditorTest(test_spatial.ServerCase):
    def setUp(self):
        super().setUp()
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.pack = self.root / "hero"
        shutil.copytree(test_spatial.PACK, self.pack)
        test_spatial.add_clips(self.pack, {"blink": (1.0, False, "stand", "stand", {"interruptible": True})})
        test_spatial.edit(self.pack, "presentation.json", lambda d: d.update(id="hero"))
        self.graph()
        self.titles = {}
        self.server.motion_edits = MotionEdits(self.root / "edits")
        self.server.characters = SimpleNamespace(motion_titles=lambda cid: self.titles, package=lambda cid: SimpleNamespace(
            id=cid, root=self.pack, key_text="hero@1", native_entry={}))

    def graph(self, **fields):
        (self.pack / "animation/motion-graph.json").write_text(json.dumps({**GRAPH, **fields}), encoding="utf-8")

    def read(self):
        status, body = self.request("GET", "/characters/hero/motion-graph")
        self.assertEqual(status, 200)
        return body

    def pools(self):
        return {pool["key"]: pool for pool in self.read()["pools"]}

    def test_the_click_pool_is_the_one_a_click_draws_from(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            blink={"reviewed": True, "contexts": ["click.single"], "weight": 1}))
        shown = {row["clip"]: row["weight"] for row in self.pools()["click.single"]["clips"]}
        self.assertEqual(shown, dict(MotionChooser(self.pack).pool("click.single")))
        self.assertNotIn("blink", shown)

    def test_a_pool_of_the_motion_library_that_no_event_draws_from_is_shown_empty(self):
        event = next(key for key in EVENT_RULES if key not in MotionChooser(self.pack).pack.events)
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            blink={"reviewed": True, "contexts": [event], "weight": 1}))
        self.assertEqual(self.pools()[event]["clips"], [])

    def test_an_activity_shows_the_motions_she_begins_it_with_and_apart_those_she_goes_into_from_one_she_holds(self):
        self.pack = armed_pack(self.root)
        self.graph()
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: (
            m["activities"].update(guard={"*": ["draw", "wave"]}, fidget={"happy": ["draw"], "*": ["draw"]}),
            m["motion_library"].update({clip: {"reviewed": True, "contexts": [context], "weight": 2} for clip, context in (
                ("tap", "activity.guard"), ("nod", "activity.fidget"))})))
        shown = {key: [row["clip"] for row in pool["clips"]] for key, pool in self.pools().items()}
        self.assertEqual({key: shown.get(key) for key in ("guard", "fidget", "fidget_held")},
                         {"guard": ["draw"], "fidget": ["draw"], "fidget_held": ["nod"]})
        show = Show(MotionChooser(self.pack))
        for name in ("guard", "fidget") * 6:
            show.send(kind="activity", activity=name)
            show.run(20)
            show.chooser.fidget()
            show.run(9)
            show.send(kind="activity", activity="idle")
            show.run(9)
        drawn = {(play.pool, play.clip) for play in show.plays if play.pool and play.pool.startswith("activity.")}
        self.assertEqual(drawn, {("activity.guard", "draw"), ("activity.fidget", "draw"), ("activity.fidget", "nod")})

    def test_every_event_a_motion_can_answer_is_listed(self):
        self.assertLessEqual({*EVENT_RULES, "idle.t1"}, self.pools().keys())

    def test_what_a_chain_leads_on_to_is_shown_where_it_starts_under_the_name_the_user_gave(self):
        click = next(iter(dict(MotionChooser(self.pack).pool("click.single"))))
        clips = [{"name": name} for name in (click, "blink")]
        self.graph(clips=clips, chains={click: [{"clip": click}, {"clip": "blink"}]})
        action = {"id": "blink_row", "name": "Blink", "clips": ["blink"], "group": "idle"}
        test_spatial.edit(self.pack, "animation/actions.json", lambda d: d["actions"].append(action))
        shown = {clip["name"]: clip for clip in self.read()["clips"]}
        self.assertEqual((shown["blink"]["group"], shown["blink"]["title"]), (shown[click]["group"], "Blink"))
        self.titles = {"blink_row": "Wink"}
        self.assertEqual(self.read()["clips"][1]["title"], "Wink")

    def test_the_parts_an_older_package_wrote_into_its_graph_say_nothing(self):
        clip = {"name": "blink", "length_s": 1.0}
        self.graph(clips=[clip])
        now = self.read()
        self.graph(clips=[{**clip, "group": "click", "uses": [{"type": "event", "key": "click.single", "active": True}]}],
                   groups=[{"id": "click", "title": "x"}])
        old = self.read()
        self.assertEqual((old["pools"], old["clips"][0]["group"]), (now["pools"], now["clips"][0]["group"]))

    def test_the_graph_is_drawn_under_the_user_s_links_and_names_them(self):
        self.assertEqual(self.read()["chain_links"], {})
        self.server.motion_edits.put_links("hero", {"wave": {"next": "blink", "exit": None}, "nod": {"hold_seconds": 2}})
        asked = []
        def drawn(package, links):
            asked.append(links)
            return {**GRAPH, "chains": {"wave": []}}
        with mock.patch("character.routes.motion_graph", drawn):
            body = self.read()
        links = self.server.motion_edits.links("hero")
        self.assertEqual((body["chains"], body["chain_links"], asked), ({"wave": []}, links, [links]))


if __name__ == "__main__":
    unittest.main()
