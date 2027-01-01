"""A character's Breeze reference clips: her package's and the user's uploads, the current one, and their routes."""
import base64
import io
import os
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
    references = [dict(file="voice/zh/first.wav", text="第一段"), dict(file="voice/zh/second.wav", text="第二段", emotions=["happy"])]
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
    def test_each_emotion_is_spoken_in_the_clip_it_is_given_else_in_her_package_s_of_it_else_in_the_plain_one(self):
        self.install()
        said = lambda emotion: self.refs.current("fixture", "fixture", "zh", emotion)[1]  # noqa: E731
        used = lambda: {c["id"]: c["emotions"] for c in self.refs.list("fixture", "zh")}  # noqa: E731
        self.assertEqual([said(None), said("happy"), said("sad")], ["第一段", "第二段", "第一段"])
        self.tuning.put_breeze("fixture", {**EMPTY_BREEZE, "reference_id": "first"})
        self.assertEqual(said("happy"), "第二段")
        self.tuning.put_breeze("fixture", {**EMPTY_BREEZE, "emotion_references": {"happy": None, "sad": "second", "shy": "gone"}})
        self.assertEqual([said("happy"), said("sad"), said("shy")], ["第一段", "第二段", "第一段"])
        self.assertEqual(used(), {"first": [], "second": ["sad"]})

    def test_an_upload_takes_over_only_what_it_is_for(self):
        self.install()
        said = lambda *emotions: [self.refs.current("fixture", "fixture", "zh", e)[1] for e in emotions]  # noqa: E731
        angry = self.refs.add("fixture", bytes(3 * 48000), "angry", "气话", "zh", base=False, emotions=["angry"])
        self.assertEqual(said(None, "happy", "angry"), ["第一段", "第二段", "气话"])
        # Her plain voice is another one now: the package's clips would bring the old one back.
        plain = self.refs.add("fixture", bytes(3 * 48000), "mine", "我的", "zh", base=True, emotions=[])
        self.assertEqual(said(None, "happy", "angry"), ["我的", "我的", "气话"])
        self.refs.remove("fixture", plain["id"])
        self.assertEqual(said(None, "happy", "angry"), ["第一段", "第二段", "气话"])
        self.refs.remove("fixture", angry["id"])
        self.assertEqual(self.tuning.breeze("fixture"), {**EMPTY_BREEZE, "emotion_references": {}})
        self.assertEqual(said(None, "happy", "angry"), ["第一段", "第二段", "第一段"])

    def test_an_upload_for_an_emotion_is_not_her_plain_voice_once_it_loses_the_emotion(self):
        self.install()
        said = lambda: self.refs.current("fixture", "fixture", "zh")[1]  # noqa: E731
        first = self.refs.add("fixture", bytes(3 * 48000), "angry", "气话", "zh", base=False, emotions=["angry"])
        self.refs.add("fixture", bytes(3 * 48000), "angrier", "更气的话", "zh", base=False, emotions=["angry"])
        self.assertEqual(said(), "第一段")
        self.tuning.put_breeze("fixture", {**EMPTY_BREEZE, "emotion_references": {"angry": None}})
        self.assertEqual(said(), "第一段")
        # An upload of a version that asked for no use was her voice at once.
        path = self.library.imports_dir("fixture") / "voice-refs" / first["id"] / "ref.json"
        ref = read_json(path)
        del ref["base"]
        write_json(path, ref)
        self.assertEqual(said(), "气话")

    def test_a_change_that_is_not_saved_changes_no_clip(self):
        self.install()
        with mock.patch.object(self.tuning, "put_breeze", side_effect=OSError(28, "full")), self.assertRaises(OSError):
            self.refs.add("fixture", bytes(3 * 48000), "a", "one", "zh", True, [])
        self.assertFalse([clip for clip in self.refs.list("fixture", "zh") if clip["source"] == "user"])
        kept = self.refs.add("fixture", bytes(3 * 48000), "a", "one", "zh", True, [])["id"]
        with mock.patch.object(self.tuning, "put_breeze", side_effect=OSError(28, "full")), self.assertRaises(OSError):
            self.refs.remove("fixture", kept)
        self.assertEqual([clip["id"] for clip in self.refs.list("fixture", "zh") if clip["current"]], [kept])

    def test_a_stopped_delete_restores_the_clip_still_chosen_for_an_emotion(self):
        self.install()
        ref_id = self.refs.add("fixture", bytes(3 * 48000), "angry", "气话", "zh", False, ["angry"])["id"]
        rename = os.rename

        def stop(source, target):
            rename(source, target)
            raise SystemExit

        with mock.patch("os.rename", stop), self.assertRaises(SystemExit):
            self.refs.remove("fixture", ref_id)
        refs = References(self.repository, VoiceTuning(self.root))
        self.assertIn(ref_id, [clip["id"] for clip in refs.list("fixture", "zh") if "angry" in clip["emotions"]])
        self.assertEqual(refs.current("fixture", "fixture", "zh", "angry")[0].read_bytes(), silence(3))

    def test_a_stopped_delete_is_not_finished_while_the_choices_cannot_be_read(self):
        self.install()
        ref_id = self.refs.add("fixture", bytes(3 * 48000), "mine", "我的", "zh", True, [])["id"]
        folder = self.library.imports_dir("fixture") / "voice-refs"
        (folder / ref_id).rename(folder / f".{ref_id}.deleting")
        tuning = VoiceTuning(self.root)
        tuning.refused = True
        self.assertNotIn(ref_id, [clip["id"] for clip in References(self.repository, tuning).list("fixture", "zh")])
        self.assertTrue(list(folder.rglob("audio.wav")))

    def test_a_stopped_delete_leaves_no_audio_after_the_choice_is_cleared(self):
        self.install()
        ref_id = self.refs.add("fixture", bytes(3 * 48000), "mine", "我的", "zh", True, [])["id"]

        def stop(folder):
            (folder / "ref.json").unlink()
            raise SystemExit

        with mock.patch("shutil.rmtree", stop), self.assertRaises(SystemExit):
            self.refs.remove("fixture", ref_id)
        refs = References(self.repository, VoiceTuning(self.root))
        self.assertNotIn(ref_id, [clip["id"] for clip in refs.list("fixture", "zh")])
        self.assertFalse(list((self.library.imports_dir("fixture") / "voice-refs").rglob("audio.wav")))

    def test_a_deleted_clip_whose_folder_does_not_go_leaves_her_the_others(self):
        self.install()
        gone, kept = (self.refs.add("fixture", bytes(3 * 48000), name, "我的", "zh", True, [])["id"] for name in ("gone", "kept"))
        with mock.patch("shutil.rmtree", side_effect=PermissionError(13, "in use")):
            with self.assertRaises(PermissionError):
                self.refs.remove("fixture", gone)
            with self.assertLogs("voice.references", "WARNING") as told:
                self.assertEqual([clip["id"] for clip in self.refs.list("fixture", "zh") if clip["source"] == "user"], [kept])
            self.assertIn(gone, told.output[0])
        self.refs.list("fixture", "zh")
        self.assertEqual([path.name for path in (self.library.imports_dir("fixture") / "voice-refs").iterdir()], [kept])

    def test_user_clips_survive_the_prune_of_an_old_version(self):
        self.install()
        entry = self.refs.add("fixture", bytes(3 * 48000), "mine", "用户的一段", "zh", base=True, emotions=[])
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
            "pcm_base64": base64.b64encode(bytes(seconds * 48000)).decode(), "name": "mine", "text": "我的", "language": "zh", "base": True, "emotions": []})
        self.assertEqual([add(1), add(31)], [(400, {"error": "too_short"}), (400, {"error": "too_long"})])
        status, entry = add(3)
        self.assertEqual((status, entry["source"], entry["text"]), (201, "user", "我的"))
        self.assertEqual([e["id"] for e in fetch(self.server, "GET", "/characters/fixture/voice/references?language=zh")[1]
                          ["references"]], ["first", "second", entry["id"]])
        status, reply = fetch(self.server, "GET", f"/voice/reference?character=fixture&id={entry['id']}")
        self.assertEqual((status, reply["sample_rate"], len(base64.b64decode(reply["pcm_base64"]))), (200, 24000, 144000))
        with mock.patch.object(Path, "read_bytes", side_effect=FileNotFoundError):  # deleted between its lookup and its read
            self.assertEqual(fetch(self.server, "GET", f"/voice/reference?character=fixture&id={entry['id']}"),
                             (404, {"error": "no_reference"}))
        self.assertEqual(fetch(self.server, "PUT", "/characters/fixture/voice/breeze",
                                      {"tuning": {**EMPTY_BREEZE, "reference_id": entry["id"]}})[0], 200)
        self.assertEqual(fetch(self.server, "DELETE", f"/characters/fixture/voice/references/{entry['id']}"),
                         (200, {"tuning": EMPTY_BREEZE}))
        self.assertEqual(fetch(self.server, "GET", f"/voice/reference?character=fixture&id={entry['id']}"),
                         (404, {"error": "no_reference"}))
