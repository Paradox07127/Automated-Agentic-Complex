import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest import mock
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import urllib.response

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice import base_model, transfer  # noqa: E402
from voice.base_model import BaseModel, load_manifest  # noqa: E402
from support import link_dir, link_file, serve_in_thread, until  # noqa: E402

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

    A Range is answered with 206."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                name = urlsplit(self.path).path.lstrip("/")  # a proxy is asked for a whole URL
                wanted = self.headers.get("Range")
                outer.requests.append((name, wanted))
                data = (outer.directory / name).read_bytes()
                start = 0
                if wanted:
                    start = int(wanted.removeprefix("bytes=").split("-")[0])
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
                else:
                    self.send_response(200)
                body = data[start:]
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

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


class OnlyTheMirror:
    """An opener for which Hugging Face does not answer and hf-mirror.com is server, whose first answer breaks off at 90 %."""

    def __init__(self, server):
        self.server, self.broken = server, False
        self.real = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def open(self, request, timeout):
        if request.full_url.startswith("https://huggingface.co/"):
            raise urllib.error.URLError("timed out")
        name = request.full_url.rsplit("/", 1)[1]
        response = self.real.open(urllib.request.Request(self.server.url(name), headers=dict(request.header_items())), timeout=timeout)
        if not self.broken:
            self.broken = True
            data = response.read()
            return urllib.response.addinfourl(io.BytesIO(data[:len(data) * 9 // 10]), response.headers, request.full_url, response.status)
        return response


class BaseModelTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.served = Path(tmp.name) / "served"
        self.served.mkdir()
        self.support = Path(tmp.name) / "support"
        self.server = FileServer(self.served)
        self.addCleanup(self.server.stop)
        backoff = mock.patch.object(transfer, "BACKOFF_S", 0)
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
        return BaseModel(base_model.root_for(self.support, manifest), manifest, opener=opener,
                         **{"drops_old": True, **kwargs})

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

    def test_cancel_mid_download_returns_to_absent_and_the_next_start_resumes(self):
        chunk = mock.patch.object(transfer, "CHUNK", 1000)
        chunk.start()
        self.addCleanup(chunk.stop)
        cancelled = []

        def progress():
            if not cancelled and (model.state().fraction or 0) > 0:
                cancelled.append(True)
                model.cancel()
        model = self.model()
        model.on_change = progress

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

    def test_a_proxy_set_while_agentd_runs_serves_the_next_download(self):
        manifest = load_manifest({"version": "v1", "files": [
            {"name": name, "url": f"http://files.test/{name}", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            for name, data in self.blobs.items()]})
        model = BaseModel(base_model.root_for(self.support, manifest), manifest)
        with mock.patch.dict(os.environ, {"http_proxy": self.server.url(""), "no_proxy": ""}):
            model.start()
            self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)

    def test_the_recognizers_download_goes_on_where_it_broke_off_from_the_mirror_when_hugging_face_does_not_answer(self):
        self.blobs = {"model.int8.onnx": bytes(range(256)) * 400, "tokens.txt": b"a 0"}
        doc = {"version": "sensevoice-1", "files": [
            {"name": name, "url": f"https://huggingface.co/repo/{name}", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            for name, data in self.blobs.items()]}
        for name, data in self.blobs.items():
            self.serve(name, data)
        manifest = self.support.parent / "manifest.json"
        manifest.write_text(json.dumps(doc), encoding="utf-8")
        with mock.patch.object(base_model, "RECOGNIZER_MANIFEST", manifest), \
                mock.patch.object(urllib.request, "build_opener", return_value=OnlyTheMirror(self.server)):
            model = base_model.recognizer_model(lambda: "auto", self.support)
            model.start()
            self.assertEqual(self.finish(model).name, "ready")

        self.assertEqual(model.root, self.support / "sensevoice-1")
        self.assert_files(model)
        kept = len(self.blobs["model.int8.onnx"]) * 9 // 10
        self.assertEqual(self.server.requests, [("model.int8.onnx", None), ("model.int8.onnx", f"bytes={kept}-"), ("tokens.txt", None)])

    def test_the_windows_helper_looks_for_the_recognizers_files(self):
        manifest = base_model.recognizer_model(None).manifest
        source = (Path(__file__).parents[3] / "app/helpers/windows/src/ops_voice.cpp").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'\{L"([^"]+)", (\d+), "([0-9a-f]{64})"\}', source),
                         [(f.name, str(f.bytes), f.sha256) for f in manifest.files])
        self.assertEqual(manifest.version, "sensevoice-" + manifest.files[0].sha256[:8])

    def test_wrong_sha256_fails_and_leaves_no_final_file(self):
        model = self.model(self.manifest(model_bin=SHA_A))

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "sha256:model.bin"))
        self.assertFalse((model.root / "model.bin").exists())
        self.assertFalse((model.root / "model.bin.partial").exists())

    def test_too_little_disk_space_fails_without_a_request(self):
        model = self.model(free_space=lambda path: 1000)

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "disk_space"))
        self.assertEqual(self.server.requests, [])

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

    def test_symlink_at_the_partial_name_is_replaced_not_written_through(self):
        outside = self.support.parent / "outside.bin"
        outside.write_bytes(b"keep")
        model = self.model()
        model.root.mkdir(parents=True)
        link_file(self, model.root / "model.bin.partial", outside)

        model.start()

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual(outside.read_bytes(), b"keep")

    def test_symlinked_parent_directory_fails_without_writing_outside(self):
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        outside = self.support.parent / "outside"
        outside.mkdir()
        model = self.model()
        model.root.mkdir(parents=True)
        link_dir(model.root / "frontend", outside)

        model.start()

        state = self.finish(model)
        self.assertEqual((state.name, state.reason), ("failed", "error:OSError"))
        self.assertEqual(list(outside.iterdir()), [])

    def test_import_from_a_folder_laid_out_like_the_repo_unpacks_without_a_request(self):
        self.serve("frontend/dic.tar.gz", tar_gz(({"name": "dic/sys.dic"}, b"dic"),))
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        manifest = self.manifest(unpack={"frontend/dic.tar.gz": "frontend/open_jtalk_dic"})
        folder = self.folder("source", {f"downloads/GSV.CPP/{name}": data for name, data in self.blobs.items()})
        opener = NoRequests()
        model = self.model(manifest, opener=opener)

        model.start(source=folder)

        self.assertEqual(self.finish(model).name, "ready")
        self.assert_files(model)
        self.assertEqual((model.root / "frontend/open_jtalk_dic/sys.dic").read_bytes(), b"dic")
        self.assertEqual((opener.requests, self.server.requests), ([], []))
        self.assertEqual(self.model(manifest).state().name, "ready")

    def test_the_model_no_longer_offered_is_removed_once_the_base_is_ready_and_nothing_else(self):
        model = self.model()
        old = ["gsv-v5dev-dit-f16all.gguf", "gsv-v5dev-cond-f16.gguf" + transfer.PARTIAL, "voices/v5dev/manifest.json"]
        kept = ["gsv-dit-f16all.gguf", "voices/v5turbo/manifest.json", "note.txt"]
        for name in old + kept:
            (model.root / name).parent.mkdir(parents=True, exist_ok=True)
            (model.root / name).write_bytes(b"x")
        left = lambda: [name for name in old + kept if (model.root / name).exists()]
        model.resume()
        self.assertEqual(left(), old + kept, "the base is not whole yet")
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        until(self, lambda: left() == kept)
        (model.root / old[0]).write_bytes(b"x")
        self.model().resume()
        self.assertEqual(left(), kept, "a start with a whole base removes it too")

    def test_a_download_brings_only_what_is_missing(self):
        model = self.model()
        model.start()
        self.assertEqual((self.finish(model).name, model.missing_bytes()), ("ready", 0))
        (model.root / "config.json").unlink()
        self.assertEqual((self.model().state().name, self.model().missing_bytes()), ("absent", len(self.blobs["config.json"])))

    def test_an_earlier_version_goes_once_the_current_one_is_ready_and_nothing_else(self):
        model = self.model()
        old, own = model.root.parent / "v0", model.root.parent / "my-files"
        for folder, name in ((old, base_model.MARKER), (old, "voices/a.bin"), (own, "note.txt")):
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(b"x")
        model.resume()
        self.assertTrue((old / "voices/a.bin").exists(), "the current version is not whole yet")
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        until(self, lambda: not old.exists())
        self.assert_files(model)
        self.assertTrue((own / "note.txt").exists())

    def test_an_earlier_version_with_a_file_in_use_goes_at_the_next_start_and_reads_as_absent_until_then(self):
        model = self.model()
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        old = model.root.parent / "v0"
        shutil.copytree(model.root, old)
        name, unlink = model.manifest.files[-1].name.rsplit("/", 1)[-1], os.unlink

        def in_use(path, **options):
            if os.path.basename(path) == name:
                raise PermissionError(13, "in use", str(path))
            unlink(path, **options)
        with mock.patch("os.unlink", in_use):
            model.resume()
        self.assertTrue((old / model.manifest.files[-1].name).exists())
        self.assertEqual(base_model.BaseModel(old, model.manifest).state().name, "absent")
        self.model().resume()
        self.assertFalse(old.exists())
        self.assert_files(model)

    def test_a_download_whose_neighbours_are_other_things_leaves_them(self):
        """The components install side by side in one folder, each through a BaseModel."""
        model = self.model(drops_old=False)
        other = model.root.parent / "voice.gsv-0.1.3"
        other.mkdir(parents=True)
        (other / base_model.MARKER).write_bytes(b"x")
        model.start()
        self.assertEqual(self.finish(model).name, "ready")
        model.resume()
        self.assertTrue((other / base_model.MARKER).exists())


if __name__ == "__main__":
    unittest.main()
