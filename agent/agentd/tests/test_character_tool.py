"""character_tool's command line."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from test_character_library import published, tool_command
from character_library import Library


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
        self.assertEqual((result["not_carried_over"], result["chain_edits_not_carried_over"]), ([], 0), "none left out is said, not omitted")

    def test_install_checks_the_id_of_the_file_it_opens_to_install(self):
        import character_tool
        library = Library(self.root / "library")
        library.install(published(self.root / "base"))
        source = published(self.root / "changed", version="1.1.0")
        # Any other open of the source sees the file the user confirmed; the file itself names the installed character.
        argv = ["character_tool.py", "install", str(source), "--library", str(library.root), "--replace", "--expect", "other"]
        with mock.patch.object(character_tool, "Package", lambda path: SimpleNamespace(id="other")), \
                mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()) as errors:
            self.assertEqual(character_tool.main(), 2)
        self.assertTrue(errors.getvalue().startswith("invalid_package: "), errors.getvalue())
        self.assertEqual(library.package("fixture").version, "1.0.0")


if __name__ == "__main__":
    unittest.main()
