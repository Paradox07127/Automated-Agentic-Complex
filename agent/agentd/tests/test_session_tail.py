from collections import Counter
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions import tail  # noqa: E402
from sessions.tail import Tailer  # noqa: E402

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
        self.stats = Counter()
        self.tailer = Tailer([self.root], "*.jsonl", WINDOW, lambda path, line: self.lines.append((path, line)),
                             clock=lambda: self.now, stat=self._stat)
        self.addCleanup(self.tailer.stop)

    def _stat(self, path):
        self.stats[str(path)] += 1
        return os.stat(path)

    def write(self, path, data, mode="ab"):
        with open(path, mode) as stream:
            stream.write(data)

    def tick(self, seconds=tail.TICK_S):
        self.now += seconds
        self.tailer.poll_once()

    def discover(self):
        self.tick(tail.DISCOVER_S)

    def taken(self):
        lines, self.lines = self.lines, []
        return lines

    def active_file(self, name="a.jsonl"):
        """A file created after the first scan and discovered as active, empty."""
        self.tailer.poll_once()
        path = self.root / "project" / name
        path.touch()
        self.discover()
        return path

    def test_half_line_is_completed_on_the_next_tick(self):
        path = self.active_file()
        self.write(path, b'{"a":1}\n{"b"')
        self.tick()
        self.assertEqual(self.taken(), [(str(path), b'{"a":1}')])
        self.write(path, b':2}\n')
        self.tick()
        self.assertEqual(self.taken(), [(str(path), b'{"b":2}')])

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

    def test_a_root_missing_at_the_first_scan_has_its_first_files_read_from_their_start(self):
        missing = self.base / "later"
        self.tailer = Tailer([missing], "*.jsonl", WINDOW, lambda path, line: self.lines.append((path, line)),
                             clock=lambda: self.now, stat=self._stat)
        self.tailer.poll_once()
        (missing / "2026" / "12").mkdir(parents=True)
        first = missing / "2026" / "12" / "rollout.jsonl"
        self.write(first, b'{"a":1}\n{"b":2}\n')
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [(str(first), b'{"a":1}'), (str(first), b'{"b":2}')])

    def test_a_named_file_in_a_home_missing_at_the_first_scan_is_read_from_its_start(self):
        from sessions.logs import _FileTailer
        home = self.base / "home"
        self.tailer = _FileTailer([home], "index.jsonl", WINDOW, lambda path, line: self.lines.append((path, line)),
                                  clock=lambda: self.now, stat=self._stat)
        self.tailer.poll_once()
        home.mkdir()
        self.write(home / "index.jsonl", b'{"a":1}\n')
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [(str(home / "index.jsonl"), b'{"a":1}')])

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

    def test_a_failed_scan_keeps_known_offsets(self):
        old = self.root / "project" / "old.jsonl"
        self.write(old, b'{"before_sharing":1}\n')
        self.tailer.poll_once()
        with self.unlisted(self.root / "project"):
            self.discover()
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [])
        # A file made while its directory could not be listed was still made after reading began.
        with self.unlisted(self.root / "project"):
            late = self.root / "project" / "late.jsonl"
            self.write(late, b'{"first":1}\n')
            self.discover()
        self.discover()
        self.tick()
        self.assertEqual(self.taken(), [(str(late), b'{"first":1}')])

    def test_truncation_restarts_at_zero(self):
        path = self.active_file()
        self.write(path, b'{"first":1}\n{"second":2}\n')
        self.tick()
        self.taken()
        self.write(path, b'{"n":1}\n', mode="wb")
        self.tick()
        self.assertEqual(self.taken(), [(str(path), b'{"n":1}')])

    def test_replacement_starts_at_the_new_end(self):
        path = self.active_file()
        self.write(path, b'{"a":1}\n')
        self.tick()
        self.taken()
        replacement = self.root / "project" / "next.tmp"
        self.write(replacement, b'{"old":1}\n{"old":2}\n')
        os.replace(replacement, path)
        self.tick()
        self.assertEqual(self.taken(), [])
        self.write(path, b'{"new":1}\n')
        self.tick()
        self.assertEqual(self.taken(), [(str(path), b'{"new":1}')])

    def test_no_handle_is_held_between_polls(self):
        # On Windows an open handle keeps the CLI from renaming or deleting its own log.
        path = self.active_file()
        streams = []
        real_fdopen = os.fdopen
        with mock.patch.object(os, "fdopen", side_effect=lambda *a, **k: streams.append(real_fdopen(*a, **k))
                               or streams[-1]):
            self.write(path, b'{"a":1}\n')
            self.tick()
        self.assertEqual(self.taken(), [(str(path), b'{"a":1}')])
        self.assertTrue(streams)
        self.assertTrue(all(stream.closed for stream in streams))

    def test_at_most_one_stat_per_active_file_per_tick(self):
        quiet = self.root / "project" / "quiet.jsonl"
        self.write(quiet, b"{}\n")
        first = self.active_file("a.jsonl")
        second = self.active_file("b.jsonl")
        for discovery in (False, True, False):
            self.write(first, b"{}\n")
            self.write(second, b"{}\n")
            self.stats.clear()
            self.discover() if discovery else self.tick()
            self.assertEqual(self.stats[str(first)], 1)
            self.assertEqual(self.stats[str(second)], 1)
            self.assertEqual(self.stats[str(quiet)], 1 if discovery else 0)

    def test_inactive_files_are_not_opened(self):
        quiet = self.root / "project" / "quiet.jsonl"
        self.write(quiet, b"{}\n")
        path = self.active_file()
        opened = []
        real_open = tail.open_private_file
        with mock.patch.object(tail, "open_private_file",
                               side_effect=lambda p, flags: opened.append(p) or real_open(p, flags)):
            self.write(quiet, b"{}\n")
            self.tick()
            self.assertNotIn(str(quiet), opened)
            self.write(path, b"{}\n")
            self.tick()
            self.assertEqual(opened, [str(path)])
            # This tick also scans, which finds quiet changed and opens it.
            self.tick(WINDOW)
            self.assertEqual(opened, [str(path), str(quiet)])
            self.stats.clear()
            self.tick()
            self.assertEqual(self.stats[str(path)], 0)
            self.assertEqual(opened, [str(path), str(quiet)])
        self.assertEqual(self.taken(), [(str(path), b"{}"), (str(quiet), b"{}")])

    def test_no_symlink_is_followed_out_of_the_root(self):
        outside = self.base / "outside"
        outside.mkdir()
        target = outside / "secret.jsonl"
        self.write(target, b"{}\n")
        (self.root / "linked").symlink_to(outside, target_is_directory=True)
        (self.root / "project" / "link.jsonl").symlink_to(target)
        self.tailer.poll_once()
        self.write(target, b'{"secret":1}\n')
        self.discover()
        self.write(target, b'{"secret":2}\n')
        self.tick()
        self.assertEqual(self.tailer._files, {})
        self.assertEqual(self.lines, [])
        self.assertEqual(set(self.stats), set())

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
        self.assertEqual(self.tailer._files, {})
        self.assertEqual(self.lines, [])

    def test_stop_forgets_offsets(self):
        path = self.active_file()
        self.write(path, b"{}\n")
        self.tick()
        self.tailer.stop()
        self.assertEqual(self.tailer._files, {})
        self.taken()
        self.write(path, b'{"while_stopped":1}\n')
        self.tick()
        self.assertEqual(self.taken(), [])


if __name__ == "__main__":
    unittest.main()
