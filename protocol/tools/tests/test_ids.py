"""The daemon must read the same support directory and port as the shell."""
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[3]
sys.path.append(str(ROOT / "agent" / "agentd"))

from infra import paths  # noqa: E402


class IdsTest(unittest.TestCase):
    def test_agentd_paths_equal_ids(self):
        ids = json.loads((ROOT / "protocol" / "ids.json").read_text(encoding="utf-8"))
        self.assertEqual(paths.COMPANION_BUNDLE, ids["bundle"]["companion"])
        self.assertEqual(paths.AGENTD_PORT, ids["ports"]["agentd"])
        self.assertEqual(paths.APP_STATE_DIR, "~/" + ids["dirs"]["agentd_state"])
        self.assertEqual(paths.COMPANION_SUPPORT_DIR, Path.home() / ids["dirs"]["companion_support"])


if __name__ == "__main__":
    unittest.main()
