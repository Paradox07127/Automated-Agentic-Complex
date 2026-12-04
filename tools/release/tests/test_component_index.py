import hashlib
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
import component_index
from component_manifest import write_component

# agentd's own index and store check what the tool writes; this test runs under agentd's python (py-release suite).
sys.path.insert(0, str(ROOT / "agent/agentd"))
from components import index as agentd_index
from components.store import Store

TOOL = HERE.parent / "component_index.py"
BASE_URL = "https://example.invalid/components/"
OPTIONS = ["--kind", "engine", "--title", "Fixture engine", "--description", "A tiny engine for tests",
           "--publisher", "Fixture"]


def fixture(directory, id="engine.fixture", version="1.2.0"):
    """A C11 component directory with three payload files, one of them executable."""
    root = Path(directory) / id
    payload = root / "payload"
    (payload / "bin").mkdir(parents=True)
    (payload / "bin/run").write_bytes(b"#!/bin/sh\necho run\n")
    (payload / "bin/run").chmod(0o755)
    (payload / "weights.bin").write_bytes(bytes(range(256)) * 8)
    (payload / "README.txt").write_text("fixture\n", encoding="utf-8")
    (payload / "README.txt").chmod(0o644)
    write_component(payload, id, version, {"executable": "bin/run"}, {"Engine.fixture": "1"}, {"runtime.python": "3.12"})
    return root


def run(*args):
    return subprocess.run([sys.executable, "-I", str(TOOL), *map(str, args)], capture_output=True, text=True, check=True)


class FileOpener:
    """A urllib opener that answers each https URL under BASE_URL with the file of that name in directory."""

    def __init__(self, directory):
        self.directory = Path(directory)

    def open(self, request, timeout=None):
        response = io.BytesIO((self.directory / request.full_url.removeprefix(BASE_URL)).read_bytes())
        response.status, response.headers = 200, {}
        return response


class RoundTripTest(unittest.TestCase):
    def test_keygen_pack_index_then_agentd_verifies_and_installs(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            component = fixture(directory)
            key = directory / "keys/index.pem"
            key.parent.mkdir()
            public = bytes.fromhex(run("keygen", "--out", key).stdout.strip())
            out = directory / "out"
            line = run("pack", component, "--out", out, *OPTIONS).stdout
            entry = json.loads(line)
            archive = out / "engine.fixture-1.2.0-macos-arm64.tar.gz"
            data = archive.read_bytes()
            self.assertEqual(entry, {"id": "engine.fixture", "version": "1.2.0", "platform": "macos-arm64",
                                     "kind": "engine", "title": "Fixture engine",
                                     "description": "A tiny engine for tests", "publisher": "Fixture",
                                     "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                                     "tree_sha256": json.loads((component / "component.json").read_text())["tree_sha256"],
                                     "requires": {"runtime.python": "3.12"}})
            entry_file = directory / "entry.json"
            entry_file.write_text(line, encoding="utf-8")
            run("index", "--entry", entry_file, "--base-url", BASE_URL, "--key", key, "--out", out)
            raw = (out / "components-index.json").read_bytes()
            signature = (out / "components-index.json.sig").read_text(encoding="ascii")
            self.assertEqual(signature.count("\n"), 1)

            entries = agentd_index.parse(raw, signature, [public])
            self.assertEqual([e["url"] for e in entries], [BASE_URL + archive.name])
            with self.assertRaises(agentd_index.BadIndex):
                agentd_index.parse(raw + b" ", signature, [public])

            store_root = directory / "store"
            store = Store(store_root, opener=FileOpener(out), free_space=lambda path: 1 << 40)
            self.assertTrue(store.install(entries[0]))
            deadline = time.monotonic() + 10
            while store.jobs()[0]["state"] not in ("done", "failed") and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertEqual(store.jobs()[0]["state"], "done", store.jobs()[0])
            self.assertEqual(json.loads((store_root / "installed.json").read_text()), {"engine.fixture": "1.2.0"})
            installed = store_root / "engine.fixture/1.2.0/payload/bin/run"
            self.assertTrue(installed.stat().st_mode & stat.S_IXUSR)

    def test_index_sorts_by_id_then_version_and_names_each_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            key = directory / "index.pem"
            component_index.keygen(key)
            out = directory / "out"
            files = []
            for id, version in (("weights.b", "1.0"), ("engine.a", "2.0"), ("engine.a", "10.0")):
                entry = component_index.pack(fixture(directory / f"{id}-{version}", id, version), out, kind="weights",
                                             title="t", description="d", publisher="p")
                files.append(directory / f"{id}-{version}.json")
                files[-1].write_text(json.dumps(entry), encoding="utf-8")
            component_index.index(files, "https://example.invalid/c", key, out)
            doc = json.loads((out / "components-index.json").read_bytes())
            self.assertEqual(doc["schema"], "endfield-component-index/v1")
            self.assertRegex(doc["generated_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
            self.assertEqual([(e["id"], e["version"]) for e in doc["components"]],
                             [("engine.a", "10.0"), ("engine.a", "2.0"), ("weights.b", "1.0")])
            self.assertEqual(doc["components"][0]["url"], "https://example.invalid/c/engine.a-10.0-macos-arm64.tar.gz")

    def test_index_refuses_what_agentd_would_reject(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            key = directory / "index.pem"
            component_index.keygen(key)
            entry = component_index.pack(fixture(directory), directory / "out", kind="engine", title="t",
                                         description="d", publisher="p")
            for label, change in (("no kind", {"kind": None}), ("bad version", {"version": "1.x"}),
                                  ("no title", {"title": None}), ("bytes 0", {"bytes": 0})):
                with self.subTest(label):
                    path = directory / "entry.json"
                    path.write_text(json.dumps({k: v for k, v in {**entry, **change}.items() if v is not None}))
                    with self.assertRaisesRegex(ValueError, "engine.fixture"):
                        component_index.index([path], BASE_URL, key, directory / "index")
                    self.assertFalse((directory / "index/components-index.json").exists())
            path = directory / "entry.json"
            path.write_text(json.dumps(entry))
            with self.assertRaisesRegex(ValueError, "twice"):
                component_index.index([path, path], BASE_URL, key, directory / "index")
            with self.assertRaisesRegex(ValueError, "https"):
                component_index.index([path], "http://example.invalid/", key, directory / "index")

    def test_rules_equal_agentds(self):
        for name in ("ID", "INTERFACE", "VERSION", "SHA256"):
            self.assertEqual(getattr(component_index, name).pattern, getattr(agentd_index, name).pattern, name)
        for name in ("SCHEMA", "PLATFORMS", "KINDS", "TEXT_FIELDS"):
            self.assertEqual(getattr(component_index, name), getattr(agentd_index, name), name)


class PackTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.component = fixture(self.directory)

    def pack(self, out="out"):
        return component_index.pack(self.component, self.directory / out)

    def test_same_input_gives_the_same_bytes(self):
        first = self.pack("one")
        os.utime(self.component / "payload/weights.bin", (1, 1))
        second = self.pack("two")
        name = "engine.fixture-1.2.0-macos-arm64.tar.gz"
        self.assertEqual((self.directory / "one" / name).read_bytes(), (self.directory / "two" / name).read_bytes())
        self.assertEqual(first, second)
        self.assertNotIn("kind", first)

    def test_archive_has_one_top_with_plain_members_and_fixed_owners(self):
        self.pack()
        with tarfile.open(self.directory / "out/engine.fixture-1.2.0-macos-arm64.tar.gz") as archive:
            members = archive.getmembers()
        top = "engine.fixture-1.2.0-macos-arm64"
        self.assertEqual([m.name for m in members],
                         [top, f"{top}/component.json", f"{top}/payload", f"{top}/payload/README.txt",
                          f"{top}/payload/bin", f"{top}/payload/bin/run", f"{top}/payload/weights.bin"])
        for member in members:
            self.assertTrue(member.isfile() or member.isdir())
            self.assertEqual((member.mtime, member.uid, member.gid, member.uname, member.gname), (0, 0, 0, "", ""))
        modes = {m.name.removeprefix(top + "/"): m.mode for m in members}
        self.assertEqual((modes["payload/bin/run"], modes["payload/README.txt"], modes["payload/bin"]),
                         (0o755, 0o644, 0o755))

    def test_refuses_a_symlink(self):
        (self.component / "payload/link").symlink_to("README.txt")
        with self.assertRaisesRegex(ValueError, "payload/link is a symlink"):
            self.pack()
        self.assertFalse((self.directory / "out").exists())

    def test_refuses_a_special_file(self):
        os.mkfifo(self.component / "payload/pipe")
        with self.assertRaisesRegex(ValueError, "payload/pipe is not a regular file or directory"):
            self.pack()

    def test_refuses_a_tree_hash_mismatch(self):
        (self.component / "payload/README.txt").write_text("changed\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "tree_sha256"):
            self.pack()

    def test_refuses_an_invalid_manifest(self):
        path = self.component / "component.json"
        doc = json.loads(path.read_text())
        path.write_text(json.dumps({**doc, "platform": "linux"}))
        with self.assertRaisesRegex(ValueError, "component.platform"):
            self.pack()
        path.write_text("{")
        with self.assertRaisesRegex(ValueError, "component.json"):
            self.pack()

    def test_cli_reports_a_refusal_on_stderr(self):
        (self.component / "payload/link").symlink_to("README.txt")
        result = subprocess.run([sys.executable, "-I", str(TOOL), "pack", str(self.component), "--out",
                                 str(self.directory / "out")], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("symlink", result.stderr)
        self.assertEqual(result.stdout, "")


class KeygenTest(unittest.TestCase):
    def test_writes_a_private_pem_with_mode_0600_and_prints_the_public_key(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "index.pem"
            public = run("keygen", "--out", path).stdout
            self.assertRegex(public, r"^[0-9a-f]{64}\n$")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertTrue(path.read_text().startswith("-----BEGIN PRIVATE KEY-----"))
            raw = b"signed"
            signature = component_index.load_key(path).sign(raw)
            Ed25519PublicKey.from_public_bytes(bytes.fromhex(public)).verify(signature, raw)

    def test_refuses_to_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "index.pem"
            path.write_text("keep")
            result = subprocess.run([sys.executable, "-I", str(TOOL), "keygen", "--out", str(path)],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn("exists", result.stderr)
            self.assertEqual(path.read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
