import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
import component_index

# agentd's own index checks what the tool writes; this test runs under agentd's python (py-release suite).
sys.path.insert(0, str(ROOT / "agent/agentd"))
from components import index as agentd_index

TOOL = HERE.parent / "component_index.py"
BASE_URL = "https://example.invalid/components/"


def entry(id="engine.fixture", version="1.2.0", kind="engine"):
    """An index entry without url."""
    return {"id": id, "version": version, "platform": "macos-arm64", "kind": kind, "title": "t", "description": "d",
            "publisher": "p", "bytes": 2048, "sha256": "0" * 64, "requires": {"runtime.python": "3.12"}}


def run(*args):
    return subprocess.run([sys.executable, "-I", str(TOOL), *map(str, args)], capture_output=True, text=True, check=True, encoding="utf-8", errors="replace")


class FileOpener:
    """A urllib opener that answers each https URL under BASE_URL with the file of that name in directory."""

    def __init__(self, directory):
        self.directory = Path(directory)

    def open(self, request, timeout=None):
        response = io.BytesIO((self.directory / request.full_url.removeprefix(BASE_URL)).read_bytes())
        response.status, response.headers = 200, {}
        return response


class RoundTripTest(unittest.TestCase):
    def test_index_then_agentd_reads_the_index(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            out = directory / "out"
            entry_file = directory / "entry.json"
            entry_file.write_text(json.dumps(entry()), encoding="utf-8")
            run("index", "--entry", entry_file, "--base-url", BASE_URL, "--out", out)
            self.assertEqual(sorted(p.name for p in out.iterdir()), ["components-index.json"])

            catalog = agentd_index.Index(BASE_URL + "components-index.json", "macos-arm64", FileOpener(out))
            catalog.refresh()
            self.assertEqual(catalog.status()["state"], "ready", catalog.status())
            self.assertEqual([e["url"] for e in catalog.entries()], [BASE_URL + "engine.fixture-1.2.0-macos-arm64.tar.gz"])

    def test_index_sorts_by_id_then_version_and_names_each_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            out = directory / "out"
            files = []
            for id, version in (("weights.b", "1.0"), ("engine.a", "2.0"), ("engine.a", "10.0")):
                files.append(directory / f"{id}-{version}.json")
                files[-1].write_text(json.dumps(entry(id, version, kind="weights")), encoding="utf-8")
            component_index.index(files, "https://example.invalid/c", out)
            doc = json.loads((out / "components-index.json").read_bytes())
            self.assertEqual(doc["schema"], "endfield-component-index/v1")
            self.assertRegex(doc["generated_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
            self.assertEqual([(e["id"], e["version"]) for e in doc["components"]],
                             [("engine.a", "10.0"), ("engine.a", "2.0"), ("weights.b", "1.0")])
            self.assertEqual(doc["components"][0]["url"], "https://example.invalid/c/engine.a-10.0-macos-arm64.tar.gz")

    def test_index_refuses_what_agentd_would_reject(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            for label, change in (("no kind", {"kind": None}), ("bad version", {"version": "1.x"}),
                                  ("no title", {"title": None}), ("bytes 0", {"bytes": 0})):
                with self.subTest(label):
                    path = directory / "entry.json"
                    path.write_text(json.dumps({k: v for k, v in {**entry(), **change}.items() if v is not None}), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, "engine.fixture"):
                        component_index.index([path], BASE_URL, directory / "index")
                    self.assertFalse((directory / "index/components-index.json").exists())
            path = directory / "entry.json"
            path.write_text(json.dumps(entry()), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "twice"):
                component_index.index([path, path], BASE_URL, directory / "index")
            with self.assertRaisesRegex(ValueError, "https"):
                component_index.index([path], "http://example.invalid/", directory / "index")

    def test_rules_equal_agentds(self):
        for name in ("ID", "INTERFACE", "VERSION", "SHA256"):
            self.assertEqual(getattr(component_index, name).pattern, getattr(agentd_index, name).pattern, name)
        for name in ("SCHEMA", "PLATFORMS", "KINDS", "TEXT_FIELDS"):
            self.assertEqual(getattr(component_index, name), getattr(agentd_index, name), name)


if __name__ == "__main__":
    unittest.main()
