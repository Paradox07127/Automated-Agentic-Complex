"""New silent role and old voiced roles share the real character switch server paths."""
from pathlib import Path
import tempfile
import unittest

from test_character_library import fixture
from character_library import Library
from brain.characters import Repository
import test_server as helpers


class CatalogSwitchTest(helpers.FeedServerCase):
    request = helpers.SayTest.request
    prepare = helpers.CharacterSwitchTest.prepare
    commit = helpers.CharacterSwitchTest.commit
    abort = helpers.CharacterSwitchTest.abort
    def setUp(self):
        super().setUp()
        self.server.mouth = helpers.FakeMouth(["[intent:greet]嗯。"])
        self.server.mouth.history = [["u", "live", "a"]]
        self.server.speech = helpers.FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.server.mouth_factory = lambda cid: helpers.FakeMouth(["[intent:greet]哼。"])
        self.packages = tempfile.TemporaryDirectory(); self.addCleanup(self.packages.cleanup)
        root = Path(self.packages.name); library = Library(root / "library")
        for cid in ("aster", "birch", "third"):
            source = root / cid; fixture(source, cid, voice=cid != "third"); library.install(source)
        self.server.characters = Repository(library.root / "current.json")

    def test_catalog_silent_switch_keeps_text_and_never_uses_previous_voice(self):
        status, prepared = self.prepare({"id": "third"})
        self.assertEqual(status, 200)
        self.assertEqual(self.commit(prepared["switch_id"])[0], 200)
        self.assertEqual(self.server.character, "third")
        self.assertTrue(self.server._text_only("text"))
        self.assertFalse(self.server.character_voice_enabled)
        self.assertEqual(self.server.mouth.history, [])
        self.server.set_character("aster")
        self.assertTrue(self.server.character_voice_enabled)
        self.assertFalse(self.server._text_only("text"))
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("aster", "zh"))
        self.server.set_character("birch")
        self.assertEqual(self.server.speech.character, "birch")

    def test_catalog_abort_keeps_old_persona_and_voice(self):
        _, prepared = self.prepare({"id": "third"})
        self.assertEqual(self.abort(prepared["switch_id"])[0], 200)
        self.assertEqual(self.server.character, "aster")
        self.assertTrue(self.server.character_voice_enabled)
        self.assertEqual(self.server.speech.character, "voice_a")

    def test_prepare_names_what_is_wrong_with_a_package_and_unknown_only_for_no_such_character(self):
        package = self.server.characters.package("birch")
        card = package.resolve(package.card_ref); good = card.read_bytes()
        card.write_bytes(b"{" + b" " * (len(good) - 1))
        status, body = self.prepare({"id": "birch"})
        self.assertEqual((status, body["error"]), (400, "invalid_persona_or_lore"))
        self.assertIn("JSONDecodeError", body["detail"])
        card.write_bytes(good)
        definition = self.server.characters.package("third").root / "character.json"; kept = definition.read_bytes()
        definition.write_bytes(kept + b" ")
        self.assertEqual(self.prepare({"id": "birch"}), (400, {"error": "definition_sha_mismatch"}))
        definition.write_bytes(kept)
        moved = package.root.with_name("moved"); package.root.rename(moved)
        status, body = self.prepare({"id": "birch"})
        self.assertEqual((status, body["error"]), (400, "missing_or_escaping_file"))
        self.assertIn("character.json", body["detail"])
        moved.rename(package.root)
        self.assertEqual(self.prepare({"id": "nobody"}), (400, {"error": "unknown_character"}))
        self.assertEqual((self.server.character, self.server.switch), ("aster", None))
        self.assertEqual(self.prepare({"id": "birch"})[0], 200)


if __name__ == "__main__": unittest.main()
