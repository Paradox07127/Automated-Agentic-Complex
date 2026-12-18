"""The Breeze model library: downloads from Hugging Face or its mirror resumed from a partial and checked by sha256,
imports of a local .gguf, the current model, and its /voice/models routes."""
import hashlib
import io
import json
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
from infra.platform import MODEL_MEMORY  # noqa: E402
from voice import breeze_models, transfer  # noqa: E402
from voice.breeze_models import BreezeModels, Busy  # noqa: E402

COMMIT = "c" * 40
DATA = bytes(range(256)) * 400
GIB = 1 << 30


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

    def models(self, source="huggingface", sha=None):
        models = BreezeModels(self.tmp / "support", source=lambda: source, on_current=self.current.append,
                              catalog=catalog(sha), opener=self.hub)
        self.addCleanup(self.stop, models)
        return models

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

    def test_auto_takes_the_mirror_when_hugging_face_does_not_answer_and_the_job_says_so(self):
        self.hub.silent.add("huggingface.co")
        self.hub.gate = threading.Event()
        models = self.models(source="auto")

        models.download("q8_0")

        job = support.until(self, lambda: (job := models.state()["job"]) and job["source"] and job)
        self.assertEqual((job["id"], job["source"], job["state"]), ("q8_0", "hf_mirror", "downloading"))
        self.hub.gate.set()
        self.finish(models)
        self.assertEqual(self.hub.requests[0], ("HEAD", "huggingface.co", None, 5))
        self.assertEqual(self.hub.gets(), [("hf-mirror.com", None)])
        self.assertEqual(self.entry(models, "q8_0")["source"], f"hf_mirror@{COMMIT}")

    def test_auto_keeps_hugging_face_when_it_answers(self):
        models = self.models(source="auto")

        models.download("q8_0")

        self.finish(models)
        self.assertEqual(self.hub.gets(), [("huggingface.co", None)])

    def test_a_sha_mismatch_deletes_the_file_and_fails(self):
        models = self.models(sha="0" * 64)

        models.download("q8_0")

        job = support.until(self, lambda: (job := models.state()["job"]) and job["state"] == "failed" and job)
        self.assertEqual((job["id"], job["reason"]), ("q8_0", "sha_mismatch"))
        self.assertEqual(list((models.root / "q8_0").iterdir()), [])
        self.assertFalse(self.entry(models, "q8_0")["installed"])
        self.assertEqual((models.state()["current"], self.current), (None, []))

    def test_cancel_keeps_the_partial(self):
        self.hub.gate = threading.Event()
        models = self.models()
        models.download("q8_0")
        partial = models.root / "q8_0" / "model.gguf.partial"
        support.until(self, lambda: models.state()["job"]["bytes"] > 0)

        models.cancel()
        self.hub.gate.set()

        support.until(self, lambda: models.state()["job"] is None)
        self.assertTrue(0 < partial.stat().st_size < len(DATA))
        self.assertFalse(self.entry(models, "q8_0")["installed"])

    def test_a_second_download_while_one_runs_is_busy(self):
        self.hub.gate = threading.Event()
        models = self.models()
        models.download("q8_0")

        with self.assertRaises(Busy):
            models.download("q4_k")
        with self.assertRaises(KeyError):
            models.download("q2")

    def test_import_copies_the_file_and_leaves_the_original_alone(self):
        original = self.gguf("Mine.GGUF")
        before = original.stat()
        models = self.models()

        model_id = models.import_file(original)

        self.assertRegex(model_id, r"^imported-[0-9a-f]{8}$")
        self.assertEqual((models.root / model_id / "model.gguf").read_bytes(), b"GGUF imported")
        self.assertEqual((original.read_bytes(), original.stat().st_mtime_ns), (b"GGUF imported", before.st_mtime_ns))
        entry = self.entry(models, model_id)
        self.assertEqual((entry["name"], entry["source"], entry["precision"], entry["bytes"], entry["current"]),
                         ("Mine", "imported", None, len(b"GGUF imported"), True))
        for bad in (self.gguf("notes.txt"), self.tmp / "missing.gguf", self.tmp):
            with self.subTest(bad=bad.name), self.assertRaises(ValueError):
                models.import_file(bad)

    def test_activate_calls_on_current(self):
        models = self.models()
        first = models.import_file(self.gguf("a.gguf"))
        second = models.import_file(self.gguf("b.gguf"))

        models.activate(second)

        self.assertEqual(self.current, [models.root / first / "model.gguf", models.root / second / "model.gguf"])
        self.assertEqual(models.state()["current"], second)
        with self.assertRaises(KeyError):
            models.activate("q8_0")

    def test_deleting_the_current_model_leaves_none_current(self):
        models = self.models()
        kept = models.import_file(self.gguf("a.gguf"))
        gone = models.import_file(self.gguf("b.gguf"))
        models.activate(gone)

        models.delete(gone)

        self.assertEqual(models.state()["current"], None)
        self.assertFalse((models.root / gone).exists())
        self.assertEqual([m["id"] for m in models.state()["models"] if m["installed"]], [kept])
        self.assertEqual(self.current[-1], None)
        with self.assertRaises(KeyError):
            models.delete(gone)

    def test_a_bad_models_json_reads_as_empty(self):
        models = self.models()
        models.import_file(self.gguf("a.gguf"))
        for bad in (b"{", b"[]", b'{"current": 1, "models": {}}', b'{"models": [{"id": "../x"}]}'):
            with self.subTest(bad=bad):
                (models.root / "models.json").write_bytes(bad)
                state = models.state()
                self.assertEqual((state["current"], [m["id"] for m in state["models"] if m["installed"]]), (None, []))

    def test_unknown_keys_in_models_json_are_ignored(self):
        models = self.models()
        model_id = models.import_file(self.gguf("a.gguf"))
        index = json.loads((models.root / "models.json").read_bytes())
        index["later"] = 1
        index["models"][0]["later"] = 2
        (models.root / "models.json").write_text(json.dumps(index), encoding="utf-8")

        self.assertEqual(models.state()["current"], model_id)

    def test_the_estimate_of_an_import_is_its_size_and_the_margin(self):
        models = self.models()
        model_id = models.import_file(self.gguf("a.gguf", b"G" * 4096))

        margin = catalog()["import_margin_gib"][MODEL_MEMORY]
        self.assertEqual(self.entry(models, model_id)["estimate_gib"], 4096 / GIB + margin)
        self.assertEqual(self.entry(models, "q8_0")["estimate_gib"], catalog()["models"][0]["estimate"][MODEL_MEMORY])

    def test_the_shipped_catalog_names_one_default(self):
        doc = json.loads(breeze_models.CATALOG.read_bytes())
        self.assertEqual([m["id"] for m in doc["models"] if m.get("default")], ["q8_0"])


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

    def test_get_lists_the_catalog(self):
        status, body = self.request("GET", "/voice/models")
        self.assertEqual((status, [m["id"] for m in body["models"]], body["job"], body["current"]),
                         (200, ["q8_0", "q4_k"], None, None))

    def test_download_and_cancel(self):
        self.hub.gate = threading.Event()
        for body in ({}, {"id": 1}, None):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/voice/models/download", body)[0], 400)
        self.assertEqual(self.request("POST", "/voice/models/download", {"id": "q2"}), (404, {"error": "unknown_model"}))
        status, body = self.request("POST", "/voice/models/download", {"id": "q8_0"})
        self.assertEqual((status, body["job"]["id"]), (200, "q8_0"))
        self.assertEqual(self.request("POST", "/voice/models/download", {"id": "q4_k"}),
                         (409, {"error": "download_running"}))

        self.assertEqual(self.request("POST", "/voice/models/cancel")[0], 200)
        self.hub.gate.set()
        support.until(self, lambda: self.request("GET", "/voice/models")[1]["job"] is None)

    def test_import_activate_and_delete(self):
        self.assertEqual(self.request("POST", "/voice/models/import", {"path": str(self.gguf("a.txt"))}),
                         (400, {"error": "invalid_payload"}))
        status, body = self.request("POST", "/voice/models/import", {"path": str(self.gguf("a.gguf"))})
        first = body["current"]
        self.assertEqual(status, 200)
        second = self.server.breeze_models.import_file(self.gguf("b.gguf"))

        status, body = self.request("POST", "/voice/models/activate", {"id": second})
        self.assertEqual((status, body["current"]), (200, second))
        self.assertEqual(self.request("POST", "/voice/models/activate", {"id": "q8_0"}),
                         (404, {"error": "unknown_model"}))
        self.assertEqual(self.request("POST", "/voice/models/activate", {})[0], 400)

        status, body = self.request("DELETE", f"/voice/models/{second}")
        self.assertEqual((status, body["current"], [m["id"] for m in body["models"] if m["installed"]]),
                         (200, None, [first]))
        self.assertEqual(self.request("DELETE", f"/voice/models/{second}"), (404, {"error": "unknown_model"}))


if __name__ == "__main__":
    unittest.main()
