"""brain.release_mail: what a sync saves, what counts as read, and when the network is asked."""
import contextlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.release_mail import read_notices, ReleaseMail  # noqa: E402
from infra.schema import load, problems  # noqa: E402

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
        self.asked = []
        self.bundle = {"version": "1", "notices": [{"id": "n1", "title": "新版图鉴", "body": "补了三篇条目。", "date": "2026-12-20"}]}
        self.answer = [github(1, prerelease=False), github(3), github(5, prerelease=False), github(4), github(6, draft=True),
                       {**github(7), "tag_name": "downloads"}]

    def fetch(self, url, max_bytes, timeout):
        self.asked.append(url.rsplit("/", 1)[1])
        answer = self.bundle if url.endswith("/codex-bundle.json") else self.answer
        if isinstance(answer, Exception):
            raise answer
        return json.dumps(answer).encode()

    def mail(self):
        return ReleaseMail(self.dir, "https://github.com/example/app", clock=lambda: self.now, fetcher=self.fetch)

    def test_the_first_sync_leaves_only_the_newest_release_of_each_kind_unread(self):
        got = self.mail().sync("releases")
        self.assertEqual([r["version"] for r in got["releases"]],  # newest first, without the draft and the components' release
                         ["0.2.0-20261205.100", "0.2.0-20261204.100", "0.2.0-20261203.100", "0.2.0-20261201.100"])
        self.assertEqual(sorted(got["read"]), ["release:v0.2.0-20261201.100", "release:v0.2.0-20261203.100"])
        self.assertEqual(list(problems(load(SCHEMAS / "release-mail-sync.json"), got)), [])

        self.answer = [github(7), github(8), *self.answer]
        self.assertEqual(self.mail().sync("releases", force=True)["read"], got["read"])  # later releases all arrive unread

    def test_a_failed_fetch_keeps_the_saved_releases(self):
        self.mail().sync("notices")
        saved = self.mail().sync("releases")
        for answer, offline in ((URLError("down"), True), ({"message": "Not Found"}, False), ({}, False), ("", False)):
            with self.subTest(answer=answer):
                self.answer = answer
                self.assertEqual(self.mail().sync("releases", force=True), {**saved, "ok": False, "offline": offline})
        self.bundle = URLError("down")
        got = self.mail().sync("notices", force=True)
        self.assertEqual(got, {**saved, "ok": False, "offline": True})
        self.assertEqual((len(got["releases"]), [n["id"] for n in got["notices"]]), (4, ["n1"]))

    def test_each_source_is_asked_again_only_after_its_own_wait_also_after_a_restart(self):
        def asked():
            self.asked.clear()
            for source in ("releases", "notices"):
                self.assertTrue(self.mail().sync(source)["ok"])  # a new object, as after a restart
            return self.asked

        self.assertEqual(asked(), ["releases?per_page=30", "codex-bundle.json"])
        self.assertEqual(asked(), [])
        self.now += 3601
        self.assertEqual(asked(), ["releases?per_page=30"])
        self.now += 5 * 3600
        self.assertEqual(asked(), ["releases?per_page=30", "codex-bundle.json"])

    def test_a_bundle_with_a_script_or_an_unknown_target_is_refused(self):
        saved = self.mail().sync("notices")["notices"]
        for bad in ({"body": "<script>alert(1)</script>"}, {"url": "javascript:alert(1)"}, {"target": {"page": "settings", "evil": "x"}}):
            with self.subTest(bad=bad):
                self.bundle = {"version": "2", "notices": [{**saved[0], **bad}]}
                got = self.mail().sync("notices", force=True)
                self.assertEqual((got["ok"], got["notices"]), (False, saved))

    def test_a_notice_past_a_limit_is_named(self):
        notice = self.bundle["notices"][0]
        with self.assertRaisesRegex(ValueError, "body.*n2"):
            read_notices(json.dumps({"version": "2", "notices": [notice, {**notice, "id": "n2", "body": "长" * 4001}]}))

    @unittest.skipUnless(shutil.which("node"), "the docs site's scripts run on node")
    def test_every_notice_file_reaches_a_bundle_the_app_accepts(self):
        root = SCHEMAS.parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["node", str(root / "docs-site/scripts/emit-bundle.mjs"), tmp], check=True, capture_output=True)
            self.bundle = json.loads((Path(tmp) / "codex-bundle.json").read_text(encoding="utf-8"))
        self.assertEqual(len(self.mail().sync("notices")["notices"]), len(list((root / "docs" / "notices").glob("*.md"))))

    def test_a_mail_file_that_does_not_read_is_never_written_over(self):
        self.mail().sync("releases")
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
                    self.assertFalse(self.mail().sync("releases", force=True)["ok"])
                self.assertEqual(path.read_bytes(), damaged or saved)
                path.write_bytes(saved)
        self.assertEqual(self.mail().mark_read(["notice:b"])[-2:], ["notice:a", "notice:b"])
