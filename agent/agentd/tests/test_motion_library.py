"""Her motion library: generated motions kept per character."""
from concurrent.futures import ThreadPoolExecutor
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

from motion import catalog  # noqa: E402
from motion.performer import LIBRARY_LOOSE, TriedStore, move_spec, prompt_key  # noqa: E402
from support import clock_tick  # noqa: E402
import test_motion_performer as base  # noqa: E402

PACKAGE = base.fixture_package("pkg")


def seed(store, prompt, count=1, source="chat", package=PACKAGE, model="ardy"):
    """count rows of prompt put in store; their ids, oldest first."""
    ids = []
    for _ in range(count):
        motion_id = "gm-" + secrets.token_hex(8)
        store.put(store.begin(lambda: package), motion_id, json.dumps({"name": motion_id, "length": 2.5}).encode(), b"EFKEY001",
                  prompt=prompt, key=prompt_key(prompt), model=model, source=source, length_s=2.5, checks=[])
        ids.append(motion_id)
        clock_tick()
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

    def test_a_motion_just_made_stays_while_all_others_wait_to_play(self):
        now = [100.0]
        self.store = TriedStore(self.root, clock=lambda: now[0])
        ids = seed(self.store, "waves", LIBRARY_LOOSE)
        for motion_id in ids:
            self.store.offered(motion_id)
        now[0] += 60  # one the user asked for waits that long for her to be free
        [new] = seed(self.store, "bows")
        self.assertEqual({row["id"] for row in self.index()}, {*ids, new})

    def test_a_row_that_names_a_folder_outside_the_library_deletes_nothing_there(self):
        other = self.root / "other"
        other.mkdir(parents=True)
        seed(self.store, "waves", LIBRARY_LOOSE + 1)
        rows = self.index()
        rows.append({**rows[0], "id": "../other", "created": 0})
        self.write_index(rows)
        self.assertEqual(self.store.rows(PACKAGE), [])
        with self.assertRaises(OSError):
            self.store.delete(PACKAGE, "../other")
        self.assertTrue(other.is_dir())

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
                    self.store.change(PACKAGE, kept_id, {"kept": False})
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

    def test_an_id_names_its_own_action_and_none_whose_title_or_phrase_reads_the_same(self):
        found = [({"id": "a", "name": "nod"}, 2.0), ({"id": "nod"}, 5.0), ({"id": "b", "gestures": ["wave"]}, 2.0), ({"id": "waves her hand"}, 5.0)]
        for prompt in ("nod", "waves her hand"):
            self.assertEqual(catalog.named(prompt, 2.0, found), (prompt, "named", 5.0))


class ReuseTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_forgetting_her_drops_cached_prompts_and_a_trial_still_generating(self):
        base.support.give_stores(self, self.server, self.state)
        self.addCleanup(self.server.shutdown_cleanly)
        performer = self.performer()
        performer.start([("A person bows slightly.", 3.0)], 4, "trace-1", False)
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertFalse(performer.tried.root.exists())
        transient = f"/motions/{self.behaviors()[0]['motion']['id']}/keys"
        self.assertEqual(self.fetch(transient)[0], 200)
        performer.offer = lambda spec: (True, None)
        performer.start([("nods slowly", 2)], 4, "trace-2")
        self.assertTrue(base.wait_for(lambda: not performer.generating() and performer.library()))
        gate = self.client.gate = threading.Event()
        self.client.calls.clear()
        with ThreadPoolExecutor(1) as pool:
            late = pool.submit(self.request, "POST", "/motions/try", {"prompt": "bows"})
            try:
                self.assertTrue(base.wait_for(lambda: self.client.calls))
                self.assertEqual(self.request("DELETE", "/memory?scope=character&character=pkg")[0], 200)
            finally:
                gate.set()
            self.assertEqual(late.result(), (409, {"error": "character_changed"}))
        self.assertEqual((performer.recent_prompts(), performer.library()), ([], []))
        self.assertEqual(self.fetch(transient)[0], 404)
        performer.try_motion("waves", 2)
        self.assertEqual([r["prompt"] for r in self.performer().library()], ["waves"])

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

    def test_what_she_did_lately_is_told_to_her_alone(self):
        current = ["aster"]
        performer = self.performer(lambda: base.fixture_package(self.state / current[0]))
        performer.offer = lambda spec: (True, None)

        def does(prompt):
            count = len(self.traced)
            performer.start([(prompt, 2.0)], 4, prompt)
            self.assertTrue(base.wait_for(lambda: len(self.traced) > count and not performer.generating()))
        does("waves")
        does("bows")
        current[0] = "birch"
        self.assertEqual(performer.recent_prompts(), [])
        does("nods")
        does("bows")
        current[0] = "aster"
        does("spins around once")
        self.assertEqual(performer.recent_prompts(), ["waves", "bows", "spins around once"])
        performer.tried.forget_character("birch")
        self.assertEqual(performer.recent_prompts(), ["waves", "bows", "spins around once"])
        current[0] = "birch"
        self.assertEqual(performer.recent_prompts(), [])

    def test_another_motion_model_makes_its_own_and_repeats_only_what_the_user_kept(self):
        performer = self.performer()
        for prompt in ("waves", "bows"):
            seed(performer.tried, prompt, package=performer.package())
        kept = next(row["id"] for row in performer.library() if row["prompt"] == "bows")
        self.assertEqual(self.request("PUT", f"/motions/library/{kept}", {"kept": True})[0], 200)
        self.settings.model = "hymotion"
        self.assertEqual(performer.library_prompts(), ["bows"])
        for prompt, made in (("bows", 0), ("waves", 1)):
            with self.subTest(prompt):
                self.client.calls.clear()
                performer.start([(prompt, 2.0)], 4, "trace-" + prompt, False)
                self.assertTrue(base.wait_for(lambda: self.traced and self.traced[-1][1] == "trace-" + prompt))
                self.assertEqual(len(self.client.calls), made)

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


    def test_a_motion_in_her_table_that_walks_plays_with_its_way_and_not_without_room(self):
        performer, offered = self.performer(), []
        package, walk = performer.package(), "gm-0123456789abcdef"
        performer.tried.put(performer.tried.begin(performer.package), walk, b"{}", b"EFKEY001", {"path": [[0, 0], [0, 2]]}, prompt="walks", key="walks",
                            source="chat", length_s=2.5, checks=[])
        table = {walk: {"action": "generated_walk", "clip": "imported_generated_walk"}}
        performer.tabled = lambda character: table
        performer.offer = lambda spec: (offered.append(spec), (True, None))[1]
        self.enterContext(patch.object(catalog, "action", lambda root, action_id: ({"id": action_id}, 2.5)))
        performer.stage = lambda: None
        play = lambda: performer.play_action("generated_walk", generation=4, trace_id="trace-1", group="g")  # noqa: E731
        play()
        self.assertEqual(offered, [], "no room for her way")
        self.assertFalse(performer.walks(package)["imported_generated_walk"][0]())
        performer.stage = lambda: {"x": 0, "depth": 0, "near": -3, "far": 3, "width": 9, "z0": 5, "least": 0.2}
        play()
        self.assertEqual(offered[0]["motion"], {"id": walk, "package": "pkg@1.0.0", "length_s": 2.5, "travels": True})
        fits, walks = performer.walks(package)["imported_generated_walk"]
        self.assertTrue(fits() and walks(performer.offer)["accepted"])

    def test_she_hurries_only_where_the_user_called_her(self):
        stage = {"x_m": 0, "depth_m": 0, "near_m": -3, "far_m": 3, "width_m": 9, "z0_m": 5, "least_m": 0.2}
        spatial = self.server.spatial
        spatial.set_capabilities("pkg", {"short_walk@stage": True})
        spatial.body_report({**base.BODY, "places": {**base.BODY["places"], "stage": stage}})
        offers = {"user": lambda walk: spatial.offer({**walk, "asked": True}), "herself": spatial.offer,
                  "program": lambda walk: spatial.offer_outside(walk, lambda *phase: None)}
        for who, offer in offers.items():
            with self.subTest(who):
                walk = move_spec("right", spatial.motion_stage(), self.server.turn_generation, spatial.trace_id(), {}, False)
                self.assertTrue(offer(walk)[0])
                self.assertEqual([b.get("hurry", False) for b in self.behaviors() if b["behavior_id"] == walk["behavior_id"]], [who == "user"])
                spatial.receipt({"behavior_id": walk["behavior_id"], "turn_generation": walk["turn_generation"], "at_ms": base.BODY["at_ms"],
                                 "phase": "completed"})

    def test_a_walking_motion_of_the_user_s_that_waits_for_her_walk_stays_undone_once_she_shall_stay_in_place(self):
        self.enterContext(patch("motion.performer.RECEIPT_WAIT", 0))
        stage = {"x_m": 0, "depth_m": 0, "near_m": -3, "far_m": 3, "width_m": 9, "z0_m": 5, "least_m": 0.2}
        body = {**base.BODY, "places": {**base.BODY["places"], "stage": stage}}
        for stay in (False, True):
            with self.subTest(stay=stay):
                performer, spatial = self.performer(), self.server.spatial
                spatial.body_report(None)
                spatial.set_switches({"stay_in_place": False})
                spatial.set_capabilities("pkg", {"short_walk@stage": True, "perform": True})
                spatial.body_report(body)
                performer.stage = spatial.motion_stage
                motion_id = f"gm-{int(stay):016x}"
                performer.tried.put(performer.tried.begin(performer.package), motion_id, b"{}", b"EFKEY001", {"path": [[0, 0], [1, 0]]},
                                    prompt="walks", key="walks", source="chat", length_s=2.5, checks=[])
                walk = move_spec("right", spatial.motion_stage(), self.server.turn_generation, spatial.trace_id(), {}, True)
                self.assertEqual(spatial.offer(walk), (True, None))
                receipt = {"behavior_id": walk["behavior_id"], "turn_generation": walk["turn_generation"], "at_ms": body["at_ms"]}
                spatial.receipt({**receipt, "phase": "running"})
                self.assertEqual(performer.play_kept(motion_id, self.server.turn_generation), {"accepted": True})
                sent = lambda: motion_id in [b["motion"]["id"] for b in self.behaviors() if "motion" in b]  # noqa: E731
                self.assertFalse(sent(), "it waits for the walk")
                spatial.set_switches({"stay_in_place": stay})
                spatial.receipt({**receipt, "phase": "completed"})
                self.assertEqual(sent(), not stay)


class LibraryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.performer()
        self.ids = seed(self.server.motion.tried, "a person waves", 2)

    def test_when_idle_she_does_a_motion_the_user_kept_the_one_longest_unused_first(self):
        performer, offered = self.performer(), []
        performer.generation = lambda: 1
        [made], [taken] = (seed(performer.tried, words, source=source, package=performer.package())
                           for words, source in (("waves", "chat"), ("spins", "capture")))
        def offer(spec):
            offered.append(spec["motion"]["id"])
            return True, None
        with patch("motion.performer.random.random", return_value=0.0):
            self.assertFalse(performer.play_favourite(offer), "nothing kept")
            for motion_id in (made, taken):
                performer.change(motion_id, {"kept": True})
            self.assertTrue(performer.play_favourite(offer))
            performer.tried.played(performer.package(), made)
            self.assertTrue(performer.play_favourite(offer))
            self.assertEqual(offered, [made, taken])
            with patch("motion.performer.plugins.on", return_value=False):
                self.assertFalse(performer.play_favourite(offer), "both features off")

    def test_delete_drops_it_from_disk(self):
        files = self.request("GET", f"/motions/{self.ids[0]}/files")[1]
        self.assertTrue(all(Path(files[part]).is_file() for part in ("meta", "keys")))
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (204, None))
        self.assertFalse(Path(files["meta"]).exists() or Path(files["keys"]).exists())
        self.assertEqual(self.fetch(f"/motions/{self.ids[0]}/meta")[0], 404)
        self.assertEqual(self.request("GET", f"/motions/{self.ids[0]}/files"), (404, {"error": "unknown_motion"}))
        self.assertEqual([row["id"] for row in self.request("GET", "/motions/library")[1]["motions"]], [self.ids[1]])
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (404, {"error": "unknown_motion"}))

    def test_a_motion_in_her_table_says_so_and_takes_no_recent_slot_until_it_leaves_it(self):
        performer, table = self.server.motion, {}
        performer.tabled = performer.tried.tabled = lambda character: table
        listed = lambda: {row["id"]: row["action"] for row in self.request("GET", "/motions/library")[1]["motions"]}  # noqa: E731
        self.assertEqual(listed(), dict.fromkeys(self.ids))
        table[self.ids[0]] = {"action": "generated_wave", "clip": "imported_generated_wave"}
        self.assertEqual(listed(), {self.ids[0]: "generated_wave", self.ids[1]: None})
        seed(performer.tried, "a person nods", LIBRARY_LOOSE)
        self.assertIn(self.ids[0], listed())
        self.assertNotIn(self.ids[1], listed())
        table.clear()
        seed(performer.tried, "a person nods")
        self.assertNotIn(self.ids[0], listed())

    def test_a_motion_on_its_way_into_her_table_is_not_dropped_by_the_ones_made_meanwhile(self):
        performer = self.server.motion
        listed = lambda: [row["id"] for row in self.request("GET", "/motions/library")[1]["motions"]]  # noqa: E731
        during = []

        def importing(*args, **kwargs):
            seed(performer.tried, "a person nods", LIBRARY_LOOSE)
            during.extend(listed())
            return subprocess.CompletedProcess([], 1, stdout="", stderr='{"ok": false, "reason": "bad"}')
        with patch("motion.performer.subprocess.run", side_effect=importing):
            self.assertFalse(performer.add_to_table(self.ids[0], self.state)["ok"])
        self.assertIn(self.ids[0], during)
        seed(performer.tried, "a person nods")
        self.assertNotIn(self.ids[0], listed(), "it did not get there")

    def test_a_new_name_changes_what_is_listed_and_not_the_words_she_finds_it_by(self):
        status, row = self.request("PUT", f"/motions/library/{self.ids[0]}", {"title": "挥手"})
        self.assertEqual((status, row["title"], row["prompt"]), (200, "挥手", "a person waves"))
        self.assertEqual(self.request("GET", "/motions/library")[1]["motions"][1]["title"], "挥手")

    def test_an_import_that_dies_before_its_result_line_answers_its_error_text_with_credentials_masked(self):
        stderr = "Traceback (most recent call last):\n  File \"motion_tool.py\", line 12\nValueError: api_key=dummy-private-motion-key-12345\n"
        with patch("motion.performer.subprocess.run",
                   return_value=subprocess.CompletedProcess([], 1, stdout="", stderr=stderr)):
            added = self.server.motion.add_to_table(self.ids[0], self.state)
        self.assertEqual(added["reason"], "internal")
        self.assertNotIn("dummy-private-motion-key-12345", added["detail"])
        self.assertIn("Traceback (most recent call last):", added["detail"])
        self.assertIn("ValueError: api_key=", added["detail"])
