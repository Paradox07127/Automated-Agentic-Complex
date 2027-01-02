"""GET /characters/<id>/mod-settings answers the settings of the installed pack's interaction/mod-settings.json."""
import contextlib
import copy
import io
import json
from unittest.mock import patch

import support

from brain.characters import Repository
from character.looks import Looks
from character_library import Library, read_json, write_json
from test_character_binding import BindingCase
from mod_settings_fixture import TABLE, modded
from support import fetch
from tools import agentic_complex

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
        self.assertEqual(fetch(self.server, "GET", "/characters/fixture/mod-settings"),
                         (200, {"character": "fixture", "package_key": key, "schema": "endfield-mod-settings/v1",
                                "appearances": {"mod_a": {"settings": SETTINGS}, "mod_b": {"settings": []}}}))

    def test_a_model_she_wears_as_a_look_has_its_switches_under_its_id(self):
        self.install(TABLE)
        source = self.state_dir / "robe"
        modded(source, {**TABLE, "appearances": {"default": TABLE["appearances"]["mod_a"]}}, cid="robe")
        doc = read_json(source / "character.json")
        write_json(source / "character.json", dict(doc, origin=dict(kind="model", base="fixture", worn_by="fixture")))
        Library(self.library).install(support.pack(source))
        listed = {"mod_a": {"settings": SETTINGS}, "robe": {"settings": SETTINGS}}
        self.assertEqual(fetch(self.server, "GET", "/characters/fixture/mod-settings")[1]["appearances"], listed)
        self.server.character = "fixture"
        with patch.object(self.server.shell, "ask", return_value=None):
            self.assertEqual(Looks(self.server).outfits()["mod_settings"], listed)

    def test_a_look_with_garments_names_the_switches_that_draw_them(self):
        source, garments = self.state_dir / "source", [{"id": "left_arm_1", "switch": {"id": "coat", "worn": 1}}, {"id": "left_leg_1"}]
        modded(source)
        write_json(source / "interaction/garments.json", {"appearances": {"mod_a": {"garments": garments}, "default": {"garments": garments[1:]}}})
        self.library = self.state_dir / "library"
        Library(self.library).install(support.pack(source))
        self.server.characters = Repository(self.library / "current.json")
        self.assertEqual(fetch(self.server, "GET", "/characters/fixture/mod-settings")[1]["appearances"],
                         {"mod_a": {"settings": SETTINGS, "garments": {"coat": 1}}, "default": {"settings": [], "garments": {}}})
        self.server.character = "fixture"
        with patch.object(self.server.shell, "ask", return_value=None):
            self.assertEqual(Looks(self.server).outfits()["mod_settings"], {"mod_a": {"settings": SETTINGS}})

    def test_a_program_changes_a_mod_s_switches_from_the_command_line(self):
        self.install(TABLE)
        self.server.character, self.server.avatar["visible"], self.server.integration_token = "fixture", True, "it"
        support.enable_plugins(self, "external_access")
        client = lambda _, method, path, body=None, query=None: fetch(self.server, method, path, body, token="it")  # noqa: E731
        worn = {"appearance": "mod_a", "values": {"coat": 1}}

        def run(mods):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), patch.object(self.server.shell, "ask", return_value={"ok": True, "result": worn}) as ask, \
                    patch.object(agentic_complex.Client, "call", client):
                agentic_complex.main(["--state-dir", str(self.state_dir), "character-outfit", "--mods", json.dumps(mods)])
            return json.loads(out.getvalue()), [call.args[1] for call in ask.call_args_list]
        self.assertEqual(run(worn), ({"ok": True, **worn}, [{"character": "fixture", "mod_settings": {**worn, "switches": {"coat": [0, 1], "color": [0, 1, 2]}}}]))
        self.assertEqual(run({"appearance": "mod_a", "values": {"coat": 7}}), ({"ok": False, "reason": "invalid_mod_value"}, []))
