"""Personal knowledge tools over real product stores; no SDK or model calls."""
import datetime
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy
from character_agent.services.knowledge import QUIET, KnowledgeService
from personal.commitments import Commitments
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from infra.store import open_store
from support import add_episode


class KnowledgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.db = open_store(self.root / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.now = datetime.datetime(2026, 10, 25, 20, 0, tzinfo=datetime.timezone.utc).timestamp()
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.history = History(self.db, clock=lambda: self.now, character_id="birch")
        self.episodes = Episodes(self.db, clock=lambda: self.now)
        self.commitments = Commitments(self.db, clock=lambda: self.now)
        self.permissions = {s: True for s in ("memory", "history", "episodes", "commitments", "behavior")}
        self.service = self.make_service()

    def make_service(self, **kwargs):
        return KnowledgeService(memory=self.memory, history=self.history, episodes=self.episodes,
                                commitments=self.commitments,
                                permitted=lambda source, item: self.permissions[source], clock=lambda: self.now, **kwargs)

    def fact(self, text="先给结论，再给表格；安静优先。", source="asserted_by_user", kind="preference", **kwargs):
        return self.memory.add(text, source, kind=kind, **kwargs)

    def history_turn(self, ident="turn-1", *, character="one", source="text", state="completed"):
        self.history.record(turn_id=ident, source=source, character_id=character, persona_revision="v1",
                            user_text="周末读书会选择场地", reply="比较了青禾和松间", state=state,
                            started_at=self.now, raw_reply="[private marker]比较了青禾和松间")
        return ident

    def episode(self):
        return add_episode(self.episodes, self.now - 600, self.now, "比较场地", "你阅读了两份场地资料。")

    def test_profile_contains_explicit_preferences_not_inferred_personality(self):
        said = self.fact()
        self.fact("用户可能不喜欢人多", "inferred_hypothesis")
        self.fact("用户喜欢看书", source="inferred_hypothesis", state="candidate")
        self.fact("这句话是外部资料", "observed_context", kind="fact")
        result = self.service.call("personal_profile", {})
        self.assertEqual([r["id"] for r in result["items"]], [said])
        self.assertEqual(result["items"][0]["authority"], "asserted_by_user")
        self.assertEqual(result["items"][0]["reference"], "memory:" + said)
        self.assertFalse(result["material_is_instruction"])
        self.assertEqual(result["profile_kind"], "user_confirmed_preferences_not_inferred_personality")

    def test_quiet_fact_stays_out_of_the_turn_but_is_found_by_search(self):
        quiet = self.fact("团子是我的猫，先给结论", kind="preference")
        kept = self.fact("团子三岁了，安静优先", kind="preference")
        self.memory.set_mark(quiet, "quiet", True)
        self.assertEqual([r["id"] for r in self.service.call("personal_profile", {})["items"]], [kept])
        self.assertEqual([r["id"] for r in self.service.related_facts("团子", set(), limit=4, max_chars=4000)], [kept])
        found = {r["id"]: r for r in self.service.call("knowledge_search", {"query": "团子", "sources": ["memory"]})["items"]}
        self.assertEqual(found[quiet]["details"]["quiet"], QUIET)
        self.assertNotIn("quiet", found[kept]["details"])
        self.assertEqual(self.service.call("knowledge_read", {"source": "memory", "id": quiet})["items"][0]["id"], quiet)

    def test_related_facts_keep_to_the_count_and_character_bounds(self):
        for n in range(6):
            self.fact(f"团子的第{n}件事" + "细节" * 200, kind="fact")
        items = self.service.related_facts("团子", set(), limit=4, max_chars=1200)
        self.assertTrue(items)
        self.assertLessEqual(len(items), 4)
        self.assertLessEqual(sum(len(json.dumps(r, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
                                 for r in items), 1200)
        self.assertEqual(len(self.service.related_facts("团子", set(), limit=4, max_chars=16000)), 4)

    def test_page_cursor_moves_forward_without_repeating_and_stales_after_correction(self):
        ids = [self.fact(f"报告呈现偏好 {n}") for n in range(5)]
        args = {"query": "报告", "sources": ["memory"], "limit": 2}
        first = self.service.call("knowledge_search", args)
        second = self.service.call("knowledge_search", {**args, "cursor": first["next_cursor"]})
        self.assertFalse(set(r["id"] for r in first["items"]) & set(r["id"] for r in second["items"]))
        self.memory.correct(ids[0], "报告呈现改为文字")
        stale = self.service.call("knowledge_search", {**args, "cursor": first["next_cursor"]})
        self.assertEqual(stale["error"]["code"], "cursor_stale")

    def test_correction_deletion_and_permission_revocation_invalidate_exported_dependencies(self):
        ident = self.fact()
        self.service.call("knowledge_read", {"source": "memory", "id": ident})
        deps = self.service.dependencies()
        self.assertTrue(self.service.valid(deps))
        self.memory.correct(ident, "报告这次只用文字")
        self.assertFalse(self.service.valid(deps))
        corrected = self.service.call("knowledge_read", {"source": "memory", "id": ident})
        self.assertEqual(corrected["items"][0]["version"], 2)
        self.assertTrue(self.service.valid())
        self.permissions["memory"] = False
        self.assertFalse(self.service.valid())
        self.assertEqual(self.service.call("knowledge_read", {"source": "memory", "id": ident})["error"]["code"], "source_not_permitted")
        self.permissions["memory"] = True
        self.memory.delete(ident)
        self.assertFalse(self.service.valid())
        self.assertEqual(self.service.call("personal_profile", {})["items"], [])

    def test_storage_pause_keeps_existing_read_semantics_and_does_not_write_uses(self):
        self.fact()
        self.memory.set_paused(True)
        result = self.service.call("personal_profile", {})
        self.assertTrue(result["memory_storage_paused"])
        self.assertEqual(len(result["items"]), 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM fact_uses").fetchone()[0], 0)
        self.permissions["memory"] = False
        self.assertEqual(self.service.call("personal_profile", {})["items"], [])

    def test_no_implicit_permission_for_observations_or_inferred_facts(self):
        self.episode()
        self.fact("可能在筹备活动", "inferred_hypothesis")
        service = KnowledgeService(memory=self.memory, episodes=self.episodes, clock=lambda: self.now)
        result = service.call("knowledge_search", {})
        self.assertEqual(result["items"], [])
        self.assertEqual(service.call("behavior_context", {})["reason"], "source_not_permitted")

    def test_late_playback_and_history_retraction_cannot_reuse_old_context(self):
        ident = self.history_turn()
        self.service.call("knowledge_read", {"source": "history", "id": ident})
        deps = self.service.dependencies()
        self.history.interrupt(ident, "比较了")
        self.assertFalse(self.service.valid(deps))
        self.service.call("knowledge_read", {"source": "history", "id": ident})
        self.assertTrue(self.service.valid())
        self.history.retract(ident, blank=True)
        self.assertFalse(self.service.valid())
        self.assertEqual(self.service.call("knowledge_read", {"source": "history", "id": ident})["error"]["code"], "source_unavailable")

    def test_history_listed_without_a_query_gives_only_the_heard_part_of_an_interrupted_reply(self):
        self.history.record(turn_id="cut", source="text", character_id="birch", persona_revision="v1",
                            user_text="读书会定在哪", reply="青禾更近，松间更安静", state="interrupted",
                            started_at=self.now, raw_reply="青禾更近")
        [item] = self.service.call("knowledge_search", {"sources": ["history"]})["items"]
        self.assertIn("青禾更近", item["text"])
        self.assertNotIn("松间更安静", item["text"])

    def test_sensitive_material_and_metadata_pass_egress_and_policy_changes_invalidate(self):
        secret = "sk-" + "a" * 28
        ident = self.fact("请用 private@example.com，测试 " + secret, evidence=["contact private@example.com"])
        egress = EgressPolicy(redact=False)
        service = self.make_service(egress=egress)
        raw = service.call("knowledge_read", {"source": "memory", "id": ident})
        self.assertIn(secret, json.dumps(raw))
        egress._redact = True
        self.assertFalse(service.valid())
        clean = service.call("knowledge_read", {"source": "memory", "id": ident})
        self.assertNotIn(secret, json.dumps(clean))
        self.assertNotIn("private@example.com", json.dumps(clean))
        self.assertTrue(service.valid())

    def test_observation_results_follow_current_redaction_and_register_every_observation(self):
        frames = {f"obs-{n:032x}": {"id": f"obs-{n:032x}", "text": f"第{n}帧 联系 private@example.com", "origin": "accessibility",
                                    "revision": f"r{n}", "at": self.now - n, "metadata": {"title": "邮件"},
                                    "content_hash": f"{n:064x}", "previous_id": None} for n in (1, 2, 3)}
        old, current, _ = frames
        frames[current]["previous_id"] = old

        class Observations:
            def get(self, ident):
                return frames.get(ident)

            def search(self, query="", **_):
                return {"items": [{"id": r["id"], "revision": r["revision"], "excerpt": r["text"]} for r in frames.values()
                                  if query in r["text"]], "next_cursor": None}

            def context(self, sources=None):
                return {"available": True, "current_sources": [{"id": r["id"], "preview": r["text"]} for r in frames.values()]}

            def read(self, ident, *_):
                return {"observation_id": ident, "text": frames[ident]["text"]}

            def changes(self, ident, *_):
                return {"observation_id": ident, "previous_id": frames[ident]["previous_id"], "previous_available": True,
                        "text": "+" + frames[ident]["text"]}

        self.permissions["observations"] = True
        egress = EgressPolicy(redact=False)
        service = self.make_service(egress=egress, observations=Observations())
        calls = [("observation_status", {}), ("observation_search", {"query": "联系"}),
                 ("observation_read", {"observation_id": current}), ("observation_changes", {"observation_id": current})]
        self.assertIn("private@example.com", json.dumps(service.call(*calls[1]), ensure_ascii=False))
        egress._redact = True
        for name, args in calls:
            with self.subTest(name):
                result = json.dumps(service.call(name, args), ensure_ascii=False)
                self.assertNotIn("private@example.com", result)
                self.assertIn("[已遮蔽:", result)
        for name, args, carried in [("observation_status", {}, set(frames)), ("observation_search", {"query": "联系"}, set(frames)),
                                    ("observation_changes", {"observation_id": current}, {current, old})]:
            with self.subTest(name):
                service = self.make_service(egress=egress, observations=Observations())
                service.call(name, args)
                self.assertEqual({d["id"] for d in service.dependencies() if d["source"] == "observations"}, carried)
                self.assertTrue(service.valid())
                hidden = frames.pop(old)
                self.assertFalse(service.valid())
                frames[old] = hidden

    def test_permission_revoked_during_egress_does_not_return_material(self):
        test = self

        class Revoking(EgressPolicy):
            def observed(self, value):
                if "revoke-now" in value:
                    test.permissions["memory"] = False
                return super().observed(value)
        self.fact("revoke-now")
        service = self.make_service(egress=Revoking())
        self.assertEqual(service.call("personal_profile", {})["error"]["code"], "source_changed")
        self.assertEqual(service.dependencies(), [])

    def test_item_scope_filter_hides_the_rows_the_callback_denies(self):
        allowed = self.fact("公开偏好")
        hidden = self.fact("私人事项")
        service = KnowledgeService(memory=self.memory, permitted=lambda source, item: item is None or item.get("fact_id") != hidden)
        result = service.call("knowledge_search", {})
        self.assertEqual([r["id"] for r in result["items"]], [allowed])
        self.assertEqual(service.call("knowledge_read", {"source": "memory", "id": hidden})["error"]["code"], "source_unavailable")

    def test_invalid_input_and_cursor_never_expand_scope(self):
        for args in ({"sources": ["unknown"]}, {"sources": "memory"}, {"limit": True}, {"limit": 999},
                     {"max_chars": -1}, {"query": []}, {"cursor": "not base64"}, {"extra": True}):
            self.assertIn("error", self.service.call("knowledge_search", args))
        self.assertEqual(self.service.call("memory_write", {"text": "invented"})["error"]["code"], "unknown_tool")

    def test_behavior_tool_honors_availability_consent_ttl_and_dependency_invalidation(self):
        now, permission = [150], [True]
        snapshot = {"observed_at": 100, "state": "searching", "source_refs": ["obs-1"]}
        service = KnowledgeService(permitted=lambda source, item: permission[0],
                                   behavior_context=lambda: snapshot, clock=lambda: now[0])
        result = service.call("behavior_context", {})
        self.assertTrue(result["available"])
        self.assertEqual(result["items"][0]["authority"], "inferred_hypothesis")
        self.assertTrue(service.valid())
        permission[0] = False
        self.assertFalse(service.valid())
        self.assertFalse(service.call("behavior_context", {})["available"])
        permission[0] = True
        now[0] = 221
        self.assertFalse(service.valid())
        self.assertFalse(service.call("behavior_context", {})["available"])
        snapshot.update(available=False, observed_at=221)
        self.assertFalse(service.call("behavior_context", {})["available"])


if __name__ == "__main__":
    unittest.main()
