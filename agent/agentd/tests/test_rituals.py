import datetime
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.memory import Memory  # noqa: E402
from brain.persona import PROMPT_USER  # noqa: E402
from personal.rituals import TEMPLATES, Rituals  # noqa: E402
from infra.store import open_store  # noqa: E402


class RitualsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "agentd.sqlite"
        self.now = datetime.datetime(2026, 10, 22, 8).timestamp()

    def rituals(self, **kwargs):
        db = open_store(self.path)
        self.addCleanup(db.close)
        return Rituals(db, clock=lambda: self.now, summary=lambda day: None,
                       **{"memory": Memory(db), "character": lambda: "aster", "on_change": lambda: None,
                          "greeted": lambda day: False, **kwargs})

    def test_first_tap_of_the_day_says_good_morning_then_nothing(self):
        r = self.rituals()
        kind, data = r.pick()
        self.assertEqual(kind, "morning")
        TEMPLATES["morning"][0].format(**data, user_title=PROMPT_USER)
        r.begin(kind, "l1")
        r.settled("l1", "completed")
        self.assertEqual((r.pick(), r.pending()), (None, []))

    def test_quiet_birthday_is_not_a_ritual(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        memory = Memory(db)
        memory.set_mark(memory.add("管理员的生日是 10 月 22 日", "confirmed_by_user", kind="birthday"), "quiet", True)
        self.assertEqual(self.rituals(memory=memory).pending(), ["morning"])

    def test_a_birthday_another_character_keeps_to_itself_is_not_this_ones_ritual(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        memory = Memory(db)
        fact_id = memory.add("管理员的生日是 10 月 22 日", "confirmed_by_user", kind="birthday")
        for owner, pending in (("aster", ["birthday", "morning"]), ("other", ["morning"])):
            with self.subTest(owner=owner):
                db.execute("UPDATE facts SET owner = ? WHERE fact_id = ?", (owner, fact_id))
                db.commit()
                self.assertEqual(self.rituals(memory=memory, character=lambda: "aster").pending(), pending)


if __name__ == "__main__":
    unittest.main()
