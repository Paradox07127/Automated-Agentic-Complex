from contextlib import suppress
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import platform
import socket
import sys
import tarfile
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest import mock

import support

from components.index import Index, provided, read_entry
from components.store import Store
from daemon.agentd_server import AgentdServer
from motion import weights
from motion.installed import WEIGHTS
import component_index_fixture as catalog

SERVICE = Path(__file__).resolve().parents[3] / "motion"
HOOK, UI = "hook-token", "ui-token"
HERE = catalog.HERE
PLENTY = lambda path: 1 << 40  # noqa: E731
HUB, MIRROR = "https://huggingface.co/lab/model/resolve/1/", "https://hf-mirror.com/lab/model/resolve/1/"
MODEL, CONFIG = os.urandom(5000), b"{}"
MODELS = {("models/net/model.bin", HUB + "model.bin"): MODEL, ("models/net/config.json", HUB + "config.json"): CONFIG}


def archive(id="engine.gsv", version="1.0.0", platform=HERE, files=None, setup=None):
    """(tar.gz bytes, index entry) of a component; files: {(name, url): bytes} downloaded beside the archive; setup: its setup.py,
    which this Python runs."""
    with tempfile.TemporaryDirectory() as directory:
        top = Path(directory) / "pkg"
        payload = top / "payload"
        (payload / "bin").mkdir(parents=True)
        (payload / "bin" / "run").write_bytes(b"#!/bin/sh\necho run\n")
        os.chmod(payload / "bin" / "run", 0o755)
        (payload / "weights.bin").write_bytes(os.urandom(4096))
        doc = {"id": id, "version": version, "platform": platform, "bytes": 4096 + 19, "entrypoints": {"executable": "bin/run"},
               "provides": {}, "requires": {}}
        if setup is not None:
            doc["entrypoints"]["python"] = "python/python.exe" if os.name == "nt" else "python/bin/python3.12"
            if os.name == "nt":
                support.component_python(payload)
            else:
                (payload / "python/bin").mkdir(parents=True)
                (payload / "python/bin/python3.12").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n', encoding="utf-8")
                os.chmod(payload / "python/bin/python3.12", 0o755)
            (payload / "setup").mkdir()
            (payload / "setup/setup.py").write_text(setup, encoding="utf-8")
        (top / "component.json").write_text(json.dumps(doc), encoding="utf-8")
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w:gz") as tar:
            tar.add(top, arcname="pkg")
    data = stream.getvalue()
    more = {} if files is None else {"archive_bytes": len(data), "files": [
        {"name": name, "url": url, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)} for (name, url), raw in files.items()]}
    beside = sum(map(len, (files or {}).values()))
    return data, catalog.entry(id, version, platform, bytes=len(data) + beside, installed_bytes=10 + beside,
                               sha256=hashlib.sha256(data).hexdigest(), **more)


class StoreTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "components"
        self.files = {}

    def store(self, free_space=PLENTY, hf_source=None, **opener):
        return Store(self.root, opener=catalog.FakeOpener(self.files, **opener), free_space=free_space, hf_source=hf_source)

    def install(self, entry, store=None):
        store = store or self.store()
        self.assertTrue(store.install(entry))
        support.until(self, lambda: store.jobs()[0]["state"] in ("done", "failed"))
        store._jobs[entry["id"]][1]._thread.join(5)  # it still clears its staging, which another store would share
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

    def test_service_reinstall_distinguishes_a_missing_payload_from_missing_metadata(self):
        entry = self.add(*archive(id="service.motion", version="1.2"))
        store, _ = self.install(entry)
        payload = store.payload(entry["id"])
        payload.rename(self.root.parent / "moved")
        self.assertIsNone(store.payload(entry["id"]))
        self.assertEqual(store.installed()[0]["broken"], "missing")
        self.install(entry, store)
        (payload.parent / "component.json").unlink()
        self.assertEqual(store.installed()[0]["broken"], "manifest")
        self.assertTrue((store.payload(entry["id"]) / "bin/run").is_file())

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

    def test_an_entrys_files_come_from_the_chosen_source_into_the_payload_and_go_on_where_they_stopped(self):
        entry = self.add(*archive(files=MODELS))
        with mock.patch("voice.transfer.BACKOFF_S", 0):
            store, job = self.install(entry)  # Hugging Face answers 404
            self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
            self.assertAlmostEqual(job["fraction"], entry["archive_bytes"] / entry["bytes"])
            self.files.update({MIRROR + "model.bin": MODEL, MIRROR + "config.json": CONFIG})
            mirror = lambda: "hf_mirror"  # noqa: E731
            _, job = self.install(entry, self.store(cut=1000, hf_source=mirror))
            self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
        store = self.store(hf_source=mirror)
        _, job = self.install(entry, store)
        self.assertEqual((job["state"], job["fraction"]), ("done", 1.0))
        self.assertEqual((store._opener.urls, store._opener.starts), ([MIRROR + "model.bin", MIRROR + "config.json"], [1000, 0]))
        payload = store.payload(entry["id"])
        self.assertEqual([(payload / name).read_bytes() for name, _ in MODELS], [MODEL, CONFIG])
        self.assertTrue((payload / "bin/run").is_file())
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_an_entry_of_files_alone_needs_no_archive_and_goes_on_where_it_stopped(self):
        _, listed = archive(files=MODELS)
        size = len(MODEL) + len(CONFIG)
        entry = {key: listed[key] for key in ("id", "version", "platform", "files")} | {"bytes": size, "installed_bytes": size}
        self.files.update({HUB + "model.bin": MODEL, HUB + "config.json": CONFIG})
        with mock.patch("voice.transfer.BACKOFF_S", 0):
            _, job = self.install(entry, self.store(cut=1000))
        self.assertEqual((job["state"], job["reason"]), ("failed", "download"))
        store = self.store()
        _, job = self.install(entry, store)
        self.assertEqual((job["state"], store._opener.starts), ("done", [1000, 0]))
        payload = store.payload(entry["id"])
        self.assertEqual([(payload / name).read_bytes() for name, _ in MODELS], [MODEL, CONFIG])
        self.assertEqual(store.installed(), [{"id": entry["id"], "version": entry["version"], "bytes": size, "platform": HERE, "broken": None}])

    def test_an_install_with_files_that_do_not_fit_are_not_what_the_index_says_or_are_cancelled_leaves_nothing(self):
        entry = self.add(*archive(files=MODELS))
        self.files.update({HUB + "model.bin": MODEL, HUB + "config.json": CONFIG})
        # The files are moved into place, the archive's content is a copy.
        needed = entry["bytes"] + 10 + (256 << 20)
        _, job = self.install(entry, self.store(free_space=lambda path: needed - 1))
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        store, job = self.install(entry, self.store(free_space=lambda path: needed))
        self.assertEqual(job["state"], "done")
        store.remove(entry["id"])
        self.files[HUB + "model.bin"] = bytes(len(MODEL))
        store, job = self.install(entry)
        self.assertEqual((job["state"], job["reason"], store.installed()), ("failed", "sha256", []))
        gate = threading.Event()
        self.addCleanup(gate.set)
        store = self.store(held={HUB + "model.bin"}, gate=gate)
        store.install(entry)
        support.until(self, lambda: HUB + "model.bin" in store._opener.urls)
        self.assertTrue(store.cancel(entry["id"]))
        gate.set()
        store._jobs[entry["id"]][1]._thread.join(5)
        self.assertEqual((store.jobs(), store.installed(), list((self.root / ".staging").iterdir())), ([], [], []))

    def test_a_packages_setup_makes_what_is_placed_of_its_downloads_with_nothing_of_the_users(self):
        script = """import os, pathlib, sys
setup = pathlib.Path(__file__).parent
print("set up by", sys.flags.isolated, os.environ.get("PIP_INDEX_URL"))
(setup / "parts/model.bin").rename(setup.parent / "made.bin")
"""
        entry = self.add(*archive(files={("setup/parts/model.bin", HUB + "model.bin"): MODEL}, setup=script))
        self.files[HUB + "model.bin"] = MODEL
        entry["installed_bytes"] = 6000
        needed = entry["bytes"] + 6000 + (256 << 20)  # what it is made of goes only once it is made
        _, job = self.install(entry, self.store(free_space=lambda path: needed - 1))
        self.assertEqual((job["state"], job["reason"]), ("failed", "disk_space"))
        with mock.patch.dict(os.environ, {"PIP_INDEX_URL": "https://example.com"}), self.assertLogs("components.store", "INFO") as logs:
            store, job = self.install(entry, self.store(free_space=lambda path: needed))
        self.assertEqual((job["state"], job["reason"]), ("done", None))
        self.assertIn("set up by 1 None", logs.output[0])
        payload = store.payload(entry["id"])
        self.assertEqual(((payload / "made.bin").read_bytes(), (payload / "setup").exists()), (MODEL, False))

    def test_a_setup_that_fails_installs_nothing_says_so_and_keeps_the_download_for_the_next_try(self):
        entry = self.add(*archive(files={("setup/model.bin", HUB + "model.bin"): MODEL}, setup="import sys; sys.exit('no such wheel')"))
        self.files[HUB + "model.bin"] = MODEL
        with self.assertLogs("components.store", "WARNING") as logs:
            store, job = self.install(entry)
        self.assertEqual((job["state"], job["reason"], store.installed()), ("failed", "setup", []))
        self.assertIn("no such wheel", logs.output[0])
        self.assertFalse((self.root / entry["id"]).exists())
        store, job = self.install(entry)
        self.assertEqual((job["reason"], store._opener.urls), ("setup", []))

    def test_a_cancel_during_a_setup_ends_it_and_what_it_started(self):
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        listener.settimeout(20)
        child = f"import socket, time; s = socket.create_connection({listener.getsockname()}); time.sleep(60)"
        entry = self.add(*archive(setup=f"import subprocess, sys\nsubprocess.Popen([sys.executable, '-c', {child!r}])\n{child}"))
        store = self.store()
        store.install(entry)
        held = [listener.accept()[0] for _ in range(2)]
        self.assertEqual(store.jobs()[0]["state"], "installing")
        self.assertTrue(store.cancel(entry["id"]))
        for connection in held:
            connection.settimeout(10)
            with connection, suppress(ConnectionResetError):
                self.assertEqual(connection.recv(1), b"")
        store._jobs[entry["id"]][1]._thread.join(10)
        self.assertEqual((store.jobs(), store.installed(), list((self.root / ".staging").iterdir())), ([], [], []))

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

    def test_a_damaged_list_of_what_is_installed_deletes_nothing_and_leaves_the_store_usable(self):
        entry = self.add(*archive())
        self.install(entry)
        listed, payload = self.root / "installed.json", self.root / "engine.gsv" / "1.0.0" / "payload"
        for damaged in ("", "[]", '{"engine.gsv": null}', '{"engine.gsv": ""}', '{"engine.gsv": "../other"}', '{"..": "1.0.0"}'):
            with self.subTest(damaged):
                listed.write_text(damaged, encoding="utf-8")
                store = Store(self.root)
                with self.assertLogs("components.store", "WARNING"):
                    store.clean()
                self.assertEqual((payload.is_dir(), store.installed(), store.payload("engine.gsv")), (True, [], None))
        store, _ = self.install(entry)
        self.assertEqual(store.payload("engine.gsv"), payload)

    def test_a_damaged_entry_of_what_is_installed_loses_no_other_component(self):
        for id in ("engine.gsv", "service.motion"):
            self.install(self.add(*archive(id=id)))
        listed = self.root / "installed.json"
        listed.write_text('{"engine.gsv": null, "service.motion": "1.0.0"}', encoding="utf-8")
        Store(self.root).clean()
        store, _ = self.install(self.add(*archive(id="voice.extra")))
        store.clean()
        self.assertEqual([item["id"] for item in store.installed()], ["service.motion", "voice.extra"])
        self.assertTrue(store.payload("service.motion"))

    def test_an_install_keeps_a_later_version_another_process_places_meanwhile(self):
        first, later = self.add(*archive()), self.add(*archive(version="2.0.0"))
        other, done = self.store(), threading.Event()
        other._on_end = lambda id, changed: done.set()

        def release():
            other.install(later)
            done.wait(0.5)  # it waits for the first install to end
        store = self.store()
        store.install(first, release)
        store._jobs["engine.gsv"][1]._thread.join(5)
        self.assertTrue(done.wait(5))
        self.assertEqual(store.payload("engine.gsv"), self.root / "engine.gsv" / "2.0.0" / "payload")

    def test_clean_drops_superseded_store_copy_and_skips_unrelated_folders(self):
        self.install(self.add(*archive(id="voice.breeze", version="1.0.0")))
        self.install(self.add(*archive(id="harness.pi", version="2.0.0")))
        unrelated = self.root / "my-notes"
        unrelated.mkdir()
        (unrelated / "memo.txt").write_text("keep", encoding="utf-8")
        Store(self.root).clean(bundled={"voice.breeze": "1.0.0", "harness.pi": "1.5.0"})
        self.assertEqual([item["id"] for item in Store(self.root).installed()], ["harness.pi"])
        self.assertFalse((self.root / "voice.breeze").exists())
        self.assertTrue((unrelated / "memo.txt").is_file())

    def test_install_reuses_identical_verified_file_from_another_installed_component(self):
        entry_a = self.add(*archive(id="motion.hymotion-lite", version="1.0", files=MODELS))
        entry_b = self.add(*archive(id="motion.hymotion", version="1.0", files=MODELS))
        self.files.update({HUB + "model.bin": MODEL, HUB + "config.json": CONFIG})
        store, _ = self.install(entry_a)
        store_b = self.store()
        _, job = self.install(entry_b, store_b)
        self.assertEqual(job["state"], "done")
        # Only the archive itself was downloaded; both model files were hardlinked from entry_a.
        self.assertEqual(store_b._opener.urls, [entry_b["url"]])
        a_file = store.payload("motion.hymotion-lite") / "models/net/model.bin"
        b_file = store_b.payload("motion.hymotion") / "models/net/model.bin"
        self.assertTrue(os.path.samefile(a_file, b_file))
        store.remove("motion.hymotion-lite")
        self.assertEqual(b_file.read_bytes(), MODEL)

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

    def test_an_index_that_cannot_be_asked_for_or_read_ends_as_failed(self):
        for opener, reason in ((SimpleNamespace(open=mock.Mock(side_effect=ValueError("a redirect to no address"))), "fetch"),
                               (catalog.FakeOpener({catalog.INDEX_URL: b"[" * 200000}), "document")):
            with self.subTest(reason):
                index = Index(catalog.INDEX_URL, HERE, opener)
                with suppress(ValueError, RecursionError):
                    index.refresh()
                self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", reason))

    def test_an_entry_whose_files_could_land_elsewhere_or_do_not_add_up_is_not_read(self):
        _, good = archive(files=MODELS)
        first, second = good["files"]
        self.assertEqual({key: read_entry(good)[key] for key in ("files", "archive_bytes")},
                         {key: good[key] for key in ("files", "archive_bytes")})
        for bad in (*({"name": name} for name in ("/etc/passwd", "../evil", "models/../../evil", "C:/evil", "models\\evil", "")),
                    {"url": "http://huggingface.co/a"}, {"sha256": "short"}, {"bytes": 0}):
            with self.subTest(bad):
                self.assertIsNone(read_entry({**good, "files": [{**first, **bad}, second]}))
        self.assertIsNone(read_entry({**good, "bytes": good["archive_bytes"]}))
        self.assertIsNone(read_entry({key: value for key, value in good.items() if key != "archive_bytes"}))

    def test_what_the_app_lists_itself_is_there_without_the_index_and_is_what_the_motion_service_reads(self):
        own = weights.entries(HERE)
        index = Index(None, HERE, own=own)
        self.assertEqual([e["id"] for e in index.entries() if index.installable(e)], list(WEIGHTS.values()))
        spec = importlib.util.spec_from_file_location("motion_service", SERVICE / "server.py")
        service = importlib.util.module_from_spec(spec)
        with mock.patch.object(sys, "path", [str(SERVICE), *sys.path]):
            spec.loader.exec_module(service)
        for entry in own:
            self.assertEqual(sorted(f["name"] for f in entry["files"]), sorted(service.HYMOTION_FILES))

    def test_an_app_provides_its_python_its_components_and_what_they_provide(self):
        with tempfile.TemporaryDirectory() as directory:
            for id, provides in (("renderer", {"props-table": "1"}), ("agentd", {"voice-pack": "1"})):
                (Path(directory) / id).mkdir()
                (Path(directory) / id / "component.json").write_text(json.dumps({"id": id, "version": "7", "provides": provides}),
                                                                     encoding="utf-8")
            self.assertEqual(provided(Path(directory)), {"runtime.python": platform.python_version(), "component-setup": "1", "motion-encoder": "1",
                                                         "mocap-websockets": "17", "renderer": "7",
                                                         "props-table": "1", "agentd": "7", "voice-pack": "1"})


class RoutesTest(unittest.TestCase):
    request = support.request

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "components"
        data, self.entry = archive(files={("models/a.bin", "https://components.example/a.bin"): MODEL})
        revoked = catalog.entry("engine.old", revoked="unsafe")
        other = catalog.entry("runtime.win", platform="windows-x64")
        self.files = {**catalog.listing([self.entry, revoked, other]), self.entry["url"]: data,
                      "https://components.example/a.bin": MODEL}
        self.gate = threading.Event()
        self.addCleanup(self.gate.set)
        opener = catalog.FakeOpener(self.files, held={self.entry["url"]}, gate=self.gate)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.character_agent = support.KernelLines(self.server)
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
                         [("engine.gsv", True), ("engine.old", False)])
        listed = {key: value for key, value in self.entry.items() if key not in ("url", "sha256", "files", "archive_bytes")}
        self.assertEqual(body["available"][0], {**listed, "revoked": None, "installable": True, "needs_app": False})
        code, body = self.request("POST", "/components/install", {"id": "engine.gsv", "version": "1.0.0"})
        self.assertEqual(code, 202)
        self.assertEqual(body["jobs"], [{"id": "engine.gsv", "version": "1.0.0",
                                         "state": "downloading", "fraction": 0.0, "bytes": self.entry["bytes"], "reason": None}])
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
                                                       "platform": HERE, "broken": None}])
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

    def test_install_and_remove_release_voice_and_agent_handles(self):
        from api.components import _release
        from voice.voice_provider import EngineVoice
        voice = mock.Mock(spec=EngineVoice)
        agent = mock.Mock()
        server = SimpleNamespace(mocap=None, motion=None, voice_kind="gsv_cpp", voice=voice, character_agent=agent)
        self.assertIs(_release(server, "voice.gsv"), voice.close)
        self.assertIsNone(_release(server, "voice.breeze"))
        server.voice_kind = "breeze_cpp"
        self.assertIs(_release(server, "voice.breeze"), voice.close)
        self.assertIs(_release(server, "harness.pi"), agent.close)
