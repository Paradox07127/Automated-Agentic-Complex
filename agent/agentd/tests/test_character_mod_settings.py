"""GET /characters/<id>/mod-settings answers the settings of the installed pack's interaction/mod-settings.json."""
import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from brain.characters import Repository
from character_library import Library
import support
from test_character_binding import BindingCase
from mod_settings_fixture import TABLE, modded

SETTINGS = [{"id": "coat", "name": "外套", "category": "clothing", "default": 0, "values": [{"value": 0, "name": "穿"}, {"value": 1, "name": "脱"}]},
            {"id": "color", "name": "配色", "default": 0,
             "values": [{"value": 0, "name": "1"}, {"value": 1, "name": "2"}, {"value": 2, "name": "3"}]}]


class ModSettingsRouteTest(BindingCase):
    def install(self, table):
        source, self.library = self.state_dir / "source", self.state_dir / "library"
        modded(source, table)
        Library(self.library).install(support.pack(source))
        self.server.characters = Repository(self.library / "current.json")
        return self.server.characters.package("fixture")

    def test_an_appearance_without_settings_and_a_setting_that_is_no_object_are_skipped(self):
        table = copy.deepcopy(TABLE)
        table["appearances"]["mod_a"]["settings"].append("bad")
        table["appearances"]["mod_b"] = {"segments": []}
        table["appearances"]["mod_c"] = "bad"
        key = self.install(table).key_text
        self.assertEqual(self.request("GET", "/characters/fixture/mod-settings"),
                         (200, {"character": "fixture", "package_key": key, "schema": "endfield-mod-settings/v1",
                                "appearances": {"mod_a": {"settings": SETTINGS}, "mod_b": {"settings": []}}}))


if __name__ == "__main__":
    unittest.main()
