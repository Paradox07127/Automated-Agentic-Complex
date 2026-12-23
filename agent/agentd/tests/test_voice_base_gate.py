"""An engine that runs from the shared TTS base model: until the base is ready her lines are text only, and deleting the
base stops the engine first and says when files are left."""
import hashlib
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from test_server import FakeMouth, FakeRelay, FeedServerCase  # noqa: E402
from voice.base_model import MARKER, BaseModel, Manifest, ManifestFile, State, root_for  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402

MANIFEST = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", "0" * 64, 600),
                           ManifestFile("b.bin", "https://github.com/b", "0" * 64, 300),
                           ManifestFile("c.bin", "https://huggingface.co/c", "0" * 64, 100)))


class FakeBase:
    """A BaseModel double whose state the test sets, which calls on_change; start() counts and begins a download at 0."""
    manifest = MANIFEST
    on_change = None

    def __init__(self):
        self.now, self.starts = State("absent"), 0

    @property
    def now(self):
        return self._now

    @now.setter
    def now(self, state):
        self._now = state
        if self.on_change is not None:
            self.on_change()

    def old(self):
        return []

    def missing_bytes(self):
        return 100

    def retired(self):
        return ["gsv-v5dev-dit-f16all.gguf"]

    def state(self):
        return self.now

    def start(self, source=None):
        self.starts += 1
        self.now = State("downloading", fraction=0.0)


def base_voice(base):
    return EngineVoice(FakeRelay(), base=base)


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
        wire = self.server.voice.state().wire(0)
        self.assertEqual((wire["bytes_total"], wire["retired"]), (100, True))
        self.assertEqual(self.request("POST", "/voice/base/retry")[1]["state"], "downloading")
        self.base.now = State("downloading", fraction=0.4)
        self.said("还在吗")
        self.assertEqual((self.base.starts, self.spoken()), (1, []))
        self.base.now = State("ready")
        line_id, _ = self.said("现在呢")
        support.until(self, self.spoken)
        self.assertEqual(self.spoken(), [("speak", line_id, "你来了，管理员。")])


DATA = b"base model"
REAL = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", hashlib.sha256(DATA).hexdigest(), len(DATA)),))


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

    request = support.request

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
