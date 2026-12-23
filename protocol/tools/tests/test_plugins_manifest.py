"""What a plug-in sends out is declared to the user."""
import json
from pathlib import Path
import unittest

PROTOCOL = Path(__file__).resolve().parents[2]
MANIFEST = json.loads((PROTOCOL / "plugins" / "plugins.json").read_text(encoding="utf-8"))



def entry(manifest, plugin_id):
    return next(p for p in manifest if p["id"] == plugin_id)


class PluginManifestTest(unittest.TestCase):
    def test_screen_awareness_declares_what_goes_with_each_turn(self):
        self.assertIn("activity", entry(MANIFEST, "screen_awareness")["outbound"])
        # With the action timeline on, each turn carries the latest actions' time, kind and keys.
        self.assertIn("actions", entry(MANIFEST, "screen_awareness")["outbound"])
        self.assertIn("memory", entry(MANIFEST, "external_access")["outbound"])
