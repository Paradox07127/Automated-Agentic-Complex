import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request
import urllib.response
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice import base_model  # noqa: E402
from voice.base_model import BaseModel, load_manifest  # noqa: E402
from support import serve_in_thread, until, wait_for  # noqa: E402

SHA_A = hashlib.sha256(b"a").hexdigest()

def tar_gz(*members):
    """A tar.gz of (TarInfo fields, data) pairs; data None for a non-file member."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as archive:
        for fields, data in members:
            info = tarfile.TarInfo(fields.pop("name"))
            for key, value in fields.items():
                setattr(info, key, value)
            if data is not None:
                info.size = len(data)
            archive.addfile(info, io.BytesIO(data) if data is not None else None)
    return out.getvalue()


class FileServer:
    """Serves the files of a directory; records each request's path and Range header.

    range_mode: "on" answers Range with 206, "ignore" answers it with the whole file (200), "416" refuses it, "zero"
    answers it with 206 and the whole file from byte 0.
    cut: {name: n} sends only the first n bytes of the next full answer for name, then closes the connection.
    gate: an Event each request waits for before its answer, or None."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.range_mode = "on"
        self.cut = {}
        self.requests = []
        self.gate = None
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
                if outer.gate:
                    outer.gate.wait(10)
                data = (outer.directory / name).read_bytes()
                start = 0
                if wanted and outer.range_mode == "416":
                    self.send_response(416)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if wanted and outer.range_mode in ("on", "zero"):
                    start = int(wanted.removeprefix("bytes=").split("-")[0]) if outer.range_mode == "on" else 0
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


class NoRequests:
    """An opener that records each request an import must not make and fails it."""

    def __init__(self):
        self.requests = []

    def open(self, request, **kwargs):
        self.requests.append(request.full_url)
        raise AssertionError(f"the import requested {request.full_url}")


class Hosts:
    """An opener answering any host with blobs[last path segment]; records (method, host) of each request.
    silent: hosts whose requests time out."""

    def __init__(self, blobs):
        self.blobs, self.requests, self.silent = blobs, [], set()

    def open(self, request, timeout=None):
        url = urlsplit(request.full_url)
        self.requests.append((request.get_method(), url.hostname))
        if url.hostname in self.silent:
            raise urllib.error.URLError(TimeoutError("timed out"))
        data = b"" if request.get_method() == "HEAD" else self.blobs[url.path.rsplit("/", 1)[-1]]
        return urllib.response.addinfourl(io.BytesIO(data), {}, request.full_url, 200)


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

    def manifest(self, unpack=None, **sha):
        unpack = unpack or {}
        return load_manifest({"version": "v1", "files": [
            {"name": name, "url": self.server.url(name), "bytes": len(data),
             "sha256": sha.get(name.replace(".", "_"), hashlib.sha256(data).hexdigest()),
             **({"unpack": unpack[name]} if name in unpack else {})}
            for name, data in self.blobs.items()]})

    def serve(self, name, data):
        (self.served / name).parent.mkdir(parents=True, exist_ok=True)
        (self.served / name).write_bytes(data)
        self.blobs[name] = data

    def model(self, manifest=None, opener=None, **kwargs):
        manifest = manifest or self.manifest()
        opener = opener or urllib.request.build_opener(urllib.request.ProxyHandler({}))
        return BaseModel(base_model.root_for(self.support, manifest), manifest, opener=opener, **kwargs)

    def folder(self, name, files):
        """A folder under the test's temp directory holding files {relative path: data}."""
        folder = self.support.parent / name
        for path, data in files.items():
            (folder / path).parent.mkdir(parents=True, exist_ok=True)
            (folder / path).write_bytes(data)
        return folder

    def finish(self, model):
        return until(self, lambda: model.state().name in ("ready", "failed") and model.state(), timeout=10)

    def assert_files(self, model):
        for name, data in self.blobs.items():
            self.assertEqual((model.root / name).read_bytes(), data)
        self.assertEqual([p.name for p in model.root.rglob("*.partial")], [])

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

    def test_hugging_face_files_come_from_the_host_the_setting_names(self):
        manifest = load_manifest({"version": "v1", "files": [
            {"name": name, "url": f"{host}/repo/resolve/abc/{name}", "bytes": len(self.blobs[name]),
             "sha256": hashlib.sha256(self.blobs[name]).hexdigest()}
            for name, host in (("model.bin", "https://huggingface.co"), ("config.json", "https://github.com"))]})
        for setting, silent, hosts in (("hf_mirror", set(), ["hf-mirror.com", "github.com"]),
                                       ("huggingface", set(), ["huggingface.co", "github.com"]),
                                       (None, {"huggingface.co"}, ["hf-mirror.com", "github.com"])):
            with self.subTest(setting=setting):
                shutil.rmtree(self.support, ignore_errors=True)
                opener = Hosts(self.blobs)
                opener.silent = silent
                model = self.model(manifest, opener=opener, hf_source=lambda: setting)
                model.start()
                self.assertEqual(self.finish(model).name, "ready")
                self.assertEqual([host for method, host in opener.requests if method == "GET"], hosts)

    def test_cut_connection_resumes_from_the_partial(self):
        self.server.cut["model.bin"] = 30000
        model = self.model()

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertIn(("model.bin", "bytes=30000-"), self.server.requests)

    def test_cancel_mid_download_returns_to_absent_and_the_next_start_resumes(self):
        chunk = mock.patch.object(base_model, "CHUNK", 1000)
        chunk.start()
        self.addCleanup(chunk.stop)
        cancelled = []

        def progress(done, total):
            if not cancelled:
                cancelled.append(done)
                model.cancel()
        model = self.model(on_progress=progress)

        model.start()

        until(self, lambda: model.state().name == "absent", message=f"state stayed {model.state()}")
        kept = (model.root / "model.bin.partial").stat().st_size
        self.assertTrue(0 < kept < len(self.blobs["model.bin"]))
        self.assertFalse((model.root / "model.bin").exists())
        self.assertEqual(model.state(), base_model.State("absent"))

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertIn(("model.bin", f"bytes={kept}-"), self.server.requests)

    def test_cancel_without_a_running_download_does_nothing(self):
        model = self.model()

        model.cancel()

        self.assertEqual(model.state().name, "absent")
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        model.cancel()
        self.assertEqual(model.state().name, "ready")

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

    def test_a_file_moved_into_place_but_not_recorded_is_checked_not_downloaded_again(self):
        model = self.model()
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        # Stopped after model.bin's rename, before the marker named it.
        marker = model.root / base_model.MARKER
        recorded = json.loads(marker.read_bytes())
        marker.write_text(json.dumps({"files": [f for f in recorded["files"] if f["name"] != "model.bin"]}), encoding="utf-8")
        self.server.requests.clear()
        again = self.model()
        self.assertEqual(again.state().name, "absent")

        again.start()

        self.assertEqual(self.finish(again).name, "ready")
        self.assert_files(again)
        self.assertEqual(self.server.requests, [])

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
        bad = [{"name": "../x"}, {"name": "/abs"}, {"name": "C:x"}, {"url": "file:///etc/x"}]
        load_manifest({"version": "v1", "files": [good]})
        for change in bad:
            with self.subTest(change), self.assertRaises(ValueError):
                load_manifest({"version": "v1", "files": [{**good, **change}]})
        with self.assertRaises(ValueError):
            load_manifest({"version": "../v1", "files": [good]})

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

    def test_sub_path_names_load_and_reject_unsafe_forms(self):
        good = {"name": "frontend/g2pw/g2pW.onnx", "url": "https://example.invalid/x", "sha256": SHA_A, "bytes": 1}
        self.assertEqual(load_manifest({"version": "v1", "files": [good]}).files[0].name, "frontend/g2pw/g2pW.onnx")
        for name in ("frontend/../x", "frontend/..", "a/./b", "/frontend/x", "a//b", "a/", "frontend\\g2pw",
                     "frontend/g2pw\\x", "a/.hidden", "a/C:x", "a/b.partial"):
            with self.subTest(name), self.assertRaises(ValueError):
                load_manifest({"version": "v1", "files": [{**good, "name": name}]})
        for unpack in ("../x", "/abs", "a//b", "a\\b", ".", "", 1, "frontend/g2pw"):
            with self.subTest(unpack=unpack), self.assertRaises(ValueError):
                load_manifest({"version": "v1", "files": [{**good, "name": "x.tar.gz", "unpack": unpack},
                                                          {**good, "url": good["url"] + "2"}]})

    def test_sub_path_files_download_into_their_directories(self):
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        self.serve("frontend/bert_tokenizer/vocab.txt", b"[PAD]\n")
        model = self.model()

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual(self.model().state().name, "ready")

    def test_archive_unpacks_its_top_directory_into_the_named_directory(self):
        self.serve("frontend/data.tar.gz", tar_gz(({"name": ".nltk_data", "type": tarfile.DIRTYPE}, None),
                                                  ({"name": ".nltk_data/corpora/cmudict"}, b"AH0\n"),
                                                  ({"name": ".nltk_data/README"}, b"r")))
        model = self.model(self.manifest(unpack={"frontend/data.tar.gz": "nltk_data"}))

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual((model.root / "nltk_data/corpora/cmudict").read_bytes(), b"AH0\n")
        self.assertEqual((model.root / "nltk_data/README").read_bytes(), b"r")
        self.assertEqual(sorted(p.name for p in model.root.iterdir()),
                         [".lock", ".verified.json", "config.json", "frontend", "model.bin", "nltk_data"])
        self.assertEqual(self.model(self.manifest(unpack={"frontend/data.tar.gz": "nltk_data"})).state().name, "ready")

    def test_unsafe_archive_fails_and_writes_nothing_outside(self):
        outside = self.support.parent / "outside"
        cases = {
            "dotdot": [({"name": "top/../../outside"}, b"x")],
            "absolute": [({"name": str(outside)}, b"x")],
            "symlink": [({"name": "top/link", "type": tarfile.SYMTYPE, "linkname": str(outside)}, None)],
            "hardlink": [({"name": "top/a"}, b"x"), ({"name": "top/b", "type": tarfile.LNKTYPE, "linkname": "top/a"}, None)],
            "device": [({"name": "top/dev", "type": tarfile.CHRTYPE}, None)],
            "two tops": [({"name": "top/a"}, b"x"), ({"name": "other/b"}, b"y")],
        }
        for case, members in cases.items():
            with self.subTest(case):
                self.serve("bad.tar.gz", tar_gz(*[(dict(fields), data) for fields, data in members]))
                manifest = self.manifest(unpack={"bad.tar.gz": "unpacked"})
                model = self.model(manifest)

                model.start()

                state = self.finish(model)
                self.assertEqual((state.name, state.reason), ("failed", "unpack:bad.tar.gz"))
                self.assertFalse(outside.exists())
                self.assertFalse((model.root / "unpacked").exists())
                self.assertEqual(sorted(p.name for p in model.root.iterdir()),
                                 [".lock", ".verified.json", "bad.tar.gz", "config.json", "model.bin"])
                self.assertEqual(self.model(manifest).state().name, "absent")
                (model.root / "bad.tar.gz").unlink()

    def test_crash_between_verify_and_unpack_recovers_to_ready(self):
        self.serve("frontend/dic.tar.gz", tar_gz(({"name": "dic/sys.dic"}, b"dic"), ({"name": "dic/unk.dic"}, b"unk")))
        manifest = self.manifest(unpack={"frontend/dic.tar.gz": "frontend/open_jtalk_dic"})
        with mock.patch.object(base_model.tarfile, "open", side_effect=RuntimeError("crash")):
            crashed = self.model(manifest)
            crashed.start()
            self.assertEqual(self.finish(crashed).name, "failed")
        self.assertEqual((crashed.root / "frontend/dic.tar.gz").read_bytes(), self.blobs["frontend/dic.tar.gz"])
        # An earlier unpack renamed into place but never recorded in the marker.
        (crashed.root / "frontend/open_jtalk_dic").mkdir()
        (crashed.root / "frontend/open_jtalk_dic/stale").write_bytes(b"s")
        requests = len(self.server.requests)

        model = self.model(manifest)
        self.assertEqual(model.state().name, "absent")
        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assertEqual(len(self.server.requests), requests)
        unpacked = model.root / "frontend/open_jtalk_dic"
        self.assertEqual(sorted(p.name for p in unpacked.iterdir()), ["sys.dic", "unk.dic"])
        self.assertEqual((unpacked / "sys.dic").read_bytes(), b"dic")
        self.assertEqual(sorted(p.name for p in (model.root / "frontend").iterdir()), ["dic.tar.gz", "open_jtalk_dic"])

    def test_longer_answer_writes_only_the_manifest_bytes(self):
        (self.served / "model.bin").write_bytes(self.blobs["model.bin"] + b"\xee" * 5000)
        progress = []
        model = self.model(on_progress=lambda done, total: progress.append(done))

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertLessEqual(max(progress), sum(len(d) for d in self.blobs.values()))

    def test_resume_answered_from_another_offset_restarts_the_partial(self):
        self.server.range_mode = "zero"
        progress = []
        model = self.model(on_progress=lambda done, total: progress.append(done))
        model.root.mkdir(parents=True)
        (model.root / "model.bin.partial").write_bytes(self.blobs["model.bin"][:5000])

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertLessEqual(max(progress), sum(len(d) for d in self.blobs.values()))
        self.assertEqual([r for n, r in self.server.requests if n == "model.bin"], ["bytes=5000-", None])

    def test_second_instance_on_the_root_waits_and_downloads_nothing(self):
        self.server.gate = threading.Event()
        self.addCleanup(self.server.gate.set)
        first, second = self.model(), self.model()
        first.start()
        until(self, lambda: self.server.requests)

        second.start()

        self.assertFalse(wait_for(lambda: len(self.server.requests) > 1, timeout=0.3))
        self.server.gate.set()
        self.assertEqual(self.finish(first).name, "ready")
        self.assertEqual(self.finish(second).name, "ready")
        self.assert_files(second)
        self.assertEqual([n for n, _ in self.server.requests], ["model.bin", "config.json"])

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege Windows does not give by default")
    def test_symlink_at_the_partial_name_is_replaced_not_written_through(self):
        outside = self.support.parent / "outside.bin"
        outside.write_bytes(b"keep")
        model = self.model()
        model.root.mkdir(parents=True)
        (model.root / "model.bin.partial").symlink_to(outside)

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual(outside.read_bytes(), b"keep")

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege Windows does not give by default")
    def test_symlinked_final_file_or_unpack_directory_is_not_trusted(self):
        self.serve("frontend/data.tar.gz", tar_gz(({"name": "top/README"}, b"r"),))
        manifest = self.manifest(unpack={"frontend/data.tar.gz": "nltk_data"})
        model = self.model(manifest)
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        outside = self.support.parent / "outside"
        outside.mkdir()
        (model.root / "model.bin").rename(outside / "model.bin")
        (model.root / "model.bin").symlink_to(outside / "model.bin")
        (model.root / "nltk_data").rename(outside / "nltk_data")
        (model.root / "nltk_data").symlink_to(outside / "nltk_data")

        again = self.model(manifest)
        self.assertEqual(again.state().name, "absent")
        again.start()

        self.assertEqual(self.finish(again).name, "ready")
        self.assert_files(again)
        self.assertFalse((again.root / "model.bin").is_symlink())
        self.assertFalse((again.root / "nltk_data").is_symlink())
        self.assertEqual((again.root / "nltk_data/README").read_bytes(), b"r")
        self.assertEqual((outside / "model.bin").read_bytes(), self.blobs["model.bin"])
        self.assertEqual([p.name for p in (outside / "nltk_data").iterdir()], ["README"])

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege Windows does not give by default")
    def test_symlinked_parent_directory_fails_without_writing_outside(self):
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        outside = self.support.parent / "outside"
        outside.mkdir()
        model = self.model()
        model.root.mkdir(parents=True)
        (model.root / "frontend").symlink_to(outside)

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "error:OSError"))
        self.assertEqual(list(outside.iterdir()), [])

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege Windows does not give by default")
    def test_recovery_renames_nothing_through_a_symlinked_parent_directory(self):
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        outside = self.support.parent / "outside"
        (outside / "g2pw").mkdir(parents=True)
        (outside / "g2pw/config.py").write_bytes(b"x = 1\n")
        model = self.model()
        model.root.mkdir(parents=True)
        (model.root / "frontend").symlink_to(outside)

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "error:OSError"))
        self.assertEqual([p.name for p in (outside / "g2pw").iterdir()], ["config.py"])

    def test_import_from_a_folder_laid_out_like_the_repo_unpacks_without_a_request(self):
        self.serve("frontend/dic.tar.gz", tar_gz(({"name": "dic/sys.dic"}, b"dic"),))
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        manifest = self.manifest(unpack={"frontend/dic.tar.gz": "frontend/open_jtalk_dic"})
        folder = self.folder("source", {f"downloads/GSV.CPP/{name}": data for name, data in self.blobs.items()})
        progress, opener = [], NoRequests()
        model = self.model(manifest, opener=opener, on_progress=lambda done, total: progress.append((done, total)))

        model.start(source=folder)

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual((model.root / "frontend/open_jtalk_dic/sys.dic").read_bytes(), b"dic")
        total = sum(len(d) for d in self.blobs.values())
        self.assertEqual(progress[-1], (total, total))
        self.assertEqual((opener.requests, self.server.requests), ([], []))
        self.assertEqual(self.model(manifest).state().name, "ready")

    def test_import_from_a_flat_folder_matches_by_basename(self):
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        folder = self.folder("flat", {name.rsplit("/", 1)[-1]: data for name, data in self.blobs.items()})
        model = self.model(opener=NoRequests())

        model.start(source=folder)

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)

    def test_wrong_bytes_count_as_missing_and_a_second_import_fills_the_rest(self):
        wrong = bytes(reversed(self.blobs["model.bin"]))
        first = self.folder("first", {"model.bin": wrong, "config.json": self.blobs["config.json"]})
        model = self.model(opener=NoRequests())

        model.start(source=first)

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "import_missing:1"))
        self.assertFalse((model.root / "model.bin").exists())
        self.assertEqual([p.name for p in model.root.rglob("*.partial")], [])
        second = self.folder("second", {"a/model.bin": wrong, "b/model.bin": self.blobs["model.bin"]})
        again = self.model(opener=NoRequests())
        self.assertEqual(again.state().name, "absent")

        again.start(source=second)

        self.assertEqual(self.finish(again).name, "ready")
        self.assert_files(again)

    def test_import_looks_four_directory_levels_deep(self):
        folder = self.folder("deep", {"1/2/3/4/model.bin": self.blobs["model.bin"],
                                      "1/2/3/4/5/config.json": self.blobs["config.json"]})
        model = self.model(opener=NoRequests())

        model.start(source=folder)

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "import_missing:1"))
        self.assertEqual((model.root / "model.bin").read_bytes(), self.blobs["model.bin"])

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege Windows does not give by default")
    def test_import_follows_no_link(self):
        outside = self.folder("outside", dict(self.blobs))
        folder = self.folder("linked", {})
        folder.mkdir()
        (folder / "model.bin").symlink_to(outside / "model.bin")
        (folder / "dir").symlink_to(outside)
        model = self.model(opener=NoRequests())

        model.start(source=folder)

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "import_missing:2"))

    def test_import_space_check_counts_only_the_files_it_copies(self):
        folder = self.folder("partly", {"config.json": self.blobs["config.json"]})
        model = self.model(opener=NoRequests(),
                           free_space=lambda path: base_model.SPACE_MARGIN + len(self.blobs["config.json"]))

        model.start(source=folder)

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "import_missing:1"))
        self.assertEqual((model.root / "config.json").read_bytes(), self.blobs["config.json"])

    def test_delete_reads_absent_before_the_files_go(self):
        model = self.model()
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        seen = []

        self.assertTrue(model.delete(lambda: seen.append((model.state().name, (model.root / "model.bin").exists()))))

        self.assertEqual(seen, [("absent", True)], "release runs once the model reads absent, before the files go")
        self.assertFalse(model.root.exists())
        self.assertEqual(model.state(), base_model.State("absent"))
        self.assertEqual(self.model().state().name, "absent", "a new reader finds no marker")
        model.start()
        self.assertEqual(self.finish(model).name, "ready", "downloaded again")

    def test_delete_is_refused_while_a_download_runs(self):
        self.server.gate = threading.Event()
        self.addCleanup(self.server.gate.set)
        model = self.model()
        model.start()
        released = []

        self.assertFalse(model.delete(lambda: released.append(True)))

        self.assertEqual((released, model.state().name), ([], "downloading"))
        self.server.gate.set()
        self.assertEqual(self.finish(model).name, "ready")

    def test_old_versions_are_listed_with_their_bytes_and_deleted_one_by_one(self):
        model = self.model()
        base = self.support / "voice-base"
        (base / "v0" / "deep").mkdir(parents=True)
        (base / "v0" / "a.bin").write_bytes(b"x" * 10)
        (base / "v0" / "deep" / "b.bin").write_bytes(b"y" * 5)
        (base / "v1").mkdir()
        (base / "stray.txt").write_bytes(b"z")
        os.utime(base / "v0", (1_764_720_000, 1_764_720_000))
        self.assertEqual(model.old(), [{"version": "v0", "bytes": 15, "modified": 1_764_720_000}])
        for bad in ("..", ".", "a/b", "", "v1"):
            with self.subTest(version=bad):
                self.assertRaises(ValueError, model.delete_old, bad)
        self.assertRaises(FileNotFoundError, model.delete_old, "v9")
        self.assertRaises(FileNotFoundError, model.delete_old, "stray.txt")

        model.delete_old("v0")

        self.assertEqual(sorted(p.name for p in base.iterdir()), ["stray.txt", "v1"])
        self.assertEqual(model.old(), [])

    def test_another_spelling_of_the_current_version_is_not_deleted_as_old(self):
        model = self.model()
        model.root.mkdir(parents=True)
        (model.root / "model.bin").write_bytes(b"x")
        if not (model.root.parent / model.root.name.upper()).exists():
            self.skipTest("the temporary directory's filesystem is case-sensitive")
        self.assertRaises(ValueError, model.delete_old, model.root.name.upper())
        self.assertTrue((model.root / "model.bin").exists())

    def test_a_delete_that_leaves_a_file_fails(self):
        model = self.model()
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        old = self.support / "voice-base" / "v0"
        old.mkdir()
        (old / "kept.bin").write_bytes(b"x")
        real = os.unlink

        def unlink(path, *args, **kwargs):  # a file Windows keeps while a process has it open
            if Path(path).name in ("model.bin", "kept.bin"):
                raise PermissionError(13, "in use", str(path))
            return real(path, *args, **kwargs)
        with mock.patch.object(os, "unlink", unlink):
            with self.assertRaises(OSError):
                model.delete()
            with self.assertRaises(OSError):
                model.delete_old("v0")
        self.assertTrue((model.root / "model.bin").exists() and (old / "kept.bin").exists())
        self.assertTrue(model.delete())
        model.delete_old("v0")
        self.assertFalse(model.root.exists() or old.exists())

    def test_old_is_empty_before_anything_is_downloaded(self):
        self.assertEqual(self.model().old(), [])


class GsvManifestTest(unittest.TestCase):
    def test_the_shipped_manifest_loads(self):
        path = Path(base_model.__file__).with_name("gsv_base_manifest.json")
        self.assertTrue(load_manifest(json.loads(path.read_bytes())).files)

    def test_the_manifest_keeps_its_variant(self):
        path = Path(base_model.__file__).with_name("gsv_base_manifest.json")
        self.assertEqual(load_manifest(json.loads(path.read_bytes()), "v5turbo").variant, "v5turbo")


if __name__ == "__main__":
    unittest.main()
