"""motion.zip_import unpacks a dropped motion ZIP safely and reads nothing outside a dropped folder."""
import ntpath
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion import zip_import
from support import link_file, zip_said_utf8


class ZipImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.dest = self.root / "inputs"

    def archive(self, entries):
        path = self.root / "motion.zip"
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
            for entry in entries:
                info, data = entry if isinstance(entry, tuple) else (entry, b"data")
                archive.writestr(info, data)
        return path

    def test_path_traversal_stays_inside_the_destination(self):
        zip_import.extract(self.archive(["../evil.vmd"]), self.dest)
        self.assertFalse((self.root / "evil.vmd").exists())

    def refused(self, path):
        with self.assertRaises(zip_import.Failure) as caught: zip_import.extract(path, self.dest)
        self.assertEqual(caught.exception.reason, "bad_zip")
        self.assertFalse(self.dest.exists() and any(self.dest.iterdir()))

    def test_japanese_names_marked_as_utf8_are_read(self):
        path = zip_said_utf8(self.root / "motion.zip", {"踊り/モーション.vmd": b"a", "readme.txt": b"b"})
        found = zip_import.extract(path, self.dest)
        self.assertEqual({file.relative_to(self.dest).as_posix(): file.read_bytes() for file in found}, {"踊り/モーション.vmd": b"a", "readme.txt": b"b"})

    def test_such_names_in_a_damaged_directory_are_a_damaged_zip(self):
        path = zip_said_utf8(self.root / "motion.zip", {"踊り.vmd": b"a", "b.vmd": b"b"}); data = bytearray(path.read_bytes())
        data[data.rindex(b"PK\x01\x02")] = 0; path.write_bytes(data)
        self.refused(path)

    def test_a_zip_past_the_byte_or_file_limit_writes_nothing(self):
        path = self.archive([(name, bytes(600)) for name in ("a.vmd", "b.vmd", "c.vmd")])
        for limit, most in (("MAX_BYTES", 1000), ("MAX_FILES", 2)):
            with self.subTest(limit), mock.patch.object(zip_import, limit, most): self.refused(path)

    def put(self, *names):
        for name in names:
            path = self.root / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b"x")

    def refused_folder(self):
        with self.assertRaises(zip_import.Failure) as caught: zip_import.walk(self.root / "song")
        self.assertEqual(caught.exception.reason, "bad_source")

    def test_files_on_two_windows_drives_share_no_folder(self):
        with mock.patch.object(zip_import.os, "path", ntpath):
            shared = [zip_import.shared_folders(dict(path="C:\\Song\\a.vmd"), dict(path=path)) for path in ("D:\\Song\\a.wav", "C:\\Song\\a.wav")]
        self.assertEqual(shared, [0, len("C:\\Song")])

    def test_a_link_to_a_file_outside_the_folder_is_a_bad_source(self):
        self.put("song/a.vmd", "outside/secret.txt")
        link_file(self, self.root / "song/c.wav", self.root / "outside/secret.txt")
        self.refused_folder()

    def test_a_windows_junction_is_a_bad_source(self):
        self.put("song/a.vmd", "song/joined/x.vmd")
        real = os.path.isjunction
        with mock.patch("os.path.isjunction", lambda p: Path(p).name == "joined" or real(p)): self.refused_folder()
