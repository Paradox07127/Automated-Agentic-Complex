"""The Breeze model library: downloads from Hugging Face or its mirror resumed from a partial and checked by sha256,
imports of a local .gguf, the current model, and its /voice/models routes."""
import hashlib
import io
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice import breeze_models, transfer  # noqa: E402
from voice.breeze_models import BreezeModels  # noqa: E402

COMMIT = "c" * 40
DATA = bytes(range(256)) * 400


def catalog(sha=None):
    return {"repo": "Owner/Repo", "commit": COMMIT, "import_margin_gib": {"mac_ram_gib": 0.5, "win_vram_gib": 1.3},
            "models": [{"id": "q8_0", "name": "Q8_0", "file": "m-q8_0.gguf", "bytes": len(DATA),
                        "sha256": sha or hashlib.sha256(DATA).hexdigest(),
                        "estimate": {"mac_ram_gib": 3.8, "win_vram_gib": 4.7}, "default": True},
                       {"id": "q4_k", "name": "Q4_K", "file": "m-q4_k.gguf", "bytes": len(DATA),
                        "sha256": hashlib.sha256(DATA).hexdigest(),
                        "estimate": {"mac_ram_gib": 2.9, "win_vram_gib": 3.5}}]}


class Response(io.BytesIO):
    def __init__(self, status, headers, body, hub):
        super().__init__(body)
        self.status, self.headers, self.hub, self.reads = status, headers, hub, 0

    def read(self, size=-1):
        self.reads += 1
        if self.reads > 1 and self.hub.gate is not None:
            self.hub.gate.wait(10)
        return super().read(size)


class Hub:
    """An opener answering both hosts with DATA for any file; records (method, host, Range, timeout) of each request.
    silent: hosts whose requests time out; gate: an Event each answer waits for after its first block."""

    def __init__(self):
        self.requests, self.silent, self.gate = [], set(), None

    def open(self, request, timeout=None):
        host = urlparse(request.full_url).hostname
        wanted = request.get_header("Range")
        self.requests.append((request.get_method(), host, wanted, timeout))
        if host in self.silent:
            raise urllib.error.URLError(TimeoutError("timed out"))
        if request.get_method() == "HEAD":
            return Response(200, {}, b"", self)
        start = int(wanted.removeprefix("bytes=").split("-")[0]) if wanted else 0
        headers = {"Content-Range": f"bytes {start}-{len(DATA) - 1}/{len(DATA)}"} if wanted else {}
        return Response(206 if wanted else 200, headers, DATA[start:], self)

    def gets(self):
        return [(host, wanted) for method, host, wanted, _ in self.requests if method == "GET"]


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.hub = Hub()
        self.current = []
        chunk = mock.patch.object(transfer, "CHUNK", 1000)
        chunk.start()
        self.addCleanup(chunk.stop)

    def models(self, source="huggingface", sha=None, free_space=None):
        models = BreezeModels(self.tmp / "support", source=lambda: source, on_current=self.current.append,
                              catalog=catalog(sha), opener=self.hub, free_space=free_space)
        self.addCleanup(self.stop, models)
        return models

    def chunked(self, before_read):
        """Imports copy block by block instead of cloning; before_read() runs before each block is read."""
        real = transfer.read

        def read(stream, count, stop):
            before_read()
            return real(stream, count, stop)

        for patch in (mock.patch.object(breeze_models, "clone_file", return_value=False),
                      mock.patch.object(transfer, "read", read)):
            patch.start()
            self.addCleanup(patch.stop)

    def slow_copy(self):
        """Imports copy block by block and wait for hub.gate after their first block."""
        self.hub.gate = threading.Event()
        blocks = []
        self.chunked(lambda: (blocks and self.hub.gate.wait(10), blocks.append(1)))

    def imported(self, models, path):
        """The id of the model imported from path once its copy has ended."""
        model_id = models.import_file(path).id
        self.finish(models)
        return model_id

    def stop(self, models):
        """Ends a download the test left running before its files go."""
        models.cancel()
        if self.hub.gate is not None:
            self.hub.gate.set()
        self.finish(models)

    def finish(self, models):
        """Waits for the download to end: installed, cancelled or failed."""
        support.until(self, lambda: (job := models.state()["job"]) is None or job["state"] == "failed")

    def entry(self, models, model_id):
        return next(m for m in models.state()["models"] if m["id"] == model_id)

    def gguf(self, name, data=b"GGUF imported"):
        path = self.tmp / name
        path.write_bytes(data)
        return path


class BreezeModelsTest(Case):
    def test_a_download_resumes_from_its_partial(self):
        models = self.models()
        folder = models.root / "q8_0"
        folder.mkdir(parents=True)
        (folder / "model.gguf.partial").write_bytes(DATA[:5000])

        models.download("q8_0")

        self.finish(models)
        self.assertEqual(self.hub.gets(), [("huggingface.co", "bytes=5000-")])
        self.assertEqual((folder / "model.gguf").read_bytes(), DATA)
        self.assertFalse((folder / "model.gguf.partial").exists())
        entry = self.entry(models, "q8_0")
        self.assertEqual((entry["installed"], entry["current"], entry["source"]), (True, True, f"huggingface@{COMMIT}"))
        self.assertEqual(models.state()["current"], "q8_0")
        self.assertEqual(self.current, [folder / "model.gguf"])

    def test_a_sha_mismatch_deletes_the_file_and_fails(self):
        models = self.models(sha="0" * 64)

        models.download("q8_0")

        job = support.until(self, lambda: (job := models.state()["job"]) and job["state"] == "failed" and job)
        self.assertEqual((job["id"], job["reason"]), ("q8_0", "sha_mismatch"))
        self.assertEqual(list((models.root / "q8_0").iterdir()), [])
        self.assertFalse(self.entry(models, "q8_0")["installed"])
        self.assertEqual((models.state()["current"], self.current), (None, []))

    def test_import_copies_the_file_and_leaves_the_original_alone(self):
        original = self.gguf("Mine.GGUF")
        before = original.stat()
        models = self.models()

        model_id = self.imported(models, original)

        self.assertRegex(model_id, r"^imported-[0-9a-f]{8}$")
        self.assertEqual((models.root / model_id / "model.gguf").read_bytes(), b"GGUF imported")
        self.assertEqual((original.read_bytes(), original.stat().st_mtime_ns), (b"GGUF imported", before.st_mtime_ns))
        entry = self.entry(models, model_id)
        self.assertEqual((entry["name"], entry["source"], entry["precision"], entry["bytes"], entry["current"]),
                         ("Mine", "imported", None, len(b"GGUF imported"), True))
        for bad in (self.gguf("notes.txt"), self.tmp / "missing.gguf", self.tmp, self.gguf("empty.gguf", b"")):
            with self.subTest(bad=bad.name), self.assertRaises(ValueError):
                models.import_file(bad)

    def test_cancel_removes_the_partial_import(self):
        self.slow_copy()
        models = self.models()
        model_id = models.import_file(self.gguf("big.gguf", DATA)).id
        support.until(self, lambda: models.state()["job"]["bytes"] > 0)

        models.cancel()
        self.hub.gate.set()

        support.until(self, lambda: models.state()["job"] is None)
        self.assertFalse((models.root / model_id).exists())
        self.assertNotIn(model_id, [m["id"] for m in models.state()["models"]])

    def test_a_cancel_during_verifying_installs_nothing(self):
        models = self.models()
        real = breeze_models.digest

        def verify(path):
            models.cancel()
            return real(path)

        with mock.patch.object(breeze_models, "digest", verify):
            models.download("q8_0")
            support.until(self, lambda: models.state()["job"] is None)
        self.assertEqual(list((models.root / "q8_0").iterdir()), [])
        self.assertFalse(self.entry(models, "q8_0")["installed"])
        self.assertEqual((models.state()["current"], self.current), (None, []))

    def test_a_cancel_after_a_cloned_import_installs_nothing(self):
        models = self.models()

        def clone(source, target):
            Path(target).write_bytes(Path(source).read_bytes())
            models.cancel()
            return True

        with mock.patch.object(breeze_models, "clone_file", clone):
            model_id = models.import_file(self.gguf("big.gguf", DATA)).id
            support.until(self, lambda: models.state()["job"] is None)
        self.assertFalse((models.root / model_id).exists())
        self.assertNotIn(model_id, [m["id"] for m in models.state()["models"]])
        self.assertEqual((models.state()["current"], self.current), (None, []))

    def test_a_cancel_after_the_last_block_installs_nothing(self):
        models = self.models()
        real = models._install

        def install(entry):  # cancel lands after the file is in place, before its entry is written
            models.cancel()
            real(entry)
        models._install = install

        models.download("q8_0")
        self.finish(models)
        model_id = models.import_file(self.gguf("big.gguf", DATA)).id
        self.finish(models)

        self.assertIsNone(models.state()["job"])
        self.assertFalse((models.root / "q8_0").exists())
        self.assertFalse((models.root / model_id).exists())
        self.assertEqual([m["id"] for m in models.state()["models"] if m["installed"]], [])
        self.assertEqual((models.state()["current"], self.current), (None, []))

    def test_an_import_without_the_space_fails_with_disk_space(self):
        models = self.models(free_space=lambda path: transfer.SPACE_MARGIN + len(DATA) - 1)

        model_id = models.import_file(self.gguf("big.gguf", DATA)).id

        job = support.until(self, lambda: (job := models.state()["job"]) and job["state"] == "failed" and job)
        self.assertEqual((job["id"], job["reason"]), (model_id, "disk_space"))
        self.assertFalse((models.root / model_id).exists())
        self.assertEqual((models.state()["current"], self.current), (None, []))

    def test_a_delete_waits_for_the_server_to_leave_the_model_and_keeps_its_entry_until_the_files_are_gone(self):
        models = self.models()
        old = self.imported(models, self.gguf("a.gguf"))
        new = self.imported(models, self.gguf("b.gguf"))
        stopping, stopped, seen = threading.Event(), threading.Event(), []

        def on_current(path):  # set_model(new) stops the server that has old's file open
            seen.append(path)
            if path is not None and path.parent.name == new:
                stopping.set()
                stopped.wait(5)
        models._on_current = on_current
        activating = threading.Thread(target=models.activate, args=(new,))
        activating.start()
        self.assertTrue(stopping.wait(5))
        deleting = threading.Thread(target=models.delete, args=(old,))
        deleting.start()
        deleting.join(0.2)
        self.assertTrue((models.root / old / "model.gguf").exists(), "removed while the server still had it open")
        stopped.set()
        activating.join(5)
        deleting.join(5)
        self.assertFalse((models.root / old).exists())

        real = os.unlink

        def unlink(path, *args, **kwargs):  # a file Windows keeps while a process has it open
            if Path(path).name == "model.gguf":
                raise PermissionError(13, "in use", str(path))
            return real(path, *args, **kwargs)
        with mock.patch.object(os, "unlink", unlink):
            with self.assertRaises(OSError):
                models.delete(new)
        self.assertEqual(seen[-1], None, "the server stopped before the files went")
        self.assertEqual([m["id"] for m in models.state()["models"] if m["installed"]], [new], "its entry stays")
        self.assertTrue((models.root / new / "model.gguf").exists())
        models.delete(new)
        self.assertEqual([m["id"] for m in models.state()["models"] if m["installed"]], [])


class VoiceModelsRoutesTest(Case):
    request = support.request

    def setUp(self):
        super().setUp()
        support.enable_plugins(self, "voice")
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI)
        self.thread = support.serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.server.breeze_models = self.models()

    def test_import_activate_and_delete(self):
        self.slow_copy()
        self.assertEqual(self.request("POST", "/voice/models/import", {"path": str(self.gguf("a.txt"))}),
                         (400, {"error": "invalid_payload"}))
        status, body = self.request("POST", "/voice/models/import", {"path": str(self.gguf("a.gguf", DATA))})
        first = body["job"]["id"]
        self.assertEqual((status, list(body), body["job"]["state"]), (202, ["job"], "importing"))
        self.assertEqual(self.request("POST", "/voice/models/import", {"path": str(self.gguf("b.gguf"))}),
                         (409, {"error": "busy"}))
        self.hub.gate.set()
        support.until(self, lambda: self.request("GET", "/voice/models")[1]["current"] == first)
        second = self.imported(self.server.breeze_models, self.gguf("b.gguf"))

        status, body = self.request("POST", "/voice/models/activate", {"id": second})
        self.assertEqual((status, body["current"]), (200, second))
        self.assertEqual(self.request("POST", "/voice/models/activate", {"id": "q8_0"}),
                         (404, {"error": "unknown_model"}))
        self.assertEqual(self.request("POST", "/voice/models/activate", {})[0], 400)

        status, body = self.request("DELETE", f"/voice/models/{second}")
        self.assertEqual((status, body["current"], [m["id"] for m in body["models"] if m["installed"]]),
                         (200, None, [first]))
        self.assertEqual(self.request("DELETE", f"/voice/models/{second}"), (404, {"error": "unknown_model"}))

        with mock.patch.object(breeze_models.shutil, "rmtree", side_effect=PermissionError(13, "in use")):
            status, body = self.request("DELETE", f"/voice/models/{first}")
        self.assertEqual((status, body["error"]), (500, "delete_incomplete"))
        self.assertIn(first, [m["id"] for m in self.request("GET", "/voice/models")[1]["models"] if m["installed"]])


if __name__ == "__main__":
    unittest.main()
