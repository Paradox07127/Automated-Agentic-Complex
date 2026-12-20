"""motion.zip_import unpacks a dropped motion ZIP safely, walks a folder and sorts the files into bodies, faces, cameras and audio."""
import contextlib
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion import zip_import


def patched(path, old, new):
    data = path.read_bytes(); assert len(old) == len(new) and old in data
    path.write_bytes(data.replace(old, new))


class ExtractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.dest = self.root / "inputs"

    def archive(self, entries, compression=zipfile.ZIP_DEFLATED):
        path = self.root / "motion.zip"
        with zipfile.ZipFile(path, "w", compression) as archive:
            for entry in entries:
                info, data = entry if isinstance(entry, tuple) else (entry, b"data")
                archive.writestr(info, data)
        return path

    def test_path_traversal_stays_inside_the_destination(self):
        zip_import.extract(self.archive(["../evil.vmd"]), self.dest)
        self.assertFalse((self.root / "evil.vmd").exists())

    def test_cp932_name_without_the_utf8_flag_is_restored(self):
        name = "ダンス.vmd".encode("cp932")
        path = self.archive(["@" * (len(name) - 4) + ".vmd"])
        patched(path, b"@" * (len(name) - 4) + b".vmd", name)
        self.assertEqual(zip_import.extract(path, self.dest), [self.dest / "ダンス.vmd"])
        self.assertEqual((self.dest / "ダンス.vmd").read_bytes(), b"data")

    def refused(self, path):
        with self.assertRaises(zip_import.Failure) as caught: zip_import.extract(path, self.dest)
        self.assertEqual(caught.exception.reason, "bad_zip")
        self.assertFalse(self.dest.exists() and any(self.dest.iterdir()))

    def test_a_zip_that_unpacks_past_the_byte_limit_writes_nothing(self):
        with mock.patch.object(zip_import, "MAX_BYTES", 1000):
            self.refused(self.archive([("a.vmd", bytes(600)), ("b.vmd", bytes(600))]))

    def test_a_zip_with_more_than_the_file_limit_writes_nothing(self):
        with mock.patch.object(zip_import, "MAX_FILES", 2):
            self.refused(self.archive(["a.vmd", "b.vmd", "c.vmd"]))

    def test_a_zip_with_two_files_of_one_name_writes_nothing(self):
        for names in (["walk.vmd", "walk.vmd"], ["Walk.vmd", "walk.vmd"]):
            with self.subTest(names=names), self.assertWarns(UserWarning) if names[0] == names[1] else contextlib.nullcontext():
                self.refused(self.archive(names))


class WalkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def put(self, *names):
        for name in names:
            path = self.root / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b"x")

    def refused(self):
        with self.assertRaises(zip_import.Failure) as caught: zip_import.walk(self.root / "song")
        self.assertEqual(caught.exception.reason, "bad_source")

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege Windows does not give by default")
    def test_a_link_to_a_file_outside_the_folder_is_a_bad_source(self):
        self.put("song/a.vmd", "outside/secret.txt")
        (self.root / "song/c.wav").symlink_to(self.root / "outside/secret.txt")
        self.refused()

    def test_a_windows_junction_is_a_bad_source(self):
        self.put("song/a.vmd", "song/joined/x.vmd")
        real = os.path.isjunction
        with mock.patch("os.path.isjunction", lambda p: Path(p).name == "joined" or real(p)): self.refused()


class ClassifyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def files(self, *names):
        paths = [self.root / name for name in names]
        for path in paths: path.write_bytes(b"x")
        return paths

    # What motion_tool's reader gives for each file name: key counts (morphs: distinct names), header model and last frame.
    INFO = {"Dance_Full_SampleDancerA_v1.1[f-19].vmd": dict(bones=9, cameras=0, morphs=0, model="サンプルモデルA", frames=6699),
            "Dance_Full_SampleDancerB_v1.1[f-19].vmd": dict(bones=9, cameras=0, morphs=3, model="サンプルモデルB", frames=6700),
            "body.vmd": dict(bones=2, cameras=0, morphs=0, model="m", frames=30),
            "camera.vmd": dict(bones=0, cameras=4, morphs=0, model="カメラ・照明", frames=60),
            "camera2[f4930].vmd": dict(bones=0, cameras=1, morphs=0, model="カメラ・照明", frames=90),
            "lip_SampleDancerB.vmd": dict(bones=0, cameras=0, morphs=5, model="", frames=6300),
            "lip_other.vmd": dict(bones=0, cameras=0, morphs=2, model="", frames=60),
            "empty.vmd": dict(bones=0, cameras=0, morphs=0, model="", frames=0)}

    def read(self, path):
        if path.name == "broken.vmd": raise ValueError("not a VMD 0002 file")
        return self.INFO[path.name]

    def test_one_body_one_camera_and_one_wav(self):
        body, camera, song, notes = self.files("body.vmd", "camera.vmd", "song.WAV", "notes.txt")
        self.assertEqual(zip_import.classify([notes, song, camera, body], self.read), dict(
            bodies=[dict(path=str(body), name="body.vmd", label="body", model="m", duration_s=1.0, place_frame=None, has_morph=False)],
            faces=[], cameras=[dict(path=str(camera), name="camera.vmd", duration_s=2.0, place_frame=None)],
            audio=[dict(path=str(song), name="song.WAV")], ignored=[dict(name="notes.txt", reason="not_motion")],
            suggested=dict(body=0, face=None, camera=0, audio=0, bgm_start_s=None)))

    def test_a_vmd_without_keys_or_that_does_not_parse_is_ignored(self):
        body, empty, broken = self.files("body.vmd", "empty.vmd", "broken.vmd")
        self.assertEqual(zip_import.classify([empty, body, broken], self.read)["ignored"],
                         [dict(name="broken.vmd", reason="bad_vmd"), dict(name="empty.vmd", reason="no_keys")])


if __name__ == "__main__": unittest.main()
