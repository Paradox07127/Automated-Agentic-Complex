"""The optional voice model of a package's voice component: its checks, and export and the distribution seed leaving it out."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import Library, Package, PackageError, export_package
from distribution_seed import merge_seed
from resource_store import digest

FIXTURE = Path(__file__).resolve().parents[3] / "protocol" / "character-library" / "fixtures" / "voice-model-package"
AR, REFERENCE = "voice/zh/ar.model", "voice/zh/reference.wav"


class VoiceModelTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        self.package = self.root / "voiced"; shutil.copytree(FIXTURE, self.package)

    def edit(self, change, root=None):
        path = (root or self.package) / "character.json"
        document = json.loads(path.read_text(encoding="utf-8")); change(document)
        path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")

    def model(self, document): return document["components"]["voice"]["model"]

    def refused(self, code):
        with self.assertRaises(PackageError) as caught: Package(self.package)
        self.assertTrue(str(caught.exception).startswith(code), caught.exception)

    def test_package_with_a_voice_model_is_valid(self):
        package = Package(self.package)
        self.assertTrue(package.voice_enabled)
        self.assertEqual(package.voice_files, {AR, REFERENCE})

    def test_package_without_the_model_part_stays_a_text_only_voice_binding(self):
        self.edit(lambda d: d["components"]["voice"].pop("model"))
        package = Package(self.package)
        self.assertTrue(package.voice_enabled); self.assertEqual(package.voice_files, set())

    def test_missing_ar_file_is_refused(self):
        (self.package / AR).unlink()
        self.refused("missing_or_escaping_file")

    def test_language_entry_without_an_ar_is_refused(self):
        self.edit(lambda d: self.model(d)["languages"]["zh"].pop("ar"))
        self.refused("invalid_voice_model")

    def test_ar_not_in_the_inventory_is_refused(self):
        self.edit(lambda d: d.update(inventory=[x for x in d["inventory"] if x["file"] != AR]))
        self.refused("unindexed_component")

    def test_ar_without_the_gguf_magic_is_refused(self):
        def change(d):
            data = b"PK\3\4" + (self.package / AR).read_bytes()[4:]; (self.package / AR).write_bytes(data)
            for ref in (self.model(d)["languages"]["zh"]["ar"], next(x for x in d["inventory"] if x["file"] == AR)):
                ref["sha256"] = digest(self.package / AR)
        self.edit(change)
        self.refused("invalid_voice_model_ar")

    def test_unknown_engine_is_refused(self):
        self.edit(lambda d: self.model(d).update(engine="gsv-onnx"))
        self.refused("unknown_voice_engine")

    def test_unknown_model_generation_is_refused(self):
        self.edit(lambda d: self.model(d).update(variant="v4"))
        self.refused("unknown_voice_model_variant")

    def test_language_entry_without_reference_text_is_refused(self):
        self.edit(lambda d: self.model(d)["languages"]["zh"]["reference"].pop("text"))
        self.refused("missing_voice_reference_text")

    def test_voice_language_the_model_lacks_is_refused(self):
        self.edit(lambda d: d["components"]["voice"].update(language="ja"))
        self.refused("voice_language_not_in_model")

    def test_export_drops_the_voice_and_the_result_imports(self):
        archive = self.root / "voiced.endfield-character"
        export_package(self.package, archive)
        with zipfile.ZipFile(archive) as z:
            self.assertEqual(sorted(z.namelist()), ["character.json", "persona/card.json", "persona/lore.json"])
        library = Library(self.root / "library")
        library.import_path(archive)
        installed = library.package("voiced")
        self.assertNotIn("voice", installed.components); self.assertFalse(installed.voice_enabled)
        self.assertEqual(sorted(installed.inventory), ["persona/card.json", "persona/lore.json"])
        self.assertFalse((installed.root / "voice").exists())
        self.assertEqual(installed.name, Package(self.package).name)
        Package(installed.root)

    def test_seed_packages_lose_their_voice_and_the_owners_own_keep_it(self):
        owned = self.root / "owned"; shutil.copytree(FIXTURE, owned)
        self.edit(lambda d: d.update(id="owned", source_identity=dict(d["source_identity"], character_id="owned")), owned)
        seed, existing = Library(self.root / "seed"), Library(self.root / "existing")
        seed.install(self.package); existing.install(owned)
        catalog = existing.root / "current.json"
        merge_seed(seed.root / "current.json", "1", catalog, digest(catalog), self.root / "merged")
        merged = Library(self.root / "merged")
        self.assertNotIn("voice", merged.package("voiced").components)
        self.assertFalse((merged.package("voiced").root / "voice").exists())
        self.assertEqual(merged.package("owned").voice_files, {AR, REFERENCE})


if __name__ == "__main__":
    unittest.main()
