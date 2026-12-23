import json
from pathlib import Path
import unittest

BROWSER = Path(__file__).resolve().parents[2] / "browser"
EXTENSION = BROWSER / "extension"


class ExtensionTest(unittest.TestCase):
    def test_it_never_runs_in_incognito_or_in_a_frame(self):
        manifest = json.loads((EXTENSION / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["incognito"], "not_allowed")
        self.assertTrue(all(not script.get("all_frames", False) for script in manifest["content_scripts"]))


if __name__ == "__main__":
    unittest.main()
