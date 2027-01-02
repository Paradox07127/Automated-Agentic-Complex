"""Personal knowledge tools over real product stores; no SDK or model calls."""
import datetime
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy

from support import add_episode

from brain.egress import EgressPolicy
from brain.lorebook import Lorebook
from character_agent.runtime import _added_lines
from character_agent.services.knowledge import KNOWN_CHARS, NOTED_NOTE, SAID_NOTE, KnowledgeService
from character_agent.services.memory_service import MemoryTurn
from personal import meaning
from personal.timed import Timed
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from personal.worklog import WorkLog
from infra.store import open_store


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
        self.timed = Timed(self.db, clock=lambda: self.now)
        self.permissions = {s: True for s in ("memory", "history", "episodes", "timed", "behavior")}
        self.service = self.make_service()

    def make_service(self, **kwargs):
        return KnowledgeService(memory=self.memory, history=self.history, episodes=self.episodes,
                                timed=self.timed,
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

    def test_a_deletion_or_a_revoked_permission_invalidates_what_was_read_and_a_new_version_does_not(self):
        ident = self.fact()
        self.service.call("knowledge_read", {"source": "memory", "id": ident})
        deps = self.service.dependencies()
        self.assertTrue(self.service.valid(deps))
        self.memory.correct(ident, "报告这次只用文字")
        self.assertTrue(self.service.valid(deps))
        corrected = self.service.call("knowledge_read", {"source": "memory", "id": ident})
        self.assertEqual(corrected["version"], 2)
        self.assertTrue(self.service.valid())
        self.permissions["memory"] = False
        self.assertFalse(self.service.valid())
        self.assertEqual(self.service.call("knowledge_read", {"source": "memory", "id": ident})["error"]["code"], "source_not_permitted")
        self.permissions["memory"] = True
        self.memory.delete(ident)
        self.assertFalse(self.service.valid())
        self.assertEqual((self.service.known(), self.service.facts()), ("", []))

    def test_the_instructions_list_the_newest_facts_apart_by_who_said_them_and_none_the_user_silenced(self):
        said, noted = self.fact("喜欢绿茶"), self.fact("可能在筹备活动", "inferred_hypothesis")
        self.memory.set_quiet(self.fact("不想聊工作"), True)
        for n in range(2):
            self.now += 60
            self.fact(f"{n}" + "长" * (KNOWN_CHARS // 2 - 20))
        known = self.service.known()
        first, second = known.split(NOTED_NOTE)
        self.assertLess(first.index("\n- 1长"), first.index("\n- 0长"))
        self.assertTrue(first.startswith(SAID_NOTE) and first.rstrip().endswith("- 喜欢绿茶"))
        self.assertEqual(second, "\n- 可能在筹备活动")
        self.assertLessEqual({said, noted}, self.service.fact_ids())
        self.fact("最新的" + "长" * 30)
        self.assertNotIn("喜欢绿茶", self.make_service().known())  # the oldest make room
        self.assertNotIn("不想聊工作", known)

    def test_a_full_list_of_facts_seldom_drops_one_so_the_chat_session_goes_on(self):
        restarts, last = 0, ""
        for n in range(130):
            self.now += 60
            self.fact(f"{n:03d}" + "长" * 57)
            known = self.make_service().known()
            restarts += n > 0 and _added_lines(last, known) is None
            self.assertLessEqual(len(known), KNOWN_CHARS + 1000)
            last = known
        self.assertLessEqual(restarts, 2)

    def test_no_implicit_permission_for_observations_or_inferred_facts(self):
        self.episode()
        self.fact("可能在筹备活动", "inferred_hypothesis")
        service = KnowledgeService(memory=self.memory, episodes=self.episodes, clock=lambda: self.now)
        for args in ({}, {"sources": ["behavior", "task_context", "observations"]}):
            self.assertEqual(service.call("knowledge_search", args)["items"], [])

    def test_a_retracted_line_cannot_be_reused_and_a_cut_one_can(self):
        ident = self.history_turn()
        self.service.call("knowledge_read", {"source": "history", "id": ident})
        deps = self.service.dependencies()
        self.history.interrupt(ident, "比较了")
        self.assertTrue(self.service.valid(deps))
        self.history.retract(ident)
        self.assertFalse(self.service.valid())
        self.assertEqual(self.service.call("knowledge_read", {"source": "history", "id": ident})["error"]["code"], "source_unavailable")

    def test_sensitive_material_and_metadata_pass_egress_and_policy_changes_invalidate(self):
        secret = "sk-" + "a" * 28
        ident = self.fact("请用 private@example.com，测试 " + secret, "inferred_hypothesis", evidence=["contact private@example.com"])
        egress = EgressPolicy(redact=False)
        service = self.make_service(egress=egress)
        raw = service.call("knowledge_read", {"source": "memory", "id": ident})
        self.assertIn(secret, json.dumps(raw))
        egress.masks = True
        self.assertFalse(service.valid())
        clean = service.call("knowledge_read", {"source": "memory", "id": ident})
        self.assertNotIn(secret, json.dumps(clean))
        self.assertNotIn("private@example.com", json.dumps(clean))
        self.assertTrue(service.valid())

    def test_a_number_the_user_told_her_reaches_her_and_one_from_elsewhere_or_a_key_does_not(self):
        secret = "sk-" + "a" * 28
        for said, text, quote, given in (
                ("记住我的手机号 138 1234 5678，密钥 " + secret, "用户的手机号是 13812345678，密钥 " + secret, "我的手机号 138 1234 5678", "13812345678"),
                ("记住我的邮箱 Lin@example.com", "用户的邮箱是 lin@example.com", "我的邮箱 Lin@example.com", "lin@example.com"),
                ("记住屏幕上那个客服电话", "客服电话是 13987654321", "屏幕上那个客服电话", None)):
            with self.subTest(text):
                turn = MemoryTurn(self.memory, "run", said, "one")
                turn.open(lambda: True)
                ident = turn.call("memory_propose", {"operation": "add", "text": text, "evidence_quote": quote})["fact_id"]
                service = self.make_service()
                for shown in (service.known(), service.call("knowledge_read", {"source": "memory", "id": ident})["text"],
                              json.dumps(service.call("knowledge_search", {"query": text[:6]}), ensure_ascii=False)):
                    self.assertNotIn(secret, shown)
                    self.assertIn(given or "客服电话是 [已遮蔽:电话]", shown)
                self.assertNotIn("13987654321", service.known())

    def test_observation_results_follow_current_redaction_and_register_every_observation(self):
        frames = {f"obs-{n:032x}": {"id": f"obs-{n:032x}", "text": f"第{n}帧 联系 private@example.com", "origin": "accessibility",
                                    "revision": f"r{n}", "at": self.now - n, "requires": ["window_text"], "metadata": {"title": "邮件"},
                                    "content_hash": f"{n:064x}", "previous_id": None} for n in (1, 2, 3)}
        old, current, _ = frames
        frames[current]["previous_id"] = old

        class Observations:
            def get(self, ident):
                return frames.get(ident)

            def aged_out(self, dependency):
                return False

            def search(self, query):
                return {"items": [{"id": r["id"], "excerpt": r["text"]} for r in frames.values() if query in r["text"]]}

            def changes(self, observation_id, **_):
                return {"observation_id": observation_id, "previous_id": frames[observation_id]["previous_id"],
                        "previous_available": True, "text": "+" + frames[observation_id]["text"]}

        self.permissions["observations"] = True
        egress = EgressPolicy(redact=False)
        service = self.make_service(egress=egress, observations=Observations())
        search = {"query": "联系", "sources": ["observations"]}
        calls = [("knowledge_search", search), ("knowledge_read", {"source": "observations", "id": current}),
                 ("observation_changes", {"observation_id": current})]
        self.assertIn("private@example.com", json.dumps(service.call(*calls[0]), ensure_ascii=False))
        egress.masks = True
        for name, args in calls:
            with self.subTest(name):
                result = json.dumps(service.call(name, args), ensure_ascii=False)
                self.assertNotIn("private@example.com", result)
                self.assertIn("[已遮蔽:", result)
        for name, args, carried in [("knowledge_search", search, set(frames)),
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
        self.fact("revoke-now", "inferred_hypothesis")
        service = self.make_service(egress=Revoking())
        self.assertEqual(service.call("knowledge_search", {})["error"]["code"], "source_changed")
        self.assertEqual(service.dependencies(), [])

    def test_item_scope_filter_hides_the_rows_the_callback_denies(self):
        allowed = self.fact("公开偏好")
        hidden = self.fact("私人事项")
        service = KnowledgeService(memory=self.memory, permitted=lambda source, item: item is None or item.get("fact_id") != hidden)
        result = service.call("knowledge_search", {})
        self.assertEqual([r["id"] for r in result["items"]], [allowed])
        self.assertEqual(service.call("knowledge_read", {"source": "memory", "id": hidden})["error"]["code"], "source_unavailable")

    def test_an_item_of_any_source_is_read_by_its_id_until_it_is_deleted_and_never_when_it_is_not_for_her(self):
        """Both ways: a tool call, and the check whether what an earlier run read is still there."""
        today = datetime.date.fromtimestamp(self.now)
        worklog = WorkLog(self.db, lambda: "one", clock=lambda: self.now)
        def report(back):
            return worklog.put_day("day", (today - datetime.timedelta(days=back)).isoformat(), {
                "headline": "整理了资料", "body": {}, "inject": "", "partial": False, "sources": ["ses-1"], "requires": []})
        self.permissions["days"] = True
        items = {"memory": (self.fact(), self.memory.delete), "history": (self.history_turn(), lambda ident: self.history.retract(ident)),
                 "episodes": (str(self.episode()), lambda ident: self.episodes.clear()), "days": (report(3), lambda ident: worklog.forget_days(lambda source: True)),
                 "timed": (self.timed.add("喝水", at=self.now + 600)["id"], self.timed.delete)}
        hidden = {"memory": self.fact("别人的约定", owner="two"), "history": self.history_turn("turn-2", character="two"),
                  "episodes": str(add_episode(self.episodes, self.now - 60, self.now, "别人的事")), "days": report(40), "timed": "nothing"}
        self.db.execute("UPDATE episodes SET owner = 'two' WHERE id = ?", (hidden["episodes"],))
        denied, allow = set(), lambda source, item: item is None or source not in denied
        service = KnowledgeService(self.memory, self.history, self.episodes, self.timed, permitted=allow, character_id="one",
                                   clock=lambda: self.now, worklog=worklog)
        read = lambda source, ident: service.call("knowledge_read", {"source": source, "id": ident})
        for source, (ident, delete) in items.items():
            with self.subTest(source):
                kept = [{"source": source, "id": ident, "version": 1}]
                for there in (True, False):
                    self.assertEqual((read(source, ident).get("id"), service.valid(kept)), (ident, True) if there else (None, False))
                    denied.add(source)
                    self.assertEqual((read(source, ident)["error"]["code"], service.valid(kept)), ("source_unavailable", False))
                    denied.clear()
                    self.assertEqual((read(source, hidden[source])["error"]["code"], service.valid([{**kept[0], "id": hidden[source]}])),
                                     ("source_unavailable", False))
                    if there: delete(ident)

    def test_a_question_about_an_earlier_time_brings_back_its_episode_and_no_other(self):
        for days, title, text in ((5, "读书会场地比较", "比较了青禾书店和松间茶室两个读书会场地的价格和交通。"),
                                  (3, "练吉他", "跟着视频练了《晴天》的前奏，扫弦还不稳。"),
                                  (4, "Rust ownership practice", "Worked through the Rust book and wrote a small CLI."),
                                  (2, "日本語の宿題", "木曜日の授業のために敬語の宿題をやった。")):
            start = self.now - days * 86400
            add_episode(self.episodes, start, start + 1800, title, text)
        for asked, title in (("还记得上次读书会选场地的事吗", "读书会场地比较"), ("上次练吉他练到哪了", "练吉他"),
                             ("Do you remember the Rust CLI I wrote?", "Rust ownership practice"),
                             ("この前の敬語の宿題、どうだった？", "日本語の宿題"), ("我吉他《晴天》的前奏还是弹不好", None),
                             ("还记得我养的猫吗", None)):
            with self.subTest(asked):
                found = self.service.recalled_episode(asked, max_chars=1000)
                self.assertEqual(found and found["text"].partition("\n")[0], title)

    def use_words(self, *topics):
        """A model whose words of one topic mean the same; the ASCII ones are pieces."""
        rows = [(word, topic) for topic, words in enumerate(topics) for word in words]
        rows.sort(key=lambda row: row[0].isascii())
        folder = self.root / "meaning"
        folder.mkdir()
        (folder / meaning.WORDS).write_text("\n\n".join("\n".join(word for word, _ in rows if word.isascii() is ascii) for ascii in (False, True)),
                                            encoding="utf-8", newline="\n")
        numpy.save(folder / meaning.VECTORS, numpy.eye(len(topics), dtype=numpy.int8)[[topic for _, topic in rows]] * 100)
        self.use_model(folder)

    def use_model(self, *folders):
        self.enterContext(patch.object(meaning, "FOLDERS", folders))
        for cached in (meaning.encoder, meaning._sentences):
            cached.cache_clear()
            self.addCleanup(cached.cache_clear)

    def found(self, query, **args):
        return [item["id"] for item in self.service.call("knowledge_search", {"query": query, **args})["items"]]

    def test_other_words_find_a_memory_and_one_that_is_gone_or_not_permitted_never_comes(self):
        self.use_words(("忌口", "香菜"), ("乐器", "吉他", "guitar"), ("场地", "茶室"), ("浇水", "植物"))
        fact = self.fact("不吃香菜的人")
        episode = add_episode(self.episodes, self.now - 600, self.now, "傍晚", "练吉他。")
        turn = self.history_turn()
        timed = self.timed.add("给阳台浇水", at=self.now + 600)["id"]
        cases = {"memory": ("有哪些忌口", fact, self.memory.delete), "episodes": ("guitar", str(episode), lambda ident: self.episodes.clear()),
                 "history": ("去过的茶室", turn, lambda ident: self.history.retract(ident)), "timed": ("植物", timed, self.timed.delete)}
        for source, (query, ident, forget) in cases.items():
            with self.subTest(source):
                self.assertEqual(self.found(query), [ident])
                self.permissions[source] = False
                self.assertEqual(self.found(query), [])
                self.permissions[source] = True
                forget(ident)
                self.assertEqual(self.found(query), [])

    def test_a_question_about_her_finds_her_lore_in_other_words_and_the_users_own_matters_do_not(self):
        self.use_words(("车", "骑车", "摩托", "bike"), ("窗口", "桌面"))
        file = self.root / "lore.json"
        file.write_text(json.dumps({"budget_tokens": 500, "entries": [
            {"id": "ride", "keys": ["兜风"], "tier": "official", "text": "她骑摩托。"},
            {"id": "desk", "keys": ["这台电脑"], "tier": "fanon", "text": "她在桌面。"}]}), encoding="utf-8")
        lore = Lorebook(file)
        found = lambda *said: [(e["id"], e["reason"]) for e in lore.select(*said)]  # noqa: E731
        for asked in ("你会骑车吗", "Do you own a bike?"):
            self.assertEqual(found(asked, "", True), [("ride", "meaning")])
        self.assertEqual(found("你去兜风吗", "", True), [("ride", "key:兜风")])
        for other in ("骑车摔了", "你看我骑车帅吗", "你把窗口关掉"):
            self.assertEqual(found(other, "", True), [], other)
        self.assertEqual(found("你会骑车吗"), [])  # an event, not the user

    def test_a_row_with_every_word_comes_first_then_the_closest_sentence_of_a_long_one(self):
        self.use_words(("乐器", "吉他"), ("场地", "茶室"))
        literal = self.fact("吉他放在茶室的场地，场地在茶室")
        long = self.fact("场地在茶室。" * 9 + "爱好是乐器。")
        self.fact("场地在茶室")
        self.assertEqual(self.found("吉他", sources=["memory"]), [literal, long])

    def test_a_message_brings_back_the_episode_close_in_meaning_and_not_one_that_only_shares_a_word(self):
        self.use_words(("乐器", "吉他"), ("场地", "茶室"), ("合同",))
        for title in ("练吉他", "比较茶室", "整理报告", "合同忘在茶室，茶室的场地", "乐器放在茶室，茶室的场地"):
            add_episode(self.episodes, self.now - 600, self.now, title, "")
        for asked, title in (("上次那个乐器后来怎么样了", "练吉他"), ("那个乐器后来怎么样了", "练吉他"), ("乐器", "练吉他"),
                             ("还记得我养的猫吗", None),
                             ("看这个报告", None), ("写一份合同", None), ("还记得那份合同吗", "合同忘在茶室，茶室的场地")):
            with self.subTest(asked):
                found = self.service.recalled_episode(asked, max_chars=1000)
                self.assertEqual(found and found["text"].strip(), title)

    def test_without_model_files_that_read_memories_are_found_by_their_words(self):
        fact, locked, closed = self.fact("不吃香菜的人"), self.root / "locked", self.root / "closed"
        closed.mkdir(0)
        (locked / meaning.WORDS).mkdir(parents=True)  # a file that is there and refuses to open, on every system
        (locked / meaning.VECTORS).touch()
        for folder in (self.root / "none", locked, closed):
            with self.subTest(folder.name):
                self.use_model(folder)
                with self.assertLogs(meaning.LOG, "WARNING") as logged:
                    self.assertEqual([self.found(query) for query in ("香菜", "有哪些忌口")], [[fact], []])
                    self.assertIsNone(self.service.recalled_episode("上次那个乐器后来怎么样了", max_chars=1000))
                self.assertEqual(len(logged.records), 1)

    def test_a_fact_seen_again_and_expired_activity_cues_leave_a_running_turn_valid(self):
        cues = {"available": True, "observed_at": self.now, "expires_at": self.now + 120, "activity": "coding"}
        ident = self.fact()
        self.permissions["behavior"] = True
        service = self.make_service(behavior_context=lambda: cues)
        self.assertTrue(service.call("knowledge_read", {"source": "memory", "id": ident})["text"])
        self.assertIn("coding", service.call("knowledge_search", {"query": "在忙什么", "sources": ["behavior"]})["items"][0]["text"])
        self.db.execute("UPDATE facts SET evidence='[\"agent_run:again\"]' WHERE fact_id=?", (ident,))
        cues.update(observed_at=self.now + 60, expires_at=self.now + 180, activity="reading")
        self.assertTrue(service.valid())
        self.now += 3600
        self.assertTrue(service.valid())

    def test_a_search_answer_is_short_and_its_fact_can_be_corrected_pages_give_each_row_once_and_a_read_goes_on_at_its_offset(self):
        self.fact("不吃香菜的人", kind="preference")
        answer = self.service.call("knowledge_search", {"query": "香菜"})
        self.assertLess(len(json.dumps(answer, ensure_ascii=False, separators=(",", ":"))), 150)
        [found] = answer["items"]
        turn = MemoryTurn(self.memory, "run", "我现在吃香菜了", "one")
        turn.open(lambda: True)
        corrected = turn.call("memory_propose", {"operation": "correct", "fact_id": found["id"], "text": "吃香菜",
                                                 "expected_version": found["version"], "evidence_quote": "我现在吃香菜了"})
        self.assertEqual(corrected.get("outcome"), "corrected", corrected)
        long = self.fact("长" * 3000)
        for n in range(6):
            self.fact(f"事实{n}")
        seen, args = [], {"sources": ["memory"], "limit": 3}
        while True:
            page = self.service.call("knowledge_search", args)
            seen += [item["id"] for item in page["items"]]
            if "next_cursor" not in page:
                break
            args = {**args, "cursor": page["next_cursor"]}
        self.assertEqual(sorted(seen), sorted(f["fact_id"] for f in self.memory.active()))
        text, args = "", {"source": "memory", "id": long, "max_chars": 1024}
        while args.get("offset", 0) is not None:
            item = self.service.call("knowledge_read", args)
            text += item["text"]
            args["offset"] = item.get("next_offset")
        self.assertEqual(text, "长" * 3000)
        self.assertEqual(self.service.call("knowledge_search", {"cursor": "bad"})["error"]["code"], "invalid_cursor")
