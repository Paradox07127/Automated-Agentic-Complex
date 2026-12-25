"""How every character calls the user comes from the memory's name fact: the prompts read it."""
import unittest
import uuid

import support  # noqa: F401
from daemon.line import Line
from character_agent.services.memory_service import MemoryTurn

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
        self.server.speech = support.FakeRelay()
        self.c.engine.session_factory_override = lambda definitions: self.chats.append(FakeSession(chat)) or self.chats[-1]
        s = self.server
        line = Line(s, "turn-" + text, s.turn_generation, "text", text)
        line.trace = s._open_trace(line.line_id, s.turn_generation, "text", text, remember=True)
        line.trace["conversation_id"] = s._active_conversation()
        line.run()
        return self.chats[-1].calls[-1]["prompt"]

    def test_a_name_marked_not_to_mention_again_is_not_used(self):
        fact_id = self.memory.add(TITLE, "confirmed_by_user", kind="name", manual=True)
        self.memory.set_quiet(fact_id, True)
        self.assertNotIn(TITLE, self.turn("在吗"))
        self.assertNotIn(TITLE, self.chats[-1].calls[-1]["system_prompt"])

    def propose(self, said, **args):
        turn = MemoryTurn(self.server.memory, uuid.uuid4().hex, said, "aster", allowed=args.pop("allowed", True))
        turn.open(lambda: True)
        return turn.call("memory_propose", {"operation": "add", "kind": "name", **args})

    def test_a_name_in_the_users_words_replaces_the_one_in_use_and_the_next_turn_uses_it(self):
        self.assertEqual(self.propose("叫我小林就行", text=TITLE, evidence_quote="叫我小林就行")["outcome"], "stored")
        self.assertIn(CALLED_RULE.format(title=TITLE), self.turn("在吗"))
        [first] = self.names()
        self.assertEqual((first["text"], first["source"], first["owner"]), (TITLE, "confirmed_by_user", None))
        self.propose("以后叫我阿林吧", text="阿林", evidence_quote="叫我阿林")
        prompt = self.turn("还在吗")
        self.assertIn(CALLED_RULE.format(title="阿林"), prompt)
        self.assertNotIn(CALLED_RULE.format(title=TITLE), prompt)
        [second] = self.names()
        self.assertEqual((second["fact_id"], second["text"], second["version"]), (first["fact_id"], "阿林", 2))

    def test_a_name_corrected_without_a_quote_is_used(self):
        self.propose("叫我阿林", text="阿林", evidence_quote="叫我阿林")
        [name] = self.names()
        self.propose("对，改过来吧", operation="correct", fact_id=name["fact_id"], expected_version=name["version"], text=TITLE)
        self.assertEqual(self.server.memory.title(), TITLE)

    def test_a_name_without_the_users_words_against_them_or_in_a_temporary_conversation_is_not_stored(self):
        for said, args in (("你好", {"evidence_quote": "叫我小林"}), ("叫我开会", {"evidence_quote": "叫我开会"}), ("叫我小林", {}),
                           ("叫我小林", {"evidence_quote": "叫我小林", "scope": "character"}),
                           ("叫我小林", {"evidence_quote": "叫我小林", "allowed": False})):
            self.assertIn("error", self.propose(said, text=TITLE, **args), (said, args))
        self.assertEqual(self.names(), [])
