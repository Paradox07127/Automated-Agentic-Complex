"""motion.zip_import unpacks a dropped motion ZIP safely and reads nothing outside a dropped folder."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from motion import zip_import
from support import link_file


class ExtractTests(unittest.TestCase):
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

    def test_a_zip_that_unpacks_past_the_byte_limit_writes_nothing(self):
        with mock.patch.object(zip_import, "MAX_BYTES", 1000):
            self.refused(self.archive([("a.vmd", bytes(600)), ("b.vmd", bytes(600))]))

    def test_a_zip_with_more_than_the_file_limit_writes_nothing(self):
        with mock.patch.object(zip_import, "MAX_FILES", 2):
            self.refused(self.archive(["a.vmd", "b.vmd", "c.vmd"]))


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

    def test_a_link_to_a_file_outside_the_folder_is_a_bad_source(self):
        self.put("song/a.vmd", "outside/secret.txt")
        link_file(self, self.root / "song/c.wav", self.root / "outside/secret.txt")
        self.refused()

    def test_a_windows_junction_is_a_bad_source(self):
        self.put("song/a.vmd", "song/joined/x.vmd")
        real = os.path.isjunction
        with mock.patch("os.path.isjunction", lambda p: Path(p).name == "joined" or real(p)): self.refused()


if __name__ == "__main__": unittest.main()
