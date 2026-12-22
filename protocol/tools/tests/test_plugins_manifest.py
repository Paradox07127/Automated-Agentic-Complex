"""Plug-in permissions and ownership must be unambiguous before code generation."""
import copy
import importlib.util
import json
from pathlib import Path
import unittest

PROTOCOL = Path(__file__).resolve().parents[2]
MANIFEST = json.loads((PROTOCOL / "plugins" / "plugins.json").read_text(encoding="utf-8"))


def load():
    spec = importlib.util.spec_from_file_location("gen_plugins", PROTOCOL / "tools" / "gen_plugins.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def entry(manifest, plugin_id):
    return next(p for p in manifest if p["id"] == plugin_id)


class PluginManifestTest(unittest.TestCase):
    def test_ambiguous_settings_or_permissions_are_rejected(self):
        validate = load().problems
        self.assertFalse(validate(MANIFEST))
        for key, value in (("default", "false"), ("outbound", ["not_a_data_kind"]), ("permissions", None)):
            with self.subTest(field=key):
                bad = copy.deepcopy(MANIFEST)
                entry(bad, "screen_reading")[key] = value
                self.assertTrue(validate(bad))
        bad = copy.deepcopy(MANIFEST)
        entry(bad, "personal_agent")["web"]["settings"].append("perm.briefHour")
        self.assertTrue(validate(bad))

    def test_screen_awareness_declares_what_goes_with_each_turn(self):
        self.assertIn("activity", entry(MANIFEST, "screen_awareness")["outbound"])
        # With the action timeline on, each turn carries the latest actions' time, kind and keys.
        self.assertIn("actions", entry(MANIFEST, "screen_awareness")["outbound"])
        self.assertIn("memory", entry(MANIFEST, "external_access")["outbound"])
