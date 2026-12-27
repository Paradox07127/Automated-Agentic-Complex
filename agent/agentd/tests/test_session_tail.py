import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions import tail  # noqa: E402
from sessions.tail import Tailer  # noqa: E402
from support import clock_tick, link_dir, linked_file  # noqa: E402

WINDOW = 60.0


class TailerTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(os.path.realpath(temporary.name))
        self.root = self.base / "root"
        (self.root / "project").mkdir(parents=True)
        self.now = 0.0
        self.lines = []
        self.tailer = Tailer([self.root], "*.jsonl", WINDOW, lambda path, line: self.lines.append((path, line)),
                             clock=lambda: self.now)
        self.addCleanup(self.tailer.stop)

    def write(self, path, data, mode="ab"):
        with open(path, mode) as stream:
            stream.write(data)

    def tick(self, seconds=tail.TICK_S):
        self.now += seconds
        self.tailer.poll_once()

    def discover(self):
        clock_tick()  # else a folder changed since the last scan can keep its time
        self.tick(tail.DISCOVER_S)

    def taken(self):
        lines, self.lines = self.lines, []
        return lines

    def test_a_file_seen_first_starts_at_its_end(self):
        old = self.root / "project" / "old.jsonl"
        self.write(old, b'{"history":1}\n')
        self.tailer.poll_once()
        self.assertEqual(self.taken(), [])
        self.write(old, b'{"new":1}\n')
        self.discover()
        self.assertEqual(self.taken(), [(str(old), b'{"new":1}')])

        # A file that appears after the first scan was written after reading began: read from its start.
        late = self.root / "project" / "late.jsonl"
        self.write(late, b'{"first":1}\n')
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [(str(late), b'{"first":1}')])
        self.write(late, b'{"after":1}\n')
        self.tick()
        self.assertEqual(self.taken(), [(str(late), b'{"after":1}')])

    def test_a_missed_stat_keeps_the_offset_and_partial_line(self):
        path = self.root / "project" / "active.jsonl"
        self.write(path, b'history\n')
        self.tailer.poll_once()
        self.write(path, b'start\nsto')
        self.discover()
        with mock.patch.object(self.tailer, "_stat", side_effect=PermissionError):
            self.tick()
        self.write(path, b'p\nnext\n')
        self.tick()
        self.discover()
        self.assertEqual(self.taken(), [(str(path), line) for line in (b"start", b"stop", b"next")])

    def unlisted(self, *directories):
        """os.scandir failing on directories, as for a directory not readable yet."""
        real_scandir = os.scandir
        failing = {str(d) for d in directories}

        def scandir(path):
            if str(path) in failing:
                raise PermissionError(path)
            return real_scandir(path)
        return mock.patch.object(os, "scandir", side_effect=scandir)

    def test_a_file_in_a_directory_unreadable_at_the_first_scan_starts_at_its_end(self):
        old = self.root / "project" / "old.jsonl"
        self.write(old, b'{"before_sharing":1}\n')
        with self.unlisted(self.root / "project"):
            self.tailer.poll_once()
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [])
        self.write(old, b'{"new":1}\n')
        self.discover()
        self.assertEqual(self.taken(), [(str(old), b'{"new":1}')])

    def test_only_a_changed_folder_is_listed_again_and_nothing_new_is_missed(self):
        project = self.root / "project"
        self.tailer.poll_once()
        # The clock of the folder's time did not move between the listing and the new file.
        stood = os.stat(project)
        quick = project / "quick.jsonl"
        self.write(quick, b'{"quick":1}\n')
        os.utime(project, ns=(stood.st_atime_ns, stood.st_mtime_ns))
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [(str(quick), b'{"quick":1}')])
        self.discover()

        listed, scandir = [], os.scandir
        with mock.patch.object(tail.os, "scandir", lambda path: listed.append(str(path)) or scandir(path)):
            self.now += 2 * WINDOW
            self.discover()
            self.write(quick, b'{"resumed":1}\n')
            self.discover()
            self.assertEqual((self.taken(), listed), ([(str(quick), b'{"resumed":1}')], []))
            deep = project / "session" / "subagents"
            deep.mkdir(parents=True)
            self.write(deep / "agent.jsonl", b'{"deep":1}\n')
            self.discover()
            self.tick()
            self.assertEqual(self.taken(), [(str(deep / "agent.jsonl"), b'{"deep":1}')])
            self.assertEqual(listed, [str(project), str(project / "session"), str(deep)])

    def test_no_symlink_is_followed_out_of_the_root(self):
        outside = self.base / "outside"
        outside.mkdir()
        target = outside / "secret.jsonl"
        self.write(target, b"{}\n")
        link_dir(self.root / "linked", outside)
        linked_file(self.root / "project" / "link.jsonl", target)
        self.tailer.poll_once()
        self.write(target, b'{"secret":1}\n')
        self.discover()
        self.write(target, b'{"secret":2}\n')
        self.tick()
        self.assertEqual(self.lines, [])

    def test_no_junction_is_followed(self):
        # On Windows a junction is no symlink to DirEntry and is a directory with follow_symlinks=False; a real
        # directory whose entry says is_junction() stands in for one.
        junction = self.root / "junction"
        junction.mkdir()
        target = junction / "secret.jsonl"
        scandir = os.scandir

        class Entry:
            def __init__(self, item):
                self._item = item
                self.name, self.path = item.name, item.path

            def is_junction(self):
                return self.path == str(junction)

            def __getattr__(self, name):
                return getattr(self._item, name)

        with mock.patch.object(tail.os, "scandir", lambda directory: [Entry(e) for e in scandir(directory)]):
            self.tailer.poll_once()
            self.write(target, b'{"secret":1}\n')
            self.discover()
            self.write(target, b'{"secret":2}\n')
            self.tick()
        self.assertEqual(self.lines, [])
