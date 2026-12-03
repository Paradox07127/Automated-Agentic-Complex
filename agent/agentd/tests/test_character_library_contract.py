"""The validator keeps its own constants; this test fails when they drift from the shared contract file."""
import json
from pathlib import Path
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
        voice = c["voice_model"]
        self.assertEqual((character_library.VOICE_ENGINES, character_library.VOICE_VARIANTS, character_library.VOICE_LANGUAGES,
                          character_library.GGUF_MAGIC.decode()),
                         (tuple(voice["engines"]), tuple(voice["variants"]), tuple(voice["languages"]), voice["ar_magic"]), "voice_model")

    def test_voice_model_fixture_is_a_valid_package(self):
        package = character_library.Package(CONTRACT.parent / "fixtures" / "voice-model-package")
        self.assertEqual(package.voice_files, {"voice/zh/ar.model", "voice/zh/reference.wav"})


if __name__ == "__main__":
    unittest.main()
