import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile
import threading
import unittest
from unittest import mock

import support

from components.index import Index
from components import store as store_module
from components.store import Job, Store
from daemon.agentd_server import AgentdServer
import test_components_index as catalog

HOOK, UI = "hook-token", "ui-token"
HERE = catalog.HERE
PLENTY = lambda path: 1 << 40  # noqa: E731


def archive(id="engine.gsv", version="1.0.0", platform=HERE, drop=None):
    """(tar.gz bytes, index entry) of a C11 component; drop: "component.json" or "payload", left out."""
    with tempfile.TemporaryDirectory() as directory:
        top = Path(directory) / "pkg"
        payload = top / "payload"
        (payload / "bin").mkdir(parents=True)
        (payload / "bin" / "run").write_bytes(b"#!/bin/sh\necho run\n")
        os.chmod(payload / "bin" / "run", 0o755)
        (payload / "weights.bin").write_bytes(os.urandom(4096))
        doc = {"schema": "endfield-component/v1", "id": id, "version": version, "tree_sha256": "b" * 64, "files": 2,
               "bytes": 4096 + 19, "entrypoints": {"executable": "bin/run"}, "provides": {}, "requires": {},
               "platform": platform}
        (top / "component.json").write_text(json.dumps(doc), encoding="utf-8")
        if drop == "payload":
            shutil.rmtree(payload)
        elif drop is not None:
            (top / drop).unlink()
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w:gz") as tar:
            tar.add(top, arcname="pkg")
    data = stream.getvalue()
    return data, catalog.entry(id, version, platform, bytes=len(data), sha256=hashlib.sha256(data).hexdigest())


class StoreTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "components"
        self.files = {}

    def store(self, free_space=PLENTY, **opener):
        return Store(self.root, opener=catalog.FakeOpener(self.files, **opener), free_space=free_space)

    def install(self, entry, store=None):
        store = store or self.store()
        self.assertTrue(store.install(entry))
        support.until(self, lambda: store.jobs()[0]["state"] in ("done", "failed"))
        return store, store.jobs()[0]

    def add(self, data, entry):
        self.files[entry["url"]] = data
        return entry

    def test_install_places_the_component_and_records_it(self):
        entry = self.add(*archive())
        store, job = self.install(entry)
        self.assertEqual(job, {"id": "engine.gsv", "version": "1.0.0", "op": "install", "state": "done",
                               "fraction": 1.0, "reason": None})
        directory = self.root / "engine.gsv" / "1.0.0"
        self.assertEqual((directory / "payload" / "bin" / "run").read_bytes(), b"#!/bin/sh\necho run\n")
        self.assertEqual(json.loads((self.root / "installed.json").read_text(encoding="utf-8")), {"engine.gsv": "1.0.0"})
        self.assertFalse((self.root / ".staging" / "engine.gsv-1.0.0").exists())
        self.assertEqual(store.installed(), [{"id": "engine.gsv", "version": "1.0.0", "bytes": 4096 + 19, "files": 2,
                                              "platform": HERE, "broken": None}])

    def test_new_version_replaces_the_old_one(self):
        self.install(self.add(*archive()))
        self.install(self.add(*archive(version="1.1.0")))
        self.assertEqual(json.loads((self.root / "installed.json").read_text(encoding="utf-8")), {"engine.gsv": "1.1.0"})
        self.assertEqual(sorted(p.name for p in (self.root / "engine.gsv").iterdir()), ["1.1.0"])

    def test_sha256_mismatch_fails(self):
        data, entry = archive()
        self.files[entry["url"]] = data
        _, job = self.install({**entry, "sha256": "0" * 64})
        self.assertEqual((job["state"], job["reason"]), ("failed", "sha256"))
        self.assertNothingInstalled()

    def test_archive_without_a_manifest_or_payload_fails(self):
        for drop, reason in (("component.json", "manifest:missing"), ("payload", "tree")):
            with self.subTest(drop=drop):
                entry = self.add(*archive(drop=drop))
                _, job = self.install(entry)
                self.assertEqual((job["state"], job["reason"]), ("failed", reason))
                self.assertNothingInstalled()

    def test_download_and_disk_failures(self):
        _, entry = archive()
        with mock.patch("voice.base_model.BACKOFF_S", 0):
            _, job = self.install(entry)  # the url answers 404 on every attempt
        self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
        self.add(*archive())
        _, job = self.install(entry, self.store(free_space=lambda path: 0))
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        self.assertNothingInstalled()

    def test_remove_drops_the_record_then_the_directory(self):
        store, _ = self.install(self.add(*archive()))
        self.assertTrue(store.remove("engine.gsv"))
        self.assertEqual(json.loads((self.root / "installed.json").read_text(encoding="utf-8")), {})
        self.assertFalse((self.root / "engine.gsv").exists())
        self.assertFalse(store.remove("engine.gsv"))
        self.assertFalse(store.remove(".."))

    def test_missing_or_bad_directory_is_reported_broken_and_kept(self):
        store, _ = self.install(self.add(*archive()))
        manifest = self.root / "engine.gsv" / "1.0.0" / "component.json"
        manifest.write_text(json.dumps({**json.loads(manifest.read_text(encoding="utf-8")), "files": -1}), encoding="utf-8")
        self.assertEqual(store.installed()[0]["broken"], "manifest:files")
        manifest.write_text("{", encoding="utf-8")
        self.assertEqual(store.installed()[0]["broken"], "manifest")
        manifest.unlink()
        self.assertEqual(store.installed(), [{"id": "engine.gsv", "version": "1.0.0", "bytes": None, "files": None,
                                              "platform": None, "broken": "missing"}])
        self.assertEqual(json.loads((self.root / "installed.json").read_text(encoding="utf-8")), {"engine.gsv": "1.0.0"})

    def test_clean_removes_staging_and_orphan_directories(self):
        store, _ = self.install(self.add(*archive()))
        leftovers = [self.root / ".staging" / "engine.gsv-2.0.0" / "component", self.root / "engine.gsv" / "0.9.0",
                     self.root / "runtime.node" / "1.0.0", self.root / ".replaced-abc" / "component"]
        for path in leftovers:
            path.mkdir(parents=True)
        Store(self.root).clean()
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), [".lock", "engine.gsv", "installed.json"])
        self.assertEqual([p.name for p in (self.root / "engine.gsv").iterdir()], ["1.0.0"])
        self.assertEqual(store.installed()[0]["broken"], None)

    def test_clean_of_a_missing_store_creates_nothing(self):
        Store(self.root).clean()
        self.assertFalse(self.root.exists())

    def test_clean_keeps_folders_the_store_did_not_make(self):
        (self.root / "Photos2019").mkdir(parents=True)
        (self.root / "Photos2019" / "a.jpg").write_bytes(b"jpg")
        (self.root / "runtime.node").mkdir()
        Store(self.root).clean()  # no installed.json: not a store yet
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["Photos2019", "runtime.node"])
        store, _ = self.install(self.add(*archive()))
        Store(self.root).clean()
        self.assertEqual(sorted(p.name for p in self.root.iterdir()),
                         [".lock", "Photos2019", "engine.gsv", "installed.json"])
        self.assertEqual(store.installed()[0]["broken"], None)

    def test_an_install_during_a_remove_keeps_its_directory(self):
        store, _ = self.install(self.add(*archive(version="1.0.0")))
        unpacked = self.root.parent / "unpacked"
        with tarfile.open(fileobj=io.BytesIO(archive(version="2.0.0")[0])) as tar:
            tar.extractall(unpacked, filter="data")
        real_remove, calls = store_module._remove, []

        def remove_after_an_install(path):
            if not calls:  # the install of the same id takes the lock between remove's record and its delete
                calls.append(path)
                store._place(Job("engine.gsv", "2.0.0"), {"id": "engine.gsv", "version": "2.0.0"}, unpacked / "pkg")
            real_remove(path)
        with mock.patch.object(store_module, "_remove", side_effect=remove_after_an_install):
            self.assertTrue(store.remove("engine.gsv"))
        self.assertEqual(store.versions(), {"engine.gsv": "2.0.0"})
        self.assertEqual(store.installed()[0]["broken"], None)

    def test_a_failed_reinstall_of_the_same_version_keeps_the_old_copy(self):
        store, _ = self.install(self.add(*archive()))
        unpacked = self.root.parent / "unpacked"
        with tarfile.open(fileobj=io.BytesIO(archive()[0])) as tar:
            tar.extractall(unpacked, filter="data")
        real_rename = Path.rename

        def failing(path, target):
            if path == unpacked / "pkg":
                raise OSError("rename refused")
            return real_rename(path, target)
        with mock.patch.object(Path, "rename", autospec=True, side_effect=failing), self.assertRaises(OSError):
            store._place(Job("engine.gsv", "1.0.0"), {"id": "engine.gsv", "version": "1.0.0"}, unpacked / "pkg")
        self.assertEqual(store.installed()[0]["broken"], None)

    def test_an_unreadable_installed_json_fails_the_job(self):
        entry = self.add(*archive())
        self.root.mkdir()
        (self.root / "installed.json").write_text("{", encoding="utf-8")
        with self.assertLogs("components.store", "ERROR"):
            _, job = self.install(entry)
        self.assertEqual((job["state"], job["reason"]), ("failed", "error:JSONDecodeError"))

    def assertNothingInstalled(self):
        self.assertFalse((self.root / "installed.json").exists())
        self.assertEqual([p.name for p in self.root.iterdir() if p.name not in (".lock", ".staging")], [])
        self.assertEqual(list((self.root / ".staging").iterdir()), [])


class RoutesTest(unittest.TestCase):
    request = support.request

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "components"
        data, self.entry = archive()
        revoked = catalog.entry("engine.old", revoked="unsafe")
        other = catalog.entry("runtime.win", platform="windows-x64")
        self.files = {**catalog.listing([self.entry, revoked, other]), self.entry["url"]: data}
        self.gate = threading.Event()
        self.addCleanup(self.gate.set)
        opener = catalog.FakeOpener(self.files, held={self.entry["url"]}, gate=self.gate)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.component_index = Index(catalog.INDEX_URL, HERE, opener)
        self.server.component_store = Store(self.root, opener=opener, free_space=PLENTY)
        self.thread = support.serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def test_get_before_refresh(self):
        self.assertEqual(self.request("GET", "/components"), (200, {
            "store": {"installed": []}, "index": {"state": "absent", "reason": None, "at": None, "url_set": True},
            "available": [], "jobs": []}))

    def test_refresh_install_and_remove(self):
        code, body = self.request("POST", "/components/refresh")
        self.assertEqual((code, body["index"]["state"]), (200, "ready"))
        self.assertEqual([(a["id"], a["installable"], a["installed_version"]) for a in body["available"]],
                         [("engine.gsv", True, None), ("engine.old", False, None), ("runtime.win", False, None)])
        self.assertEqual(body["available"][0], {**self.entry, "revoked": None, "installable": True,
                                                "installed_version": None})
        code, body = self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})
        self.assertEqual(code, 202)
        self.assertEqual(body["jobs"], [{"id": "engine.gsv", "version": "1.0.0", "op": "install",
                                         "state": "downloading", "fraction": 0.0, "reason": None}])
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"}),
                         (409, {"error": "busy"}))
        self.gate.set()
        support.until(self, lambda: self.request("GET", "/components")[1]["jobs"][0]["state"] == "done")
        code, body = self.request("GET", "/components")
        self.assertEqual(body["store"]["installed"], [{"id": "engine.gsv", "version": "1.0.0", "bytes": 4096 + 19,
                                                       "files": 2, "platform": HERE, "broken": None}])
        self.assertEqual(body["available"][0]["installed_version"], "1.0.0")
        code, body = self.request("POST", "/components/remove", {"id": "engine.gsv"})
        self.assertEqual((code, body["store"]["installed"], body["available"][0]["installed_version"]), (200, [], None))
        self.assertEqual(self.request("POST", "/components/remove", {"id": "engine.gsv"}),
                         (404, {"error": "not_installed"}))

    def test_install_refusals(self):
        self.request("POST", "/components/refresh")
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "9.0.0"}),
                         (404, {"error": "unknown_component"}))
        for id in ("engine.old", "runtime.win"):
            with self.subTest(id=id):
                self.assertEqual(self.request("POST", "/components/install", {"id": id, "version": "1.0.0"}),
                                 (409, {"error": "not_installable"}))
        for body in ({"id": "engine.gsv"}, {"id": "engine.gsv", "version": 1}, ["engine.gsv"]):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/components/install", body), (400, {"error": "invalid_payload"}))
        self.assertEqual(self.request("POST", "/components/remove", {"id": 3}), (400, {"error": "invalid_payload"}))


if __name__ == "__main__":
    unittest.main()
