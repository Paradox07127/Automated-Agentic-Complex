import copy
import json
from pathlib import Path
import unittest

import validate
from validate import check_component, check_lock

HERE = Path(__file__).resolve().parent


def read(name):
    return json.loads((HERE / "examples" / name).read_text(encoding="utf-8"))


class ExamplesTest(unittest.TestCase):
    def test_valid_components(self):
        for name in ("ok-agentd.component.json", "ok-characters.aster.component.json",
                     "ok-host.component.json", "ok-renderer.component.json"):
            with self.subTest(name):
                self.assertIsNone(check_component(read(name)))
        doc = read("ok-characters.aster.component.json")
        doc["id"] = "characters.custom_role"
        self.assertIsNone(check_component(doc), "character IDs may contain _")

    def test_invalid_examples_are_refused(self):
        names = sorted(path.name for path in (HERE / "examples").glob("bad-*.json"))
        for name in names:
            doc = read(name)
            check = check_lock if doc["schema"] == "endfield-composition/v1" else check_component
            with self.subTest(name):
                self.assertIsNotNone(check(doc))


class CompositionTest(unittest.TestCase):
    def setUp(self):
        self.lock = read("ok-portable.composition.lock.json")
        self.manifests = {}
        for entry in [self.lock["host"], *self.lock["components"]]:
            name = "ok-agentd.component.json" if entry["id"] == "agentd" else "ok-characters.aster.component.json"
            manifest = read(name)
            if entry["id"] not in ("agentd", "characters.aster"):
                manifest["requires"] = {}
            manifest.update({key: entry[key] for key in ("id", "version", "tree_sha256")})
            if entry["id"].startswith("harness."):
                manifest["provides"] = {"C8": "1"}
            self.manifests[entry["id"]] = manifest
        self.manifests["host"]["requires"] = {"agentd": "1.0.0", "C6": "1"}
        self.manifests["host"]["provides"] = {"Host": "1"}
        self.manifests["renderer"]["requires"] = {"host": "1.0.0", "Host": "1"}
        self.assertIsNone(check_lock(self.lock))
        for manifest in self.manifests.values():
            self.assertIsNone(check_component(manifest))

    def test_valid_compositions_with_shared_interface_providers(self):
        manifests = list(self.manifests.values())
        for documents in (manifests, manifests[::-1]):
            with self.subTest(first=documents[0]["id"]):
                self.assertIsNone(validate.check_composition(
                    read("ok-portable.composition.lock.json"), documents))

    def test_windows_composition_and_mixed_platforms(self):
        lock = dict(self.lock, platform="windows-x64")
        manifests = [dict(m, platform="windows-x64") for m in self.manifests.values()]
        self.assertIsNone(check_lock(lock))
        for manifest in manifests:
            self.assertIsNone(check_component(manifest))
        self.assertIsNone(validate.check_composition(lock, manifests))
        self.assertEqual(validate.check_composition(lock, list(self.manifests.values())),
                         "component host.platform must be windows-x64 from lock")
        self.assertEqual(validate.check_composition(self.lock, manifests),
                         "component host.platform must be macos-arm64 from lock")

    def test_missing_manifest(self):
        for component_id in ("host", "agentd"):
            manifests = [doc for name, doc in self.manifests.items() if name != component_id]
            with self.subTest(id=component_id):
                self.assertEqual(validate.check_composition(self.lock, manifests),
                                 f"component {component_id}: missing manifest")

    def test_unmet_component_requires(self):
        cases = (("missing", "1", "missing component"),
                 ("host", "1.0", "expected version 1.0, got 1.0.0"),
                 ("runtime.python", "3.13.09", "expected version 3.13.09, got 3.13.9"))
        for component_id in ("host", "agentd"):
            for name, version, error in cases:
                manifests = copy.deepcopy(self.manifests)
                manifests[component_id]["requires"] = {name: version}
                with self.subTest(id=component_id, requires=name):
                    self.assertEqual(
                        validate.check_composition(self.lock, list(manifests.values())),
                        f"component {component_id}.requires.{name}: {error}",
                    )

    def test_unmet_interface_requires(self):
        for component_id in ("host", "agentd"):
            for name, version in (("Missing", "1"), ("C8", "1.0")):
                manifests = copy.deepcopy(self.manifests)
                manifests[component_id]["requires"] = {name: version}
                with self.subTest(id=component_id, requires=name):
                    self.assertEqual(
                        validate.check_composition(self.lock, list(manifests.values())),
                        f"component {component_id}.requires.{name}: missing provider for version {version}",
                    )

class ValidationTest(unittest.TestCase):
    def test_placed_paths_use_entrypoint_rules(self):
        paths = (None, 1, "", "/Endfield", "bin//Endfield", "bin/", ".", "./Endfield",
                 "bin/./Endfield", "..", "../Endfield", "bin/../Endfield", "bin\\Endfield",
                 "bin/\0Endfield")
        for component_id in ("host", "renderer"):
            for side in ("source", "target"):
                for path in paths:
                    doc = read("ok-agentd.component.json")
                    placed = {path: "MacOS/AgenticComplex"} if side == "source" else {"bin/Endfield": path}
                    doc.update(id=component_id, placed=placed)
                    with self.subTest(id=component_id, side=side, path=path):
                        self.assertEqual(check_component(doc),
                                         f"component.placed {side} must be a relative POSIX path without . or ..")

if __name__ == "__main__":
    unittest.main()
