"""Her motion library: generated motions kept per character."""
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion.performer import LIBRARY_LOOSE, TriedStore, prompt_key  # noqa: E402
import test_motion_performer as base  # noqa: E402

PACKAGE = base.fixture_package("pkg")


def seed(store, prompt, count=1, source="chat", package=PACKAGE):
    """count rows of prompt put in store; their ids, oldest first."""
    ids = []
    for _ in range(count):
        motion_id = "gm-" + secrets.token_hex(8)
        store.put(package, motion_id, json.dumps({"name": motion_id, "length": 2.5}).encode(), b"EFKEY001",
                  prompt=prompt, key=prompt_key(prompt), source=source, length_s=2.5, checks=[])
        ids.append(motion_id)
    return ids


class StoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "motion-tried"
        self.store = TriedStore(self.root)

    def index(self):
        return json.loads((self.root / "pkg" / "index.json").read_text(encoding="utf-8"))

    def write_index(self, rows):
        (self.root / "pkg").mkdir(parents=True, exist_ok=True)
        (self.root / "pkg" / "index.json").write_text(json.dumps(rows), encoding="utf-8")
        self.store = TriedStore(self.root)  # a store reads its index from disk only once

    def test_the_newest_loose_rows_stay_and_kept_ones_take_no_slot(self):
        ids = seed(self.store, "waves", LIBRARY_LOOSE)
        rows = self.index()
        for at, row in enumerate(rows):
            row["created"] = 1000.0 + at
        rows[0]["played"] = 5000.0  # the oldest, though played lately
        rows[1]["kept"] = True
        self.write_index(rows)
        new = seed(self.store, "bows", 2)  # one loose over the limit with the second
        left = {row["id"] for row in self.index()}
        self.assertEqual(left, set(ids) - {ids[0]} | set(new))
        self.assertFalse((self.root / "pkg" / ids[0]).exists())
        self.assertTrue((self.root / "pkg" / ids[1] / "keys.bin").exists())

    def test_an_update_of_her_package_and_the_folders_of_earlier_releases_keep_every_saved_motion(self):
        [old] = seed(self.store, "waves")
        self.store.keep(PACKAGE, old, True)
        folder = self.root / "pkg"
        # Earlier releases kept a folder for each version of her package.
        for path in list(folder.iterdir()):
            (folder / "0.9.0").mkdir(exist_ok=True)
            path.rename(folder / "0.9.0" / path.name)
        self.store = TriedStore(self.root)
        [new] = seed(self.store, "bows")
        updated = SimpleNamespace(id="pkg", version="2.0.0")
        for store in (self.store, TriedStore(self.root)):
            self.assertEqual([(row["id"], row["kept"]) for row in store.rows(updated)], [(old, True), (new, False)])
            self.assertIsNotNone(store.get(updated, old))
        self.assertEqual(sorted(path.name for path in folder.iterdir()), sorted([old, new, "index.json"]))

    def test_an_index_it_cannot_read_is_never_written_over(self):
        kept_id = seed(self.store, "waves")[0]
        rows = self.index()
        rows[0]["kept"] = True
        short = [{key: value for key, value in rows[0].items() if key != "plays"}]  # a row of an older format
        path = self.root / "pkg" / "index.json"
        for name, text in [("short row", json.dumps(short)), ("not a list", json.dumps({"rows": rows})),
                           ("not objects", json.dumps(["x"])), ("not JSON", "[{")]:
            with self.subTest(name):
                self.write_index(rows)
                path.write_text(text, encoding="utf-8")
                self.assertEqual(self.store.rows(PACKAGE), [])
                with self.assertRaises(OSError):
                    seed(self.store, "bows")
                with self.assertRaises(OSError):
                    self.store.keep(PACKAGE, kept_id, False)
                with self.assertRaises(OSError):
                    self.store.delete(PACKAGE, kept_id)
                self.assertEqual(path.read_text(encoding="utf-8"), text)
                self.assertEqual([p.name for p in path.parent.iterdir() if p.is_dir()], [kept_id])
        self.write_index(rows)
        with patch("motion.performer.fsutil.read_json", side_effect=PermissionError("busy")):
            with self.assertRaises(OSError):
                seed(self.store, "bows")
        self.assertEqual([row["id"] for row in self.store.rows(PACKAGE)], [kept_id])


class ReuseTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_turn_not_remembered_keeps_nothing(self):
        performer = self.performer()
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-1", False)
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertEqual(performer.tried.rows(PACKAGE), [])


class LibraryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.performer()
        self.ids = seed(self.server.motion.tried, "a person waves", 2)

    def test_delete_drops_it_from_disk_and_memory(self):
        self.server.motion.store.put(self.ids[0], b"{}", b"EFKEY001")
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (204, None))
        self.assertEqual(self.fetch(f"/motions/{self.ids[0]}/meta")[0], 404)
        self.assertEqual([row["id"] for row in self.request("GET", "/motions/library")[1]["motions"]], [self.ids[1]])
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (404, {"error": "unknown_motion"}))

    def test_an_import_that_dies_before_its_result_line_answers_its_error_text_with_credentials_masked(self):
        stderr = "Traceback (most recent call last):\n  File \"motion_tool.py\", line 12\nValueError: api_key=dummy-private-motion-key-12345\n"
        with patch("motion.performer.subprocess.run",
                   return_value=subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)):
            added = self.server.motion.add_to_table(self.ids[0], self.state)
        self.assertEqual(added["reason"], "internal")
        self.assertNotIn("dummy-private-motion-key-12345", added["detail"])
        self.assertIn("Traceback (most recent call last):", added["detail"])
        self.assertIn("ValueError: api_key=", added["detail"])


if __name__ == "__main__":
    unittest.main()
