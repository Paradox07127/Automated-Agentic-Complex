"""New silent role and old voiced roles share the real character switch server paths."""
from pathlib import Path
from contextlib import closing
import tempfile
import unittest

from test_character_library import fixture
from character_library import Library, PackageError, write_json
from brain.characters import Repository
from daemon.agentd_server import AgentdServer
from infra.store import open_store
from personal.history import History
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

    def test_runtime_isolates_an_unavailable_sibling_and_preserves_its_registration(self):
        from character.binding import Bindings
        from character_library import PackageError

        catalog = self.server.characters.catalog
        repository = self.server.characters = Repository(catalog, isolate_damage=True)
        self.assertEqual(repository.names(), ["aster", "birch", "third"])
        bindings = Bindings(self.packages.name, repository, lambda: "default")
        bindings.set_voice("third", "third_saved_voice", "en")
        role = repository.package("third")
        card = role.resolve(role.card_ref)
        original = card.read_bytes()
        card.write_bytes(b"{")
        self.assertEqual(repository.ids(), ["aster", "birch", "third"])
        self.assertEqual(repository.names(), ["aster", "birch"])
        self.assertIsNone(repository.startup("third"))
        self.assertEqual(repository.startup(), "aster")
        self.assertEqual(repository.startup("birch"), "birch")
        self.assertEqual(repository.startup(""), None)
        with self.assertRaisesRegex(PackageError, "file_length_mismatch"):
            repository.package("third")
        self.assertEqual(self.prepare({"id": "third"})[1]["error"], "file_length_mismatch")
        _, prepared = self.prepare({"id": "birch"})
        self.assertEqual(self.commit(prepared["switch_id"])[0], 200)
        bindings = Bindings(self.packages.name, repository, lambda: "default")
        bindings.set_voice("birch", "birch_saved_voice", "en")
        card.write_bytes(original)
        self.assertEqual(repository.names(), ["aster", "birch", "third"])
        self.assertEqual(bindings.voice("third"), ("third_saved_voice", "en"))

    def test_explicit_empty_start_keeps_a_healthy_default_inactive_and_no_topic_is_created(self):
        repository = Repository(self.server.characters.catalog, isolate_damage=True)
        path = Path(self.packages.name) / "empty.sqlite"
        with closing(open_store(path)) as db, AgentdServer(("127.0.0.1", 0), "hook", "ui", repository=repository,
                                                           character=repository.startup("")) as empty:
            self.assertIsNone(empty.character)
            self.assertTrue(empty.no_character)
            empty.history = History(db, lock=db._idle_lock, character_id=empty.character, catalog=repository)
            self.assertIsNone(empty.history.conversations.active)
            self.assertEqual(db.execute("SELECT count(*) FROM conversations").fetchone()[0], 0)

    def test_unrelated_malformed_native_catalog_fails_closed_even_for_empty_launch(self):
        from character_library import PackageError
        library = Library(self.server.characters.catalog.parent)
        file = library.root / library.snapshot()["native_bundle"]["file"]
        original = file.read_bytes()
        file.write_bytes(original + b" ")
        with self.assertRaisesRegex(PackageError, "native_catalog_length_mismatch"):
            Repository(self.server.characters.catalog, isolate_damage=True).startup("")

    def test_runtime_starts_the_public_content_addressed_sample(self):
        sample = Path(__file__).resolve().parents[3] / "characters/sample-library/current.json"
        repository = Repository(sample, isolate_damage=True)
        self.assertEqual(repository.startup(), "aide")
        self.assertFalse(repository.package("aide").render_enabled)

    def test_runtime_reads_legacy_layout_without_authorizing_damage_recovery(self):
        library = Library(self.server.characters.catalog.parent)
        snapshot = library.snapshot()
        owner = next(entry for entry in snapshot["characters"] if entry["id"] == "aster")
        root = library.root / "legacy" / "aster" / "generation"
        root.parent.mkdir(parents=True)
        library.package("aster").root.rename(root)
        owner["definition"]["file"] = (root / "character.json").relative_to(library.root).as_posix()
        write_json(self.server.characters.catalog, snapshot)
        repository = Repository(self.server.characters.catalog, isolate_damage=True)
        self.assertEqual(repository.startup(), "aster")
        card = repository.card_path("aster")
        card.write_bytes(b"{")
        with self.assertRaisesRegex(PackageError, "not in the selected character directory"):
            repository.startup()
        with self.assertRaisesRegex(PackageError, "not in the selected character directory"):
            library.remove("aster", damaged_selection="stale")
        self.assertTrue(root.is_dir())


if __name__ == "__main__": unittest.main()
