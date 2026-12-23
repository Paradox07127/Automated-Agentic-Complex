"""Her motion library: generated motions kept per character and package version, reused by their prompt's key, and
GET/PUT/DELETE /motions/library and POST /motions/library/<id>/play and /table."""
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from infra import plugins  # noqa: E402
from motion import stage as stages  # noqa: E402
from motion.performer import LIBRARY_LOOSE, TriedStore  # noqa: E402
import test_motion_performer as base  # noqa: E402

PACKAGE = ("pkg", "1.0.0")  # base.fixture_package of state/pkg


def seed(store, prompt, count=1, source="chat", package=PACKAGE):
    """count rows of prompt put in store; their ids, oldest first."""
    ids = []
    for _ in range(count):
        motion_id = "gm-" + secrets.token_hex(8)
        store.put(package, motion_id, json.dumps({"name": motion_id, "length": 2.5}).encode(), b"EFKEY001",
                  prompt=prompt, source=source, length_s=2.5, checks=[])
        ids.append(motion_id)
    return ids


class StoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "motion-tried"
        self.store = TriedStore(self.root)

    def index(self):
        return json.loads((self.root / "pkg" / "1.0.0" / "index.json").read_text(encoding="utf-8"))

    def write_index(self, rows):
        (self.root / "pkg" / "1.0.0").mkdir(parents=True, exist_ok=True)
        (self.root / "pkg" / "1.0.0" / "index.json").write_text(json.dumps(rows), encoding="utf-8")
        self.store = TriedStore(self.root)  # a store reads its index from disk only once

    def test_the_newest_loose_rows_stay_and_kept_ones_take_no_slot(self):
        self.assertEqual(LIBRARY_LOOSE, 10)
        ids = seed(self.store, "waves", LIBRARY_LOOSE)
        rows = self.index()
        for at, row in enumerate(rows):
            row["created"] = 1000.0 + at
        rows[0]["played"] = 5000.0  # the oldest, though played lately
        rows[1]["kept"] = True
        self.write_index(rows)
        new = seed(self.store, "bows", 2)  # 11 loose with the second
        left = {row["id"] for row in self.index()}
        self.assertEqual(left, set(ids) - {ids[0]} | set(new))
        self.assertFalse((self.root / "pkg" / "1.0.0" / ids[0]).exists())
        self.assertTrue((self.root / "pkg" / "1.0.0" / ids[1] / "keys.bin").exists())

    def test_an_index_it_cannot_read_is_never_written_over(self):
        kept_id = seed(self.store, "waves")[0]
        rows = self.index()
        rows[0]["kept"] = True
        short = [{key: value for key, value in rows[0].items() if key != "plays"}]  # a row of an older format
        path = self.root / "pkg" / "1.0.0" / "index.json"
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

    def test_a_row_keeps_every_point_of_its_path_that_could_leave_the_stage(self):
        stage = {**STAGE, "within": 0.3}  # kept in place
        stray = [[0.0, 0.0]] * 3 + [[0.4, 0.0]] + [[0.0, 0.0]] * 9  # past the bound between two sampled points
        near = [[0.01 * n, 0.0] for n in range(13)]
        for name, path in (("stray", stray), ("near", near)):
            self.store.put(PACKAGE, f"gm-{name:0>16}", b"{}", b"EFKEY001", {"path": path}, prompt=name, source="try",
                           length_s=0.4, checks=[])
        rows = {row["prompt"]: row for row in self.store.rows(PACKAGE)}
        self.assertEqual((stages.fits(stage, stray), stages.fits(stage, near)), (False, True))
        self.assertEqual((stages.fits(stage, rows["stray"]["path"]), stages.fits(stage, rows["near"]["path"])), (False, True))

    def test_a_row_the_disk_cannot_take_leaves_no_folder_behind(self):
        [kept] = seed(self.store, "waves")
        with patch("motion.performer.fsutil.atomic_write_json", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(OSError):
                seed(self.store, "bows")
        folder = self.root / "pkg" / "1.0.0"
        self.assertEqual(sorted(p.name for p in folder.iterdir()), sorted([kept, "index.json"]))
        self.assertEqual([row["id"] for row in self.store.rows(PACKAGE)], [kept])


class ReuseTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_known_prompt_plays_its_kept_motion_without_the_service(self):
        performer = self.performer()
        ids = seed(performer.tried, "a person waves happily", 3)
        performer.start([("She waves, happily!", 3.0)], 4, "trace-1")
        self.assertEqual(self.client.calls, [])
        [(kind, trace_id, attrs)] = self.traced
        self.assertEqual((kind, trace_id, attrs["cached"]), ("motion.published", "trace-1", True))
        self.assertIn("total_ms", attrs)
        [behavior] = self.behaviors()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((behavior["trigger"]["source"], behavior["motion"]),
                         ("agent", {"id": ids[0], "package": "pkg@1.0.0", "length_s": 2.5}))
        self.assertEqual(self.fetch(f"/motions/{ids[0]}/keys")[::2], (200, b"EFKEY001"))
        self.receipt(behavior, "running")
        row = next(r for r in performer.tried.rows(PACKAGE) if r["id"] == ids[0])
        self.assertEqual(row["plays"], 1)
        self.assertIsNotNone(row["played"])
        threading.Event().wait(0.1)
        self.assertEqual(self.client.calls, [])  # three variants: none more

    def test_the_same_acts_for_other_seconds_are_another_motion(self):
        performer = self.performer()
        first, other = [("waves", 2.0), ("bows", 5.0)], [("waves", 5.0), ("bows", 2.0)]
        for parts, cached in ((first, None), (other, None), (first, True)):
            self.traced.clear()
            performer.start(parts, 4, "trace-1")
            self.assertTrue(base.wait_for(lambda: self.traced and not performer.generating()))
            self.assertEqual((self.traced[0][0], self.traced[0][2].get("cached")), ("motion.published", cached))
        rows = performer.tried.rows(PACKAGE)
        self.assertEqual([row["key"] == rows[0]["key"] for row in rows], [True, False, True])  # the last a variant of the first
        self.assertEqual({row["prompt"] for row in rows}, {"waves > bows"})

    def test_a_play_count_that_cannot_be_written_keeps_the_worker_generating(self):
        performer = self.performer()
        offer, played = performer.offer, performer.tried.played

        def running_at_once(spec):  # the renderer runs it before _perform puts its row
            result = offer(spec)
            spec["receipt"]("running", None)
            return result

        def disk_full(package, motion_id):
            if any(r["id"] == motion_id for r in performer.tried.rows(package)):
                raise OSError(28, "No space left on device")
            return played(package, motion_id)
        performer.offer, performer.tried.played = running_at_once, disk_full
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: not performer.generating()))
        performer.start([("A person bows deeply.", 3.0)], 4, "trace-2")
        self.assertTrue(base.wait_for(lambda: len(self.traced) == 2))
        self.assertEqual([(kind, trace_id) for kind, trace_id, _ in self.traced],
                         [("motion.published", "trace-1"), ("motion.published", "trace-2")])

    def test_a_reused_row_outlives_the_variants_put_while_the_host_fetches_it(self):
        performer = self.performer()
        [reused] = seed(performer.tried, "a person waves happily")
        others = [seed(performer.tried, f"a person bows {n}")[0] for n in range(LIBRARY_LOOSE - 1)]
        performer.start([("waves happily", 3.0)], 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: sum(r["key"] == "waves happily" for r in performer.tried.rows(PACKAGE)) == 2
                                      or reused not in {r["id"] for r in performer.tried.rows(PACKAGE)}))
        self.assertTrue(base.wait_for(lambda: not performer.generating()))
        self.assertIn(reused, {r["id"] for r in performer.tried.rows(PACKAGE)})
        self.assertEqual(self.fetch(f"/motions/{reused}/keys")[0], 200)
        self.assertNotIn(others[0], {r["id"] for r in performer.tried.rows(PACKAGE)})
        self.clock.t += 60  # the host has its files: the next put may drop it
        seed(performer.tried, "a person nods")
        self.assertNotIn(reused, {r["id"] for r in performer.tried.rows(PACKAGE)})

    def test_a_turn_not_remembered_keeps_nothing(self):
        performer = self.performer()
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-1", False)
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertEqual(performer.tried.rows(PACKAGE), [])

    def test_no_variant_while_the_plugin_is_off_the_service_is_down_or_has_no_url(self):
        cases = {"plugin_off": {}, "not_ready": {"ensurer": base.FakeEnsurer(self.clock, ready=False)},
                 "no_url": {"service_url": None}}
        for name, kwargs in cases.items():
            with self.subTest(name), patch.dict(plugins.resolved, {"motion_generation": name != "plugin_off"}):
                performer = self.performer(lambda: base.fixture_package(self.state / "pkg", name), **kwargs)
                seed(performer.tried, "a person waves happily", package=("pkg", name))
                self.traced.clear()
                performer.start([("waves happily", 3.0)], 4, "trace-1")
                self.assertEqual(self.traced[0][2]["cached"], True)
                threading.Event().wait(0.1)
                self.assertEqual(self.client.calls, [])
                self.assertEqual(len(performer.tried.rows(("pkg", name))), 1)


STAGE = {"x": 1.5, "depth": 0.0, "near": -0.6, "far": 4.9, "width": 3.8, "z0": 3.07}  # near her screen's side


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

    def test_with_generation_off_she_still_reads_and_deletes_her_library(self):
        with patch.dict(plugins.resolved, motion_generation=False):
            self.performer(service_url=None, ensurer=None)  # as the daemon builds it with the plug-in off
            ids = seed(self.server.motion.tried, "a person bows", 2)
            listed = lambda: sorted(row["id"] for row in self.request("GET", "/motions/library")[1]["motions"])
            self.assertEqual(listed(), sorted(self.ids + ids))  # setUp's rows, kept while it was on, too
            self.assertEqual(self.request("DELETE", f"/motions/library/{ids[0]}"), (204, None))
            self.assertEqual(listed(), sorted(self.ids + ids[1:]))
            self.assertEqual(self.request("DELETE", f"/motions/library/{ids[0]}"), (404, {"error": "unknown_motion"}))
            self.assertEqual(self.request("POST", "/motions/try", {"prompt": "a person bows"}),
                             (409, {"error": "plugin_off", "plugin": "motion_generation"}))
            # Reading and deleting started no generation and called no model.
            self.assertEqual((self.client.calls, self.client.warms, self.server.motion.generating()), ([], [], False))

    def test_one_that_would_walk_off_the_stage_says_so_and_does_not_play(self):
        rows, self.server.motion.stage = self.server.motion.tried.rows(PACKAGE), lambda: STAGE
        with patch.object(self.server.motion.tried, "rows", lambda package: [{**row, "path": [[0, 0], [-1, 0]]} for row in rows]):
            self.assertEqual(self.request("POST", f"/motions/library/{self.ids[0]}/play"),
                             (200, {"accepted": False, "reason": "no_room"}))
        self.assertEqual(self.behaviors(), [])

    def test_one_that_travels_does_not_join_the_table(self):
        rows = self.server.motion.tried.rows(PACKAGE)
        with patch.object(self.server.motion.tried, "rows", lambda package: [{**row, "path": [[0, 0], [0, 1]]} for row in rows]):
            self.assertEqual(self.server.motion.add_to_table(self.ids[0], self.state)["reason"], "travels")

    def test_an_import_that_dies_before_its_result_line_answers_its_error_text_with_credentials_masked(self):
        stderr = "Traceback (most recent call last):\n  File \"motion_tool.py\", line 12\nValueError: api_key=dummy-private-motion-key-12345\n"
        with patch("motion.performer.subprocess.run",
                   return_value=subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)):
            added = self.server.motion.add_to_table(self.ids[0], self.state)
        self.assertEqual(added["reason"], "internal")
        self.assertNotIn("dummy-private-motion-key-12345", added["detail"])
        self.assertIn("Traceback (most recent call last):", added["detail"])
        self.assertIn("ValueError: api_key=", added["detail"])

    def test_play_answers_with_the_renderers_first_receipt_and_counts_a_run_only(self):
        for phase, reason, answer, plays in (("rejected", "busy", {"accepted": False, "reason": "busy"}, 0),
                                             ("prepared", None, {"accepted": True}, 0),
                                             ("running", None, {"accepted": True}, 1)):
            with self.subTest(phase):
                self.server.registry.intents.clear()
                motion_id = self.ids[0] if phase == "rejected" else self.ids[1]
                before = next(r["plays"] for r in self.server.motion.tried.rows(PACKAGE) if r["id"] == motion_id)
                replies = []
                asked = threading.Thread(target=lambda: replies.append(
                    self.request("POST", f"/motions/library/{motion_id}/play")))
                asked.start()
                self.assertTrue(base.wait_for(lambda: self.behaviors()))
                [behavior] = self.behaviors()
                self.receipt(behavior, phase, reason)
                asked.join(5)
                self.assertEqual(replies, [(200, answer)])
                row = next(r for r in self.server.motion.tried.rows(PACKAGE) if r["id"] == motion_id)
                self.assertEqual(row["plays"] - before, plays)
                if phase != "rejected":
                    self.receipt(behavior, "cancelled", "replaced")


if __name__ == "__main__":
    unittest.main()
