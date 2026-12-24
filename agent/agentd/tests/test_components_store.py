import hashlib
import io
import json
import os
from pathlib import Path
import platform
import tarfile
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest import mock

import support

from components.index import Index, provided
from components.store import Store
from daemon.agentd_server import AgentdServer
import component_index_fixture as catalog

HOOK, UI = "hook-token", "ui-token"
HERE = catalog.HERE
PLENTY = lambda path: 1 << 40  # noqa: E731


def archive(id="engine.gsv", version="1.0.0", platform=HERE):
    """(tar.gz bytes, index entry) of a C11 component."""
    with tempfile.TemporaryDirectory() as directory:
        top = Path(directory) / "pkg"
        payload = top / "payload"
        (payload / "bin").mkdir(parents=True)
        (payload / "bin" / "run").write_bytes(b"#!/bin/sh\necho run\n")
        os.chmod(payload / "bin" / "run", 0o755)
        (payload / "weights.bin").write_bytes(os.urandom(4096))
        doc = {"schema": "endfield-component/v1", "id": id, "version": version, "files": 2,
               "bytes": 4096 + 19, "entrypoints": {"executable": "bin/run"}, "provides": {}, "requires": {},
               "platform": platform}
        (top / "component.json").write_text(json.dumps(doc), encoding="utf-8")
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

    def test_download_and_disk_failures(self):
        _, entry = archive()
        with mock.patch("voice.transfer.BACKOFF_S", 0):
            _, job = self.install(entry)  # the url answers 404 on every attempt
        self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
        self.add(*archive())
        _, job = self.install(entry, self.store(free_space=lambda path: 0))
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        _, job = self.install({**entry, "installed_bytes": PLENTY(None)}, self.store())  # room for the archive only
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        self.assertNothingInstalled()

    def test_a_download_cut_off_goes_on_where_it_stopped_after_a_restart_and_a_cancel_drops_it(self):
        entry = self.add(*archive())
        with mock.patch("voice.transfer.BACKOFF_S", 0):
            _, job = self.install(entry, self.store(cut=1000))
        self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
        store = self.store()
        store.clean()
        self.install(entry, store)
        self.assertEqual(store._opener.starts, [1000])
        self.assertEqual(store.installed()[0]["broken"], None)
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

        with mock.patch("voice.transfer.BACKOFF_S", 0):
            store, _ = self.install(entry, self.store(cut=1000))
        self.assertFalse(store.cancel(entry["id"]))
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_a_cancel_deletes_nothing_but_a_download(self):
        store, _ = self.install(self.add(*archive()))
        photos = self.root.parent / "Photos"
        photos.mkdir()
        for id in (str(photos), "..", "../../Photos", ".", ""):
            self.assertFalse(store.cancel(id))
        self.assertTrue(photos.is_dir())
        self.assertEqual(store.installed()[0]["broken"], None)

    def test_a_download_nothing_went_on_with_for_a_week_is_dropped(self):
        entry = self.add(*archive())
        with mock.patch("voice.transfer.BACKOFF_S", 0):
            self.install(entry, self.store(cut=1000))
        with mock.patch("components.store.time.time", lambda: 8 * 86400 + os.stat(self.root).st_mtime):
            Store(self.root).clean()
        self.assertEqual(list((self.root / ".staging").glob("*/*")), [])

    def test_clean_goes_on_past_files_it_does_not_know_among_the_downloads(self):
        self.install(self.add(*archive()))
        old, stray = self.root / "engine.gsv" / "0.9.0", self.root / ".staging" / "service.mocap-1.0.0"
        old.mkdir()
        (stray / "component").mkdir(parents=True)
        (stray / "component.tar.gz.partial").write_bytes(b"half")
        (self.root / ".staging" / ".DS_Store").write_bytes(b"")
        Store(self.root).clean()
        self.assertEqual((list((self.root / ".staging").iterdir()), old.exists()), ([], False))

    def test_clean_keeps_folders_the_store_did_not_make(self):
        (self.root / "Photos2019").mkdir(parents=True)
        (self.root / "Photos2019" / "a.jpg").write_bytes(b"jpg")
        (self.root / "runtime.node").mkdir()
        Store(self.root).clean()  # no installed.json: not a store yet
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["Photos2019", "runtime.node"])
        store, _ = self.install(self.add(*archive()))
        Store(self.root).clean()
        self.assertEqual(sorted(p.name for p in self.root.iterdir()),
                         [".lock", ".staging", "Photos2019", "engine.gsv", "installed.json"])
        self.assertEqual(store.installed()[0]["broken"], None)

    def assertNothingInstalled(self):
        self.assertFalse((self.root / "installed.json").exists())
        self.assertEqual([p.name for p in self.root.iterdir() if p.name not in (".lock", ".staging")], [])
        self.assertFalse([p for p in (self.root / ".staging").rglob("*") if p.name.endswith(".partial") or p.name == "component"])


class IndexTest(unittest.TestCase):
    def test_each_app_is_offered_the_versions_it_can_run_beside_an_entry_it_cannot_read(self):
        entries = [catalog.entry(version="1.0.0", requires={"runtime.python": "3.12", "props-table": "1"}),
                   catalog.entry("engine.later", kind="kind-of-a-later-app"), "no entry",
                   catalog.entry(version="2.0.0", requires={"runtime.python": "3.13", "props-table": "2"}),
                   catalog.entry(version="2.0.0", revoked="listed twice")]
        for provides, installable, needs_app in (
                ({"runtime.python": "3.12.9", "props-table": "1"}, ["1.0.0"], ["2.0.0"]),
                ({"runtime.python": "3.13.0", "props-table": "2"}, ["2.0.0"], ["1.0.0"]),
                ({"runtime.python": "3.13.0"}, [], ["1.0.0", "2.0.0"])):
            index = Index(catalog.INDEX_URL, HERE, catalog.FakeOpener(catalog.listing(entries)), provides)
            with self.subTest(provides), self.assertLogs("components.index", "WARNING") as logs:
                index.refresh()
                self.assertEqual(index.status()["state"], "ready")
                self.assertEqual([e["version"] for e in index.entries() if index.installable(e)], installable)
                self.assertEqual([e["version"] for e in index.entries() if index.needs_app(e)], needs_app)
                self.assertEqual([line.rpartition(": ")[2] for line in logs.output], ["1, 2, 4"])

    def test_an_app_provides_its_python_its_components_and_what_they_provide(self):
        with tempfile.TemporaryDirectory() as directory:
            for id, provides in (("renderer", {"props-table": "1"}), ("agentd", {"C6": "1"})):
                (Path(directory) / id).mkdir()
                (Path(directory) / id / "component.json").write_text(json.dumps({"id": id, "version": "7", "provides": provides}),
                                                                     encoding="utf-8")
            self.assertEqual(provided(Path(directory)), {"runtime.python": platform.python_version(), "renderer": "7",
                                                         "props-table": "1", "agentd": "7", "C6": "1"})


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
        self.server.component_index = Index(catalog.INDEX_URL, HERE, opener, {"runtime.python": "3.13.9"})
        self.ended = []
        self.server.component_store = Store(self.root, opener=opener, free_space=PLENTY,
                                            on_end=lambda *end: self.ended.append(end))
        self.thread = support.serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def test_refresh_install_and_remove(self):
        code, body = self.request("POST", "/components/refresh")
        self.assertEqual((code, body["index"]["state"]), (200, "ready"))
        self.assertEqual([(a["id"], a["installable"]) for a in body["available"]],
                         [("engine.gsv", True), ("engine.old", False), ("runtime.win", False)])
        self.assertEqual(body["available"][0], {**self.entry, "revoked": None, "installable": True, "needs_app": False})
        code, body = self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})
        self.assertEqual(code, 202)
        self.assertEqual(body["jobs"], [{"id": "engine.gsv", "version": "1.0.0", "op": "install",
                                         "state": "downloading", "fraction": 0.0, "reason": None}])
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"}),
                         (409, {"error": "busy"}))
        self.server.sessions = SimpleNamespace(sessions={"own:1": SimpleNamespace(busy=True)})
        self.assertEqual(self.request("GET", "/running"), (200, {"running": ["coding"]}))
        self.server.sessions = None
        self.gate.set()
        support.until(self, lambda: self.request("GET", "/components")[1]["jobs"][0]["state"] == "done")
        self.assertEqual(self.request("GET", "/running"), (200, {"running": []}))
        code, body = self.request("GET", "/components")
        self.assertEqual(body["store"]["installed"], [{"id": "engine.gsv", "version": "1.0.0", "bytes": 4096 + 19,
                                                       "files": 2, "platform": HERE, "broken": None}])
        code, body = self.request("POST", "/components/remove", {"id": "engine.gsv"})
        self.assertEqual((code, body["store"]["installed"]), (200, []))
        self.assertEqual(self.request("POST", "/components/remove", {"id": "engine.gsv"}),
                         (404, {"error": "not_installed"}))
        self.assertEqual(self.ended, [("engine.gsv", True)] * 2)  # the shell restarts agentd on these alone

    def test_cancel_stops_a_running_install(self):
        self.request("POST", "/components/refresh")
        self.assertEqual(self.request("POST", "/components/cancel", {"id": "engine.gsv"}), (404, {"error": "not_running"}))
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})[0], 202)
        thread = self.server.component_store._jobs["engine.gsv"][1]._thread
        code, body = self.request("POST", "/components/cancel", {"id": "engine.gsv"})
        self.assertEqual((code, body["jobs"], body["store"]["installed"]), (200, [], []))
        self.gate.set()
        thread.join(5)
        self.assertEqual(list((self.root / ".staging").iterdir()), [], "what it brought goes")
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})[0], 202)
        support.until(self, lambda: self.request("GET", "/components")[1]["jobs"][0]["state"] == "done")


if __name__ == "__main__":
    unittest.main()
