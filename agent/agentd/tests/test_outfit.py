"""What she makes of the user's hand on her clothes: her face, her mood, a line now and then, and what she knows she wears."""
import unittest
from unittest.mock import patch

import support
import test_server
from test_character_agent_integration import IntegrationFixture

from brain.characters import Repository
from brain.egress import EgressPolicy
from character import outfit
from character.looks import Looks
from character.mood import EVENTS, Temper
from character_library import Library, write_json
from infra import plugins
from mod_settings_fixture import modded
from test_rituals import at

LEFT, RIGHT = ({"id": f"{side}_leg_1", "switch": "shoes", "limbs": [f"{side}_leg"]} for side in ("left", "right"))
COAT = {"id": "left_arm_1", "switch": "coat", "limbs": ["left_arm", "right_arm"]}
WRAP = {"id": "left_arm_2", "switch": None, "limbs": ["left_arm"]}
KINDS = {"shoes": "shoe", "coat": "coat"}


def state(*changes, held=None, floor=(), off=(), by="hand", character="aster"):
    """C3's garments. changes: (what, garment)."""
    return {"character": character, "appearance": "mod_a", "held": held,
            "changes": [{"what": what, "by": by, "garment": garment} for what, garment in changes],
            "off": [{"garment": g, "floor": lies} for lies, garments in ((True, floor), (False, off)) for g in garments]}


class OutfitCase(test_server.FeedServerCase):
    request = support.request

    def setUp(self):
        super().setUp()
        server, self.now, self.seen = self.server, at(15), self.server.feed.seq
        self.db = support.give_stores(self, server, self.tmp.name)
        server.clock = lambda: self.now
        server.mouth = support.FakeMouth(["地上凉。"])
        server.character_agent = support.KernelLines(server)
        server.gate.enabled = True
        server.egress = EgressPolicy()
        server.outfit._rng = type("Rng", (), {"random": lambda _: self.luck})()
        self.luck = 0.0
        self.enterContext(patch("character.outfit.kinds", lambda *_: KINDS))
        self.idle()

    def idle(self, **beat):
        self.server.user_now.coarse({"ts": self.now, "idle_s": 0, **beat})

    def post(self, *changes, **more):
        self.assertEqual(self.request("POST", "/interaction/garments", state(*changes, **more))[0], 204)

    def faces(self):
        """What her face shows at once, since the last look."""
        looks = [event["emotion"] for event in list(self.server.registry.intents) if event.get("event") == "clause_intent"]
        self.server.registry.intents = type(self.server.registry.intents)()
        return looks

    def habits(self):
        return {kind: round(count) for s in self.server.mood._states.values() for kind, count in s.habits.items()}

    def pull(self, garment=LEFT, seconds=1):
        """A pull that springs back."""
        self.post(("pulled", garment), held=garment["id"])
        self.now += seconds
        self.post()

    def take_off(self, garment=LEFT):
        self.post(("pulled", garment), held=garment["id"])
        self.post(("off", garment), held=garment["id"], off=[garment])
        self.post(floor=[garment])

    def said(self, after=9.0):
        """The lines since the last look, the hand having been still for so long."""
        self.now += after
        self.idle()
        self.server.garments_due()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        lines = [item["data"] for item in self.server.feed.since(self.seen) if item["event"] == "line" and item["data"]["final"]]
        self.seen = self.server.feed.seq
        return [line["reason"]["code"] for line in lines if not line["cancelled"]]


class OutfitMoodTest(OutfitCase):
    def test_the_first_pull_surprises_her_and_five_in_two_minutes_annoy_her_once(self):
        self.pull()
        self.assertEqual((self.faces(), self.habits()), (["surprised"], {"tug": 1}))
        for _ in range(3):
            self.now += 20
            self.pull()
        self.assertEqual((self.faces(), self.habits()), ([], {"tug": 1}))
        for _ in range(4):
            self.now += 5
            self.pull()
        self.assertEqual((self.faces(), self.habits()), (["sulky"], {"tug": 1, "tug_annoyed": 1}))
        self.assertAlmostEqual(EVENTS["tug_annoyed"][0], EVENTS["splash_annoyed"][0] / 3, places=2)
        self.now += 360
        self.pull()
        self.assertEqual(self.faces(), ["surprised"], "it has been a while")

    def test_half_a_minute_of_one_pull_is_enough_too(self):
        self.post(("pulled", LEFT), held=LEFT["id"])
        self.faces()
        for _ in range(40):
            self.now += 1
            self.server.garments_due()
        self.post()
        self.assertEqual((self.faces(), self.habits()), (["sulky"], {"tug": 1, "tug_annoyed": 1}))

    def test_back_on_by_hand_pleases_her_and_a_switch_does_neither(self):
        self.take_off()
        self.faces()
        self.now += 60
        self.post(("on", LEFT))
        self.assertEqual((self.faces(), self.habits()["dressed"]), (["happy"], 1))
        before = self.habits()
        self.post(("off", LEFT), ("off", RIGHT), off=[LEFT, RIGHT], by="settings")
        self.post(("on", LEFT), ("on", RIGHT), by="settings")
        self.assertEqual((self.faces(), self.habits(), self.said()), ([], before, ["tap"]), "the line is for what the hand did")

    def test_her_nature_names_another_face(self):
        self.server.mood.take_temper("aster", Temper(reactions={"tug": "shy"}))
        self.pull()
        self.assertEqual(self.faces(), ["shy"])

    def test_it_makes_no_sound_and_is_counted_nowhere_else(self):
        with patch.object(self.server, "make_sound", side_effect=AssertionError("a sound")), \
                patch.object(self.server.desk, "count", side_effect=AssertionError("counted")), \
                patch.object(self.server.outside, "publish", side_effect=AssertionError("told outside")):
            self.take_off()
            self.post(("on", LEFT))

    def test_nothing_comes_of_it_while_the_plug_in_is_off_she_is_hidden_or_it_was_another(self):
        with patch.dict(plugins.resolved, garment_pull=False):
            self.take_off()
            self.assertEqual((self.faces(), self.habits(), self.said(), self.server.outfit.told()), ([], {}, [], ""))
        self.server.set_avatar(False, "user")
        self.take_off()
        self.assertEqual((self.faces(), self.habits(), self.said(), self.server.outfit.told()), ([], {}, [], ""))
        self.server.set_avatar(True, "user")
        self.post(character="aster")
        self.post(("pulled", LEFT), held=LEFT["id"], floor=[LEFT], character="birch")
        self.assertEqual((self.faces(), self.habits(), self.said(), self.server.outfit.told()), ([], {}, [], ""))


class OutfitLineTest(OutfitCase):
    def test_she_says_one_line_once_the_hand_is_still_and_no_second_within_ten_minutes(self):
        self.take_off()
        self.assertEqual(self.said(after=3), [], "the hand may go on")
        self.assertEqual(self.said(after=6), ["tap"])
        facts = self.server.mouth.calls[-1][0]
        self.assertIn("your left shoe (on the floor)", facts)
        self.now += 300
        self.post(("on", LEFT))
        self.assertEqual(self.said(), [])
        self.now += 300
        self.assertEqual(self.said(), [], "what she let pass is not said later")
        self.take_off(RIGHT)
        self.assertEqual(self.said(), ["tap"])

    def test_most_of_the_time_she_lets_it_pass(self):
        self.luck = 0.4
        self.take_off()
        self.assertEqual(self.said(), [])

    def test_what_went_off_and_on_again_is_told_as_it_is_now(self):
        for garment in (LEFT, RIGHT, COAT):
            self.post(("pulled", garment), held=garment["id"])
            self.post(("off", garment), held=garment["id"], off=[garment])
        self.post(("on", COAT), floor=[LEFT, RIGHT])
        self.assertEqual(self.said(), ["tap"])
        facts = self.server.mouth.calls[-1][0]
        self.assertIn("off you with the mouse: both your shoes (on the floor).", facts)
        self.assertIn("back on you: your coat.", facts)

    def test_while_the_hand_holds_it_she_waits(self):
        self.post(("pulled", LEFT), held=LEFT["id"])
        self.post(("off", LEFT), held=LEFT["id"], off=[LEFT])
        self.assertEqual(self.said(after=20), [])
        self.post(floor=[LEFT])
        self.assertEqual(self.said(), ["tap"])

    def test_she_says_nothing_in_a_call_at_do_not_disturb_dancing_at_the_table_live_or_while_she_talks(self):
        def call(): return patch.object(self.server.gate, "user", lambda: {**self.server.user_now.snapshot(), "doing": "meeting"})
        def quiet(): return patch.object(self.server.gate, "dnd", True)
        def dance(): return patch.object(self.server.gate, "dancing", lambda: True)
        def table(): return patch.object(self.server.gate, "at_table", lambda: True)
        def live(): return patch.object(self.server.live, "active", lambda: True)
        def talk(): return patch.object(self.server, "busy", lambda: True)
        def model(): return patch.object(self.server, "_line_lane", lambda: False)
        for hold in (call, quiet, dance, table, live, talk, model):
            with self.subTest(hold.__name__), hold():
                self.take_off()
                self.assertEqual(self.said(), [])
                self.post(("on", LEFT))
                self.now += 30
        self.take_off()
        self.assertEqual(self.said(), ["tap"], "control")


class OutfitWordsTest(unittest.TestCase):
    def test_a_kind_comes_from_the_switch_and_the_author_s_name_goes_nowhere(self):
        self.assertEqual([outfit.kind_of(name) for name in ("高跟鞋", "白色长袜", "Gloves", "外套", "披风X", "内衣", "左袖")],
                         ["shoe", "sock", "glove", "coat", None, None, "sleeve"])

    def test_a_pair_is_one_and_what_no_kind_is_known_of_is_told_by_its_place(self):
        both = {"id": "left_leg_2", "switch": None, "limbs": ["left_leg", "right_leg"]}
        for garments, words in (([LEFT], "your left shoe"), ([LEFT, RIGHT], "both your shoes"), ([COAT, LEFT], "your coat, your left shoe"),
                                ([WRAP], "a piece of clothing on your left arm"), ([WRAP, {**WRAP, "id": "left_arm_3"}], "pieces of clothing on your left arm"),
                                ([both], "a piece of clothing on your legs")):
            with self.subTest(words):
                self.assertEqual(outfit.listed([{"garment": g, "floor": False} for g in garments], KINDS), words)


class OutfitTalkTest(IntegrationFixture):
    def wear(self):
        """A package with a mod and its switches."""
        source = self.root / "source"
        modded(source)
        write_json(source / "interaction/garments.json", {"appearances": {"mod_a": {"garments": [{"id": "left_arm_1", "switch": {"id": "coat", "worn": 0}}]}}})
        Library(self.root / "library").install(support.pack(source))
        self.addCleanup(setattr, self.server, "characters", self.server.characters)
        self.addCleanup(setattr, self.server, "character", self.server.character)
        self.server.characters, self.server.character = Repository(self.root / "library" / "current.json"), "fixture"

    def asked(self):
        self.line("你现在穿着什么？")
        support.until(self, lambda: not self.server._live_lines, support.HANG)
        return next(session for session in reversed(self.sessions) if session.calls).calls[-1]["prompt"]

    def post(self, *changes, **more):
        self.assertEqual(self.request("POST", "/interaction/garments", state(*changes, character=self.server.character, **more))[0], 204)

    def test_she_is_told_what_is_off_while_it_is(self):
        self.enterContext(patch("character.outfit.kinds", lambda *_: KINDS))
        self.assertNotIn("off of what you wear", self.asked())
        self.post(("off", COAT), floor=[COAT])
        self.assertIn("this is off of what you wear: your coat (on the floor). The rest is on", self.asked())
        self.post(("on", COAT))
        self.assertNotIn("off of what you wear", self.asked())

    def test_the_tool_lists_what_is_off_and_how_it_goes_back_on(self):
        def listed(values):
            with patch.object(self.server.shell, "ask", return_value={"ok": True, "result": {"appearance": "mod_a", "values": values}}):
                return Looks(self.server).outfits().get("off")
        self.wear()
        self.assertIsNone(listed({"coat": 1}))
        self.post(("off", COAT), ("off", WRAP), floor=[COAT], off=[WRAP])
        coat, wrap = listed({"coat": 1})
        self.assertEqual(coat, {"what": "your coat", "on_floor": True, "put_on": {"coat": 0}})
        self.assertEqual(wrap, {"what": "a piece of clothing on your left arm", "on_floor": False, "put_on": None})
        self.assertIsNone(listed({})[0]["put_on"], "the other half of it is still on, so the switch has nothing to turn")

    def test_no_memory_holds_it(self):
        self.post(("pulled", COAT), held=COAT["id"])
        self.post(("off", COAT), floor=[COAT])
        self.post(("on", COAT))
        db = self.db
        held = {name: db.execute(f'SELECT count(*) FROM "{name}"').fetchone()[0]
                for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('facts', 'episodes', 'desk_log', 'history_turns')")}
        self.assertEqual(set(held.values()), {0}, held)


if __name__ == "__main__":
    unittest.main()
