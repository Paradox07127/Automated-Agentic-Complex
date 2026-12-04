import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import threading
import unittest
from unittest import mock
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice import base_model  # noqa: E402
from voice.base_model import BaseModel, load_manifest  # noqa: E402
from support import serve_in_thread, until, wait_for  # noqa: E402

SHA_A = hashlib.sha256(b"a").hexdigest()

HF = "https://huggingface.co/KakaruHayate/GSV.CPP/resolve/9bee803acb002e609a20128c94b03c78ca38ad54/"
GSV_TABLE = """
gsv-ar-q8.gguf 87128256 dc6b6837b110b8fce15b52b33c9e3672c2b2e425c01b59d75d30af261db026e3
gsv-cond-f16.gguf 95563712 988deae376951c6c42baeb5edccebaef9b26cb8d130124a1fc8d9880b0a3ac50
gsv-dit-f16all.gguf 682132096 e9bc883672391137477c8e4aa8b3fea076a016638dee966d6872ea6b56824f2d
gsv-refcode.gguf 7867872 0155c26bb402f1100042d88fbec94d7fb63f71445cb4543b208fdad0dd893f98
gsv-bert-f16.gguf 693926624 ab0a1865a4bc08f8c483feeb3c750e69d2279b9bddd7444556be27ff43102557
gsv-hubert-f16.gguf 207625984 79ddd38aa76541348c2a946e9e4b6d82f4732630b8d7fe2a6c1b36330215bfd0
gsv-vocoder-f32.gguf 63843136 ddcf45565d88111dba97a1287d20fa5206eb7d8cbb62cbe582479c3117a06bcb
resampy_kaiser_best.bin 3276824 3de0d8d06b0959b1e8a078778f8ca071fefb75588914f7fd31525338f90ce9c1
frontend/g2pw/g2pW.onnx 635212732 2eb3c71fd95117b2e1abef8d2d0cd78aae894bbe7f0fac105ddc9c32ce63cbd0
frontend/g2pw/config.py 347 b6154e494355d14a8d2c8a38d07720f77b34479e26aab21a5f63495ae904da76
frontend/g2pw/POLYPHONIC_CHARS.txt 102444 cc7e5a3eb377e3289af5e3a6be7505ac11a0d21422f80cfbf161059798f8671b
frontend/g2pw/MONOPHONIC_CHARS.txt 120744 fe7ed53098648441a94f414ed5fd3395789d1dceb98dc1e584489c2d43036b69
frontend/g2pw/bopomofo_to_pinyin_wo_tune_dict.json 7739 0fe90e26be7653023772b3ad2d08952961bbf295fb39ba685c7172d3d9769f52
frontend/g2pw/char_bopomofo_dict.json 1851143 4832fb6a553a9c5ee0c18b5cb698ce0acc312f324ee77ee61c340266d228184d
frontend/bert_tokenizer/vocab.txt 109540 45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c
frontend/bert_tokenizer/config.json 690 53d086daf0ccdddbeb78f8798f34c685a3c48089fa21ec61300527f083fa2563
frontend/bert_tokenizer/tokenizer_config.json 19 61785aeaba176fba6d6489f27dccfd2ddee6aee2af0e590451cab7d8b57e0874
frontend/nltk_data.tar.gz 2434583 e62e916c76d9917ba1225f57359cdafa47949515e86eed45c322b7a35bf93322
frontend/fast_langdetect/lid.176.bin 131266198 7e69ec5451bc261cc7844e49e4792a85d7f09c06789ec800fc4a44aec362764e
frontend/open_jtalk_dic_utf_8-1.11.tar.gz 23646843 fe6ba0e43542cef98339abdffd903e062008ea170b04e7e2a35da805902f382a
"""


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

    def model(self, manifest=None, **kwargs):
        manifest = manifest or self.manifest()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        return BaseModel(base_model.root_for(self.support, manifest), manifest, opener=opener, **kwargs)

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
        bad = [{"name": "../x"}, {"name": ".."}, {"name": "/abs"}, {"name": "C:x"}, {"name": "a\\b"},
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


class GsvManifestTest(unittest.TestCase):
    def test_manifest_file_matches_the_pinned_table(self):
        path = Path(base_model.__file__).with_name("gsv_base_manifest.json")
        manifest = load_manifest(json.loads(path.read_bytes()))

        self.assertEqual(manifest.version, "gsv-v5turbo-9bee803")
        rows = [line.split() for line in GSV_TABLE.strip().splitlines()]
        self.assertEqual(len(manifest.files), 20)
        self.assertEqual([(f.name, f.bytes, f.sha256) for f in manifest.files],
                         [(name, int(size), sha) for name, size, sha in rows])
        self.assertEqual(sum(f.bytes for f in manifest.files), 2636117526)
        for f in manifest.files[:-1]:
            self.assertEqual(f.url, HF + f.name)
        self.assertEqual(manifest.files[-1].url, "https://github.com/r9y9/open_jtalk/releases/download/v1.11.1/"
                                                 "open_jtalk_dic_utf_8-1.11.tar.gz")
        self.assertEqual({f.name: f.unpack for f in manifest.files if f.unpack},
                         {"frontend/nltk_data.tar.gz": "nltk_data",
                          "frontend/open_jtalk_dic_utf_8-1.11.tar.gz": "frontend/open_jtalk_dic_utf_8-1.11"})


if __name__ == "__main__":
    unittest.main()
