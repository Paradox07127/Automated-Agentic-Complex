"""infra.store.rewrite_jsonl: an unreadable line is dropped, and the drop is logged."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.store import rewrite_jsonl  # noqa: E402


class RewriteJsonlTest(unittest.TestCase):
    def test_an_unreadable_line_is_logged_and_dropped(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "log.jsonl"
            path.write_text('{"ts": 1}\n{"ts": \n{"ts": 2}\n', encoding="utf-8")
            with self.assertLogs("infra.store", "WARNING") as logs:
                rewrite_jsonl(path, lambda row: row["ts"] > 1)
            self.assertEqual(path.read_text(encoding="utf-8"), '{"ts": 2}\n')
        self.assertEqual(len(logs.output), 1)
        self.assertIn(f"{path}:2", logs.output[0])


if __name__ == "__main__":
    unittest.main()
