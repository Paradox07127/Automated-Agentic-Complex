"""New silent role and old voiced roles share the real character switch server paths."""
from pathlib import Path
from contextlib import closing
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import support
from test_character_library import fixture
from character_library import Library
from brain import characters
from brain.characters import Repository
from daemon.agentd_server import AgentdServer
from infra.store import open_store
from personal.history import History
import test_server as helpers


AGENTD = Path(__file__).resolve().parents[1]
FIXTURE_LIBRARY = AGENTD.parents[1] / "protocol/character-library/fixtures/library/current.json"
# Runs argv[1:] with brain.characters' development catalog pointed at a missing file, in a fresh -I interpreter so
# every import is new.
NO_DEV = ("import sys; sys.path.insert(0, sys.argv[1]); import brain.characters as c; c._DEV = c.Repository(sys.argv[2]); ")


class WithoutDevelopmentSourcesTest(unittest.TestCase):
    """The packaged app ships no development catalog; agentd takes its characters from the library it is given."""

    def run_without_dev(self, script, *args):
        with tempfile.TemporaryDirectory() as tmp:
            run = subprocess.run([sys.executable, "-I", "-c", NO_DEV + script, str(AGENTD), str(Path(tmp) / "missing"),
                                  *map(str, args)], capture_output=True, encoding="utf-8", timeout=60)
        self.assertEqual(run.returncode, 0, run.stderr)
        return run.stdout.strip()

    def test_parser_and_provider_import_without_reading_the_catalog(self):
        self.assertEqual(self.run_without_dev(
            "import brain.parser, brain.provider; print(brain.parser.parse_command('停下', names=['祀'])['action'])"),
            "stop")

    def test_the_server_takes_its_characters_from_the_library_it_is_given(self):
        self.assertEqual(self.run_without_dev(
            "from daemon.agentd_server import AgentdServer; r = c.Repository(sys.argv[3]); "
            "s = AgentdServer(('127.0.0.1', 0), 'hook', 'ui', repository=r); s.server_close(); "
            "print(s.character == r.default(), s.characters is r)", FIXTURE_LIBRARY), "True True")

    def test_agentd_starts_as_the_library_default_unless_a_character_is_named(self):
        import daemon.main as agentd_main
        from character_library import write_json
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            library = Library(root / "library")
            for cid in ("first", "second"):
                fixture(root / cid, cid)
                library.install(support.pack(root / cid))
            snapshot = library.snapshot()
            self.assertEqual(snapshot["default_character"], "first")
            catalog = library.root / "current.json"
            write_json(catalog, dict(snapshot, default_character="second", revision=snapshot["revision"] + 1))
            self.assertEqual(agentd_main.parse_args(["--character-catalog", str(catalog)]).character, "second")
            self.assertEqual(Repository(catalog).default(), "second")
            self.assertEqual(agentd_main.parse_args(["--character-catalog", str(catalog), "--character", "first"]).character,
                             "first")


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
            source = root / cid; fixture(source, cid, voice=cid != "third"); library.install(support.pack(source))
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

    def test_runtime_without_a_catalog_starts_without_a_character(self):
        with patch.object(characters, "DEV_CATALOG", None):
            repository = Repository(None, isolate_damage=True)
        self.assertEqual((repository.startup(), repository.default(), repository.ids(), repository.names()), (None, None, [], []))


if __name__ == "__main__": unittest.main()
