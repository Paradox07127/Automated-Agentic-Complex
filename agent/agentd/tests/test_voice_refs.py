"""A character's Breeze reference clips: her package's and the user's uploads, the current one, and their routes."""
import base64
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock
import wave

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from brain.characters import Repository  # noqa: E402
from character.binding import Bindings  # noqa: E402
from character_library import Library, read_json, write_json  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
import support  # noqa: E402
from support import pack  # noqa: E402
import test_server as helpers  # noqa: E402
from test_character_library import fixture  # noqa: E402
from voice.references import References, Refused  # noqa: E402
from voice.tuning import EMPTY_BREEZE, VoiceTuning  # noqa: E402


def samples(seconds, rate, freqs=(440,)):
    t = np.arange(round(seconds * rate)) / rate
    return sum(np.sin(2 * np.pi * f * t) for f in freqs) * 0.3


def pcm16(x, rate, channels=1):
    out = io.BytesIO()
    with wave.open(out, "wb") as clip:
        clip.setnchannels(channels)
        clip.setsampwidth(2)
        clip.setframerate(rate)
        clip.writeframes((np.repeat(x[:, None], channels, axis=1) * 32767).astype("<i2").tobytes())
    return out.getvalue()


def source(root, references, version="1.0.0"):
    """The package file of fixture at version whose zh voice model has references, each clip a 3 s tone."""
    tree = root / f"src-{version}"
    fixture(tree, voice=True)
    doc = read_json(tree / "character.json")
    doc["version"] = version
    doc["components"]["voice"]["model"] = dict(engine="gsv-gguf", variant="v5turbo", languages=dict(
        zh=dict(ar=dict(file="voice/zh/ar.gguf"), references=references)))
    (tree / "voice/zh").mkdir(parents=True)
    (tree / "voice/zh/ar.gguf").write_bytes(b"ar")
    for reference in references:
        (tree / reference["file"]).write_bytes(pcm16(samples(3, 24000), 24000))
    write_json(tree / "character.json", doc)
    return pack(tree)


TWO = [dict(file="voice/zh/first.wav", text="第一段"), dict(file="voice/zh/second.wav", text="第二段")]


class Case(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.library = Library(self.root / "character-libraries" / "main")
        self.tuning = VoiceTuning(self.root)

    def install(self, references=TWO, version="1.0.0"):
        self.library.install(source(self.root, references, version), replace=True)
        self.repository = Repository(self.library.root / "current.json")
        self.refs = References(self.repository, self.tuning)

    def clip(self, name, data):
        path = self.root / "picked" / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
        return path

    def upload(self, text="用户的一段", language="zh", seconds=3):
        return self.refs.add("fixture", self.clip("mine.wav", pcm16(samples(seconds, 24000), 24000)), text, language)

    def choose(self, ref_id):
        self.tuning.put_breeze("fixture", {**EMPTY_BREEZE, "reference_id": ref_id})

    def current(self, language="zh"):
        return [entry["id"] for entry in self.refs.list("fixture", language) if entry["current"]]


class UploadTest(Case):
    def setUp(self):
        super().setUp()
        self.install([TWO[0], {**TWO[1], "default_for": ["breeze_cpp"]}])

    def test_a_48k_stereo_clip_becomes_24k_mono_of_its_duration_and_keeps_its_original(self):
        picked = self.clip("stereo.wav", pcm16(samples(5, 48000, (440, 15000)), 48000, channels=2))
        given = picked.read_bytes()
        entry = self.refs.add("fixture", picked, " 你好呀 ", "zh")
        folder = self.library.imports_dir("fixture") / "voice-refs" / entry["id"]
        with wave.open(str(folder / "audio.wav")) as clip:
            self.assertEqual((clip.getframerate(), clip.getnchannels(), clip.getsampwidth()), (24000, 1, 2))
            self.assertAlmostEqual(clip.getnframes() / 24000, 5, delta=0.01)
            out = np.frombuffer(clip.readframes(clip.getnframes()), "<i2") / 32768
        # 15 kHz lies above the new rate's 12 kHz limit: an anti-aliased resampler leaves only the 440 Hz tone.
        spectrum = np.abs(np.fft.rfft(out))
        freqs = np.fft.rfftfreq(len(out), 1 / 24000)
        self.assertLess(spectrum[np.abs(freqs - 9000) < 50].max(), spectrum[np.abs(freqs - 440) < 5].max() / 100)
        self.assertEqual((folder / "original.wav").read_bytes(), given)
        self.assertEqual(picked.read_bytes(), given)
        self.assertEqual(read_json(folder / "ref.json"),
                         {"text": "你好呀", "language": "zh", "name": "stereo", "created_at": entry["created_at"],
                          "duration_s": 5.0})
        self.assertTrue(entry["id"].startswith("user-"))

    def test_oversized_chunk_and_extreme_sample_rate_are_refused(self):
        # Craft a WAV with an absurd fmt chunk size and one with a 1 MHz sample rate.
        huge_fmt = b"RIFF" + struct.pack("<I", 40) + b"WAVE" + b"fmt " + struct.pack("<I", 0x7fffffff) + b"\x00" * 20
        high_rate_fmt = struct.pack("<HHIIHH", 1, 1, 1_000_000, 2_000_000, 2, 16)
        high_rate = (b"RIFF" + struct.pack("<I", 4 + 8 + len(high_rate_fmt) + 8 + 4) + b"WAVE"
                     + b"fmt " + struct.pack("<I", len(high_rate_fmt)) + high_rate_fmt + b"data" + struct.pack("<I", 4) + b"\x00" * 4)
        for name, data in (("hugefmt.wav", huge_fmt), ("fast.wav", high_rate)):
            with self.subTest(name=name), self.assertRaises(Refused) as caught:
                self.refs.add("fixture", self.clip(name, data), "测试", "zh")
            self.assertEqual(caught.exception.reason, "unsupported_format")

    def test_removing_the_chosen_clip_restores_the_package_default(self):
        entry = self.upload()
        other = self.upload()
        self.choose(entry["id"])
        self.assertEqual(self.current(), [entry["id"]])
        resolve = self.refs.resolver()
        self.assertEqual(resolve("fixture", "fixture", "zh")[1], entry["text"])
        self.refs.remove("fixture", entry["id"])
        self.assertIsNone(self.tuning.breeze("fixture")["reference_id"])
        self.assertEqual(self.current(), ["second"])
        self.assertEqual(resolve("fixture", "fixture", "zh")[1], "第二段")
        self.assertEqual([e["id"] for e in self.refs.list("fixture", "zh")], ["first", "second", other["id"]])
        self.choose("first")
        self.refs.remove("fixture", other["id"])
        self.assertEqual(self.current(), ["first"])
        for ref_id in ("first", other["id"], "../imports"):
            with self.subTest(ref_id=ref_id), self.assertRaises(KeyError):
                self.refs.remove("fixture", ref_id)


class LibraryTest(Case):
    def test_user_clips_survive_the_prune_of_an_old_version(self):
        self.install()
        entry = self.upload()
        self.install(version="1.0.1")
        self.assertEqual(Library.prune(self.library.root / "current.json", self.fail), "pruned")
        self.assertFalse((self.library.root / "user/fixture/1.0.0").exists())
        self.assertIn(entry["id"], [e["id"] for e in self.refs.list("fixture", "zh")])
        self.assertTrue((self.library.imports_dir("fixture") / "voice-refs" / entry["id"] / "audio.wav").is_file())


class RoutesTest(Case):
    def setUp(self):
        super().setUp()
        self.install()
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), helpers.HOOK, support.UI, events_token=helpers.EVENTS,
                                       repository=self.repository, character="fixture")
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.bindings = Bindings(self.root, self.repository, lambda: "game", voice_provider="breeze_cpp")
        self.server.voice_tuning = self.tuning

    def request(self, method, path, body=None):
        raw = b"" if body is None else json.dumps(body).encode()
        head = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\nAuthorization: Bearer {support.UI}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(raw)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def test_list_upload_listen_and_delete(self):
        status, listed = self.request("GET", "/characters/fixture/voice/references?language=zh")
        self.assertEqual(status, 200)
        self.assertEqual([(e["id"], e["source"], e["current"]) for e in listed["references"]],
                         [("first", "package", True), ("second", "package", False)])
        picked = self.clip("mine.wav", pcm16(samples(3, 48000), 48000))
        status, entry = self.request("POST", "/characters/fixture/voice/references",
                                     {"path": str(picked), "text": "我的", "language": "zh"})
        self.assertEqual((status, entry["source"], entry["text"]), (201, "user", "我的"))
        self.assertEqual([e["id"] for e in self.request("GET", "/characters/fixture/voice/references?language=zh")[1]
                          ["references"]], ["first", "second", entry["id"]])
        status, reply = self.request("GET", f"/voice/reference?character=fixture&id={entry['id']}")
        self.assertEqual((status, reply["sample_rate"], len(base64.b64decode(reply["pcm_base64"]))), (200, 24000, 144000))
        self.assertEqual(self.request("PUT", "/characters/fixture/voice/breeze",
                                      {"tuning": {**EMPTY_BREEZE, "reference_id": entry["id"]}})[0], 200)
        self.assertEqual(self.request("DELETE", f"/characters/fixture/voice/references/{entry['id']}"),
                         (200, {"tuning": EMPTY_BREEZE}))
        self.assertEqual(self.request("GET", f"/voice/reference?character=fixture&id={entry['id']}"),
                         (404, {"error": "no_reference"}))


if __name__ == "__main__":
    unittest.main()
