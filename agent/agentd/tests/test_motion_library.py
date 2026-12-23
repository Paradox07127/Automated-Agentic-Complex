"""Her motion library: generated motions kept per character."""
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from motion import catalog  # noqa: E402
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


    def test_the_folders_of_earlier_versions_move_into_the_characters_own(self):
        rows = []
        for at, version in enumerate(("0.9.0", "1.0.0")):
            folder, motion_id = self.root / "pkg" / version, f"gm-{at:016x}"
            (folder / motion_id).mkdir(parents=True)
            for name in ("meta.json", "keys.bin"):
                (folder / motion_id / name).write_bytes(version.encode())
            rows.append({"id": motion_id, "prompt": "waves", "key": "waves", "source": "chat", "length_s": 2.5, "checks": [],
                         "created": 1000.0 + at, "played": None, "plays": 0, "kept": True, "path": None})
            (folder / "index.json").write_text(json.dumps(rows[-1:]), encoding="utf-8")
        for store in (self.store, TriedStore(self.root)):
            # of a version no longer there nobody can tell which body it was made for
            self.assertEqual([(row["id"], row["kept"], row["playable"]) for row in store.rows(PACKAGE)],
                             [(rows[0]["id"], True, False), (rows[1]["id"], True, True)])
            self.assertEqual(store.get(PACKAGE, rows[1]["id"])[:2], (b"1.0.0", b"1.0.0"))
        self.assertEqual(sorted(path.name for path in (self.root / "pkg").iterdir()),
                         [rows[0]["id"], rows[1]["id"], "index.json"])


class NamedTest(unittest.TestCase):
    def test_a_phrase_finds_the_games_action_with_or_without_its_subject(self):
        found = [({"id": "hello", "gestures": ["wave"]}, 2.0)]
        for prompt in ("A person waves her hand.", "She waves her hand", "waves her hand"):
            self.assertEqual(catalog.named(prompt, 2.0, found), ("hello", "wave", 2.0), prompt)


class ReuseTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_turn_not_remembered_keeps_nothing(self):
        performer = self.performer()
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-1", False)
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertFalse(performer.tried.root.exists())

    def test_a_motion_refused_is_not_kept_and_one_that_runs_at_once_counts_one_play(self):
        performer = self.performer()
        ids = seed(performer.tried, "waves", LIBRARY_LOOSE, package=performer.package())
        performer.offer = lambda spec: (False, "busy")
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.traced and not performer.generating()))
        self.assertEqual({row["id"] for row in performer.library()}, set(ids))

        def runs(spec):
            spec["receipt"]("running", None)
            return True, None
        performer.offer = runs
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-2")
        self.assertTrue(base.wait_for(lambda: len(self.traced) == 2))
        self.assertEqual([row["plays"] for row in performer.library()], [1] + [0] * (LIBRARY_LOOSE - 1))

    def test_a_kept_motion_outlives_a_package_update_and_a_changed_body_leaves_it_to_delete_only(self):
        body = [base.fixture_package(self.state / "pkg")]
        performer = self.performer(lambda: body[0])
        [motion_id] = seed(performer.tried, "a person waves", package=body[0])
        self.assertTrue(self.request("PUT", f"/motions/library/{motion_id}", {"kept": True})[1]["playable"])

        def listed():
            return [(row["id"], row["kept"], row["playable"]) for row in self.request("GET", "/motions/library")[1]["motions"]]
        play = f"/motions/library/{motion_id}/play"
        body[0] = base.fixture_package(self.state / "pkg", "1.0.1")
        self.assertEqual(listed(), [(motion_id, True, True)])
        self.assertEqual(self.request("POST", play), (200, {"accepted": True}))
        self.assertEqual(self.behaviors()[-1]["motion"], {"id": motion_id, "package": "pkg@1.0.1", "length_s": 2.5})
        body[0] = base.fixture_package(self.state / "pkg", "1.0.2", ("Hips", "Tail", "Spine"))
        self.assertEqual(listed(), [(motion_id, True, False)])
        self.assertEqual(self.request("POST", play), (404, {"error": "unknown_motion"}))
        self.assertEqual(self.request("DELETE", f"/motions/library/{motion_id}"), (204, None))
        self.assertEqual(listed(), [])


class LibraryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.performer()
        self.ids = seed(self.server.motion.tried, "a person waves", 2)

    def test_delete_drops_it_from_disk(self):
        files = self.request("GET", f"/motions/{self.ids[0]}/files")[1]
        self.assertTrue(all(Path(files[part]).is_file() for part in ("meta", "keys")))
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (204, None))
        self.assertFalse(Path(files["meta"]).exists() or Path(files["keys"]).exists())
        self.assertEqual(self.fetch(f"/motions/{self.ids[0]}/meta")[0], 404)
        self.assertEqual(self.request("GET", f"/motions/{self.ids[0]}/files"), (404, {"error": "unknown_motion"}))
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
