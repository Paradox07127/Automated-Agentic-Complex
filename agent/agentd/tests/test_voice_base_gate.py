"""An engine that runs from the shared TTS base model: until the base is ready her lines are text only, the voice state
asks for its download while it is absent and reports its progress or failure, and GET /voice/base and
POST /voice/base/retry and /voice/base/import read and start it."""
import hashlib
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from test_server import UI, FakeMouth, FakeRelay, FeedServerCase  # noqa: E402
from voice.base_model import MARKER, BaseModel, Manifest, ManifestFile, State, root_for  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402

MANIFEST = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", "0" * 64, 600),
                           ManifestFile("b.bin", "https://github.com/b", "0" * 64, 300),
                           ManifestFile("c.bin", "https://huggingface.co/c", "0" * 64, 100)), "v5turbo")


class FakeBase:
    """A BaseModel double whose state the test sets, which calls on_change; start() counts, records its source and
    begins a download at 0; cancel() counts and ends it absent."""
    manifest = MANIFEST
    on_change = None

    def __init__(self, name="absent"):
        self.now, self.starts, self.sources, self.cancels = State(name), 0, [], 0
        self.olds = []

    @property
    def now(self):
        return self._now

    @now.setter
    def now(self, state):
        self._now = state
        if self.on_change is not None:
            self.on_change()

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
    return EngineVoice(relay or FakeRelay(), base=base)


class BaseGateTest(unittest.TestCase):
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

    def test_the_import_route_checks_the_folder_and_starts_the_import(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        (Path(folder.name) / "file").write_bytes(b"x")
        for body in ({}, {"folder": 1}, {"folder": str(Path(folder.name) / "none")},
                     {"folder": str(Path(folder.name) / "file")}):
            with self.subTest(body=body):
                status, reply = self.request("POST", "/voice/base/import", body)
                self.assertEqual((status, reply["error"]), (400, "invalid_payload"))
        self.assertEqual(self.base.starts, 0)
        status, body = self.request("POST", "/voice/base/import", {"folder": folder.name})
        self.assertEqual((status, body["state"], self.base.sources), (200, "downloading", [folder.name]))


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
