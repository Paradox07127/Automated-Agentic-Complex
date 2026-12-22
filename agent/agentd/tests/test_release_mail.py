"""brain.release_mail: what a sync saves, what counts as read, and when the network is asked."""
import contextlib
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.release_mail import route  # noqa: E402
from brain.release_mail import COOLDOWN_S, ReleaseMail  # noqa: E402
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
        self.urls = []

    def fetch(self, url, max_bytes, timeout):
        self.urls.append(url)
        if isinstance(self.answer, Exception):
            raise self.answer
        return json.dumps(self.answer).encode()

    def mail(self):
        return ReleaseMail(self.dir, "https://github.com/example/app", clock=lambda: self.now, fetcher=self.fetch)

    def test_the_first_sync_leaves_only_the_newest_release_of_each_kind_unread(self):
        got = self.mail().sync()
        self.assertEqual(self.urls, ["https://api.github.com/repos/example/app/releases?per_page=30"])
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

    def test_releases_after_a_first_sync_that_found_none_all_arrive_unread(self):
        later, self.answer = self.answer, []
        self.assertEqual(self.mail().sync()["read"], [])
        self.answer = later
        self.assertEqual(self.mail().sync(force=True)["read"], [])

    def test_the_cooldown_outlives_a_restart_and_force_skips_it(self):
        first = self.mail().sync()
        self.now += COOLDOWN_S - 1
        self.assertEqual(self.mail().sync(), first)
        self.assertEqual(len(self.urls), 1)
        self.mail().sync(force=True)
        self.assertEqual(len(self.urls), 2)
        self.now += COOLDOWN_S
        self.mail().sync()
        self.assertEqual(len(self.urls), 3)

    def test_read_ids_outlive_a_restart_and_keep_the_newest_500(self):
        self.mail().mark_read(["notice:a", "notice:b"])
        self.assertEqual(self.mail().view()["read"], ["notice:a", "notice:b"])
        self.mail().mark_read([f"notice:{n}" for n in range(499)])
        read = self.mail().view()["read"]
        self.assertEqual((len(read), read[0], read[-1]), (500, "notice:b", "notice:498"))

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

    def test_marking_read_while_the_mail_file_does_not_read_answers_why(self):
        mail = self.mail()
        mail.mark_read(["notice:a"])
        path = Path(self.dir) / "release-mail.json"
        saved = path.read_bytes()
        replies = []
        handler = SimpleNamespace(server=SimpleNamespace(release_mail=mail), body=lambda: {"ids": ["notice:b"]},
                                  json=lambda status, body: replies.append((status, body)))
        for damaged in (None, saved[:-5]):
            with self.subTest(locked=damaged is None):
                if damaged is None:
                    unreadable = patch("brain.release_mail.read_json", side_effect=PermissionError(13, "in use"))
                else:
                    path.write_bytes(damaged)
                    unreadable = contextlib.nullcontext()
                with unreadable:
                    route(handler, "POST", "/release-mail/read")
                self.assertEqual(replies.pop(), (409, {"error": "settings_unreadable"}))
                self.assertEqual(path.read_bytes(), damaged or saved)
                path.write_bytes(saved)
        route(handler, "POST", "/release-mail/read")
        self.assertEqual(replies.pop(), (200, {"read": ["notice:a", "notice:b"]}))

    def test_a_slower_earlier_sync_does_not_save_its_list_over_a_newer_one(self):
        inside, release = threading.Event(), threading.Event()
        answers = [[github(1, prerelease=False)], [github(2, prerelease=False)]]

        def fetch(url, max_bytes, timeout):
            answer = answers.pop(0)
            if len(answers) == 1:  # the first fetch answers only after the second sync began
                inside.set()
                release.wait(5)
            return json.dumps(answer).encode()
        mail = ReleaseMail(self.dir, "https://github.com/example/app", clock=lambda: self.now, fetcher=fetch)
        first = threading.Thread(target=mail.sync, kwargs={"force": True})
        first.start()
        self.assertTrue(inside.wait(5))
        second = threading.Thread(target=mail.sync, kwargs={"force": True})
        second.start()
        second.join(0.3)
        release.set()
        first.join(5)
        second.join(5)
        self.assertEqual([r["tag"] for r in mail.view()["releases"]], ["v0.2.0-20261202.100"])


if __name__ == "__main__":
    unittest.main()
