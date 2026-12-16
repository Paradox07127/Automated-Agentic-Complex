"""How every character calls the user comes from the memory's name fact: the prompts read it, and the memory pipeline
learns it from the user's own words."""
import threading
import time
import unittest
from unittest.mock import patch

import support  # noqa: F401

from brain.persona import CALLED_RULE  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.proactive import Proactive, WANT_RESULT  # noqa: E402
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

    def thought_system(self):
        self.c.session_factory_override = self.fixture.factory
        self.c.semantic.run("thought", "<thought>A line for {user_title}.</thought>", {})
        return self.fixture.sessions[-1].calls[0]["system_prompt"]

    def judge_question(self):
        proactive = Proactive(None, Gate(enabled=True), None, None, lambda: False, user=self.server.user_title)
        return proactive._questions(WANT_RESULT)[0]["text"]

    def test_a_confirmed_name_names_the_user_in_the_persona_a_judge_question_and_a_thought(self):
        self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        rule = CALLED_RULE.format(title=TITLE)
        call = self.chat_call()
        self.assertIn(f"<example>\n{TITLE}: ", call["system_prompt"])
        self.assertNotIn("管理员: ", call["system_prompt"])
        style = call["prompt"].split("<reply_style>\n", 1)[1].split("\n</reply_style>", 1)[0]
        self.assertTrue(style.startswith(self.card["post_history_instructions"] + "\n"), style)
        self.assertIn(rule, style)
        self.assertEqual(self.server.user_title(), TITLE)
        self.assertIn(f"Something {TITLE} was waiting for", self.judge_question())
        thought = self.thought_system()
        self.assertIn(f"you call the user {TITLE}.", thought)
        self.assertIn(f"A line for {TITLE}.", thought)
        self.assertIn(rule, thought)

    def test_without_a_name_each_card_keeps_its_own_way(self):
        call = self.chat_call()
        self.assertIn("<example>\n管理员: ", call["system_prompt"])
        self.assertNotIn("wants to be called", call["prompt"])
        self.assertEqual(self.server.user_title(), "管理员")
        self.assertIn("Something 管理员 was waiting for", self.judge_question())
        # A card with no user_title calls the user 你 in its own text.
        untitled = {key: value for key, value in self.card.items() if key != "user_title"}
        with patch.object(self.server.characters, "load_card", return_value=untitled):
            call = self.chat_call("早")
            self.assertIn("称呼用户为「你」", call["system_prompt"])
            self.assertNotIn("wants to be called", call["prompt"])
            self.assertEqual(self.server.user_title(), "the user")
            self.assertIn("A line for the user.", self.thought_system())

    def test_with_memory_off_each_card_keeps_its_own_way(self):
        self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.server.memory = None
        self.addCleanup(setattr, self.server, "memory", self.memory)
        self.assertEqual(self.server.user_title(), "管理员")

    def test_the_latest_name_she_noted_is_the_one_used(self):
        # Her memory tool adds a name beside the current one; the newer one is what the user asked for last.
        self.memory.add("小林", "confirmed_by_user", kind="name", manual=True)
        self.memory.add("阿林", "confirmed_by_user", kind="name", manual=True)
        self.assertEqual(self.memory.title(), "阿林")

    def test_a_name_marked_not_to_mention_again_is_not_used(self):
        fact_id = self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.memory.set_mark(fact_id, "quiet", True)
        self.assertIsNone(self.memory.title())
        self.assertEqual(self.server.user_title(), "管理员")
        self.assertNotIn(TITLE, self.chat_call()["system_prompt"])

    def test_a_new_name_applies_to_the_next_turn_on_the_running_session(self):
        self.chat_call("早")
        runtime = self.c.runtime
        self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.assertIn(f"<example>\n{TITLE}: ", self.chat_call("还在吗")["system_prompt"])
        self.assertIs(self.c.runtime, runtime)


class SaidNameTest(Fixture):
    """The user asking to be called something applies to the reply of that same turn, before any extraction."""

    def turn(self, text):
        """One remembered text turn through the server; the rule the chat call's reply style names the user with."""
        import test_server
        self.server.speech = test_server.FakeRelay()
        self.c.session_factory_override = lambda definitions: self.chats.append(FakeSession(chat)) or self.chats[-1]
        s, line = self.server, "turn-" + text
        trace = s._open_trace(line, s.turn_generation, "text", text, remember=True)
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

    def test_a_request_that_is_not_a_name_sets_none(self):
        for text in ("明天七点叫我起床", "别叫我小林", "他们都叫我小林", "call me later"):
            self.turn(text)
            self.assertEqual(self.names(), [], text)

    def test_a_late_extraction_of_an_older_name_does_not_undo_a_newer_one(self):
        tick = time.time()  # Both turns in one clock tick, as on Windows, whose clock ticks in 15.6 ms steps.
        with patch("time.time", return_value=tick), patch.object(self.memory, "clock", return_value=tick):
            self.turn("叫我小林")
            self.turn("还是叫我阿林吧")
        cited = {source["user"]: source["source_id"] for source in self.pipeline.sources()}
        self.fixture.reply = {"title": "称呼", "summary": "用户说了希望被怎么称呼。", "projects": [],
                              "memories": [{"scope": "shared", "kind": "name", "text": TITLE, "confidence": 0.9,
                                            "authority": "asserted_by_user",
                                            "evidence": [{"source_id": cited["叫我小林"], "quote": "叫我小林"}]}],
                              "no_new_knowledge": False}
        self.c.session_factory_override = self.fixture.factory
        with patch.object(self.pipeline, "sources", return_value=[s for s in self.pipeline.sources()
                                                                    if s["user"] == "叫我小林"]):
            result = self.pipeline.run_once()
        self.assertEqual([item["reason"] for item in result["rejected"]], ["superseded_name"])
        self.assertEqual([fact["text"] for fact in self.names()], ["阿林"])


class LearnedNameTest(Fixture):
    def said(self, user, reply, ident, name, quote, scope="shared"):
        """One conversation turn and the extractor's answer naming the user name with quote; the pipeline's result."""
        self.fixture.source(text=user, reply=reply, ident=ident)
        source = self.pipeline.sources()[0]["source_id"]
        self.fixture.reply = {"title": "称呼", "summary": "用户说了希望被怎么称呼。", "projects": [],
                              "memories": [{"scope": scope, "kind": "name", "text": name, "confidence": 0.9,
                                            "authority": "asserted_by_user",
                                            "evidence": [{"source_id": source, "quote": quote}]}],
                              "no_new_knowledge": False}
        return self.pipeline.run_once()

    def test_the_users_own_words_set_the_name_and_a_later_turn_corrects_it(self):
        self.said("以后叫我小林", "好的。", "turn-one", "小林", "以后叫我小林")
        [first] = self.names()
        self.assertEqual((first["text"], first["source"], first["version"], first["owner"]),
                         ("小林", "confirmed_by_user", 1, None))
        self.assertEqual(self.server.user_title(), "小林")
        self.said("还是叫我阿林吧", "好的。", "turn-two", "阿林", "还是叫我阿林吧")
        [second] = self.names()
        self.assertEqual((second["fact_id"], second["text"], second["version"]), (first["fact_id"], "阿林", 2))
        self.assertEqual(self.server.user_title(), "阿林")
        self.said("算了，还是叫我小林", "好的。", "turn-three", "小林", "还是叫我小林")
        [third] = self.names()
        self.assertEqual((third["fact_id"], third["text"], third["version"]), (first["fact_id"], "小林", 3))

    def test_the_same_name_again_reinforces_it(self):
        self.said("以后叫我小林", "好的。", "turn-one", "小林", "以后叫我小林")
        self.said("叫我小林就行", "好的。", "turn-two", "小林", "叫我小林就行")
        [fact] = self.names()
        self.assertEqual((fact["version"], fact["score"] > 0), (1, True))

    def test_a_name_only_the_assistant_said_is_rejected(self):
        result = self.said("你好", "你好，小林。", "turn-one", "小林", "你好，小林")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["name_not_from_user"])
        self.assertEqual(self.names(), [])

    def test_a_name_the_user_gives_someone_else_is_rejected(self):
        result = self.said("我同事叫Alice，她明天来。", "好的。", "turn-one", "Alice", "我同事叫Alice")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["name_not_from_user"])
        self.assertEqual(self.names(), [])

    def test_of_two_names_in_one_batch_the_one_said_last_wins(self):
        now = time.time()
        for at, ident, user in ((now - 2, "turn-one", "叫我小林"), (now - 1, "turn-two", "还是叫我阿林吧")):
            with patch("time.time", return_value=at):
                self.fixture.source(text=user, reply="好的。", ident=ident)
        cited = {source["user"]: source["source_id"] for source in self.pipeline.sources()}

        def name(text, user, quote):
            return {"scope": "shared", "kind": "name", "text": text, "confidence": 0.9, "authority": "asserted_by_user",
                    "evidence": [{"source_id": cited[user], "quote": quote}]}
        self.fixture.reply = {"title": "称呼", "summary": "用户说了希望被怎么称呼。", "projects": [],
                              "memories": [name("阿林", "还是叫我阿林吧", "叫我阿林"), name("小林", "叫我小林", "叫我小林")],
                              "no_new_knowledge": False}
        result = self.pipeline.run_once()
        self.assertEqual([item["reason"] for item in result["rejected"]], ["superseded_name"])
        self.assertEqual([fact["text"] for fact in self.names()], ["阿林"])

    def test_a_new_spelling_of_the_name_renames_it(self):
        self.said("call me Lin", "OK.", "turn-one", "Lin", "call me Lin")
        self.said("call me LIN", "OK.", "turn-two", "LIN", "call me LIN")
        [fact] = self.names()
        self.assertEqual((fact["text"], fact["version"]), ("LIN", 2))
        self.assertEqual(self.server.user_title(), "LIN")

    def test_japanese_self_naming_sets_the_name(self):
        for ident, user in (("turn-one", "リンと呼んでください。"), ("turn-two", "リンって呼んで"),
                            ("turn-three", "私はリンです。")):
            result = self.said(user, "はい。", ident, "リン", user)
            self.assertEqual(result["rejected"], [], user)
            self.assertEqual([fact["text"] for fact in self.names()], ["リン"], user)

    def test_a_japanese_sentence_about_someone_else_is_rejected(self):
        result = self.said("リンさんと会った", "そうなんだ。", "turn-one", "リン", "リンさんと会った")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["name_not_from_user"])
        self.assertEqual(self.names(), [])

    def test_a_name_for_one_character_is_rejected(self):
        result = self.said("以后叫我小林", "好的。", "turn-one", "小林", "以后叫我小林", scope="character")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["name_not_shared"])
        self.assertEqual(self.names(), [])

    def test_a_locked_name_stays(self):
        fact_id = self.memory.add("阿林", "confirmed_by_user", kind="name", manual=True)
        self.memory.set_mark(fact_id, "locked", True)
        result = self.said("以后叫我小林", "好的。", "turn-one", "小林", "以后叫我小林")
        self.assertEqual([item["reason"] for item in result["rejected"]], ["memory_locked"])
        self.assertEqual([fact["text"] for fact in self.names()], ["阿林"])


if __name__ == "__main__":
    unittest.main()
