"""Offline persona evaluation must not contact a model or save reply text."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import persona_eval  # noqa: E402


class DryRunTest(unittest.TestCase):
    def test_a_dry_run_calls_no_model_and_writes_no_reply_text(self):
        with tempfile.TemporaryDirectory() as tmp, patch("subprocess.run") as run:
            out = Path(tmp) / "results.json"
            with patch("builtins.print"):
                persona_eval.main(["persona_eval.py", "--dry", "--out", str(out)])
            run.assert_not_called()
            report = json.loads(out.read_text(encoding="utf-8"))
        self.assertTrue(report["results"])
        for result in report["results"]:
            self.assertNotIn("reply", result)
            self.assertTrue(all(c["judge"] == "machine" for c in result["checks"]))


if __name__ == "__main__":
    unittest.main()
