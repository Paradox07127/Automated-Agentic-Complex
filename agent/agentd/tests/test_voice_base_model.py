from argparse import Namespace
import errno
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
import threading
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import urllib.response

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon import start_voice  # noqa: E402
from infra import paths  # noqa: E402
from voice import base_model, transfer, voice_provider  # noqa: E402
from voice.base_model import BaseModel, load_manifest  # noqa: E402
from voice.voice_provider import BASE_MANIFEST, EngineVoice  # noqa: E402
from support import FakeRelay, link_dir, link_file, serve_in_thread, until  # noqa: E402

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
    """An opener for which Hugging Face raises refusal and hf-mirror.com is server, whose first answer breaks off at 90 %."""

    def __init__(self, server, refusal):
        self.server, self.refusal, self.broken = server, refusal, False
        self.real = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def open(self, request, timeout):
        if request.full_url.startswith("https://huggingface.co/"):
            raise self.refusal
        name = request.full_url.rsplit("/", 1)[1]
        response = self.real.open(urllib.request.Request(self.server.url(name), headers=dict(request.header_items())), timeout=timeout)
        if not self.broken:
            self.broken = True
            data = response.read()
            return urllib.response.addinfourl(io.BytesIO(data[:len(data) * 9 // 10]), response.headers, request.full_url, response.status)
        return response


class VoiceReadinessTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (root / "model").write_bytes(b"a")
        record = {"name": "model", "bytes": 1, "sha256": SHA_A}
        (root / base_model.MARKER).write_text(json.dumps({"files": [record]}), encoding="utf-8")
        manifest = load_manifest({"version": "v1", "files": [{**record, "url": "https://example.com/model"}]})
        self.base = BaseModel(root, manifest)
        relay = FakeRelay()
        relay.engine = mock.Mock(wire_provider="local-gsv")
        self.voice = EngineVoice(relay, self.base, mock.Mock())

    def test_an_inaccessible_base_leaves_the_turn_text_only(self):
        with mock.patch.object(transfer, "size", side_effect=PermissionError("busy")):
            self.voice.wake()
            self.voice.processes.start.assert_not_called()
            self.assertFalse(self.voice.voiced())
            self.assertEqual(self.voice.state().reason, "base_failed:io")
        self.voice.wake()
        self.assertTrue(self.voice.voiced())


class CancellationTest(unittest.TestCase):
    def test_cancelling_before_or_during_the_request_keeps_the_partial(self):
        with tempfile.TemporaryDirectory() as directory:
            partial = Path(directory) / "model.partial"
            for when in ("before", "headers"):
                with self.subTest(when=when):
                    partial.write_bytes(b"abc")
                    worker = transfer.Worker("model")
                    opener = NoRequests()
                    if when == "before":
                        worker.stop.set()
                    else:
                        def answer(request, timeout):
                            worker.stop.set()
                            return urllib.response.addinfourl(io.BytesIO(b"abcdef"), {}, request.full_url, 200)
                        opener.open = answer
                    with self.assertRaises(transfer.Cancelled):
                        transfer.fetch(opener, "https://example.org/model", partial, 6, worker.stop, lambda n: None)
                    self.assertEqual(partial.read_bytes(), b"abc")

    def test_a_whole_file_from_a_server_that_ignores_range_is_taken_over_what_is_on_disk(self):
        whole, reads = bytes(range(250)) * 4, []
        def answers(*bodies):
            bodies = list(bodies)
            return SimpleNamespace(open=lambda request, timeout: reads.append(request.get_header("Range")) or urllib.response.addinfourl(
                io.BytesIO(bodies.pop(0)), {}, request.full_url, 200))
        fetch = lambda opener, partial, told=lambda n: None: transfer.fetch(opener, "https://example.org/model", partial, len(whole), threading.Event(), told)  # noqa: E731
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(transfer, "CHUNK", 100), mock.patch.object(transfer, "BACKOFF_S", 0):
            partial = Path(directory) / "model.partial"
            for name, old in (("another file's", b"x" * 550), ("another one's end", whole[:350] + b"x" * 200), ("its own", whole[:550])):
                with self.subTest(name):
                    partial.write_bytes(old)
                    fetch(answers(whole), partial)
                    self.assertEqual(partial.read_bytes(), whole)
            partial.write_bytes(whole[:550])
            with self.assertRaises(transfer.Failed):
                fetch(answers(*[whole[:300]] * transfer.RETRIES), partial)
            self.assertEqual(partial.read_bytes(), whole[:550], "an answer that breaks off costs nothing of it")

    def test_a_new_download_does_not_write_into_the_file_another_one_just_began(self):
        whole = bytes(range(250)) * 4
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(transfer, "BACKOFF_S", 0):
            partial, asked = Path(directory) / "model.partial", []
            def answer(request, timeout):
                asked.append(request.get_header("Range"))
                return urllib.response.addinfourl(io.BytesIO(whole), {}, request.full_url, 200)
            real = transfer.open_private_file
            def begun(path, flags):
                if len(asked) == 1:
                    partial.write_bytes(whole[:400])
                return real(path, flags)
            with mock.patch.object(transfer, "open_private_file", begun):
                transfer.fetch(SimpleNamespace(open=answer), "https://example.org/model", partial, len(whole), threading.Event(), lambda n: None)
            self.assertEqual((partial.read_bytes(), asked), (whole, [None, "bytes=400-"]))

    def test_cancellation_stops_the_host_probe_and_verification(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            file = transfer.File("model", "https://huggingface.co/model", SHA_A, 1)
            for state in ("downloading", "verifying"):
                with self.subTest(state=state), mock.patch.object(transfer, "digest", return_value=SHA_A) as digest:
                    (root / "model.partial").write_bytes(b"a")
                    source = (lambda: "auto") if state == "downloading" else None
                    worker = transfer.Worker("model", opener=NoRequests(), hf_source=source,
                                             on_change=lambda: worker.stop.set() if worker.job.state == state else None)
                    worker.job = transfer.Job("model", 1)
                    with self.assertRaises(transfer.Cancelled):
                        worker.bring(root, [file])
                    digest.assert_not_called()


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
        return BaseModel(self.support / "voice-base" / manifest.version, manifest, opener=opener,
                         **{"drops_old": True, **kwargs})

    def folder(self, name, files):
        """A folder under the test's temp directory holding files {relative path: data}."""
        folder = self.support.parent / name
        for path, data in files.items():
            (folder / path).parent.mkdir(parents=True, exist_ok=True)
            (folder / path).write_bytes(data)
        return folder

    def finish(self, model):
        return until(self, lambda: model.state().state in ("ready", "failed") and model.state(), timeout=10)

    def assert_files(self, model):
        for name, data in self.blobs.items():
            self.assertEqual((model.root / name).read_bytes(), data)
        self.assertEqual([p.name for p in model.root.rglob("*.partial")], [])

    def kinds(self):
        """One, many and unpacked files to download; the first one is long enough to be stopped in."""
        archive = tar_gz(({"name": "top/data.bin"}, os.urandom(60000)))
        for kind, blobs, unpack in (("one", {"model.bin": self.blobs["model.bin"]}, {}), ("many", self.blobs, {}),
                                    ("unpacked", {"dic.tar.gz": archive, "config.json": b"{}"}, {"dic.tar.gz": "sub/dic"})):
            self.blobs, self.unpacks = {}, unpack
            for name, data in blobs.items():
                self.serve(name, data)
            shutil.rmtree(self.support, ignore_errors=True)
            self.server.requests.clear()
            with self.subTest(kind):
                yield next(iter(blobs))

    def test_every_download_goes_on_after_a_cancel_and_fails_by_the_same_words(self):
        self.enterContext(mock.patch.object(transfer, "CHUNK", 1000))
        for first in self.kinds():
            model = self.model(self.manifest(self.unpacks), free_space=lambda path: 1000)
            model.start()
            self.assertEqual((self.finish(model).reason, self.server.requests), ("disk_space", []))

            wrong = self.model(self.manifest(self.unpacks, **{first.replace(".", "_"): SHA_A}))
            wrong.start()
            self.assertEqual(self.finish(wrong).reason, "sha256")
            self.assertEqual([path.name for path in wrong.root.rglob(first + "*")], [])

            model = self.model(self.manifest(self.unpacks))
            model.on_change = lambda: model.state().done and not model._worker.stop.is_set() and model.cancel()
            model.start()
            until(self, lambda: model.state().state == "absent", message=f"stayed {model.state()}")
            kept = (model.root / (first + ".partial")).stat().st_size
            self.assertTrue(0 < kept < len(self.blobs[first]))

            model.on_change = None
            model.start()
            self.assertEqual(self.finish(model).state, "ready")
            self.assert_files(model)
            self.assertIn((first, f"bytes={kept}-"), self.server.requests)
            self.assertEqual(all((model.root / path / "data.bin").is_file() for path in self.unpacks.values()), True)

    def test_a_disk_that_fills_up_during_a_download_is_told_at_once(self):
        model = self.model()
        with mock.patch.object(transfer, "copy_blocks", side_effect=OSError(errno.ENOSPC, "No space left on device")):
            model.start()
            self.assertEqual((self.finish(model).reason, len(self.server.requests)), ("disk_space", 1))

    def test_a_file_the_server_no_longer_has_is_recorded_as_missing_and_one_it_fails_on_as_its_failure(self):
        for code, cause in ((404, "file_missing"), (503, "offline")):
            with self.subTest(code=code), self.assertLogs(transfer.LOG, "WARNING") as logs:
                def answer(request, timeout):
                    raise urllib.error.HTTPError(request.full_url, code, "", {}, None)
                model = self.model(opener=SimpleNamespace(open=answer))
                model.start()
                self.assertEqual(self.finish(model).reason, "download")
                self.assertEqual(logs.records[-1].fault["cause"], cause)

    def test_a_connection_that_breaks_off_again_and_again_still_brings_the_whole_file(self):
        whole, asked = self.blobs["model.bin"], []
        def answer(request, timeout):
            asked.append(request.get_header("Range"))
            start = int((asked[-1] or "bytes=0-")[6:-1])
            return urllib.response.addinfourl(io.BytesIO(whole[start:start + len(whole) // 20]),
                                              {"Content-Range": f"bytes {start}-{len(whole) - 1}/{len(whole)}"}, request.full_url, 206)
        del self.blobs["config.json"]
        model = self.model(opener=SimpleNamespace(open=answer))
        model.start()
        self.assertEqual(self.finish(model).state, "ready")
        self.assert_files(model)
        self.assertEqual(len(asked), 20)

    def test_hugging_faces_files_come_from_the_mirror_when_it_does_not_answer_or_takes_no_request_now(self):
        refusals = iter([urllib.error.URLError("timed out"),
                         *(urllib.error.HTTPError("https://huggingface.co/", code, "", {}, None) for code in (429, 503))])
        for first, refusal in zip(self.kinds(), refusals):
            doc = {"version": "v1", "files": [{**vars(f), "url": f"https://huggingface.co/repo/{f.name}"}
                                              for f in self.manifest(self.unpacks).files]}
            model = self.model(load_manifest(doc), OnlyTheMirror(self.server, refusal), hf_source=lambda: "auto")
            sources = []
            model.on_change = lambda: sources.append(model.state().source)
            model.start()
            self.assertEqual(self.finish(model).state, "ready")
            self.assert_files(model)
            self.assertIn("hf_mirror", sources)
            half = len(self.blobs[first]) * 9 // 10
            self.assertEqual(self.server.requests[:2], [(first, None), (first, f"bytes={half}-")])

    def test_every_shipped_model_file_is_on_the_host_the_download_source_picks(self):
        for path in (BASE_MANIFEST, base_model.RECOGNIZER_MANIFEST):
            for file in load_manifest(json.loads(path.read_bytes())).files:
                with self.subTest(file=file.name):
                    self.assertTrue(file.url.startswith("https://huggingface.co/"), file.url)

    def test_a_folder_filled_by_an_earlier_app_is_ready_without_a_request(self):
        for first in self.kinds():
            manifest = self.manifest(self.unpacks)
            root = self.support / "voice-base" / manifest.version
            for name, data in self.blobs.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_bytes(data)
            for path in self.unpacks.values():
                (root / path).mkdir(parents=True)
            (root / ".verified.json").write_text(json.dumps({"files": [
                {"name": f.name, "bytes": f.bytes, "sha256": f.sha256, **({"unpacked": f.unpack} if f.unpack else {})}
                for f in manifest.files]}), encoding="utf-8")
            model = self.model(manifest, opener=NoRequests())
            self.assertEqual((model.state().state, model.missing_bytes()), ("ready", 0))
            model.start()
            self.assertEqual(self.finish(model).state, "ready")

    def test_a_proxy_set_while_agentd_runs_serves_the_next_download(self):
        manifest = load_manifest({"version": "v1", "files": [
            {"name": name, "url": f"http://files.test/{name}", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            for name, data in self.blobs.items()]})
        model = BaseModel(self.support / "voice-base" / manifest.version, manifest)
        with mock.patch.dict(os.environ, {"http_proxy": self.server.url(""), "no_proxy": ""}):
            model.start()
            self.assertEqual(self.finish(model).state, "ready")
        self.assert_files(model)

    def test_the_helpers_look_for_the_recognizers_files(self):
        manifest = base_model.recognizer_model(None, self.support).manifest
        source = (Path(__file__).parents[3] / "app/helpers/windows/src/ops_voice.cpp").read_text(encoding="utf-8")
        mac = (Path(__file__).parents[3] / "app/helpers/mac/Sources/HelperCore/SenseVoice.swift").read_text(encoding="utf-8")
        files = [(f.name, str(f.bytes), f.sha256) for f in manifest.files]
        self.assertEqual(re.findall(r'\{L"([^"]+)", (\d+), "([0-9a-f]{64})"\}', source), files)
        self.assertEqual(re.findall(r'\("([^"]+)", (\d+), "([0-9a-f]{64})"\)', mac), files)
        self.assertEqual(manifest.version, "sensevoice-" + manifest.files[0].sha256[:8])

        def folder(app_dir):
            with mock.patch.object(paths, "user_app_dir", app_dir):
                return paths.recognizer_models_dir(paths.app_state_dir()).relative_to(self.support)
        windows = folder(lambda mac_dir, windows_name, local: self.support / windows_name)
        self.assertIn('base += L"\\\\' + "\\\\".join(windows.parts) + '";', source)
        macos = folder(lambda mac_dir, windows_name, local: self.support / mac_dir.removeprefix("~/"))
        self.assertIn(f'NSHomeDirectory() + "/{macos.as_posix()}"', mac)

    def test_the_recognizer_lies_beside_the_state_directory_and_only_the_apps_own_agentd_moves_the_old_one(self):
        version = base_model.recognizer_model(None, self.support).manifest.version
        homes = dict.fromkeys(("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"), str(self.support))
        self.enterContext(mock.patch.dict(os.environ, homes))
        self.enterContext(mock.patch.object(start_voice.plugins, "on", return_value=False))
        old = paths.program_models_dir() / version
        old.mkdir(parents=True)
        for state_dir, moves in ((self.support / "other/state", False), (paths.app_state_dir(), True)):
            with self.subTest(state_dir=state_dir):
                server = Namespace(state_dir=state_dir)
                start_voice.start(server, Namespace(
                    state_dir=str(state_dir), voice_provider="gsv_cpp", gsv_server=None, breeze_server=None, privacy_config=None,
                    **{f"{service}_token_file": None for service in voice_provider.SERVICES.values()}), None)
                root = state_dir.parent / "voice-models" / version
                self.assertEqual((server.recognizer_model.root, old.exists(), root.exists()), (root, not moves, moves))

    def test_a_recognizer_in_the_program_folder_moves_out_and_other_files_there_stay(self):
        version = base_model.recognizer_model(None, self.support).manifest.version
        for others in ([], ["mine.onnx"]):
            with self.subTest(others=others):
                old, new = self.support / f"program{len(others)}" / "models", self.support / f"data{len(others)}" / "voice-models"
                (old / version).mkdir(parents=True)
                (old / version / "tokens.txt").write_text("tokens", encoding="utf-8")
                for name in others:
                    (old / name).write_text("mine", encoding="utf-8")
                base_model.move_recognizer(old, new)
                self.assertEqual((new / version / "tokens.txt").read_text(encoding="utf-8"), "tokens")
                self.assertEqual([path.name for path in old.iterdir()] if old.exists() else [], others)
                self.assertEqual(old.exists(), bool(others))

    def test_a_manifest_whose_files_would_overwrite_each_other_is_refused(self):
        def entry(name, **more):
            return {"name": name, "url": "https://example.invalid/x", "sha256": SHA_A, "bytes": 1, **more}
        for files in ([entry("a"), entry("a")], [entry("dic.tar.gz", unpack="frontend"), entry("frontend/a")]):
            with self.assertRaises(ValueError):
                load_manifest({"version": "v1", "files": files})

    def test_an_archive_that_leaves_its_folder_or_has_two_tops_fails_and_writes_nothing(self):
        for members in ([({"name": "top/../../outside"}, b"x")], [({"name": "top/a"}, b"x"), ({"name": "other/b"}, b"y")]):
            self.serve("bad.tar.gz", tar_gz(*members))
            model = self.model(self.manifest(unpack={"bad.tar.gz": "unpacked"}))
            model.start()
            self.assertEqual(self.finish(model).reason, "unpack")
            self.assertEqual([path.name for path in self.support.parent.rglob("outside")], [])
            self.assertEqual(sorted(path.name for path in model.root.iterdir()),
                             [".lock", ".verified.json", "bad.tar.gz", "config.json", "model.bin"])
            shutil.rmtree(model.root)

    def test_symlink_at_the_partial_name_is_replaced_not_written_through(self):
        outside = self.support.parent / "outside.bin"
        outside.write_bytes(b"keep")
        model = self.model()
        model.root.mkdir(parents=True)
        link_file(self, model.root / "model.bin.partial", outside)

        model.start()

        self.assertEqual(self.finish(model).state, "ready")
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
        self.assertEqual((state.state, state.reason), ("failed", "io"))
        self.assertEqual(list(outside.iterdir()), [])

    def test_import_from_a_folder_laid_out_like_the_repo_unpacks_without_a_request(self):
        self.serve("frontend/dic.tar.gz", tar_gz(({"name": "dic/sys.dic"}, b"dic"),))
        self.serve("frontend/g2pw/config.py", b"x = 1\n")
        manifest = self.manifest(unpack={"frontend/dic.tar.gz": "frontend/open_jtalk_dic"})
        folder = self.folder("source", {f"downloads/GSV.CPP/{name}": data for name, data in self.blobs.items()})
        opener = NoRequests()
        model = self.model(manifest, opener=opener)

        model.start(source=folder)

        self.assertEqual(self.finish(model).state, "ready")
        self.assert_files(model)
        self.assertEqual((model.root / "frontend/open_jtalk_dic/sys.dic").read_bytes(), b"dic")
        self.assertEqual((opener.requests, self.server.requests), ([], []))
        self.assertEqual(self.model(manifest).state().state, "ready")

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
        self.assertEqual(self.finish(model).state, "ready")
        until(self, lambda: left() == kept)
        (model.root / old[0]).write_bytes(b"x")
        self.model().resume()
        self.assertEqual(left(), kept, "a start with a whole base removes it too")

    def test_a_download_brings_only_what_is_missing(self):
        model = self.model()
        model.start()
        self.assertEqual((self.finish(model).state, model.missing_bytes()), ("ready", 0))
        (model.root / "config.json").unlink()
        self.assertEqual((self.model().state().state, self.model().missing_bytes()), ("absent", len(self.blobs["config.json"])))

    def test_an_earlier_version_goes_once_the_current_one_is_ready_and_nothing_else(self):
        model = self.model()
        old, own = model.root.parent / "v0", model.root.parent / "my-files"
        for folder, name in ((old, base_model.MARKER), (old, "voices/a.bin"), (own, "note.txt")):
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(b"x")
        model.resume()
        self.assertTrue((old / "voices/a.bin").exists(), "the current version is not whole yet")
        model.start()
        self.assertEqual(self.finish(model).state, "ready")
        until(self, lambda: not old.exists())
        self.assert_files(model)
        self.assertTrue((own / "note.txt").exists())

    def test_an_earlier_version_with_a_file_in_use_goes_at_the_next_start_and_reads_as_absent_until_then(self):
        model = self.model()
        model.start()
        self.assertEqual(self.finish(model).state, "ready")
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
        self.assertEqual(base_model.BaseModel(old, model.manifest).state().state, "absent")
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
        self.assertEqual(self.finish(model).state, "ready")
        model.resume()
        self.assertTrue((other / base_model.MARKER).exists())

    def test_recognizer_drops_only_older_sensevoice_versions_and_delete_clears_all(self):
        rec = base_model.recognizer_model(opener := urllib.request.build_opener(urllib.request.ProxyHandler({})),
                                          self.support / "voice-models")
        old_rec = rec.root.parent / "sensevoice-00000000"
        breeze = rec.root.parent / "breeze" / "q8_0"
        for folder, name in ((old_rec, base_model.MARKER), (old_rec, "model.int8.onnx"), (breeze, "model.gguf")):
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(b"x")
        self.assertEqual([p.name for p in rec.old_version_dirs()], ["sensevoice-00000000"])
        self.assertTrue(rec.disk_bytes() > 0)
        self.assertTrue(rec.delete(all_versions=True))
        self.assertFalse(old_rec.exists())
        self.assertTrue((breeze / "model.gguf").is_file())
        self.assertEqual(rec.disk_bytes(), 0)

    def test_clean_stale_drops_only_expired_partials(self):
        model = self.model()
        partial = model.root / "model.bin.partial"
        partial.parent.mkdir(parents=True, exist_ok=True)
        partial.write_bytes(b"half")
        model.clean_stale()
        self.assertTrue(partial.exists())
        old_time = 0
        os.utime(partial, (old_time, old_time))
        model.clean_stale()
        self.assertFalse(partial.exists())

    def test_recognizer_model_delete_route_and_busy(self):
        import support
        from daemon.agentd_server import AgentdServer
        server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI)
        thread = support.serve_in_thread(server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        rec = base_model.recognizer_model(lambda: "huggingface", self.support / "voice-models")
        rec.root.mkdir(parents=True, exist_ok=True)
        (rec.root / "model.int8.onnx.partial").write_bytes(b"partial")
        server.recognizer_model = rec
        code, body = support.request(SimpleNamespace(server=server), "GET", "/recognizer/model")
        self.assertEqual((code, body["state"], body["disk_bytes"]), (200, "absent", 7))
        with mock.patch.object(rec._worker, "running", return_value=True):
            self.assertEqual(support.request(SimpleNamespace(server=server), "DELETE", "/recognizer/model"),
                             (409, {"error": "busy"}))
        code, body = support.request(SimpleNamespace(server=server), "DELETE", "/recognizer/model")
        self.assertEqual((code, body["state"], body["disk_bytes"]), (200, "absent", 0))
