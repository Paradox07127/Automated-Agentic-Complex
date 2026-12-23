import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1_files  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[3] / "protocol" / "C1-agent-events" / "fixtures"


class FixtureTest(unittest.TestCase):
    """The messages every process reads; player/ holds timed messages and inputs in, the renderer's motion_state out."""
    def test_shared_fixtures_are_valid_and_invalid_ones_fail(self):
        for folder, check, valid in ((FIXTURES, c1_files.check_file, True), (FIXTURES / "player", c1_files.check_player_fixture, True),
                                     (FIXTURES / "invalid", c1_files.check_file, False)):
            files = sorted(folder.glob("*.json"))
            self.assertTrue(files)
            for path in files:
                with self.subTest(f"{folder.name}/{path.name}"):
                    problems = check(json.loads(path.read_text(encoding="utf-8")))
                    self.assertEqual(not problems, valid, problems)


if __name__ == "__main__":
    unittest.main()
