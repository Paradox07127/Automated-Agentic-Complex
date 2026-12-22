"""The settings table check reports every malformed slider or option list instead of crashing or passing it."""
import importlib.util
import json
from pathlib import Path
import unittest

PROTOCOL = Path(__file__).resolve().parents[2]
TABLE = json.loads((PROTOCOL / "settings" / "settings.json").read_text(encoding="utf-8"))


def load():
    spec = importlib.util.spec_from_file_location("gen_settings", PROTOCOL / "tools" / "gen_settings.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SLIDER = {"key": "volume", "kind": "slider", "min": 0, "max": 1, "step": 0.1, "format": "percent", "default": 0.5,
          "restart": "none"}
CHOICE = {"key": "mode", "kind": "choice", "options": ["a", "b"], "default": "a", "restart": "none"}


class SettingsTableTest(unittest.TestCase):
    def test_the_current_table_and_well_formed_rows_pass(self):
        problems = load().problems
        self.assertEqual(problems(TABLE), [])
        self.assertEqual(problems([SLIDER, CHOICE]), [])

    def test_malformed_sliders_and_options_are_reported(self):
        problems = load().problems
        self.assertEqual(problems([dict(SLIDER, min="0")]), ["volume: min: wrong type"])
        self.assertEqual(problems([dict(SLIDER, step=0)]), ["volume: step: must be above 0"])
        self.assertEqual(problems([dict(SLIDER, step=-0.1)]), ["volume: step: must be above 0"])
        self.assertEqual(problems([dict(CHOICE, options=["a", 1])]), ["mode: options: wrong type"])


if __name__ == "__main__":
    unittest.main()
