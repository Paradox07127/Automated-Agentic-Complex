"""The user's own setting for how every character calls them (runtime settings user_title)."""
import threading
import unittest
from unittest.mock import patch

import support  # noqa: F401

from character.gate import Gate  # noqa: E402
from character.proactive import Proactive, WANT_RESULT  # noqa: E402
from character_agent.services.settings import RuntimeSettings  # noqa: E402
from test_character_agent_runtime import FakeSession, chat  # noqa: E402

TITLE = "阿杰"


class EntryTest(unittest.TestCase):
    def test_a_title_is_trimmed_and_bounded_once_at_the_entry(self):
        self.assertEqual(RuntimeSettings.validate({"user_title": "  阿杰 "})["user_title"], TITLE)
        self.assertIsNone(RuntimeSettings.validate({})["user_title"])
        for bad in ("", "   ", "x" * 11, "阿\n杰", 3):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                RuntimeSettings.validate({"user_title": bad})


class AddressTest(unittest.TestCase):
    """aster's fixture card calls the user 管理员."""

    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c = self.fixture.server, self.fixture.c
        self.sessions = self.fixture.sessions
        self.card = self.server.characters.load_card(self.server.character)
        self.chats = []

    def call(self, title):
        self.c.configure({"user_title": title})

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
        return self.sessions[-1].calls[0]["system_prompt"]

    def judge_question(self):
        proactive = Proactive(None, Gate(enabled=True), None, None, lambda: False, user=self.server.user_title)
        return proactive._questions(WANT_RESULT)[0]["text"]

    def test_a_set_title_names_the_user_in_the_persona_a_judge_question_and_a_thought(self):
        self.call(TITLE)
        call = self.chat_call()
        self.assertIn(f"<example>\n{TITLE}: ", call["system_prompt"])
        self.assertNotIn("管理员: ", call["system_prompt"])
        # The instruction comes after the card's style note, the last words before the user's.
        style = call["prompt"].split("<reply_style>\n", 1)[1].split("\n</reply_style>", 1)[0]
        self.assertTrue(style.startswith(self.card["post_history_instructions"] + "\n"), style)
        self.assertIn(f'The user wants to be called "{TITLE}"', style)
        self.assertEqual(self.server.user_title(), TITLE)
        self.assertIn(f"Something {TITLE} was waiting for", self.judge_question())
        thought = self.thought_system()
        self.assertIn(f"you call the user {TITLE}.", thought)
        self.assertIn(f"A line for {TITLE}.", thought)
        self.assertIn(f'The user wants to be called "{TITLE}"', thought)

    def test_a_cleared_title_gives_each_card_its_own_way_again(self):
        self.call(TITLE)
        self.call(None)
        call = self.chat_call()
        self.assertIn("<example>\n管理员: ", call["system_prompt"])
        self.assertNotIn("wants to be called", call["prompt"])
        self.assertEqual(self.server.user_title(), "管理员")
        self.assertIn("Something 管理员 was waiting for", self.judge_question())
        untitled = {key: value for key, value in self.card.items() if key != "user_title"}
        with patch.object(self.server.characters, "load_card", return_value=untitled):
            self.assertEqual(self.server.user_title(), "the user")
            self.assertIn("A line for the user.", self.thought_system())

    def test_a_change_applies_to_the_next_turn_on_the_running_session(self):
        self.chat_call("早")
        runtime = self.c.runtime
        self.call(TITLE)
        self.assertIn(f"<example>\n{TITLE}: ", self.chat_call("还在吗")["system_prompt"])
        self.assertIs(self.c.runtime, runtime)


if __name__ == "__main__":
    unittest.main()
