"""How every character calls the user comes from the memory's name fact: the prompts read it, and the memory pipeline
learns it from the user's own words."""
import threading
import time
import unittest
from unittest.mock import patch

import support  # noqa: F401

from brain.persona import CALLED_RULE  # noqa: E402
from test_character_agent_runtime import FakeSession, chat  # noqa: E402

TITLE = "小林"


class Fixture(unittest.TestCase):
    """aster's fixture card calls the user 管理员."""

    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c = self.fixture.server, self.fixture.c
        self.memory, self.pipeline = self.server.memory, self.fixture.pipeline
        self.card = self.server.characters.load_card(self.server.character)
        self.chats = []

    def names(self):
        return [fact for fact in self.memory.active() if fact["kind"] == "name"]


class AddressTest(Fixture):
    def chat_call(self, text="在吗"):
        """The chat turn's call: its system_prompt, and prompt (the reply style and the user's words)."""
        self.c.session_factory_override = lambda definitions: self.chats.append(FakeSession(chat)) or self.chats[-1]
        answer = self.c.prepare("turn-" + text, text, threading.Event(), self.server.turn_generation, "text",
                                {"remember": True, "reset": -1})
        self.assertIsNone(answer.error)
        return self.chats[-1].calls[-1]

    def test_with_memory_off_each_card_keeps_its_own_way(self):
        self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.server.memory = None
        self.addCleanup(setattr, self.server, "memory", self.memory)
        self.assertEqual(self.server.user_title(), "管理员")

    def test_a_name_marked_not_to_mention_again_is_not_used(self):
        fact_id = self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.memory.set_mark(fact_id, "quiet", True)
        self.assertIsNone(self.memory.title())
        self.assertEqual(self.server.user_title(), "管理员")
        self.assertNotIn(TITLE, self.chat_call()["system_prompt"])


class SaidNameTest(Fixture):
    """The user asking to be called something applies to the reply of that same turn, before any extraction."""

    def turn(self, text):
        """One remembered text turn through the server; the rule the chat call's reply style names the user with."""
        import test_server
        self.server.speech = test_server.FakeRelay()
        self.c.session_factory_override = lambda definitions: self.chats.append(FakeSession(chat)) or self.chats[-1]
        s, line = self.server, "turn-" + text
        trace = s._open_trace(line, s.turn_generation, "text", text, remember=True)
        trace["conversation_id"] = s._active_conversation()
        s._run_character_line(line, text, threading.Event(), s.turn_generation, trace=trace, remember=True)
        return self.chats[-1].calls[-1]["prompt"]

    def test_call_me_names_the_user_in_that_turn_and_the_next_and_a_new_one_replaces_it(self):
        self.assertIn(CALLED_RULE.format(title=TITLE), self.turn("叫我小林"))
        self.assertIn(CALLED_RULE.format(title=TITLE), self.turn("在吗"))
        [first] = self.names()
        self.assertEqual((first["text"], first["source"], first["owner"]), (TITLE, "confirmed_by_user", None))
        prompt = self.turn("以后叫我阿林吧")
        self.assertIn(CALLED_RULE.format(title="阿林"), prompt)
        self.assertNotIn(CALLED_RULE.format(title=TITLE), prompt)
        [second] = self.names()
        self.assertEqual((second["fact_id"], second["text"], second["version"]), (first["fact_id"], "阿林", 2))

    def test_call_me_with_do_not_remember_stores_no_name(self):
        for text in ("叫我小林别记住", "叫我小林不用记"):
            self.turn(text)
            self.assertEqual(self.names(), [], text)
        self.turn("叫我小林")
        self.assertEqual([fact["text"] for fact in self.names()], [TITLE])

    def test_a_late_extraction_of_an_older_name_does_not_undo_a_newer_one(self):
        self.turn("叫我小林")
        time.sleep(0.05)  # Windows' clock ticks in 15.6 ms steps: in one tick the newer name would not be after the older turn.
        self.turn("还是叫我阿林吧")
        cited = {source["user"]: source["source_id"] for source in self.pipeline.sources()}
        self.fixture.reply = {"title": "称呼", "summary": "用户说了希望被怎么称呼。", "projects": [],
                              "memories": [{"scope": "shared", "kind": "name", "text": TITLE, "confidence": 0.9,
                                            "evidence": [{"source_id": cited["叫我小林"], "quote": "叫我小林"}]}],
                              "no_new_knowledge": False}
        self.c.session_factory_override = self.fixture.factory
        with patch.object(self.pipeline, "sources", return_value=[s for s in self.pipeline.sources()
                                                                    if s["user"] == "叫我小林"]), \
                patch.object(self.pipeline, "clock", lambda: time.time() + 660):  # the conversation has gone quiet
            result = self.pipeline.run_once()
        self.assertEqual([item["reason"] for item in result["rejected"]], ["superseded_name"])
        self.assertEqual([fact["text"] for fact in self.names()], ["阿林"])


class LearnedNameTest(Fixture):
    def said(self, user, reply, ident, name, quote, scope="shared"):
        """One conversation turn and the extractor's answer naming the user name with quote; the pipeline's result."""
        self.fixture.source(text=user, reply=reply, ident=ident, ago=0)
        source = self.pipeline.sources()[0]["source_id"]
        self.fixture.reply = {"title": "称呼", "summary": "用户说了希望被怎么称呼。", "projects": [],
                              "memories": [{"scope": scope, "kind": "name", "text": name, "confidence": 0.9,
                                            "evidence": [{"source_id": source, "quote": quote}]}],
                              "no_new_knowledge": False}
        with patch.object(self.pipeline, "clock", lambda: time.time() + 660):  # the conversation has gone quiet
            return self.pipeline.run_once()

    def test_a_name_only_the_assistant_said_is_rejected(self):
        result = self.said("你好", "你好，小林。", "turn-one", "小林", "你好，小林")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["name_not_from_user"])
        self.assertEqual(self.names(), [])

    def test_a_name_the_user_gives_someone_else_is_rejected(self):
        result = self.said("我同事叫Alice，她明天来。", "好的。", "turn-one", "Alice", "我同事叫Alice")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["name_not_from_user"])
        self.assertEqual(self.names(), [])

    def test_japanese_self_naming_sets_the_name(self):
        for ident, user in (("turn-one", "リンと呼んでください。"), ("turn-two", "リンって呼んで"),
                            ("turn-three", "私はリンです。")):
            result = self.said(user, "はい。", ident, "リン", user)
            self.assertEqual(result["rejected"], [], user)
            self.assertEqual([fact["text"] for fact in self.names()], ["リン"], user)

    def test_a_locked_name_stays(self):
        fact_id = self.memory.add("阿林", "confirmed_by_user", kind="name", manual=True)
        self.memory.set_mark(fact_id, "locked", True)
        result = self.said("以后叫我小林", "好的。", "turn-one", "小林", "以后叫我小林")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["memory_locked"])
        self.assertEqual([fact["text"] for fact in self.names()], ["阿林"])


if __name__ == "__main__":
    unittest.main()
