"""An engine that runs from the shared TTS base model: until the base is ready her lines are text only, the voice state
asks for its download while it is absent and reports its progress or failure, and GET /voice/base and
POST /voice/base/retry and /voice/base/import read and start it."""
from argparse import Namespace
import hashlib
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from test_server import UI, FakeMouth, FakeRelay, FeedServerCase  # noqa: E402
from voice import voice_provider  # noqa: E402
from voice.base_model import MARKER, BaseModel, Manifest, ManifestFile, State, root_for  # noqa: E402
from voice.voice_provider import EngineVoice, NoVoice, make_provider  # noqa: E402

MANIFEST = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", "0" * 64, 600),
                           ManifestFile("b.bin", "https://github.com/b", "0" * 64, 300),
                           ManifestFile("c.bin", "https://huggingface.co/c", "0" * 64, 100)), "v5turbo")


class FakeBase:
    """A BaseModel double whose state the test sets; start() counts, records its source and begins a download at 0;
    cancel() counts and ends it absent."""
    manifest = MANIFEST

    def __init__(self, name="absent"):
        self.now, self.starts, self.sources, self.cancels = State(name), 0, [], 0
        self.olds = []

    def old(self):
        return self.olds

    def state(self):
        return self.now

    def start(self, source=None):
        self.starts += 1
        self.sources.append(source)
        self.now = State("downloading", fraction=0.0)

    def cancel(self):
        self.cancels += 1
        self.now = State("absent")


def base_voice(base, relay=None):
    voice = EngineVoice(relay or FakeRelay(), base=base)
    voice.base_poll = 0.01
    return voice


class BaseGateTest(unittest.TestCase):
    def test_an_engine_without_a_base_voices_at_once(self):
        voice = EngineVoice(FakeRelay())
        self.assertIsNone(voice.base)
        self.assertTrue(voice.voiced())
        self.assertNotIn("fraction", voice.state().wire(voice.clock()))

    def test_a_missing_base_holds_lines_and_asks_for_its_download(self):
        base = FakeBase()
        voice = base_voice(base)
        self.assertEqual(voice.state().wire(voice.clock()),
                         {"provider": "remote-ws", "state": "cold", "reason": "base_absent", "retry_after_s": None,
                          "bytes_total": 1000, "sources": ["github.com", "huggingface.co"]})
        self.assertFalse(voice.voiced())
        self.assertFalse(voice.voiced())
        self.assertEqual(base.starts, 0, "a held line does not start the download")
        self.assertEqual(voice.state().reason, "base_absent")
        voice.retry_base()
        self.assertEqual(base.starts, 1)
        base.now = State("failed", reason="download:a.bin")
        support.until(self, lambda: voice.state().reason == "base_failed:download:a.bin")
        self.assertFalse(voice.voiced())
        self.assertEqual(base.starts, 1, "only the retry starts a failed download again")
        self.assertNotIn("bytes_total", voice.state().wire(voice.clock()))

    def test_the_state_reports_progress_then_ready(self):
        base = FakeBase()
        voice, changes = base_voice(base), []
        voice.on_change = changes.append
        voice.retry_base()
        base.now = State("downloading", fraction=0.4)
        wire = support.until(self, lambda: (w := voice.state().wire(voice.clock())).get("fraction") == 0.4 and w)
        self.assertEqual((wire["state"], wire["reason"]), ("cold", "base_downloading"))
        base.now = State("verifying")
        time.sleep(0.05)
        self.assertEqual(voice.state().wire(voice.clock())["fraction"], 0.4, "verifying keeps the share on disk")
        base.now = State("ready")
        support.until(self, lambda: voice.state().reason is None)
        self.assertTrue(voice.voiced())
        self.assertNotIn("fraction", voice.state().wire(voice.clock()))
        self.assertEqual([c.reason for c in changes][-1], None)
        self.assertIn("base_downloading", [c.reason for c in changes])

    def test_a_cancelled_download_asks_for_its_download_again(self):
        base = FakeBase()
        voice = base_voice(base)
        voice.retry_base()
        base.now = State("downloading", fraction=0.4)
        support.until(self, lambda: voice.state().wire(voice.clock()).get("fraction") == 0.4)
        base.cancel()
        wire = support.until(self, lambda: (w := voice.state().wire(voice.clock()))["reason"] != "base_downloading" and w)
        self.assertEqual((wire["state"], wire["reason"], wire["bytes_total"]), ("cold", "base_absent", 1000))

    def test_a_failure_reports_its_reason_and_retry_starts_again(self):
        base = FakeBase("failed")
        base.now = State("failed", reason="disk_space")
        voice = base_voice(base)
        self.assertFalse(voice.voiced())
        self.assertEqual(base.starts, 0)
        voice.retry_base()
        self.assertEqual(base.starts, 1)
        base.now = State("failed", reason="sha256:b.bin")
        wire = support.until(self, lambda: (w := voice.state().wire(voice.clock()))["reason"] != "base_downloading" and w)
        self.assertEqual((wire["state"], wire["reason"]), ("unreachable", "base_failed:sha256:b.bin"))

    def test_an_import_starts_from_the_folder_and_reports_what_is_missing(self):
        base = FakeBase()
        voice = base_voice(base)
        voice.import_base("/picked")
        self.assertEqual((base.starts, base.sources), (1, ["/picked"]))
        voice.import_base("/again")
        self.assertEqual(base.starts, 1, "a running import is not started twice")
        base.now = State("failed", reason="import_missing:2")
        wire = support.until(self, lambda: (w := voice.state().wire(voice.clock()))["reason"] != "base_downloading" and w)
        self.assertEqual((wire["state"], wire["reason"]), ("unreachable", "base_failed:import_missing:2"))
        voice.import_base("/third")
        self.assertEqual(base.sources, ["/picked", "/third"])
        base.now = State("ready")
        support.until(self, lambda: voice.state().reason is None)
        voice.import_base("/fourth")
        self.assertEqual(base.starts, 2, "a ready base is not imported again")

    def test_the_base_wire(self):
        base = FakeBase()
        self.assertEqual(voice_provider.base_wire(base), {"state": "absent", "fraction": None, "bytes_done": None,
                                                          "bytes_total": 1000, "reason": None, "version": "v1",
                                                          "variant": "v5turbo", "in_use": False, "old": []})
        base.now = State("downloading", fraction=0.4)
        base.olds = [{"version": "v0", "bytes": 77}]
        self.assertEqual(voice_provider.base_wire(base, in_use=True),
                         {"state": "downloading", "fraction": 0.4, "bytes_done": 400, "bytes_total": 1000,
                          "reason": None, "version": "v1", "variant": "v5turbo", "in_use": True,
                          "old": [{"version": "v0", "bytes": 77}]})
        base.now = State("failed", reason="disk_space")
        self.assertEqual(voice_provider.base_wire(base)["reason"], "disk_space")
        base.now = State("ready")
        self.assertEqual((voice_provider.base_wire(base)["fraction"], voice_provider.base_wire(base)["bytes_done"]),
                         (1.0, 1000))


class Bindings:
    """A gsv_cpp character's bindings whose package carries a model."""
    repository = Namespace(catalog=None, package=lambda c: Namespace(voice_model_usable=True))

    def voice(self, character):
        return ("voice_a", "zh")

    def package(self, character):
        return character

    def provider(self, character):
        return "gsv_cpp"


def local_args(state_dir):
    return Namespace(tts_url=None, tts_ensure_host=None, tts_ensure_script=None, character="aster",
                     gsv_server="/opt/gsv_server", gsv_sidecar_python="/opt/python3",
                     gsv_sidecar_script="/opt/text_sidecar.py", gsv_variant="v5turbo", state_dir=state_dir)


class MakeProviderBaseTest(unittest.TestCase):
    def test_the_local_engine_gets_the_base_under_the_local_support_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            local = voice_provider.paths.local_support_dir
            voice_provider.paths.local_support_dir = lambda state_dir: Path(tmp)
            self.addCleanup(setattr, voice_provider.paths, "local_support_dir", local)
            voice = make_provider(local_args(str(Path(tmp) / "state")), Bindings(), "aster", 7, None)
            self.assertIsInstance(voice.base, BaseModel)
            version = voice.base.manifest.version
            self.assertEqual(voice.base.root, Path(tmp) / "voice-base" / version)
            self.assertEqual(voice.base.state().name, "absent")
            self.assertFalse((Path(tmp) / "voice-base").exists(), "nothing is downloaded before a line asks")

    def test_an_agentd_with_its_own_state_dir_gets_the_base_in_that_dir_s_support_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            voice = make_provider(local_args(str(Path(tmp) / "agentd")), Bindings(), "aster", 7, None)
            self.assertEqual(voice.base.root, Path(tmp) / "voice-base" / voice.base.manifest.version,
                             "not the installed app's voice base")

    def test_the_provider_gets_the_base_built_at_startup(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = local_args(str(Path(tmp) / "agentd"))
            base = voice_provider.gsv_base(args)
            self.assertFalse((Path(tmp) / "voice-base").exists(), "building it downloads nothing")
            self.assertIs(make_provider(args, Bindings(), "aster", 7, None).base, base)
            self.assertEqual(base.manifest.variant, "v5turbo")

    def test_the_installed_app_keeps_its_support_dir(self):
        self.assertEqual(voice_provider.paths.local_support_dir(voice_provider.paths.app_state_dir()),
                         voice_provider.paths.app_state_dir().parent)

    def test_the_remote_engine_needs_no_base(self):
        args = Namespace(tts_url="http://127.0.0.1:9888", tts_ensure_host=None, tts_ensure_script=None,
                         character="aster", tts_token_file=None)
        voice = make_provider(args, Namespace(voice=lambda c: None, provider=lambda c: "gsv_remote"), "aster", 7, None)
        self.assertIsNone(voice.base)


class ServerBaseGateTest(FeedServerCase):
    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["你来了", "，管理员。"])
        self.base = FakeBase()
        self.server.gsv_base = self.base
        self.server.voice = base_voice(self.base, FakeRelay())
        self.server.speech = self.server.voice.relay()

    def say(self, text):
        return self.request("POST", "/say", {"text": text, "source": "text"})

    def request(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request(method, path, body=None if body is None else json.dumps(body).encode(),
                     headers={"Authorization": f"Bearer {UI}", "Content-Type": "application/json"})
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def said(self, text):
        """The /feed line events of one /say once its final one is out."""
        line_id = self.say(text)[1]["line_id"]
        lines = lambda: [i["data"] for i in self.server.feed.since(0)  # noqa: E731
                         if i["event"] == "line" and i["data"]["line_id"] == line_id]
        support.until(self, lambda: any(line["final"] for line in lines()) and not self.server._live_lines)
        return line_id, lines()

    def spoken(self):
        return [c for c in self.server.speech.calls if c[0] == "speak"]

    def test_lines_are_text_only_until_the_base_is_ready(self):
        _, first = self.said("你好")
        self.assertEqual((self.base.starts, self.server.voice.state().reason), (0, "base_absent"))
        self.assertEqual({line["speak"] for line in first}, {False})
        self.assertEqual(self.request("POST", "/voice/base/retry")[1]["state"], "downloading")
        self.base.now = State("downloading", fraction=0.4)
        self.said("还在吗")
        self.assertEqual((self.base.starts, self.spoken()), (1, []))
        self.base.now = State("ready")
        line_id, _ = self.said("现在呢")
        support.until(self, self.spoken)
        self.assertEqual(self.spoken(), [("speak", line_id, "你来了，管理员。")])

    def announce(self, kind, headline):
        self.server.announce({"ts": 1.0, "level": "P0", "kind": kind, "headline": headline, "project": None,
                              "session_id": None, "detail": None})
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "announce"][-1]["seq"]

    def text_lines(self):
        return [(i["line_id"], i["state"]) for i in self.server.registry.intents_since(0) if i.get("event") == "text_line"]

    def test_announcements_are_text_only_until_the_base_is_ready(self):
        self.announce("dispatch_done", "任务完成了")
        self.assertEqual((self.base.starts, self.spoken(), self.text_lines()), (0, [], []))
        seq = self.announce("reminder_due", "日程提醒：喝水")
        self.assertEqual(self.spoken(), [])
        self.assertEqual(self.text_lines(), [(f"announce-{seq}", "started"), (f"announce-{seq}", "ended")])
        self.base.now = State("ready")
        seq = self.announce("dispatch_done", "任务完成了")
        self.assertEqual(self.spoken(), [("speak", f"announce-{seq}", "任务完成了")])

    def test_routes_read_and_retry_the_base(self):
        self.assertEqual(self.request("GET", "/voice/base"),
                         (200, {"state": "absent", "fraction": None, "bytes_done": None, "bytes_total": 1000,
                                "reason": None, "version": "v1", "variant": "v5turbo", "in_use": True, "old": []}))
        self.base.now = State("failed", reason="download:a.bin")
        self.assertEqual(self.request("GET", "/voice/base")[1]["reason"], "download:a.bin")
        status, body = self.request("POST", "/voice/base/retry")
        self.assertEqual((status, body["state"], self.base.starts), (200, "downloading", 1))
        self.assertEqual(self.base.sources, [None])

    def test_the_cancel_route_cancels_the_download(self):
        self.request("POST", "/voice/base/retry")
        status, body = self.request("POST", "/voice/base/cancel")
        self.assertEqual((status, body["state"], self.base.cancels), (200, "absent", 1))

    def test_the_import_route_checks_the_folder_and_starts_the_import(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        (Path(folder.name) / "file").write_bytes(b"x")
        for body in ({}, {"folder": 1}, {"folder": str(Path(folder.name) / "none")},
                     {"folder": str(Path(folder.name) / "file")}):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/voice/base/import", body), (400, {"error": "invalid_payload"}))
        self.assertEqual(self.base.starts, 0)
        status, body = self.request("POST", "/voice/base/import", {"folder": folder.name})
        self.assertEqual((status, body["state"], self.base.sources), (200, "downloading", [folder.name]))

    def test_another_engine_reads_and_starts_the_base(self):
        for voice in (NoVoice(), EngineVoice(FakeRelay())):
            self.base.now = State("absent")
            self.server.voice = voice
            with self.subTest(voice=type(voice).__name__):
                status, body = self.request("GET", "/voice/base")
                self.assertEqual((status, body["state"], body["in_use"]), (200, "absent", False))
                starts = self.base.starts
                self.assertEqual(self.request("POST", "/voice/base/retry")[1]["state"], "downloading")
                self.assertEqual(self.request("POST", "/voice/base/cancel")[1]["state"], "absent")
                status, body = self.request("POST", "/voice/base/import", {"folder": str(Path.cwd())})
                self.assertEqual((status, body["state"], self.base.starts), (200, "downloading", starts + 2))
                self.base.now = State("ready")
                self.request("POST", "/voice/base/retry")
                self.assertEqual(self.base.starts, starts + 2, "a ready base is not downloaded again")

    def test_routes_without_a_base_are_404(self):
        self.server.gsv_base = None
        for voice in (NoVoice(), EngineVoice(FakeRelay())):
            self.server.voice = voice
            with self.subTest(voice=type(voice).__name__):
                self.assertEqual(self.request("GET", "/voice/base"), (404, {"error": "no_base"}))
                self.assertEqual(self.request("POST", "/voice/base/retry"), (404, {"error": "no_base"}))
                self.assertEqual(self.request("POST", "/voice/base/cancel"), (404, {"error": "no_base"}))
                self.assertEqual(self.request("POST", "/voice/base/import", {"folder": str(Path.cwd())}),
                                 (404, {"error": "no_base"}))
                self.assertEqual(self.request("DELETE", "/voice/base"), (404, {"error": "no_base"}))
                self.assertEqual(self.request("DELETE", "/voice/base/old/v0"), (404, {"error": "no_base"}))


DATA = b"base model"
REAL = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", hashlib.sha256(DATA).hexdigest(), len(DATA)),),
                "v5turbo")


class Held:
    """An opener whose requests wait for release, then fail."""

    def __init__(self):
        self.release = threading.Event()

    def open(self, request, timeout=None):
        self.release.wait(10)
        raise OSError("held")


class Processes:
    """A local engine's processes; close() records what the base reads and whether its file is still there."""

    def __init__(self, base):
        self.base, self.stops = base, []

    def close(self):
        self.stops.append((self.base.state().name, (self.base.root / "a.bin").exists()))


class ServerBaseManageTest(FeedServerCase):
    """DELETE /voice/base and /voice/base/old/<version> on a base model on disk."""

    def setUp(self):
        super().setUp()
        support_dir = Path(self.tmp.name) / "support"
        root = root_for(support_dir, REAL)
        root.mkdir(parents=True)
        (root / "a.bin").write_bytes(DATA)
        (root / MARKER).write_text(json.dumps({"files": [{"name": "a.bin", "bytes": len(DATA),
                                                          "sha256": REAL.files[0].sha256}]}), encoding="utf-8")
        self.opener = Held()
        self.addCleanup(self.opener.release.set)
        self.base = BaseModel(root, REAL, opener=self.opener, free_space=lambda path: 1 << 40)
        self.server.gsv_base = self.base
        self.old = support_dir / "voice-base" / "v0"
        self.old.mkdir()
        (self.old / "x.bin").write_bytes(b"x" * 12)

    request = ServerBaseGateTest.request

    def test_delete_while_idle_removes_the_version(self):
        self.assertEqual(self.request("GET", "/voice/base")[1]["state"], "ready")
        status, body = self.request("DELETE", "/voice/base")
        self.assertEqual((status, body["state"], body["in_use"]), (200, "absent", False))
        self.assertFalse(self.base.root.exists())
        self.assertEqual(body["old"], [{"version": "v0", "bytes": 12, "modified": int(self.old.stat().st_mtime)}], "an old version stays")

    def test_delete_while_a_download_runs_is_busy(self):
        self.request("DELETE", "/voice/base")
        self.request("POST", "/voice/base/retry")
        self.assertEqual(self.base.state().name, "downloading")
        self.assertEqual(self.request("DELETE", "/voice/base"), (409, {"error": "busy"}))
        self.opener.release.set()

    def test_delete_under_gsv_cpp_stops_its_processes_then_reads_absent(self):
        running = base_voice(self.base)
        running.processes = processes = Processes(self.base)
        self.server.voice = running
        self.server.rebuild_voice = lambda cid: setattr(self.server, "voice", base_voice(self.base))

        status, body = self.request("DELETE", "/voice/base")

        self.assertEqual(processes.stops, [("absent", True)], "stopped once the base reads absent, before its files go")
        self.assertEqual((status, body["state"], body["in_use"]), (200, "absent", True))
        self.assertFalse(self.base.root.exists())
        self.assertIsNot(self.server.voice, running)
        self.assertEqual(self.server.voice.state().reason, "base_absent")
        self.assertFalse(self.server.voice.voiced(), "replies are text only until it is back")

    def test_delete_of_an_old_version(self):
        for version, answer in ((".x", (400, {"error": "invalid_payload"})), ("..", (400, {"error": "invalid_payload"})),
                                ("v1", (409, {"error": "current"})), ("v9", (404, {"error": "unknown_version"}))):
            with self.subTest(version=version):
                self.assertEqual(self.request("DELETE", f"/voice/base/old/{version}"), answer)
        self.assertTrue(self.base.root.exists() and self.old.exists())
        status, body = self.request("DELETE", "/voice/base/old/v0")
        self.assertEqual((status, body["state"], body["old"]), (200, "ready", []))
        self.assertFalse(self.old.exists())

    def test_a_delete_that_leaves_files_answers_delete_incomplete(self):
        from voice import base_model
        with mock.patch.object(base_model.shutil, "rmtree", side_effect=PermissionError(13, "in use")):
            current = self.request("DELETE", "/voice/base")
            old = self.request("DELETE", "/voice/base/old/v0")
        self.assertEqual([(status, body.get("error")) for status, body in (current, old)],
                         [(500, "delete_incomplete")] * 2)
        self.assertTrue((self.base.root / "a.bin").exists() and self.old.exists())


if __name__ == "__main__":
    unittest.main()
