"""The letter she writes on the user's birthday, and how the mailbox keeps it."""
import datetime
import unittest
import unittest.mock

import support
import test_character_agent_semantic as semantic
import test_server

from character.letters import Letters
from character_agent.services.knowledge import KnowledgeService
from infra.store import USER_DATA
from models.usage import UsageMeter
from personal.memory import TRUSTED
from personal.rituals import Rituals

WORDS = "今天是你的生日。\n\n下雨天一起看完的那部电影，我还记得。"


class Writer:
    """In place of SemanticService: answers with `words` after `before` ran, and keeps what it was asked."""
    words, error, before = WORDS, None, staticmethod(lambda: None)

    def __init__(self):
        self.asked = []

    def reply(self):
        return "zh-Hans"

    def run(self, purpose, instructions, evidence, *, schema, validate_output, valid):
        self.asked.append((purpose, evidence))
        self.before()
        if self.error or not valid():
            raise ValueError(self.error or "semantic_cancelled")
        validate_output(value := {"letter": self.words})
        return {"value": value}


class LetterRetryTest(unittest.TestCase):
    setUp = semantic.SemanticTests.setUp
    tearDown = semantic.SemanticTests.tearDown
    factory = semantic.SemanticTests.factory

    def test_only_a_failed_model_call_delays_the_next_try(self):
        server = self.server
        clock = self.enterContext(unittest.mock.patch("daemon.rituals_glue.time"))
        self.c.semantic.monotonic = clock.monotonic
        server.clock = lambda: datetime.datetime(2026, 10, 22, 23, 20).timestamp() + clock.monotonic()
        server.rituals = Rituals(self.db, clock=server.clock, memory=server.memory, character=lambda: server.character)
        server.letters, server.thoughts = Letters(self.db, server.inbox.letters), object()
        server.avatar_reported.set()
        server.memory.add("10/22", "confirmed_by_user", kind="birthday")

        def tick(minute):
            clock.monotonic.return_value = minute * 60
            server.letter_due()
            server._letter_thread.join(support.HANG)
            return len(self.sessions)

        with unittest.mock.patch.object(server.spatial, "at_table", return_value=True):
            self.assertEqual(tick(0), 0)
        with unittest.mock.patch.object(self.c.semantic, "away", return_value="timeout"):
            self.assertEqual(tick(1), 0)
        with unittest.mock.patch.object(self, "during", side_effect=ValueError("timeout")):
            self.assertEqual(tick(2), 1)
        self.reply = {"letter": WORDS}
        self.assertEqual(tick(31), 1)
        self.assertEqual(tick(32), 2)
        self.assertEqual(len(server.letters.messages()), 1)


class LetterTest(test_server.FeedServerCase):
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        server = self.server
        server._beat = lambda now, due: None  # look() is the only one to run letter_due
        self.now = datetime.datetime(2026, 10, 22, 8).timestamp()
        self.db = support.give_stores(self, server, self.tmp.name)
        server.usage = UsageMeter(self.db)
        server.clock, self.writer = lambda: self.now, Writer()
        server.rituals = Rituals(self.db, clock=server.clock, memory=server.memory, character=lambda: server.character)
        server.letters, server.thoughts = Letters(self.db, server.inbox.letters), object()
        server.character_agent = support.KernelLines(server)
        server.character_agent.semantic = self.writer
        server.character_agent.knowledge = lambda temporary=False: KnowledgeService(
            server.memory, character_id=server.character,
            permitted=lambda source, row=None: not temporary or source == "memory" and (row is None or row["source"] in TRUSTED))
        server.word_language = lambda: "zh-Hans"
        server.avatar_reported.set()
        self.birthday = server.memory.add("用户的生日是 10 月 22 日", "confirmed_by_user", kind="birthday")

    def look(self):
        """What the minute's tick does, its thread run to the end; the letters in the mailbox."""
        self.server._letter_after = 0.0
        self.server.letter_due()
        if self.server._letter_thread.ident:
            self.server._letter_thread.join(support.HANG)
        return [m for m in self.server.inbox.view()["recent"] if "letter" in m]

    def test_a_birthday_brings_one_letter_which_stays_and_is_read_like_any_message(self):
        letter, = self.look()
        self.assertTrue(letter["letter"].startswith(WORDS + "\n\n") and letter["unread"] and letter["text"].startswith("生日快乐"))
        self.assertEqual((len(self.look()), [purpose for purpose, _ in self.writer.asked]), (1, ["letter"]))
        self.request("POST", "/desktop/inbox/read", {"id": letter["id"]})
        self.assertEqual([m["unread"] for m in self.server.letters.messages()], [False])
        self.server.memory.correct(self.birthday, "用户的生日是 10 月 25 日")
        self.now += 3 * 86400
        self.assertEqual(len(self.look()), 1)  # corrected to a later day of the same year
        self.now += 365 * 86400
        self.assertEqual(len(self.look()), 2)

    def test_no_letter_on_another_day_for_an_unconfirmed_birthday_or_while_she_is_hidden(self):
        self.server.avatar["visible"] = False
        self.assertEqual(self.look(), [])
        self.server.avatar["visible"] = True
        self.now -= 86400
        self.assertEqual(self.look(), [])
        self.now += 86400
        self.server.memory.delete(self.birthday)
        self.server.memory.add("用户的生日是 10 月 22 日", "asserted_by_user", kind="birthday")
        self.assertEqual((self.look(), self.writer.asked), ([], []))

    def test_a_letter_whose_memory_the_user_takes_back_meanwhile_is_dropped_and_one_that_failed_is_tried_again(self):
        memory = self.server.memory
        for name, take_back in (("deleted", memory.delete), ("quiet", lambda fact: memory.set_quiet(fact, True))):
            with self.subTest(name):
                fact = memory.add("用户怕打雷", "asserted_by_user")
                self.writer.before = lambda: take_back(fact)
                self.assertEqual(self.look(), [])
        self.writer.before, self.writer.error = lambda: None, "timeout"
        self.assertEqual(self.look(), [])
        self.writer.error = None
        self.assertEqual(len(self.look()), 1)

    def test_it_draws_on_what_the_user_told_her_and_not_on_the_screen_the_chat_or_what_is_not_to_be_mentioned(self):
        memory = self.server.memory
        memory.add("用户喜欢下雨天", "asserted_by_user")
        memory.add("用户常看医院网站", "observed_context")
        memory.set_quiet(memory.add("用户在找工作", "asserted_by_user"), True)
        self.server.history.record(turn_id="turn-1", source="text", character_id=self.server.character, persona_revision="p",
                                   user_text="我今天去面试了", reply="这是你的体检报告。", state="completed", started_at=self.now - 60)
        self.look()
        (_, evidence), = self.writer.asked
        self.assertIn("下雨天", str(evidence))
        self.assertEqual([word for word in ("医院", "找工作", "面试", "体检") if word in str(evidence)], [])

    def test_a_try_that_still_waits_for_its_turn_is_the_only_one(self):
        def next_tick():
            self.server._letter_after = 0.0
            self.server.letter_due()
        self.writer.before = next_tick
        self.assertEqual((len(self.look()), len(self.writer.asked)), (1, 1))

    def test_a_letter_that_calls_the_user_by_a_name_taken_back_meanwhile_is_dropped(self):
        name = self.server.memory.add("小林", "asserted_by_user", kind="name")
        self.server.character_agent.knowledge = lambda temporary=False: unittest.mock.Mock(known=lambda: "- 用户喜欢下雨天")  # too old for the list
        self.writer.before = lambda: self.server.memory.set_quiet(name, True)
        self.assertEqual(self.look(), [])

    def test_a_letter_under_way_is_not_kept_once_the_user_removes_her(self):
        self.writer.before = lambda: self.server.letters.forget(self.server.character)
        self.assertEqual(self.look(), [])

    def test_her_letters_go_with_her_memories_from_the_mailbox_and_the_replay(self):
        server = self.server
        self.look()
        hers, server.character, server.thoughts = server.character, None, None
        self.assertEqual(server.forget_character(hers)[0], 200)
        self.assertEqual((server.letters.messages(), [m for m in server.inbox.view()["recent"] if "letter" in m]), ([], []))
        self.assertNotIn("下雨天", str(server.feed.since(0)))


if __name__ == "__main__":
    unittest.main()
