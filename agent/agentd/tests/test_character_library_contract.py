"""The validator keeps its own constants; this test fails when they drift from the shared contract file."""
import ast
import json
from pathlib import Path
import re
import sys
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
import character_library

CONTRACT = AGENTD.parents[1] / "protocol" / "character-library" / "constants.json"


class CharacterLibraryContractTest(unittest.TestCase):
    def setUp(self):
        self.contract = json.loads(CONTRACT.read_text(encoding="utf-8"))

    def test_constants_equal_contract(self):
        c = self.contract
        self.assertEqual(character_library.ID.pattern, c["id_pattern"], "id_pattern")
        self.assertEqual(character_library.VERSION.pattern, c["version_pattern"], "version_pattern")
        self.assertEqual(character_library.SHA.pattern, c["sha256_pattern"], "sha256_pattern")
        self.assertEqual(sorted(character_library.BASE), c["base_capabilities"], "base_capabilities")
        self.assertEqual(sorted(character_library.TEXT_ONLY_BASE), c["text_only_base_capabilities"], "text_only_base_capabilities")
        self.assertEqual(sorted(x.removeprefix(".") for x in character_library.EXECUTABLES), c["executable_suffixes"],
                         "executable_suffixes")
        native = c["native_fields"]
        self.assertEqual(character_library.NATIVE_FIELDS, tuple(native["required"] + native["optional"]), "native_fields")
        self.assertEqual(character_library.VULKAN_FIELDS, tuple(c["vulkan_fields"]["optional"]), "vulkan_fields")

    def test_schema_strings_used_by_library(self):
        schemas = self.contract["schemas"]
        tree = ast.parse(Path(character_library.__file__).read_text(encoding="utf-8"))
        strings = {node.value for node in ast.walk(tree) if isinstance(node, ast.Constant) and isinstance(node.value, str)}
        for key, value in [("catalog", schemas["catalog"]), ("definition", schemas["definition"]["schema"]),
                           ("native_bundle", schemas["native_bundle"]), ("stage", schemas["stage"])]:
            self.assertIn(value, strings, "schemas." + key)
        versions = [node.comparators[0].value for node in ast.walk(tree) if isinstance(node, ast.Compare) and
                    isinstance(node.left, ast.Subscript) and isinstance(node.left.slice, ast.Constant) and
                    node.left.slice.value == "schema_version"]
        self.assertEqual(versions, [schemas["definition"]["schema_version"]], "schemas.definition.schema_version")

    def test_schema_strings_in_writers_and_readers(self):
        root = AGENTD.parents[1]
        users = {
            "catalog": ["agent/agentd/character_library.py"],
            "native_bundle": ["agent/agentd/character_library.py", "characters/packaging/native_bundle.py",
                              "app/electron/src/common/config.ts"],
            "pack": ["characters/packaging/native_bundle.py"],
            "stage": ["agent/agentd/character_library.py"],
            "mod_settings": ["agent/agentd/character/mod_settings_routes.py", "agent/agentd/character_library.py",
                             "characters/agentic_complex_build/mod_settings.py"],
            "distribution": ["tools/release/package_app.py", "tools/release/package_windows.py",
                             "app/electron/src/main/packaged.ts", "tools/qa/artifact_smoke.py"],
        }
        schemas = self.contract["schemas"]
        self.assertEqual(sorted([*users, "definition"]), sorted(schemas))
        for key, files in users.items():
            for rel in files:
                with self.subTest(key=key, file=rel):
                    literal = re.search("(['\"])" + re.escape(schemas[key]) + r"\1", (root / rel).read_text(encoding="utf-8"))
                    self.assertIsNotNone(literal, "schemas." + key)


if __name__ == "__main__":
    unittest.main()
