import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import tarfile
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest import mock

import support

from components.index import Index
from components import store as store_module
from components.store import Job, Store
from daemon.agentd_server import AgentdServer
from mocap.installed import COMPONENT, Server as MocapServer
import test_components_index as catalog
from voice.providers.local_proc import READY, _Stopped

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
        doc = {"schema": "endfield-component/v1", "id": id, "version": version, "files": 2,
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

    def test_download_and_disk_failures(self):
        _, entry = archive()
        with mock.patch("voice.base_model.BACKOFF_S", 0):
            _, job = self.install(entry)  # the url answers 404 on every attempt
        self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
        self.add(*archive())
        _, job = self.install(entry, self.store(free_space=lambda path: 0))
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        _, job = self.install({**entry, "installed_bytes": PLENTY(None)}, self.store())  # room for the archive only
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        self.assertNothingInstalled()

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

    def test_a_remove_during_an_update_download_keeps_it_removed(self):
        store, _ = self.install(self.add(*archive(version="1.0.0")))
        data, update = archive(version="2.0.0")
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.files[update["url"]] = data
        store._opener = catalog.FakeOpener(self.files, held={update["url"]}, gate=gate)
        self.assertTrue(store.install(update))
        support.until(self, lambda: store.jobs()[0]["state"] == "downloading")
        thread = store._jobs["engine.gsv"].thread
        self.assertTrue(store.remove("engine.gsv"))
        gate.set()
        thread.join(5)
        self.assertEqual(store.versions(), {})
        self.assertFalse((self.root / "engine.gsv").exists())
        self.assertEqual(store.jobs(), [])  # not listed as a failed install
        _, job = self.install(update, store)  # a later install of it goes through
        self.assertEqual((job["state"], store.versions()), ("done", {"engine.gsv": "2.0.0"}))

    def test_a_remove_during_a_first_install_leaves_the_install_alone(self):
        data, entry = archive()
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.files[entry["url"]] = data
        store = self.store(held={entry["url"]}, gate=gate)
        self.assertTrue(store.install(entry))
        support.until(self, lambda: store.jobs()[0]["state"] == "downloading")
        self.assertFalse(store.remove("engine.gsv"))  # not installed yet: nothing removed, nothing cancelled
        gate.set()
        support.until(self, lambda: store.jobs()[0]["state"] in ("done", "failed"))
        self.assertEqual((store.jobs()[0]["state"], store.versions()), ("done", {"engine.gsv": "1.0.0"}))

    def test_a_cancelled_download_installs_nothing_and_the_next_install_starts_over(self):
        data, entry = archive()
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.files[entry["url"]] = data
        store = self.store(held={entry["url"]}, gate=gate)
        self.assertFalse(store.cancel("engine.gsv"))  # nothing runs: nothing happens
        self.assertTrue(store.install(entry))
        support.until(self, lambda: store.jobs()[0]["state"] == "downloading")
        thread = store._jobs["engine.gsv"].thread
        self.assertTrue(store.cancel("engine.gsv"))
        self.assertEqual(store.jobs(), [])
        self.assertFalse(store.install(entry))  # busy until the download has stopped and cleaned up
        gate.set()
        thread.join(5)
        self.assertEqual(store.versions(), {})
        self.assertNothingInstalled()
        _, job = self.install(entry, store)
        self.assertEqual((job["state"], store.versions()), ("done", {"engine.gsv": "1.0.0"}))
        self.assertFalse(store.cancel("engine.gsv"))  # done: still installed
        self.assertEqual(store.installed()[0]["broken"], None)

    def test_a_cancel_as_the_install_moves_into_place_leaves_it_installed_or_not_at_all(self):
        real_place = Store._place
        for when, versions in (("before", {}), ("after", {"engine.gsv": "1.0.0"})):
            with self.subTest(when=when):
                shutil.rmtree(self.root, ignore_errors=True)
                entry = self.add(*archive())
                store = self.store()

                def place(job, entry, unpacked):
                    if when == "before":
                        store.cancel(job.id)
                    result = real_place(store, job, entry, unpacked)
                    if when == "after":
                        store.cancel(job.id)
                    return result
                with mock.patch.object(store, "_place", side_effect=place):
                    self.assertTrue(store.install(entry))
                    store._jobs["engine.gsv"].thread.join(5)
                self.assertEqual((store.versions(), store.jobs()), (versions, []))
                if versions:
                    self.assertEqual(store.installed()[0]["broken"], None)
                else:
                    self.assertNothingInstalled()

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

    def test_cancel_stops_a_running_install(self):
        self.request("POST", "/components/refresh")
        self.assertEqual(self.request("POST", "/components/cancel", {"id": "engine.gsv"}), (404, {"error": "not_running"}))
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})[0], 202)
        thread = self.server.component_store._jobs["engine.gsv"].thread
        code, body = self.request("POST", "/components/cancel", {"id": "engine.gsv"})
        self.assertEqual((code, body["jobs"], body["store"]["installed"]), (200, [], []))
        self.gate.set()
        thread.join(5)
        self.assertEqual(self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})[0], 202)
        support.until(self, lambda: self.request("GET", "/components")[1]["jobs"][0]["state"] == "done")

    def test_removing_the_mocap_service_stops_it_for_good(self):
        data, entry = archive(id=COMPONENT)
        store = self.server.component_store = Store(self.root, opener=catalog.FakeOpener({entry["url"]: data}),
                                                    free_space=PLENTY)
        self.assertTrue(store.install(entry))
        support.until(self, lambda: store.jobs()[0]["state"] == "done")
        service = IdleMocap(self.root.parent / "mocap-run", lambda: store.payload(COMPONENT))
        self.addCleanup(service.close)
        self.server.mocap = SimpleNamespace(installed=service)
        service.start()
        support.until(self, lambda: service.status().state == "ready")
        real_stop = service.stop

        def stop_then_capture():
            real_stop()
            service.start()  # a capture that begins as the service has stopped
        service.stop = stop_then_capture
        code, body = self.request("POST", "/components/remove", {"id": COMPONENT})
        self.assertEqual((code, body["store"]["installed"]), (200, []))
        self.assertEqual(service.status().state, "stopped")
        self.assertFalse((self.root / COMPONENT).exists())


class IdleMocap(MocapServer):
    """The installed mocap service with a run that only waits for its stop."""

    def _run(self, stop, procs, ready_at):
        self._set(state=READY, url="http://127.0.0.1:9")
        stop.wait()
        raise _Stopped


if __name__ == "__main__":
    unittest.main()
