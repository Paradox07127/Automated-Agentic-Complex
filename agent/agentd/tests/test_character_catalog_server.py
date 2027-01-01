"""New silent role and old voiced roles share the real character switch server paths."""
from pathlib import Path
import json
import shutil
import tempfile
import unittest.mock

import support
from test_character_library import fixture
from character.looks import Looks
from character.routes import mod_settings_of
from character_library import Library, PackageError, read_json, write_json
from infra.schema import load, problems
from brain.characters import Repository
import test_server as helpers


def faults(schema, body):
    return list(problems(load(Path(__file__).resolve().parents[3] / "protocol/C6-agentd-api/schemas" / schema), body))


class CatalogSwitchTest(helpers.FeedServerCase):
    request = helpers.SayTest.request
    def setUp(self):
        super().setUp()
        self.server.mouth = support.FakeMouth(["[intent:greet]嗯。"])
        self.server.speech = support.FakeRelay()
        self.server.mouth_factory = lambda cid: support.FakeMouth(["[intent:greet]哼。"])
        self.packages = tempfile.TemporaryDirectory(); self.addCleanup(self.packages.cleanup)
        root = Path(self.packages.name); library = Library(root / "library")
        for cid in ("aster", "birch", "third"):
            source = root / cid; fixture(source, cid, voice=cid != "third"); library.install(support.pack(source))
        self.server.characters = Repository(library.root / "current.json"); self.library = library
        self.server.bindings.repository = self.server.characters

    def test_catalog_silent_switch_keeps_text_and_uses_no_voice(self):
        self.server.set_character("third")
        self.assertEqual(self.server.character, "third")
        self.assertTrue(self.server._text_only("text"))
        self.assertFalse(self.server.character_voice_enabled)
        self.server.set_character("aster")
        self.assertTrue(self.server.character_voice_enabled)
        self.assertFalse(self.server._text_only("text"))

    def test_the_list_names_a_damaged_character_beside_the_others_and_says_where_each_picture_is(self):
        overlay = self.library.overlay_dir("birch", "1.0.0"); (overlay / "ui").mkdir(parents=True)
        (overlay / "ui/head.png").write_bytes(b"mine")
        birch_doc = json.loads((Path(self.packages.name) / "birch/character.json").read_text(encoding="utf-8"))
        birch_doc["components"]["ui"]["stickers"] = dict(file="ui/stickers.json")
        write_json(overlay / "character.json", birch_doc)
        write_json(overlay / "ui/stickers.json", {"stickers": [dict(name="wave", file="ui/head.png", means="hello"), dict(name="bow", file="ui/head.png", means="thanks", fan=True),
                                                            dict(name="gone", file="ui/gone.png", means="sorry"), dict(file="ui/head.png", means="no name")]})
        write_json(overlay / "provenance/outfit-mod_rain.json", {"warnings": ["no material"]})
        write_json(self.library.import_index("birch", "outfit"), {"imports": [
            dict(appearance=a, name=a, created_at="2026-12-01T00:00:00Z", removed_at=gone) for a, gone in (("mod_rain", None), ("mod_old", "2026-12-02T00:00:00Z"))]})
        (self.library.root / "packages/third/1.0.0.acchar").write_bytes(b"not a package")
        status, body = self.request("GET", "/characters")
        self.assertEqual(status, 200)
        self.assertEqual(faults("characters.json", body), [])
        aster, birch, third = body["characters"]
        self.assertEqual((third["id"], third["name"], third["unreadable"]["code"]), ("third", "third", "invalid_package"))
        for entry, picture in ((aster, None), (birch, b"mine")):
            place = entry["art"]["head"]; data = Path(place["file"]).read_bytes()
            self.assertEqual(data[place["offset"]:][:place["size"]], picture or b'{"fixture": "image bytes are opaque to the library"}\n')
        self.assertEqual((aster["stickers"], birch["stickers"]), ({}, dict.fromkeys(("wave", "bow"), birch["art"]["head"])))
        self.assertEqual((aster["fan_stickers"], birch["fan_stickers"]), ([], ["bow"]))
        self.assertEqual([one.get("name") for one in self.server.characters.package("birch").stickers(fan=False)], ["wave", "gone", None])
        self.assertEqual((birch["imports"], [(o["id"], o["folder"]) for o in birch["outfits"]], birch["warnings"]),
                         ({"outfits": 1, "motions": 0}, [("mod_rain", False)], {"mod_rain": ["no material"]}))

    def test_a_model_worn_as_a_look_gives_her_its_body_and_is_no_character(self):
        source = Path(self.packages.name) / "robe"; doc = fixture(source, "robe")
        write_json(source / "character.json", dict(doc, origin=dict(kind="model", base="aster", worn_by="aster"))); self.library.install(support.pack(source))
        self.server.set_character("aster")
        status, body = self.request("GET", "/characters")
        self.assertEqual((status, faults("characters.json", body)), (200, []))
        rows = {row["id"]: row for row in body["characters"]}
        self.assertEqual((rows["robe"].get("worn_by"), "worn_by" in rows["aster"], rows["aster"]["appearances"]), ("aster", False, [{"id": "default"}]))
        characters = self.server.characters
        self.assertEqual((characters.ids(), "robe" in characters.names()), (["aster", "birch", "third"], False))
        no_shell = unittest.mock.patch("character.looks.WAIT_S", 0); no_shell.start(); self.addCleanup(no_shell.stop)
        self.assertEqual([a["id"] for a in Looks(self.server).outfits()["appearances"]], ["default", "robe"])
        def settings(package):
            if package.id == "robe": raise PackageError("damaged")
            return mod_settings_of(package)
        with unittest.mock.patch("character.routes.mod_settings_of", settings):
            self.assertEqual([a["id"] for a in Looks(self.server).outfits()["appearances"]], ["default", "robe"], "a damaged model leaves hers")
        def shows(body_id):
            self.assertEqual(self.request("PUT", "/behavior/capabilities", dict(character_id="aster", body_id=body_id, capabilities={}, body_state=None))[0], 200)
            return characters.body("aster").id
        self.assertEqual((shows("robe"), self.server.character, characters.body("birch").id), ("robe", "aster", "birch"))
        self.assertEqual(shows("aster"), "aster")
        shows("robe"); self.library.remove("robe")
        self.assertEqual(characters.body("aster").id, "aster")

    def test_a_record_that_does_not_read_leaves_the_rest_of_her_in_the_list(self):
        write_json(self.library.import_index("birch", "outfit"), {"imports": [
            dict(appearance="mod_rain", name="Rain", created_at="2026-12-01T00:00:00Z", removed_at=None)]})
        motions = self.library.import_index("birch", "motion"); motions.parent.mkdir(parents=True); motions.write_text("{", encoding="utf-8")
        with self.assertLogs("api.character", "WARNING") as logged: _, body = self.request("GET", "/characters")
        birch = next(c for c in body["characters"] if c["id"] == "birch")
        self.assertEqual((birch["imports"], [o["id"] for o in birch["outfits"]]), (None, ["mod_rain"]))
        self.assertIn("birch: imports not read", str(logged.output))

    def test_a_preview_gives_the_clips_of_one_character_or_why_there_are_none(self):
        overlay = self.library.overlay_dir("aster", "1.0.0")
        pack = read_json(self.library.package("aster").root / "presentation.json")
        write_json(overlay / "presentation.json", dict(pack, animation={"data": [{"file": "animation/actions.json"}]}))
        write_json(overlay / "animation/actions.json", {"actions": [
            dict(id="away", clips=["wave"], unavailable_reason="x"), dict(id="walk", clips=["wave"], section="move"), dict(id="hello", clips=["wave"]), dict(id="late", clips=["wave"])]})
        write_json(overlay / "actor/manifest.json", {"clips": [dict(name="wave", length=1.0), dict(name="idle", length=2.0)]})
        status, body = self.request("GET", "/characters/aster/preview")
        self.assertEqual((status, faults("character-preview.json", body)), (200, []))
        self.assertEqual(body["clips"], [dict(clip="wave", action="hello"), dict(clip="idle", action=None)])
        shutil.rmtree(self.library.root / "packages/birch")
        self.assertEqual([self.request("GET", f"/characters/{cid}/preview")[0] for cid in ("nobody", "birch")], [404, 409])
