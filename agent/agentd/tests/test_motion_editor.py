"""GET /characters/<id>/motion-graph on the demo pack."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace
from unittest import mock

import support  # noqa: F401
from fake_body import Show  # noqa: E402
from motion.chooser import EVENT_RULES, MotionChooser  # noqa: E402
from motion.edits import MotionEdits  # noqa: E402
from test_motion_chooser import armed_pack  # noqa: E402
import test_spatial  # noqa: E402

LONG = "long_" * 13  # 65 bytes: more than the renderer takes for a clip's name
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
        self.titles, self.imported, self.look = {}, {}, None  # look: the id of the imported model she wears
        self.server.motion_edits = MotionEdits(self.root / "edits")
        package = lambda cid: SimpleNamespace(id=cid, root=self.pack, key_text="hero@1", resolve=lambda entry: self.pack / entry["file"], native_entry={
            "presentation": {"file": "presentation.json"}, "actor_archive": {"file": "actor/manifest.json"}})  # noqa: E731
        self.server.characters = SimpleNamespace(motion_titles=lambda cid: self.titles, tabled_motions=lambda cid: self.imported,
                                                 package=package, body=lambda cid: package(self.look or cid))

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

    def test_an_activity_shows_the_motions_she_draws_for_it(self):
        self.pack = armed_pack(self.root)
        self.graph()
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: (
            m["activities"].update(guard={"*": ["draw", "wave"]}, fidget={"happy": ["draw"], "*": ["draw"]}),
            m["motion_library"].update({clip: {"reviewed": True, "contexts": [context], "weight": 2} for clip, context in (
                ("tap", "activity.guard"), ("nod", "activity.fidget"))})))
        shown = {key: [row["clip"] for row in pool["clips"]] for key, pool in self.pools().items()}
        self.assertEqual({key: shown.get(key) for key in ("guard", "fidget")},
                         {"guard": ["draw"], "fidget": ["nod", "draw"]})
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

    def test_each_list_stands_under_what_the_user_does_or_sees_when_she_draws_from_it(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: (
            m["activities"].update(welcome_back={"*": ["wave"]}, relax={"*": ["nod"]}),
            m["motion_library"].update(blink={"reviewed": True, "contexts": ["talk.happy", "intent.greet"], "weight": 1})))
        scenes = {key: pool["scene"] for key, pool in self.pools().items()}
        wanted = {"you": ("click.head", "pat.head", "pinch.cheek", "user.greet", "user.hover", "look.left", "drag.lift", "character.enter"),
                  "talk": ("talk.happy", "intent.greet", "present.snap"), "work": ("session.tool", "session.thinking@sit", "session.stale"),
                  "idle": ("idle.t1", "rest.sleep@sit", "relax"), None: ("welcome_back",)}
        self.assertEqual({scene: {key for key in keys if scenes[key] == scene} for scene, keys in wanted.items()},
                         {scene: {*keys} for scene, keys in wanted.items()})

    def test_a_motion_comes_with_what_her_package_says_of_it(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            nod={"name": "Nod", "description": "Her head goes down once.", "tags": ["head"]}))
        test_spatial.edit(self.pack, "animation/actions.json", lambda d: d["actions"].append(
            {"id": "waves", "name": "Wave", "clips": ["wave"], "description": "One hand up.", "tags": ["单手", "平板"]}))
        self.graph(clips=[{"name": c} for c in ("nod", "wave", "blink")], chains={c: [{"clip": c}] for c in ("nod", "wave", "blink")})
        self.assertEqual({c["name"]: (c["note"], c["tags"], c["prop"]) for c in self.read()["clips"]},
                         {"nod": ("Her head goes down once.", ["head"], False), "wave": ("One hand up.", ["单手", "平板"], True), "blink": ("", [], False)})

    def test_every_event_a_motion_can_answer_is_listed_and_none_whose_list_she_never_reads(self):
        answered = {*EVENT_RULES, "idle.t1"} - {"click.chest", "click.waist"}
        self.assertEqual({*answered} - self.pools().keys(), set())
        self.assertEqual({"click.chest", "click.waist"} & self.pools().keys(), set())
        test_spatial.edit(self.pack, "animation/motion-bindings.json", lambda d: d.update(roles={"lift_start": "nod", "lift_end": "wave"}))
        self.assertEqual(answered - self.pools().keys(), {"drag.lift", "drag.land"}, "she is picked up with the two alone")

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

    def test_a_motion_it_offers_for_a_pool_is_one_she_draws_there_and_the_others_come_with_a_reason(self):
        test_spatial.add_clips(self.pack, {
            "lounge_loop": (2.0, True, "sit", "sit", {"hold_policy": "while_requested"}), "sip": (1.0, False, "sit", "sit", {}),
            "stroll": (1.0, False, "stand", "stand", {}), "flop": (1.0, False, "stand", "floor", {}),
            "adrift": (1.0, False, "stand", "stand", {}), "astray": (1.0, False, "stand", "stand", {}),
            "hum_start": (1.0, False, "stand", "stand", {"next": "hum_loop"}), "hum_loop": (1.0, True, "stand", "stand", {}),
            "settle": (1.0, False, "stand", "stand", {"next": "sway_loop"}), "sway_loop": (1.0, True, "stand", "stand", {}),
            LONG: (1.0, False, "stand", "stand", {}), "before_long": (1.0, False, "stand", "stand", {"next": LONG})})
        test_spatial.edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update(
            {**{c: d["clips"]["nod"] for c in ("blink", "flop", "hum_start", "hum_loop", "settle", "sway_loop", LONG, "before_long")},
             **{c: {**d["clips"]["nod"], "start": "other"} for c in ("adrift", "astray")}}))
        test_spatial.edit(self.pack, "interaction/motion-metadata.json", lambda d: d["clips"]["settle"].update(transition_from="nod"))
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0]["pool"].append({"clip": "astray"}))
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["events"].update(
            {"session.thinking@sit": {"pool": [{"clip": "sip"}], "interrupt": "mid"},
             "user.greet": {"pool": [{"clip": "stroll"}, {"clip": "blink"}], "interrupt": "mid"}}))
        starts = [r["name"] for r in json.loads((self.pack / "actor/manifest.json").read_text(encoding="utf-8"))["clips"]]
        self.graph(clips=[{"name": c} for c in starts], chains={c: [{"clip": c}] for c in starts})
        body, chooser = self.read(), MotionChooser(self.pack)
        for pool in (p for p in body["pools"] if p["kind"] != "activity"):
            refused = body["refusals"][pool["refusals"]]
            for clip in starts:
                left_out = chooser.set_motion_overrides({pool["key"]: [{"clip": clip, "weight": 1}]}, {})
                self.assertEqual([(a["clip"], a["reason"]) for a in left_out], [(clip, refused[clip])] if clip in refused else [])
        of = {p["key"]: body["refusals"].get(p.get("refusals")) for p in body["pools"]}
        # What her package has her draw she draws, and goes on to once the user changes that list.
        own = {p["key"]: {e["clip"]: e["weight"] for e in p["clips"]} for p in body["pools"] if "refusals" in p}
        self.assertEqual({key: [c for c in clips if c in of[key]] for key, clips in own.items()}, {**dict.fromkeys(own, []), "idle.t1": ["astray"]})
        self.assertEqual(chooser.set_motion_overrides({"user.greet": [{"clip": c, "weight": 2} for c in own["user.greet"]]}, {}), [])
        self.assertEqual(dict(chooser.pool("user.greet")), {"stroll": 2, "blink": 2})
        self.assertEqual({c: of["idle.t1"].get(c) for c in ("blink", "stroll", "flop", "sip")},
                         {"blink": None, "stroll": "no_return", "flop": "no_return", "sip": "stance_mismatch"})
        # As she stands idle she takes no motion she has no way into, her package's own neither.
        self.assertEqual({c: of["idle.t1"].get(c) for c in ("adrift", "astray")}, dict.fromkeys(("adrift", "astray"), "excluded_family"))
        # What the renderer plays by itself begins with the clip it is given: a loop with a start of its own is offered by that.
        self.assertEqual({c: of["click.single"].get(c) for c in ("hum_start", "hum_loop", "sway_loop")},
                         {"hum_start": None, "hum_loop": "stance_mismatch", "sway_loop": None})
        for key in ("click.single", "idle.t1", "session.done"):
            self.assertEqual({c: of[key].get(c) for c in (LONG, "before_long")}, dict.fromkeys((LONG, "before_long"), "unknown_clip"))
        # Her seat gives way to no loop that is held until it is asked to end.
        self.assertEqual({c: of["session.thinking@sit"].get(c) for c in ("sip", "lounge_loop")}, {"sip": None, "lounge_loop": "no_return"})

    def test_a_clip_only_inside_another_chain_still_carries_its_pool_refusal(self):
        test_spatial.add_clips(self.pack, {"flop": (1.0, False, "stand", "floor", {})})
        test_spatial.edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update(flop=d["clips"]["nod"]))
        self.graph(clips=[{"name": "nod"}, {"name": "flop"}], chains={"nod": [{"clip": "nod"}, {"clip": "flop"}]})
        body = self.read()
        idle = next(p for p in body["pools"] if p["key"] == "idle.t1")
        self.assertEqual(body["refusals"][idle["refusals"]].get("flop"), "no_return")

    def test_a_clip_without_an_action_is_named_by_its_description_else_after_the_motion_it_is_part_of(self):
        parts = ("purr_start", "purr_loop", "purr_end")
        test_spatial.add_clips(self.pack, {**{c: (1.0, c == "purr_loop", "stand", "stand", {}) for c in parts},
                                           "over": (1.0, False, "stand", "stand", {"next": "blink"}), **{c: (1.0, False, "stand", "stand", {}) for c in ("lone", "hum", "SourceUI_hum")}})
        test_spatial.edit(self.pack, "interaction/motion-metadata.json", lambda d: d["clips"]["over"].update(transition_from="nod"))
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            purr_start={"name": "Purr", "phase": "start"}, nod={"name": "Slow nod"}, SourceUI_hum={"name": "Hum"}))
        test_spatial.edit(self.pack, "animation/actions.json", lambda d: d["actions"].extend([
            {"id": "blink_row", "name": "Blink", "clips": ["blink"]}, {"id": "nods", "name": "Nods", "clips": ["nod", "wave"]}]))
        chains = {"purr_start": parts, "over": ("over", "blink"), "blink": ["blink"], "nod": ["nod"], "wave": ["wave"], "lone": ["lone"]}
        self.graph(clips=[{"name": c, "loop": c == "purr_loop"} for c in (*parts, "over", "blink", "nod", "wave", "lone", "hum")],
                   chains={start: [{"clip": c} for c in clips] for start, clips in chains.items()})
        named = lambda: {c["name"]: (c["title"], c["part"]) for c in self.read()["clips"]}  # noqa: E731
        self.assertEqual(named(), {"purr_start": ("Purr", None), "purr_loop": ("Purr", "loop"), "purr_end": ("Purr", "end"),
                                   "over": ("Slow nod → Blink", None), "blink": ("Blink", None), "nod": ("Slow nod", None),
                                   "wave": ("Nods", None), "lone": ("lone", None), "hum": ("Hum", None)})
        self.titles = {"nods": "Yes"}
        self.assertEqual(named()["nod"], ("Yes", None))

    def test_two_motions_of_one_name_say_which_part_starts_them(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            nod={"name": "Sit", "phase": "start"}, wave={"name": "Sit", "phase": "loop"}, blink={"name": "Sit", "phase": "single"}))
        self.graph(clips=[{"name": c} for c in ("nod", "wave", "blink")], chains={c: [{"clip": c}] for c in ("nod", "wave", "blink")})
        self.assertEqual([(c["title"], c["part"]) for c in self.read()["clips"]], [("Sit", "start"), ("Sit", "loop"), ("Sit", None)])

    def test_motions_of_one_name_are_numbered_with_the_parts_that_are_named_after_them(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["motion_library"].update(
            nod={"name": "Fidget"}, wave={"name": "Fidget"}, stroll={"name": "Walk"}))
        self.graph(clips=[{"name": c} for c in ("nod", "blink", "wave", "stroll")],
                   chains={"nod": [{"clip": "nod"}, {"clip": "blink"}], "wave": [{"clip": "wave"}], "stroll": [{"clip": "stroll"}]})
        self.assertEqual([(c["title"], c["part"]) for c in self.read()["clips"]],
                         [("Fidget · 1", None), ("Fidget · 1", "end"), ("Fidget · 2", None), ("Walk", None)])

    def test_only_what_the_user_had_made_is_theirs(self):
        self.graph(clips=[{"name": c, "origin": origin} for c, origin in (("nod", "generated"), ("blink", "generated"), ("wave", "imported"))])
        self.imported = {"kept": {"action": "blink_row", "clip": "blink"}}
        self.assertEqual({c["name"]: c["origin"] for c in self.read()["clips"]}, {"nod": "game", "blink": "generated", "wave": "imported"})

    def test_what_the_user_does_to_her_is_not_among_what_she_does_idle(self):
        groups = {key: pool["group"] for key, pool in self.pools().items()}
        for key in ("pat.head", "pinch.cheek", "pinch.annoyed", "user.greet", "user.hover"):
            self.assertEqual(groups[key], "click", key)
        self.assertEqual((groups["present.snap"], groups["idle.t1"]), ("speech", "idle"))

    def test_the_parts_an_older_package_wrote_into_its_graph_say_nothing(self):
        clip = {"name": "blink", "length_s": 1.0}
        self.graph(clips=[clip])
        now = self.read()
        self.graph(clips=[{**clip, "group": "click", "uses": [{"type": "event", "key": "click.single", "active": True}]}],
                   groups=[{"id": "click", "title": "x"}])
        old = self.read()
        self.assertEqual((old["pools"], old["clips"][0]["group"]), (now["pools"], now["clips"][0]["group"]))

    def test_the_graph_and_the_edits_it_offers_are_under_the_user_s_links_whatever_body_she_wears(self):
        self.assertEqual(self.read()["chain_links"], {})
        self.server.motion_edits.put_links("hero", {"wave": {"next": "blink", "exit": None}, "nod": {"hold_seconds": 2}})
        links, self.look, asked = self.server.motion_edits.links("hero"), "hero-look", []
        def answer(what):
            def answered(package, links, *_):
                asked.append((package.id, links))
                return what
            return answered
        with mock.patch("character.routes.motion_graph", answer({**GRAPH, "character": "hero-look", "chains": {"wave": []}})), \
                mock.patch("character.routes.edits_taken", answer([True])):
            body = self.read()
            fits = self.request("POST", f"/characters/{body['character']}/motion-graph/fits",
                                {"package_key": body["package_key"], "edits": [{"op": "insert", "chain": "wave", "index": 1, "clip": "nod"}]})
        self.assertEqual((body["chains"], body["chain_links"], fits), ({"wave": []}, links, (200, {"taken": [True]})))
        self.assertEqual(asked, [("hero-look", links)] * 2)

    def test_a_motion_she_draws_that_only_another_leads_to_is_a_chain_of_its_own(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0].update(pool=[{"clip": "blink"}]))
        test_spatial.edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update(blink=d["clips"]["nod"]))
        self.graph(clips=[{"name": "nod", "length_s": 1.0, "loop": False}, {"name": "blink", "length_s": 2.0, "loop": True, "hold_s": 5.0},
                          {"name": "shrug", "length_s": 1.0, "loop": False}],
                   chains={"nod": [{"clip": "nod"}, {"clip": "blink"}, {"clip": "shrug"}]})
        self.assertEqual(self.read()["chains"], {"nod": [{"clip": "nod"}, {"clip": "blink"}, {"clip": "shrug"}],
                                                 "blink": [{"clip": "blink", "length_s": 2.0, "loop": True, "hold_range_s": [5.0, 5.0]}]})

    def test_a_motion_no_action_holds_has_a_figure_too(self):
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0].update(pool=[{"clip": "nod"}]))
        self.graph(clips=[{"name": "nod"}], chains={"blink": [{"clip": "blink"}, {"clip": "nod"}], "wave": [{"clip": "wave"}]})
        drawn = lambda root, actions: {a["id"]: a.get("clips") for a in actions}  # noqa: E731
        package = self.server.characters.package("hero")
        package.key = "figures"
        with mock.patch("character.routes.content_module", lambda name: SimpleNamespace(figures=drawn)), \
                mock.patch.object(self.server.characters, "body", lambda cid: package):
            status, body = self.request("GET", "/characters/hero/motion-figures")
        self.assertEqual((status, body["figures"]["blink"], "wave" in body["figures"]["wave"]), (200, ["blink", "nod"], True))
        self.assertEqual(body["figures"].get("nod"), ["nod"])  # she draws it by itself too
        self.assertEqual(len([key for key, clips in body["figures"].items() if "wave" in (clips or ())]), 1)

    def test_it_says_which_edits_of_her_chains_would_be_taken(self):
        clips = {r["name"] for r in json.loads((self.pack / "actor/manifest.json").read_text(encoding="utf-8"))["clips"]}
        self.graph(clips=[{"name": c, "origin": "game"} for c in clips], chains={c: [] for c in clips})
        edits = [{"op": "insert", "chain": "nod", "index": 1, "clip": clip} for clip in ("blink", "shrug", "sit_loop")]
        test_spatial.edit(self.pack, "animation/actions.json", lambda d: d["actions"].append({"id": "shrug", "name": "Shrug", "clips": ["shrug"]}))
        test_spatial.edit(self.pack, "animation/intent-motion-map.json", lambda m: m["idle_tiers"][0].update(pool=[{"clip": "nod"}]))
        test_spatial.edit(self.pack, "animation/pose-families.json", lambda d: d["clips"].update(blink=d["clips"]["nod"]))
        body = {"package_key": "hero@1", "edits": edits}
        self.assertEqual(self.request("POST", "/characters/hero/motion-graph/fits", body), (200, {"taken": [True, False, False]}))
        self.assertEqual(self.request("POST", "/characters/hero/motion-graph/fits", {**body, "package_key": "hero@2"}), (409, {"error": "stale"}))
