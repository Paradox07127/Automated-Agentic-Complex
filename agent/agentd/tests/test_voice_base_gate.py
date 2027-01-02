"""An engine that runs from the shared TTS base model: until the base is ready her lines are text only, and deleting the
base stops the engine first and says when files are left."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from support import FakeMouth, FakeRelay  # noqa: E402
from test_server import FeedServerCase  # noqa: E402
from voice.base_model import MARKER, BaseModel, Manifest  # noqa: E402
from voice.transfer import File, Job  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402

MANIFEST = Manifest("v1", (File("a.bin", "https://huggingface.co/a", "0" * 64, 600),
                           File("b.bin", "https://github.com/b", "0" * 64, 300),
                           File("c.bin", "https://huggingface.co/c", "0" * 64, 100)))


class FakeBase:
    """A BaseModel double whose state the test sets, which calls on_change; start() counts and begins a download at 0."""
    manifest = MANIFEST
    on_change = None

    def __init__(self):
        self.now, self.starts = Job("v1", 100, "absent"), 0

    @property
    def now(self):
        return self._now

    @now.setter
    def now(self, state):
        self._now = state
        if self.on_change is not None:
            self.on_change()

    def retired(self):
        return ["gsv-v5dev-dit-f16all.gguf"]

    def disk_bytes(self):
        return 0

    def state(self, *, progress=False):
        return self.now

    def start(self, source=None):
        self.starts += 1
        self.now = Job("v1", 1000)


def base_voice(base):
    relay = FakeRelay()
    relay.engine = mock.Mock(provider="gsv_cpp", wire_provider="local-gsv", **{"health.return_value": (True, None)})
    return EngineVoice(relay, base=base)


class ServerBaseGateTest(FeedServerCase):
    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["你来了", "，管理员。"])
        self.base = FakeBase()
        self.server.gsv_base = self.base
        self.server.voice = base_voice(self.base)
        self.server.speech = self.server.voice.relay()

    request = support.request

    def said(self, text):
        """The /feed line events of one /say once its final one is out."""
        line_id = self.request("POST", "/say", {"text": text, "source": "text"})[1]["line_id"]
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
        wire = self.server.voice.state().wire()
        self.assertEqual((wire["bytes_total"], wire["retired"]), (100, True))
        self.assertEqual(self.request("POST", "/voice/base/retry")[1]["state"], "downloading")
        self.base.now = Job("v1", 1000, done=400)
        self.said("还在吗")
        self.assertEqual((self.base.starts, self.spoken()), (1, []))
        self.base.now = Job("v1", 1000, "ready", 1000)
        line_id, _ = self.said("现在呢")
        support.until(self, self.spoken)
        self.assertEqual(self.spoken(), [("speak", line_id, "你来了，管理员。")])


DATA = b"base model"
REAL = Manifest("v1", (File("a.bin", "https://huggingface.co/a", hashlib.sha256(DATA).hexdigest(), len(DATA)),))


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
        self.stops.append((self.base.state().state, (self.base.root / "a.bin").exists()))


class ServerBaseManageTest(FeedServerCase):
    """DELETE /voice/base on a base model on disk."""

    def setUp(self):
        super().setUp()
        support_dir = Path(self.tmp.name) / "support"
        root = support_dir / "voice-base" / REAL.version
        root.mkdir(parents=True)
        (root / "a.bin").write_bytes(DATA)
        (root / MARKER).write_text(json.dumps({"files": [{"name": "a.bin", "bytes": len(DATA),
                                                          "sha256": REAL.files[0].sha256}]}), encoding="utf-8")
        self.opener = Held()
        self.addCleanup(self.opener.release.set)
        self.base = BaseModel(root, REAL, opener=self.opener, free_space=lambda path: 1 << 40)
        self.server.gsv_base = self.base

    request = support.request

    def test_replacing_a_ready_base_keeps_it_usable_until_the_whole_import_is_ready(self):
        folder = Path(self.tmp.name) / "picked"
        folder.mkdir()
        model = self.base.root / "a.bin"
        own = self.base.root / "notes.txt"
        own.write_bytes(b"keep")
        running = base_voice(self.base)
        running.processes = processes = Processes(self.base)
        self.server.voice = running
        self.server.rebuild_voice = lambda cid: setattr(self.server, "voice", base_voice(self.base))

        def replace():
            status, body = self.request("POST", "/voice/base/import", {"folder": str(folder)})
            self.assertEqual(status, 200, body)
            return support.until(self, lambda: (r := self.request("GET", "/voice/base")[1])["state"] == "ready" and r)

        self.assertEqual(replace()["reason"], "import_missing:1")
        self.assertTrue(running.voiced())
        self.assertEqual((processes.stops, model.read_bytes()), ([], DATA))
        # Same size as the original, so a missing-files-only import would leave the damaged file in place.
        model.write_bytes(b"x" * len(DATA))
        (folder / "a.bin").write_bytes(DATA)
        self.assertIsNone(replace()["reason"])
        self.assertTrue(self.server.voice.voiced())
        self.assertEqual((model.read_bytes(), own.read_bytes()), (DATA, b"keep"))
        self.assertEqual(BaseModel(self.base.root, REAL).state().state, "ready")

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

    def test_a_status_read_in_flight_during_deletion_still_gets_an_answer(self):
        from voice import transfer
        size, checked, resume = transfer.size, threading.Event(), threading.Event()

        def pause(path):
            count = size(path)
            checked.set()
            resume.wait(5)
            return count

        with ThreadPoolExecutor(1) as pool, mock.patch.object(transfer, "size", pause):
            reading = pool.submit(self.request, "GET", "/voice/base")
            try:
                self.assertTrue(checked.wait(5))
                self.assertEqual(self.request("DELETE", "/voice/base")[0], 200)
            finally:
                resume.set()
            self.assertEqual(reading.result()[0], 200)
        self.assertEqual(self.request("GET", "/voice/base")[1]["state"], "absent")

    def test_a_delete_that_leaves_files_answers_delete_incomplete(self):
        from voice import transfer
        with mock.patch.object(transfer.shutil, "rmtree", side_effect=PermissionError(13, "in use")):
            status, body = self.request("DELETE", "/voice/base")
        self.assertEqual((status, body.get("error")), (500, "delete_incomplete"))
        self.assertTrue((self.base.root / "a.bin").exists())
