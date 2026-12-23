"""brain.release_mail: what a sync saves, what counts as read, and when the network is asked."""
import contextlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.release_mail import ReleaseMail  # noqa: E402
from infra.schema import problems  # noqa: E402

SCHEMAS = Path(__file__).resolve().parents[3] / "protocol/C6-agentd-api/schemas"


def github(day, *, prerelease=True, draft=False):
    tag = f"v0.2.0-202612{day:02}.100"
    return {"tag_name": tag, "name": None, "published_at": None if draft else f"2026-12-{day:02}T10:00:00Z", "draft": draft,
            "prerelease": prerelease, "html_url": f"https://github.com/example/app/releases/tag/{tag}", "body": f"notes {day}"}


class ReleaseMailTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.now = 1_800_000_000.0
        self.answer = [github(1, prerelease=False), github(3), github(5, prerelease=False), github(4), github(6, draft=True)]

    def fetch(self, url, max_bytes, timeout):
        if isinstance(self.answer, Exception):
            raise self.answer
        return json.dumps(self.answer).encode()

    def mail(self):
        return ReleaseMail(self.dir, "https://github.com/example/app", clock=lambda: self.now, fetcher=self.fetch)

    def test_the_first_sync_leaves_only_the_newest_release_of_each_kind_unread(self):
        got = self.mail().sync()
        self.assertEqual([r["version"] for r in got["releases"]],  # newest first, without the draft
                         ["0.2.0-20261205.100", "0.2.0-20261204.100", "0.2.0-20261203.100", "0.2.0-20261201.100"])
        self.assertEqual(sorted(got["read"]), ["release:v0.2.0-20261201.100", "release:v0.2.0-20261203.100"])
        schema = json.loads((SCHEMAS / "release-mail-sync.json").read_text(encoding="utf-8"))
        self.assertEqual(list(problems(schema, got)), [])

        self.answer = [github(7), github(8), *self.answer]
        self.assertEqual(self.mail().sync(force=True)["read"], got["read"])  # later releases all arrive unread

    def test_a_failed_fetch_keeps_the_saved_releases(self):
        saved = self.mail().sync()
        for answer, offline in ((URLError("down"), True), ({"message": "Not Found"}, False), ({}, False), ("", False)):
            with self.subTest(answer=answer):
                self.answer = answer
                self.assertEqual(self.mail().sync(force=True), {**saved, "ok": False, "offline": offline})
        self.assertEqual(self.mail().view()["releases"], saved["releases"])

    def test_a_mail_file_that_does_not_read_is_never_written_over(self):
        self.mail().sync()
        self.mail().mark_read(["notice:a"])
        path = Path(self.dir) / "release-mail.json"
        saved = path.read_bytes()
        for damaged in (None, saved[:-5]):
            with self.subTest(locked=damaged is None):
                if damaged is None:
                    unreadable = patch("brain.release_mail.read_json", side_effect=PermissionError(13, "in use"))
                else:
                    path.write_bytes(damaged)
                    unreadable = contextlib.nullcontext()
                with unreadable:
                    with self.assertRaises((OSError, ValueError)):
                        self.mail().mark_read(["notice:b"])
                    self.assertFalse(self.mail().sync(force=True)["ok"])
                self.assertEqual(path.read_bytes(), damaged or saved)
                path.write_bytes(saved)
        self.assertEqual(self.mail().mark_read(["notice:b"])[-2:], ["notice:a", "notice:b"])


if __name__ == "__main__":
    unittest.main()
