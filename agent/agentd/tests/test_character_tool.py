"""character_tool's command line."""
import json
from pathlib import Path
import tempfile
import unittest

from support import pack
from test_character_library import published, tool_command
from character_library import Library, Package, PackageError, read_json, write_json
import character_tool


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_install_refuses_a_file_that_names_another_character_than_the_one_checked(self):
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        # The file checked as another character now names the installed one, at another version.
        source = published(self.root / "changed", version="1.1.0")
        reply = tool_command("character_tool.py", "install", source, "--library", library.root, "--replace", "--expect", "other")
        self.assertEqual(reply.returncode, 2, reply.stderr)
        self.assertTrue(reply.stderr.startswith("invalid_package: "), reply.stderr)
        self.assertEqual(library.package("fixture").version, "1.0.0")
        reply = tool_command("character_tool.py", "install", source, "--library", library.root, "--replace", "--expect", "fixture")
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(library.package("fixture").version, "1.1.0")
        result = json.loads(reply.stdout.splitlines()[-1])
        self.assertEqual(result["not_carried_over"], [], "none left out is said, not omitted")

    def test_a_library_that_cannot_be_made_leaves_the_empty_folder_chosen_for_it(self):
        output = self.root / "library"; output.mkdir(); broken = self.root / "broken.acchar"; broken.write_bytes(b"cut off")
        with self.assertRaises(PackageError): character_tool.compose([broken], None, output)
        self.assertEqual([path.name for path in self.root.iterdir() if path.is_dir()], ["library"])
        character_tool.compose([published(self.root / "base")], "fixture", output)
        self.assertEqual(Library(output).package("fixture").version, "1.0.0")

    def test_the_import_window_counts_the_expressions_her_page_lists(self):
        source = self.root / "base"; published(source)
        shown = read_json(source / "presentation.json")
        shown["animation"]["data"] = [dict(file="animation/expression-availability.json")]; write_json(source / "presentation.json", shown)
        write_json(source / "animation/expression-availability.json", dict(poses=[
            dict(name="face_emotion_smile", adaptable=True), dict(name="face_emotion_cry", adaptable=False), dict(name="face_mouth_a", adaptable=True)]))
        self.assertEqual(character_tool.contents(Package(pack(source)), self.root / "scratch")["expressions"], 1)

    def test_the_import_window_gets_her_identity_as_text_whatever_the_card_holds(self):
        source = self.root / "base"; published(source)
        path = source / "persona/card.json"
        def identity(value):
            write_json(path, dict(read_json(path), identity=value))
            return character_tool.contents(Package(pack(source)), self.root / "scratch")["persona"]
        self.assertIsInstance(identity(dict(job="guard")), str)
        self.assertEqual(identity(None), "")
