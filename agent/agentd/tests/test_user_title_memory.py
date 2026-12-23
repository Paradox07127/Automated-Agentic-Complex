"""How every character calls the user comes from the memory's name fact: the prompts read it."""
import threading
import unittest

import support  # noqa: F401

from brain.persona import CALLED_RULE  # noqa: E402
from test_character_agent_runtime import FakeSession, chat  # noqa: E402

TITLE = "小林"


class SaidNameTest(unittest.TestCase):
    """The user asking to be called something applies to the reply of that same turn. aster's fixture card calls the
    user 管理员."""

    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        fixture = SemanticTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.addCleanup(fixture.tearDown)
        self.server, self.c, self.memory = fixture.server, fixture.c, fixture.server.memory
        self.chats = []

    def names(self):
        return [fact for fact in self.memory.active() if fact["kind"] == "name"]

    def turn(self, text):
        """One remembered text turn through the server; the rule the chat call's reply style names the user with."""
        import test_server
        self.server.speech = test_server.FakeRelay()
        self.c.engine.session_factory_override = lambda definitions: self.chats.append(FakeSession(chat)) or self.chats[-1]
        s, line = self.server, "turn-" + text
        trace = s._open_trace(line, s.turn_generation, "text", text, remember=True)
        trace["conversation_id"] = s._active_conversation()
        s._run_character_line(line, text, threading.Event(), s.turn_generation, trace=trace, remember=True)
        return self.chats[-1].calls[-1]["prompt"]

    def test_a_name_marked_not_to_mention_again_is_not_used(self):
        fact_id = self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.memory.set_mark(fact_id, "quiet", True)
        self.assertNotIn(TITLE, self.turn("在吗"))
        self.assertNotIn(TITLE, self.chats[-1].calls[-1]["system_prompt"])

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


if __name__ == "__main__":
    unittest.main()
