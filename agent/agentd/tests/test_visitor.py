"""When a small dragon looks in: never while she works, something waits for the user or the moment is wrong, and hours apart."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character.visitor import BETWEEN, FIRST, Visitor  # noqa: E402


def presence(state="idle", waiting=0):
    return {"role": {"state": state}, "pending": {"waiting": waiting}}


class VisitorTests(unittest.TestCase):
    def setUp(self):
        self.now, self.may, self.came = 0.0, True, []
        self.visitor = Visitor(lambda event, data: self.came.append((event, data["who"])), lambda: self.may, lambda: self.now, random.Random(1))

    def test_one_comes_in_a_quiet_moment_and_the_next_hours_later_and_another(self):
        self.visitor.presence(presence())
        self.assertEqual(self.came, [], "none comes right after the start")
        self.now = FIRST[1]
        self.visitor.presence(presence("thinking"))
        self.visitor.presence(presence(waiting=1))
        self.may = False
        self.visitor.presence(presence())
        self.assertEqual(self.came, [])
        self.may = True
        self.visitor.presence(presence())
        self.now += BETWEEN[0] - 1
        self.visitor.presence(presence())
        self.assertEqual(len(self.came), 1)
        self.now += BETWEEN[1]
        self.visitor.presence(presence())
        self.assertEqual(len(self.came), 2)
        self.assertNotEqual(self.came[0], self.came[1])


if __name__ == "__main__":
    unittest.main()
