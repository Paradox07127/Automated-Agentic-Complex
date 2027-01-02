"""motion.zip_import unpacks a dropped motion ZIP safely and reads nothing outside a dropped folder."""
import ntpath
import os
from pathlib import Path
import struct
import sys
import tempfile
import tracemalloc
import unittest
from unittest import mock
import zipfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_library import open_zip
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

    def test_japanese_names_marked_as_utf8_in_zip64(self):
        with mock.patch.object(zipfile, "ZIP64_LIMIT", 32):
            path = zip_said_utf8(self.root / "motion.zip", {"a.txt": bytes(64), "踊り.vmd": b"b"})
        found = zip_import.extract(path, self.dest)
        self.assertEqual((found[1].name, found[1].read_bytes()), ("踊り.vmd", b"b"))

    def test_repairing_a_name_does_not_load_the_payload_into_memory(self):
        size = 2 ** 21
        path = zip_said_utf8(self.root / "motion.zip", {"踊り.vmd": bytes(size)})
        tracemalloc.start()
        try:
            with open_zip(path) as archive:
                self.assertEqual(archive.infolist()[0].file_size, size)
                self.assertLess(tracemalloc.get_traced_memory()[1], size)
        finally: tracemalloc.stop()

    def test_a_backslash_byte_within_a_japanese_letter_is_no_folder(self):
        names = ["ソロ/表情.vmd", "予定.vmd"]
        # As cp437 reads the cp932 bytes, which zipfile writes back without the UTF-8 flag.
        class Cp932(zipfile.ZipInfo):
            def _encodeFilenameFlags(self): return self.filename.encode("cp932"), self.flag_bits
        infos = [Cp932("x") for _ in names]
        for info, name in zip(infos, names): info.filename = name
        path = self.archive([(info, b"data") for info in infos])
        with mock.patch.object(zipfile.os, "sep", "\\"):  # Windows: ZipInfo turns it into a slash
            found = zip_import.extract(path, self.dest)
        self.assertEqual(sorted(file.relative_to(self.dest).as_posix() for file in found), sorted(names))

    def test_a_name_the_zip_also_carries_in_unicode_is_that_one(self):
        name = "镜头.vmd"; stored = name.encode("gbk"); told = struct.pack("<BL", 1, zlib.crc32(stored)) + name.encode()
        class Gbk(zipfile.ZipInfo):
            def _encodeFilenameFlags(self): return stored, self.flag_bits
        info = Gbk("x"); info.extra = struct.pack("<HH", 0x7075, len(told)) + told
        self.assertEqual([file.name for file in zip_import.extract(self.archive([(info, b"data")]), self.dest)], [name])

    def test_what_macos_adds_is_left_out_at_any_depth(self):
        found = zip_import.extract(self.archive(["__MACOSX/a.vmd", "Dance/__MACOSX/a.vmd", "Dance/._a.vmd", "Dance/a.vmd"]), self.dest)
        self.assertEqual([file.relative_to(self.dest).as_posix() for file in found], ["Dance/a.vmd"])

    def test_a_zip_it_may_not_open_is_told_apart_from_a_damaged_one(self):
        path = self.archive(["a.vmd"])
        with mock.patch.object(zip_import, "open_zip", side_effect=PermissionError(13, "denied")), self.assertRaises(zip_import.Failure) as caught:
            zip_import.extract(path, self.dest)
        self.assertEqual(caught.exception.reason, "file_access_denied")
        path.write_bytes(path.read_bytes()[10:])  # its directory now points before the file's start
        self.refused(path)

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
