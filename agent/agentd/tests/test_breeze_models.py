"""The Breeze model library: downloads from Hugging Face or its mirror resumed from a partial and checked by sha256,
imports of a local .gguf, the current model, and its /voice/models routes."""
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from voice import breeze_models, transfer  # noqa: E402
from voice.breeze_models import BreezeModels  # noqa: E402

COMMIT = "c" * 40
DATA = b"GGUF" + bytes(range(256)) * 400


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
    """An opener answering with DATA for any file; records (host, Range) of each request. gate: an Event each answer
    waits for after its first block."""

    def __init__(self, data=DATA):
        self.data, self.requests, self.gate = data, [], None

    def open(self, request, timeout=None):
        wanted = request.get_header("Range")
        self.requests.append((urlparse(request.full_url).hostname, wanted))
        start = int(wanted.removeprefix("bytes=").split("-")[0]) if wanted else 0
        headers = {"Content-Range": f"bytes {start}-{len(self.data) - 1}/{len(self.data)}"} if wanted else {}
        return Response(206 if wanted else 200, headers, self.data[start:], self)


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

    def models(self, sha=None):
        models = BreezeModels(self.tmp / "support", source=lambda: "huggingface", on_current=self.current.append,
                              catalog=catalog(sha), opener=self.hub)
        self.addCleanup(self.stop, models)
        return models

    def slow_copy(self):
        """Imports copy block by block instead of cloning and wait for hub.gate after their first block."""
        self.hub.gate = threading.Event()
        real = transfer.copy_blocks

        def copy(source, out, total, stop, progress):
            def waiting(done):
                progress(done)
                self.hub.gate.wait(10)
            real(source, out, total, stop, waiting)

        for patch in (mock.patch.object(breeze_models, "clone_file", return_value=False),
                      mock.patch.object(transfer, "copy_blocks", copy)):
            patch.start()
            self.addCleanup(patch.stop)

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
    def test_a_download_is_told_as_it_moves_on_and_ends(self):
        models, told = self.models(), []
        models.follow(lambda job: told.append(job and job.state))
        with mock.patch.object(transfer, "TELL_S", 60):
            models.download("q8_0")
            self.finish(models)
        self.assertEqual(told, ["downloading", "verifying", "done"])

    def test_an_unreadable_index_keeps_the_previous_import_and_selection(self):
        models = self.models()
        first = self.imported(models, self.gguf("first.gguf"))
        with mock.patch.object(Path, "read_bytes", side_effect=PermissionError("busy")):
            models.import_file(self.gguf("second.gguf"))
            support.until(self, lambda: not models._worker.running())
        state = models.state()
        self.assertEqual(state["current"], first)
        self.assertEqual([m["id"] for m in state["models"] if m["installed"]], [first])
        self.assertEqual(state["job"]["reason"], "io")

    def test_a_failed_index_write_leaves_no_import(self):
        models = self.models()
        with mock.patch.object(breeze_models, "atomic_write_json", side_effect=PermissionError("busy")):
            self.imported(models, self.gguf("new.gguf"))
        self.assertEqual(models.state()["job"]["reason"], "io")
        self.assertFalse(list(models.root.rglob("*.gguf*")))

    def test_a_start_removes_only_the_import_that_did_not_end(self):
        models = self.models()
        kept = self.imported(models, self.gguf("kept.gguf"))
        partial = models.root / "imported-0badcafe" / "model.gguf.partial"
        partial.parent.mkdir()
        partial.write_bytes(b"GGUF im")
        (models.root / "models.json").write_text("{", encoding="utf-8")
        with mock.patch.object(breeze_models.transfer, "remove_tree", side_effect=PermissionError("open")):
            self.models().resume()  # a folder another program holds stays for the next start
        self.models().resume()
        self.assertFalse(partial.parent.exists())
        self.assertEqual((models.root / kept / "model.gguf").read_bytes(), b"GGUF imported")

    def test_a_voice_that_does_not_start_keeps_the_import(self):
        models = self.models()
        with mock.patch.object(models, "_on_current", side_effect=RuntimeError("voice")):
            model_id = self.imported(models, self.gguf("new.gguf"))
        self.assertEqual(models.state()["current"], model_id)
        self.assertTrue((models.root / model_id / "model.gguf").is_file())

    def test_a_download_resumes_from_its_partial(self):
        models = self.models()
        folder = models.root / "q8_0"
        folder.mkdir(parents=True)
        (folder / "model.gguf.partial").write_bytes(DATA[:5000])

        models.download("q8_0")

        self.finish(models)
        self.assertEqual(self.hub.requests, [("huggingface.co", "bytes=5000-")])
        self.assertEqual((folder / "model.gguf").read_bytes(), DATA)
        self.assertFalse((folder / "model.gguf.partial").exists())
        entry = self.entry(models, "q8_0")
        self.assertEqual((entry["installed"], entry["current"], entry["source"]), (True, True, f"huggingface@{COMMIT}"))
        self.assertEqual(models.state()["current"], "q8_0")
        self.assertEqual(self.current, [folder / "model.gguf"])

    def test_a_resumed_download_never_tells_fewer_bytes_than_are_on_disk(self):
        models, told = self.models(), []
        folder = models.root / "q8_0"
        folder.mkdir(parents=True)
        (folder / "model.gguf.partial").write_bytes(DATA[:5000])
        models.follow(lambda job: told.append(job.done))
        models.download("q8_0")
        self.finish(models)
        self.assertEqual(told[0], 5000)

    def test_a_download_that_fails_at_once_is_told_as_running_first(self):
        models, told = self.models(), []
        models.follow(lambda job: told.append(job.state))
        with mock.patch.object(models, "_download", side_effect=transfer.Failed("disk_space")):
            for _ in range(2):
                models.download("q8_0")
                support.until(self, lambda: not models._worker.running())
        self.assertEqual(told, ["downloading", "failed"] * 2)

    def test_the_next_agentd_goes_on_with_a_download_cut_by_a_stop_but_not_with_a_cancelled_one(self):
        self.hub.gate = threading.Event()
        models = self.models()
        models.download("q8_0")
        support.until(self, lambda: self.hub.requests)
        after = self.models()
        after.resume()
        self.assertEqual(after.state()["job"]["id"], "q8_0")
        for one in (after, models):
            self.stop(one)
        later = self.models()
        later.resume()
        self.assertIsNone(later.state()["job"])

    def test_a_model_that_came_as_agentd_stopped_is_not_downloaded_again_once_deleted(self):
        models = self.models()
        models.download("q8_0")
        support.until(self, lambda: not models._worker.running())
        left = models.root / "downloading"
        left.write_text("q8_0", encoding="utf-8")  # agentd stopped before it was removed
        self.models().resume()
        self.assertFalse(left.exists())

    def test_a_wrong_sha256_deletes_the_file_and_fails(self):
        models = self.models(sha="0" * 64)

        models.download("q8_0")

        job = support.until(self, lambda: (job := models.state()["job"]) and job["state"] == "failed" and job)
        self.assertEqual((job["id"], job["reason"]), ("q8_0", "sha256"))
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
        for bad in (self.gguf("notes.txt"), self.tmp / "missing.gguf", self.tmp, self.gguf("empty.gguf", b""),
                    self.gguf("renamed.gguf", b"PK a renamed archive")):
            with self.subTest(bad=bad.name), self.assertRaises(ValueError):
                models.import_file(bad)

    def test_cancel_removes_the_partial_import(self):
        self.slow_copy()
        models = self.models()
        model_id = models.import_file(self.gguf("big.gguf", DATA)).id
        support.until(self, lambda: models.state()["job"]["bytes_done"] > 0)

        models.cancel()
        self.hub.gate.set()

        support.until(self, lambda: models.state()["job"] is None)
        self.assertFalse((models.root / model_id).exists())
        self.assertNotIn(model_id, [m["id"] for m in models.state()["models"]])

    def test_update_available_replaces_current_model_safely_and_cleans_stale_partials(self):
        models = self.models()
        models.download("q8_0")
        self.finish(models)
        self.assertFalse(self.entry(models, "q8_0")["update_available"])

        # Bump catalog commit and sha256 and verify update_available triggers and replaces safely.
        new_commit = "d" * 40
        new_data = b"GGUF" + bytes(reversed(range(256))) * 400
        updated_catalog = catalog()
        updated_catalog["commit"] = new_commit
        updated_catalog["models"][0]["sha256"] = hashlib.sha256(new_data).hexdigest()
        updated_catalog["models"][0]["bytes"] = len(new_data)
        self.hub.data = new_data
        self.current.clear()
        later = BreezeModels(self.tmp / "support", source=lambda: "huggingface", on_current=self.current.append,
                             catalog=updated_catalog, opener=self.hub)
        self.addCleanup(self.stop, later)
        self.assertTrue(self.entry(later, "q8_0")["update_available"])
        later.download("q8_0")
        self.finish(later)
        self.assertFalse(self.entry(later, "q8_0")["update_available"])
        self.assertEqual(self.entry(later, "q8_0")["source"], f"huggingface@{new_commit}")
        self.assertEqual((later.root / "q8_0" / "model.gguf").read_bytes(), new_data)
        self.assertEqual(self.current, [None, later.root / "q8_0" / "model.gguf"])
        self.assertFalse((later.root / "q8_0" / breeze_models.UPDATE_DIR).exists())

        # Leftover partial of an uninstalled catalog model is reported, deletable, and expired on resume().
        partial = later.root / "q4_k" / "model.gguf.partial"
        partial.parent.mkdir(parents=True, exist_ok=True)
        partial.write_bytes(b"half")
        self.assertEqual(self.entry(later, "q4_k")["partial_bytes"], 4)
        later.delete("q4_k")
        self.assertFalse(partial.parent.exists())
        partial.parent.mkdir(parents=True, exist_ok=True)
        partial.write_bytes(b"old")
        import os
        os.utime(partial, (0, 0))
        later.resume()
        self.assertFalse(partial.parent.exists())


class VoiceModelsRoutesTest(Case):
    request = support.request

    def setUp(self):
        from daemon.agentd_server import AgentdServer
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

        with mock.patch.object(breeze_models.transfer, "remove_tree", side_effect=PermissionError(13, "in use")):
            status, body = self.request("DELETE", f"/voice/models/{first}")
        self.assertEqual((status, body["error"]), (500, "delete_incomplete"))
        self.assertIn(first, [m["id"] for m in self.request("GET", "/voice/models")[1]["models"] if m["installed"]])
