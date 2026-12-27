"""A character's Breeze reference clips: her package's and the user's uploads, the current one, and their routes."""
import base64
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.characters import Repository  # noqa: E402
from character.binding import Bindings  # noqa: E402
from character_library import Library, read_json, write_json  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
import support  # noqa: E402
from support import fetch, pack  # noqa: E402
from test_character_library import fixture  # noqa: E402
from voice.references import References  # noqa: E402
from voice.tuning import EMPTY_BREEZE, VoiceTuning  # noqa: E402


def silence(seconds):
    out = io.BytesIO()
    with wave.open(out, "wb") as clip:
        clip.setnchannels(1)
        clip.setsampwidth(2)
        clip.setframerate(24000)
        clip.writeframes(bytes(seconds * 48000))
    return out.getvalue()


def source(root, version):
    """The package file of fixture at version whose zh voice model has two reference clips, each 3 s of silence."""
    references = [dict(file="voice/zh/first.wav", text="第一段"), dict(file="voice/zh/second.wav", text="第二段")]
    tree = root / f"src-{version}"
    fixture(tree, voice=True)
    doc = read_json(tree / "character.json")
    doc["version"] = version
    doc["components"]["voice"]["model"] = dict(languages=dict(zh=dict(references=references)))
    (tree / "voice/zh").mkdir(parents=True)
    for reference in references:
        (tree / reference["file"]).write_bytes(silence(3))
    write_json(tree / "character.json", doc)
    return pack(tree)


class Case(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.library = Library(self.root / "character-libraries" / "main")
        self.tuning = VoiceTuning(self.root)

    def install(self, version="1.0.0"):
        self.library.install(source(self.root, version), replace=True)
        self.repository = Repository(self.library.root / "current.json")
        self.refs = References(self.repository, self.tuning)


class LibraryTest(Case):
    def test_first_upload_is_used_unless_a_clip_was_chosen(self):
        self.install()
        first = self.refs.add("fixture", bytes(3 * 48000), "mine", "我的", "zh")
        self.assertEqual(self.refs.current("fixture", "fixture", "zh")[1], "我的")
        self.assertEqual([c["id"] for c in self.refs.list("fixture", "zh") if c["current"]], [first["id"]])
        self.tuning.put_breeze("fixture", {**EMPTY_BREEZE, "reference_id": "second"})
        self.refs.add("fixture", bytes(3 * 48000), "another", "另一段", "zh")
        self.assertEqual(self.refs.current("fixture", "fixture", "zh")[1], "第二段")

    def test_user_clips_survive_the_prune_of_an_old_version(self):
        self.install()
        entry = self.refs.add("fixture", bytes(3 * 48000), "mine", "用户的一段", "zh")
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
            self.server = AgentdServer(("127.0.0.1", 0), support.HOOK, support.UI, events_token=support.EVENTS,
                                       repository=self.repository, character="fixture")
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.bindings = Bindings(self.root, self.repository, lambda: "game", voice_provider="breeze_cpp")
        self.server.voice_tuning = self.tuning

    def test_list_upload_listen_and_delete(self):
        status, listed = fetch(self.server, "GET", "/characters/fixture/voice/references?language=zh")
        self.assertEqual(status, 200)
        self.assertEqual([(e["id"], e["source"], e["current"]) for e in listed["references"]],
                         [("first", "package", True), ("second", "package", False)])
        add = lambda seconds: fetch(self.server, "POST", "/characters/fixture/voice/references", {
            "pcm_base64": base64.b64encode(bytes(seconds * 48000)).decode(), "name": "mine", "text": "我的", "language": "zh"})
        self.assertEqual([add(1), add(31)], [(400, {"error": "too_short"}), (400, {"error": "too_long"})])
        status, entry = add(3)
        self.assertEqual((status, entry["source"], entry["text"]), (201, "user", "我的"))
        self.assertEqual([e["id"] for e in fetch(self.server, "GET", "/characters/fixture/voice/references?language=zh")[1]
                          ["references"]], ["first", "second", entry["id"]])
        status, reply = fetch(self.server, "GET", f"/voice/reference?character=fixture&id={entry['id']}")
        self.assertEqual((status, reply["sample_rate"], len(base64.b64decode(reply["pcm_base64"]))), (200, 24000, 144000))
        self.assertEqual(fetch(self.server, "PUT", "/characters/fixture/voice/breeze",
                                      {"tuning": {**EMPTY_BREEZE, "reference_id": entry["id"]}})[0], 200)
        self.assertEqual(fetch(self.server, "DELETE", f"/characters/fixture/voice/references/{entry['id']}"),
                         (200, {"tuning": EMPTY_BREEZE}))
        self.assertEqual(fetch(self.server, "GET", f"/voice/reference?character=fixture&id={entry['id']}"),
                         (404, {"error": "no_reference"}))
