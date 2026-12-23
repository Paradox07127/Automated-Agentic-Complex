import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1_files  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[3] / "protocol" / "C1-agent-events" / "fixtures"


class FixtureTest(unittest.TestCase):
    def test_the_messages_every_process_reads_are_valid(self):
        files = sorted(FIXTURES.glob("*.json"))
        self.assertTrue(files)
        for path in files:
            with self.subTest(path.name):
                self.assertEqual(c1_files.check_file(json.loads(path.read_text(encoding="utf-8"))), [])


if __name__ == "__main__":
    unittest.main()
