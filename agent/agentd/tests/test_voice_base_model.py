import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice import base_model  # noqa: E402
from voice.base_model import BaseModel, load_manifest  # noqa: E402
from support import serve_in_thread, until  # noqa: E402

SHA_A = hashlib.sha256(b"a").hexdigest()


class FileServer:
    """Serves the files of a directory; records each request's path and Range header.

    range_mode: "on" answers Range with 206, "ignore" answers it with the whole file (200), "416" refuses it.
    cut: {name: n} sends only the first n bytes of the next full answer for name, then closes the connection."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.range_mode = "on"
        self.cut = {}
        self.requests = []
        lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                name = self.path.lstrip("/")
                wanted = self.headers.get("Range")
                with lock:
                    outer.requests.append((name, wanted))
                    cut = outer.cut.pop(name, None)
                data = (outer.directory / name).read_bytes()
                start = 0
                if wanted and outer.range_mode == "416":
                    self.send_response(416)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if wanted and outer.range_mode == "on":
                    start = int(wanted.removeprefix("bytes=").split("-")[0])
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
                else:
                    self.send_response(200)
                body = data[start:]
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body if cut is None else body[:cut])

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serve_in_thread(self.server)

    def url(self, name):
        return f"http://127.0.0.1:{self.server.server_address[1]}/{name}"

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class BaseModelTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.served = Path(tmp.name) / "served"
        self.served.mkdir()
        self.support = Path(tmp.name) / "support"
        self.server = FileServer(self.served)
        self.addCleanup(self.server.stop)
        backoff = mock.patch.object(base_model, "BACKOFF_S", 0)
        backoff.start()
        self.addCleanup(backoff.stop)
        self.blobs = {"model.bin": bytes(range(256)) * 400, "config.json": b'{"sample_rate": 32000}'}
        for name, data in self.blobs.items():
            (self.served / name).write_bytes(data)

    def manifest(self, **sha):
        return load_manifest({"version": "v1", "files": [
            {"name": name, "url": self.server.url(name), "bytes": len(data),
             "sha256": sha.get(name.replace(".", "_"), hashlib.sha256(data).hexdigest())}
            for name, data in self.blobs.items()]})

    def model(self, manifest=None, **kwargs):
        manifest = manifest or self.manifest()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        return BaseModel(base_model.root_for(self.support, manifest), manifest, opener=opener, **kwargs)

    def finish(self, model):
        return until(self, lambda: model.state().name in ("ready", "failed") and model.state(), timeout=10)

    def assert_files(self, model):
        for name, data in self.blobs.items():
            self.assertEqual((model.root / name).read_bytes(), data)
        self.assertEqual([p.name for p in model.root.glob("*.partial")], [])

    def test_full_download_reaches_ready_with_matching_files(self):
        progress = []
        model = self.model(on_progress=lambda done, total: progress.append((done, total)))
        self.assertEqual(model.state().name, "absent")
        self.assertFalse(model.root.exists())

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual(model.root, self.support / "voice-base" / "v1")
        total = sum(len(d) for d in self.blobs.values())
        self.assertEqual(progress[-1], (total, total))
        self.assertEqual([r for _, r in self.server.requests], [None, None])

    def test_cut_connection_resumes_from_the_partial(self):
        self.server.cut["model.bin"] = 30000
        model = self.model()

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertIn(("model.bin", "bytes=30000-"), self.server.requests)

    def test_wrong_sha256_fails_and_leaves_no_final_file(self):
        model = self.model(self.manifest(model_bin=SHA_A))

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "sha256:model.bin"))
        self.assertFalse((model.root / "model.bin").exists())
        self.assertFalse((model.root / "model.bin.partial").exists())

    def test_refused_or_ignored_range_restarts_the_file(self):
        for mode in ("416", "ignore"):
            with self.subTest(mode):
                self.server.range_mode = mode
                self.server.requests.clear()
                root = base_model.root_for(self.support, self.manifest())
                root.mkdir(parents=True, exist_ok=True)
                for path in root.iterdir():
                    path.unlink()
                (root / "model.bin.partial").write_bytes(b"\xff" * 5000)
                model = self.model()

                model.start()

                self.assertEqual(self.finish(model).name, "ready")
                self.assert_files(model)
                self.assertIn(("model.bin", "bytes=5000-"), self.server.requests)

    def test_too_little_disk_space_fails_without_a_request(self):
        asked = []
        model = self.model(free_space=lambda path: asked.append(path) or 1000)

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "disk_space"))
        self.assertEqual(asked, [model.root])
        self.assertEqual(self.server.requests, [])

    def test_bad_manifest_is_rejected_at_load(self):
        good = {"name": "model.bin", "url": "https://example.invalid/model.bin", "sha256": SHA_A, "bytes": 1}
        bad = [{"name": "../x"}, {"name": ".."}, {"name": "/abs"}, {"name": "C:x"}, {"name": "a/b"}, {"name": "a\\b"},
               {"sha256": "xyz"}, {"sha256": SHA_A[:-1] + "g"}, {"bytes": 0}, {"bytes": True}, {"url": "file:///etc/x"}]
        load_manifest({"version": "v1", "files": [good]})
        for change in bad:
            with self.subTest(change), self.assertRaises(ValueError):
                load_manifest({"version": "v1", "files": [{**good, **change}]})
        for doc in ({"version": "../v1", "files": [good]}, {"version": "v1", "files": []},
                    {"version": "v1", "files": [good, good]}):
            with self.subTest(doc), self.assertRaises(ValueError):
                load_manifest(doc)

    def test_ready_root_is_ready_again_without_hashing(self):
        model = self.model()
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        requests = len(self.server.requests)

        hashed = []
        real = base_model._sha256

        def counting(path):
            hashed.append(path)
            return real(path)

        with mock.patch.object(base_model, "_sha256", counting):
            again = self.model()
            self.assertEqual(again.state().name, "ready")
            again.start()
            self.assertEqual(self.finish(again).name, "ready")
        self.assertEqual(hashed, [])
        self.assertEqual(len(self.server.requests), requests)


if __name__ == "__main__":
    unittest.main()
