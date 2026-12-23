"""What a plug-in sends out is declared to the user."""
import json
from pathlib import Path
import unittest

PLUGINS = Path(__file__).resolve().parents[2] / "plugins" / "plugins.json"


class PluginManifestTest(unittest.TestCase):
    def test_screen_awareness_declares_what_goes_with_each_turn(self):
        outbound = {p["id"]: p["outbound"] for p in json.loads(PLUGINS.read_text(encoding="utf-8"))}
        self.assertIn("activity", outbound["screen_awareness"])
        # With the action timeline on, each turn carries the latest actions' time, kind and keys.
        self.assertIn("actions", outbound["screen_awareness"])
        self.assertIn("memory", outbound["external_access"])
