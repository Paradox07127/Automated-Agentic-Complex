"""Her motion library: generated motions kept per character and package version, reused by their prompt's key, and
GET/PUT/DELETE /motions/library and POST /motions/library/<id>/play and /table."""
import importlib.util
import json
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from infra import plugins  # noqa: E402
from motion.performer import LIBRARY_KEPT, LIBRARY_LOOSE, TriedStore, prompt_key  # noqa: E402
import test_motion_performer as base  # noqa: E402

PACKAGE = ("pkg", "1.0.0")  # base.fixture_package of state/pkg


def full_row(motion_id, created, kept=False):
    """An index.json row with every field."""
    return {"id": motion_id, "prompt": "waves", "key": "waves", "source": "chat", "length_s": 2.0, "checks": [],
            "created": created, "played": None, "plays": 0, "kept": kept}


def seed(store, prompt, count=1, source="chat", package=PACKAGE):
    """count rows of prompt put in store; their ids, oldest first."""
    ids = []
    for _ in range(count):
        motion_id = "gm-" + secrets.token_hex(8)
        store.put(package, motion_id, json.dumps({"name": motion_id, "length": 2.5}).encode(), b"EFKEY001",
                  prompt=prompt, source=source, length_s=2.5, checks=[])
        ids.append(motion_id)
    return ids


class PromptKeyTest(unittest.TestCase):
    def test_the_key_is_lowercase_words_without_punctuation_or_a_leading_subject(self):
        self.assertEqual(prompt_key("A person waves, happily!"), "waves happily")
        self.assertEqual(prompt_key("  She   BOWS slightly. "), "bows slightly")
        self.assertEqual(prompt_key("Her head tilts to the right-hand side"), "head tilts to the right hand side")
        self.assertEqual(prompt_key("waves happily"), "waves happily")
        self.assertEqual(prompt_key("a personal wave"), "a personal wave")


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

    def test_a_row_carries_its_prompt_key_source_and_counts(self):
        [motion_id] = seed(self.store, "A person waves.", source="try")
        [row] = self.index()
        self.assertEqual({k: v for k, v in row.items() if k != "created"},
                         {"id": motion_id, "prompt": "A person waves.", "key": "waves", "source": "try",
                          "length_s": 2.5, "checks": [], "played": None, "plays": 0, "kept": False})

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

    def test_unkeeping_a_row_trims_the_loose_rows_to_the_limit(self):
        ids = seed(self.store, "waves", LIBRARY_LOOSE)
        rows = self.index()
        for at, row in enumerate(rows):
            row["created"] = 1000.0 + at
        rows[0]["kept"] = True
        self.write_index(rows)
        ids += seed(self.store, "bows")
        self.assertEqual(len(self.index()), LIBRARY_LOOSE + 1)
        self.store.keep(PACKAGE, ids[0], False)  # 11 loose: the oldest made goes
        self.assertEqual([row["id"] for row in self.index()], ids[1:])
        self.assertFalse((self.root / "pkg" / "1.0.0" / ids[0]).exists())

    def test_the_first_read_in_a_process_trims_what_an_older_agentd_left(self):
        self.write_index([full_row(f"gm-{i:016x}", float(i), i == 0) for i in range(LIBRARY_LOOSE + 3)])
        rows = TriedStore(self.root).rows(PACKAGE)
        self.assertEqual([row["id"] for row in rows], ["gm-0000000000000000"]
                         + [f"gm-{i:016x}" for i in range(3, LIBRARY_LOOSE + 3)])
        self.assertEqual(len(self.index()), LIBRARY_LOOSE + 1)

    def test_a_put_drops_the_loose_rows_of_her_other_package_versions(self):
        old = seed(self.store, "waves", 2, package=("pkg", "0.9.0"))
        self.store.keep(("pkg", "0.9.0"), old[0], True)
        seed(self.store, "bows")
        self.assertEqual([row["id"] for row in self.store.rows(("pkg", "0.9.0"))], [old[0]])
        self.assertFalse((self.root / "pkg" / "0.9.0" / old[1]).exists())

    def test_keeping_past_the_kept_limit_is_refused(self):
        self.write_index([full_row(f"gm-{i:016x}", float(i), True) for i in range(LIBRARY_KEPT)]
                         + [full_row("gm-ffffffffffffffff", 1.0)])
        self.assertEqual(self.store.keep(PACKAGE, "gm-ffffffffffffffff", True), (None, "library_full"))
        row, problem = self.store.keep(PACKAGE, "gm-0000000000000000", False)
        self.assertEqual((row["kept"], problem), (False, None))
        self.assertEqual(self.store.keep(PACKAGE, "gm-ffffffffffffffff", True)[0]["kept"], True)
        self.assertEqual(self.store.keep(PACKAGE, "gm-1111111111111111", True), (None, "unknown_motion"))

    def test_an_index_with_a_row_short_of_a_field_reads_as_empty(self):
        clip = self.root / "pkg" / "1.0.0" / "gm-00000000000000aa"
        clip.mkdir(parents=True)
        (clip / "meta.json").write_text(json.dumps({"length": 2.5}), encoding="utf-8")
        (clip / "keys.bin").write_bytes(b"EFKEY001")
        short = full_row("gm-00000000000000aa", 12.0)
        del short["checks"]
        self.write_index([full_row("gm-00000000000000bb", 11.0), short])
        self.assertEqual(self.store.rows(PACKAGE), [])
        self.assertIsNone(self.store.choose(PACKAGE, "waves"))
        self.assertIsNone(self.store.get(PACKAGE, "gm-00000000000000aa"))

    def test_choose_takes_the_variant_played_longest_ago(self):
        ids = seed(self.store, "a person waves", 3)
        self.store.played(PACKAGE, ids[0])
        self.store.played(PACKAGE, ids[1])
        row, count = self.store.choose(PACKAGE, "waves")
        self.assertEqual((row["id"], count), (ids[2], 3))
        self.store.played(PACKAGE, ids[2])
        self.assertEqual(self.store.choose(PACKAGE, "waves")[0]["id"], ids[0])
        self.assertEqual(self.store.rows(PACKAGE)[0]["plays"], 1)


class ReuseTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def test_a_known_prompt_plays_its_kept_motion_without_the_service(self):
        performer = self.performer()
        ids = seed(performer.tried, "a person waves happily", 3)
        performer.start("She waves, happily!", 3.0, 4, "trace-1")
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

    def test_an_unknown_prompt_is_generated_and_kept_for_chat(self):
        performer = self.performer()
        performer.start("A person bows slightly.", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][0], "motion.published")
        self.assertNotIn("cached", self.traced[0][2])
        [row] = performer.tried.rows(PACKAGE)
        self.assertEqual((row["id"], row["prompt"], row["key"], row["source"], row["length_s"], row["checks"]),
                         (self.behaviors()[0]["motion"]["id"], "A person bows slightly.", "bows slightly", "chat", 3.0, []))

    def test_a_reused_motion_counts_its_play_once_the_renderer_runs_it(self):
        performer = self.performer()
        [motion_id] = seed(performer.tried, "a person waves happily")
        performer.start("She waves, happily!", 3.0, 4, "trace-1")
        [behavior] = self.behaviors()
        self.assertEqual(performer.tried.rows(PACKAGE)[0]["plays"], 0)
        self.receipt(behavior, "prepared")
        self.receipt(behavior, "running")
        [row] = [r for r in performer.tried.rows(PACKAGE) if r["id"] == motion_id]
        self.assertEqual(row["plays"], 1)

    def test_a_generated_motion_counts_its_play_once_the_renderer_runs_it(self):
        performer = self.performer()
        performer.start("A person bows slightly.", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.traced))
        [row] = performer.tried.rows(PACKAGE)
        self.assertEqual((row["plays"], row["played"]), (0, None))
        [behavior] = self.behaviors()
        self.receipt(behavior, "rejected", "busy")
        self.assertEqual(performer.tried.rows(PACKAGE)[0]["plays"], 0)
        performer.start("A person bows deeply.", 3.0, 4, "trace-2")
        self.assertTrue(base.wait_for(lambda: len(self.traced) == 2))
        second = self.behaviors()[1]
        self.receipt(second, "running")
        self.assertEqual([row["plays"] for row in performer.tried.rows(PACKAGE)], [0, 1])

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
        performer.start("A person bows slightly.", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: not performer.generating()))
        performer.start("A person bows deeply.", 3.0, 4, "trace-2")
        self.assertTrue(base.wait_for(lambda: len(self.traced) == 2))
        self.assertEqual([(kind, trace_id) for kind, trace_id, _ in self.traced],
                         [("motion.published", "trace-1"), ("motion.published", "trace-2")])

    def test_a_try_that_fails_the_checks_is_never_reused_but_plays_by_hand(self):
        performer = self.performer()
        performer._retarget = type("Retarget", (base.FakeRetarget,),
                                   {"quality": {**base.FakeRetarget.quality, "removed_travel_m": 0.8}})
        tried = performer.try_motion("A person waves.", 3.0)["id"]
        performer.start("A person waves.", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertEqual([b["motion"]["id"] for b in self.behaviors()], [])
        self.assertNotIn("cached", self.traced[0][2])
        self.assertEqual(self.request("POST", f"/motions/library/{tried}/play"), (200, {"accepted": True}))
        self.assertEqual([b["motion"]["id"] for b in self.behaviors()], [tried])

    def test_a_reused_row_outlives_the_variants_put_while_the_host_fetches_it(self):
        performer = self.performer()
        [reused] = seed(performer.tried, "a person waves happily")
        others = [seed(performer.tried, f"a person bows {n}")[0] for n in range(LIBRARY_LOOSE - 1)]
        performer.start("waves happily", 3.0, 4, "trace-1")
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
        performer.start("A person bows slightly.", 3.0, 4, "trace-1", False)
        self.assertTrue(base.wait_for(lambda: self.traced))
        self.assertEqual(performer.tried.rows(PACKAGE), [])

    def test_a_hit_with_few_variants_generates_one_more_in_the_background_without_playing_it(self):
        performer = self.performer()
        seed(performer.tried, "a person waves happily")
        performer.start("she waves happily", 3.0, 4, "trace-1")
        self.assertTrue(base.wait_for(lambda: len(performer.tried.rows(PACKAGE)) == 2))
        self.assertEqual([call[2] for call in self.client.calls], ["she waves happily"])
        self.assertEqual(len(self.behaviors()), 1)
        self.assertEqual([t[0] for t in self.traced], ["motion.published"])
        self.assertEqual(performer.tried.rows(PACKAGE)[1]["plays"], 0)

    def test_no_variant_while_the_plugin_is_off_the_service_is_down_or_has_no_url(self):
        cases = {"plugin_off": {}, "not_ready": {"ensurer": base.FakeEnsurer(self.clock, ready=False)},
                 "no_url": {"service_url": None}}
        for name, kwargs in cases.items():
            with self.subTest(name), patch.dict(plugins.resolved, {"motion_generation": name != "plugin_off"}):
                performer = self.performer(lambda: base.fixture_package(self.state / "pkg", name), **kwargs)
                seed(performer.tried, "a person waves happily", package=("pkg", name))
                self.traced.clear()
                performer.start("waves happily", 3.0, 4, "trace-1")
                self.assertEqual(self.traced[0][2]["cached"], True)
                threading.Event().wait(0.1)
                self.assertEqual(self.client.calls, [])
                self.assertEqual(len(performer.tried.rows(("pkg", name))), 1)

    def test_recent_prompts_keep_the_last_remembered_markers(self):
        performer = self.performer()
        for prompt in ("waves", "bows", "nods", "claps"):
            performer.start(prompt, 2.0, 4, "trace-1")
        performer.start("hidden", 2.0, 4, "trace-1", False)
        self.assertEqual(performer.recent_prompts(), ["bows", "nods", "claps"])

    def test_library_prompts_put_kept_then_most_played_first(self):
        performer = self.performer()
        seed(performer.tried, "waves")
        [bow] = seed(performer.tried, "bows")
        [nod] = seed(performer.tried, "nods")
        seed(performer.tried, "a person waves")  # the same key as the first
        performer.tried.played(PACKAGE, bow)
        performer.tried.keep(PACKAGE, nod, True)
        self.assertEqual(performer.library_prompts(), ["nods", "bows", "waves"])

    def test_library_prompts_leave_out_the_recent_markers(self):
        performer = self.performer()
        seed(performer.tried, "waves")
        seed(performer.tried, "bows")
        performer._recent.append("She waves!")  # the same key as the first
        self.assertEqual(performer.library_prompts(), ["bows"])

    def test_library_prompts_leave_out_a_motion_that_fails_the_checks(self):
        performer = self.performer()
        seed(performer.tried, "waves")
        performer.tried.put(PACKAGE, "gm-00000000000000aa", b"{}", b"EFKEY001", prompt="walks away", source="try",
                            length_s=2.5, checks=["travel"])
        self.assertEqual(performer.library_prompts(), ["waves"])

    def test_an_index_with_a_row_missing_a_field_plays_nothing(self):
        performer = self.performer()
        folder = performer.tried.root / "pkg" / "1.0.0"
        (folder / "gm-00000000000000aa").mkdir(parents=True)
        (folder / "gm-00000000000000aa" / "keys.bin").write_bytes(b"EFKEY001")
        (folder / "index.json").write_text(json.dumps([  # no length_s or checks, and no meta.json
            {"id": "gm-00000000000000aa", "prompt": "A person waves.", "key": "waves", "source": "try",
             "created": 12.0, "played": None, "plays": 0, "kept": True}]), encoding="utf-8")
        self.assertEqual(self.request("POST", "/motions/library/gm-00000000000000aa/play"),
                         (404, {"error": "unknown_motion"}))
        self.assertEqual(self.behaviors(), [])


class LibraryRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.performer()
        self.ids = seed(self.server.motion.tried, "a person waves", 2)

    def test_the_list_is_this_package_newest_first(self):
        status, reply = self.request("GET", "/motions/library")
        self.assertEqual(status, 200)
        self.assertEqual([row["id"] for row in reply["motions"]], self.ids[::-1])
        self.assertEqual(set(reply["motions"][0]), {"id", "prompt", "source", "length_s", "created", "plays", "kept"})
        self.assertEqual(reply["recent_limit"], LIBRARY_LOOSE)  # the slots of the rows not kept, which the page shows

    def test_put_keeps_a_motion_and_refuses_bad_bodies_unknown_ids_and_a_full_library(self):
        status, row = self.request("PUT", f"/motions/library/{self.ids[0]}", {"kept": True})
        self.assertEqual((status, row["id"], row["kept"]), (200, self.ids[0], True))
        self.assertEqual(self.request("PUT", f"/motions/library/{self.ids[0]}", {"kept": 1})[0], 400)
        self.assertEqual(self.request("PUT", "/motions/library/gm-0123456789abcdef", {"kept": True}),
                         (404, {"error": "unknown_motion"}))
        with patch("motion.performer.LIBRARY_KEPT", 1):
            self.assertEqual(self.request("PUT", f"/motions/library/{self.ids[1]}", {"kept": True}),
                             (409, {"error": "library_full"}))

    def test_delete_drops_it_from_disk_and_memory(self):
        self.server.motion.store.put(self.ids[0], b"{}", b"EFKEY001")
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (204, None))
        self.assertEqual(self.fetch(f"/motions/{self.ids[0]}/meta")[0], 404)
        self.assertEqual([row["id"] for row in self.request("GET", "/motions/library")[1]["motions"]], [self.ids[1]])
        self.assertEqual(self.request("DELETE", f"/motions/library/{self.ids[0]}"), (404, {"error": "unknown_motion"}))

    def test_play_offers_it_as_the_users_perform(self):
        self.assertEqual(self.request("POST", f"/motions/library/{self.ids[1]}/play"), (200, {"accepted": True}))
        [behavior] = self.behaviors()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((behavior["type"], behavior["trigger"]["source"], behavior["motion"]),
                         ("perform", "user", {"id": self.ids[1], "package": "pkg@1.0.0", "length_s": 2.5}))
        self.assertEqual(self.request("POST", "/motions/library/gm-0123456789abcdef/play"),
                         (404, {"error": "unknown_motion"}))
        self.server.motion.offer = lambda spec: (False, "busy")
        self.assertEqual(self.request("POST", f"/motions/library/{self.ids[0]}/play"),
                         (200, {"accepted": False, "reason": "busy"}))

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

    def test_the_library_routes_answer_no_motion_without_a_performer(self):
        self.server.motion = None
        for method, path in (("GET", "/motions/library"), ("DELETE", f"/motions/library/{self.ids[0]}"),
                             ("POST", f"/motions/library/{self.ids[0]}/play")):
            self.assertEqual(self.request(method, path), (503, {"error": "no_motion"}))


@unittest.skipUnless(importlib.util.find_spec("numpy"), "the importer needs numpy; run with .local/venvs/pipeline/bin/python3")
class LibraryTableTest(base.MotionCase):
    """POST /motions/library/<id>/table runs motion_tool's import on an installed character's rig."""
    def setUp(self):
        super().setUp()
        repo = Path(__file__).resolve().parents[3]
        sys.path[:0] = [str(repo / "characters/packaging"), str(repo / "characters"), str(repo / "characters/Tests/Python")]
        import numpy as np
        from agentic_complex_build.import_vmd import encode_clip
        from brain.characters import Repository
        from character_library import Library, read_json
        from support import pack
        from test_motion_tool import motion_fixture
        from test_vmd_import import authored_rig
        rig = authored_rig()
        motion_fixture(self.state / "package", rig=rig)
        self.library = Library(self.state / "library")
        self.library.install(pack(self.state / "package"))
        self.server.characters = Repository(self.library.root / "current.json")
        self.performer(package=lambda: self.library.package("fixture"))
        # Her clip as live_motion writes it: the head turns over 1 s, every other node at its rest.
        q = np.tile([node["rotation"] for node in rig["nodes"]], (31, 1, 1)).astype(float)
        t = np.tile([node["position"] for node in rig["nodes"]], (31, 1, 1)).astype(float)
        self.head = next(node["index"] for node in rig["nodes"] if node["path"] == "Bip001_Head")
        self.turn = [float(np.sin(a)) for a in np.linspace(0, .3, 31)]
        q[:, self.head] = [[0, y, 0, (1 - y * y) ** .5] for y in self.turn]
        meta, keys = encode_clip(rig, "gm-0123456789abcdef", q, t, 30, {"kind": "generated-soma-retargeted-linear-samples"})
        self.id = "gm-0123456789abcdef"
        self.server.motion.tried.put(("fixture", self.library.package("fixture").version), self.id, json.dumps(meta).encode(),
                                     keys, prompt="a person turns her head", source="try", length_s=1.0, checks=[])
        self.read_json, self.np = read_json, np

    def test_a_library_motion_joins_the_motion_table_once(self):
        status, reply = self.request("POST", f"/motions/library/{self.id}/table")
        self.assertEqual(status, 200, reply)
        self.assertEqual((reply["format"], reply["action"]["title"], reply["action"]["duration_s"]),
                         ("generated", "a person turns her head", 1.0))
        package = self.library.package("fixture")
        actions = self.read_json(package.root / "animation/actions.json")
        row = next(row for row in actions["actions"] if row["id"] == reply["action"]["id"])
        self.assertEqual((row["name"], row["clips"]), ("a person turns her head", [reply["action"]["clip"]]))
        archive = self.read_json(package.root / "actor/manifest.json")
        clip = self.read_json(package.root / next(c["file"] for c in archive["clips"] if c["name"] == reply["action"]["clip"]))
        # 编排 reads a clip's origin from its kind: this one is generated.
        self.assertEqual(clip["curve_provenance"]["kind"], "generated-soma-retargeted-linear-samples")
        keys = (package.root / clip["keys"]["file"]).read_bytes()
        [turn] = [c for c in clip["curves"] if (c["node"], c["attribute"], c["component"]) == (self.head, "rotation", 1)]
        values = self.np.frombuffer(keys, self.np.dtype([("t", "<f4"), ("v", "<f4"), ("pad", "<f4", 5)]), turn["count"], turn["offset"])["v"]
        self.assertTrue(self.np.allclose(values, self.turn, atol=1e-6))
        self.assertEqual(self.request("POST", f"/motions/library/{self.id}/table")[1]["error"], "already_imported")
        self.assertEqual(self.request("POST", "/motions/library/gm-fedcba9876543210/table"), (404, {"error": "unknown_motion"}))


if __name__ == "__main__":
    unittest.main()
