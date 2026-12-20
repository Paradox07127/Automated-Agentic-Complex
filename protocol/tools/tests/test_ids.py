"""The daemon must read the same support directory and port as the shell."""
import importlib.util
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[3]
IDS = ROOT / "protocol" / "ids.json"
PATHS = ROOT / "agent" / "agentd" / "infra" / "paths.py"
sys.path.append(str(ROOT / "agent" / "agentd"))  # paths.py imports infra.platform


class IdsTest(unittest.TestCase):
    def setUp(self):
        self.ids = json.loads(IDS.read_text(encoding="utf-8"))

    def test_agentd_paths_equal_ids(self):
        spec = importlib.util.spec_from_file_location("endfield_ids_infra_paths", PATHS)
        paths = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(paths)
        ids = self.ids
        self.assertEqual(paths.COMPANION_BUNDLE, ids["bundle"]["companion"])
        self.assertEqual(paths.AGENTD_PORT, ids["ports"]["agentd"])
        self.assertEqual(paths.APP_STATE_DIR, "~/" + ids["dirs"]["agentd_state"])
        self.assertEqual(paths.COMPANION_SUPPORT_DIR, Path.home() / ids["dirs"]["companion_support"])


if __name__ == "__main__":
    unittest.main()
