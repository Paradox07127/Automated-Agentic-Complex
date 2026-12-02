"""publish_generation of agentic_complex_build/package_copy.py."""
from pathlib import Path
import sys
import tempfile
import unittest

BUILD = Path(__file__).resolve().parents[2]/'agentic_complex_build'
sys.path[:0] = [str(BUILD.parent), str(BUILD.parent/'packaging'), str(BUILD.parents[1]/'agent/agentd'),
                str(BUILD.parents[1]/'agent/agentd/tests')]
from agentic_complex_build.package_copy import publish_generation
from character_library import Library, PackageError
from test_motion_tool import motion_fixture


class PublishGeneration(unittest.TestCase):
    def test_a_replacement_for_a_character_the_library_no_longer_has_is_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); motion_fixture(root/'source'); library = Library(root/'library'); library.install(root/'source')
            with self.assertRaisesRegex(PackageError, 'replaced_character_not_in_library'):
                publish_generation(library, root/'generation', {'gone': root/'source'})


if __name__ == '__main__':
    unittest.main()
