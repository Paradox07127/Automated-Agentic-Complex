"""The retrieval replay of memory_eval runs to its end and does no worse than its recorded result."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import memory_eval  # noqa: E402


class MemoryEvalTest(unittest.TestCase):
    def test_the_replay_recalls_and_errs_no_worse_than_recorded(self):
        report = memory_eval.run(Path(__file__).parent / "fixtures" / "memory_eval")
        self.assertEqual((len(report["queries"]), report["expected"]), (40, 41))
        self.assertGreaterEqual(report["hits"], 41, memory_eval.summary(report))
        self.assertLessEqual(report["wrong"], 1, memory_eval.summary(report))


if __name__ == "__main__":
    unittest.main()
