"""What she does with the user right now: her model is told of it in a turn, speaks up over it at the table, and acts on it with a tool."""
from functools import partial
import random
import unittest
from unittest.mock import Mock, patch

import support
from api import play as play_api
from play.dailies import Run
from play.landlord import Landlord
from play.table import Table
from test_character_agent_integration import IntegrationFixture, chat
from test_play_director import Timers
from test_play_seen import dealt


class Seated(IntegrationFixture):
    """She sits at the card table, whose room opens at once."""
    def setUp(self):
        super().setUp()
        support.enable_plugins(self, "card_game")
        self.server.card_table = Table(random.Random(7), timer=Timers())
        play_api.director(self.server, timer=Timers())
        play_api.seat(self.server, timer=Timers())
        self.server.avatar["visible"] = True

    def lay(self, game):
        """Puts game on the table with her seated at it."""
        with patch.object(play_api, "Landlord", lambda rng, level: game):
            self.assertTrue(play_api.begin(self.server, "dou_dizhu", "easy"))
        self.server.card_table.begin(game)
        return game

    def asked(self, text="在吗"):
        self.line(text)
        support.until(self, lambda: not self.server._live_lines, support.HANG)
        return next(session for session in reversed(self.sessions) if session.calls).calls[-1]["prompt"]


class TurnTest(Seated):
    def test_a_message_at_the_table_brings_her_hand_and_one_after_it_does_not(self):
        self.assertNotIn("right now, as of this message", self.asked())
        self.lay(dealt())
        prompt = self.asked("你还有几张牌")
        self.assertEqual(prompt.count("Your own hand: 2, 2 x J, 4 x 10"), 1)
        self.assertNotIn("3 x K", prompt)
        play_api.leave_table(self.server, "leave")
        self.server.spatial.table(None)
        self.assertNotIn("Your own hand", self.asked())

    def test_the_dailies_that_run_are_told_with_what_failed(self):
        run = Run(self.server.dailies["endfield"], "日常")
        run.state, run.items = "running", [{"name": "收菜", "state": "succeeded"}, {"name": "送货", "state": "failed"}, {"name": "刷本", "state": "running"}]
        with patch.object(self.server.dailies["endfield"], "current", lambda: run):
            prompt = self.asked("日常清到哪了")
        self.assertIn("2 of 3 tasks are over; worked: 收菜; did not work: 送货; under way: 刷本", prompt)
        self.assertNotIn("right now, as of this message", self.asked())

    def test_she_deals_the_last_game_again_and_leaves_when_asked(self):
        results = []

        def script(session, prompt, options):
            for args in ({"action": "leave"}, {"action": "deal", "game": "dou_dizhu", "level": "hard"}, {"action": "deal"}, {"action": "leave"}):
                results.append((yield from session.use(options, "card_table", args)))
            yield from chat(session, prompt, options)
        self.script = script
        with patch.object(play_api, "begin", Mock(wraps=play_api.begin)) as begin:
            self.line("再来一局")
        [nothing, first, again, left] = results
        self.assertEqual(nothing["error"]["code"], "no_game")
        self.assertEqual(begin.call_args.kwargs, {"game": "dou_dizhu", "level": "hard", "players": 2})
        self.assertEqual((first, left), (again, {"left": True}))
        self.assertIsNone(self.server.card_table.game)
        self.server.avatar["visible"] = False
        results.clear()
        self.line("再来一局")
        self.assertEqual(results[1]["error"]["code"], "character_hidden")


class RemarkTest(Seated):
    def setUp(self):
        super().setUp()
        self.server.gate.enabled = True
        said = patch.object(self.server, "claim_line", Mock(return_value=True))
        self.said = said.start()
        self.addCleanup(said.stop)

    def plays(self, game, cards):
        self.said.reset_mock()
        table = self.server.card_table
        view, rev = table.landlord("play", table.view()["game"]["revision"], cards)
        play_api._stepped(self.server, view, "act", rev)
        return [call.args[1] for call in self.said.call_args_list]

    def test_she_speaks_up_at_a_bomb_and_at_the_end_and_not_at_a_plain_play(self):
        for user, play, words in (("3456789", 1, None), ("33334567", 4, "the user just played a bomb"), ("34", 1, "the user just got down to 1 in hand"),
                                  ("3", 1, "the user played the last card, and the landlord won")):
            with self.subTest(user=user):
                game = self.lay(dealt(user=user))
                said = self.plays(game, game.hands[0][:play])
                self.assertEqual(len(said), words is not None)
                if words:
                    self.assertIn(words, said[0])
                    self.assertNotIn("x 10", said[0], "history keeps this text; her hand is in the material alone")
                    self.assertIn("4 x 10", self.said.call_args.kwargs["material"])

    def test_a_remark_on_one_game_is_not_made_in_the_next(self):
        game = self.lay(dealt(user="33334567"))
        self.plays(game, game.hands[0][:4])
        recheck = self.said.call_args.kwargs["recheck"]
        self.assertTrue(recheck())
        self.lay(dealt())
        self.assertFalse(recheck())

    def test_she_keeps_quiet_when_muted_or_told_not_to_speak_up(self):
        for quiet in (lambda: setattr(self.server, "muted", True), lambda: setattr(self.server.gate, "enabled", False),
                      lambda: setattr(self.server.gate, "dnd", True)):
            game = self.lay(dealt(user="33334567"))
            self.server.muted, self.server.gate.enabled, self.server.gate.dnd = False, True, False
            quiet()
            self.assertEqual(self.plays(game, game.hands[0][:4]), [])

    def test_twenty_one_brings_a_word_when_the_lead_changes_and_when_someone_goes_bust(self):
        def step(her, user, *events):
            sides = {"user": {"hp": user}, "character": {"hp": her}}
            return play_api._moment({"phase": "play", "round": 2, "winner": None, "sides": sides, "events": list(events)})
        end = {"type": "round_end", "round": 2, "winner": "user"}
        self.assertIn("the user just took the lead", step(6, 7, {**end, "hp_loss": {"character": 2}}))
        self.assertIsNone(step(5, 7, {**end, "hp_loss": {"character": 1}}))
        self.assertIn("you just went bust", step(5, 7, {"type": "bust", "side": "character"}))
        self.assertIsNone(step(5, 7, {"type": "bust", "side": "guest1"}))

    def test_her_eyes_go_to_the_user_with_each_sentence_and_to_her_cards_as_she_thinks(self):
        looks = lambda: [i["target"]["kind"] for i in self.server.registry.intents_since(0) if i.get("event") == "gaze"]  # noqa: E731
        relay = Mock(receipt=lambda *_: (True, None), clause_ref=lambda speech_id: {"utterance_id": "u", "clause_id": speech_id},
                     was_cut=lambda _: False, busy=lambda: True)

        def heard(clause, intent=None):
            if intent is not None:
                self.server._clause_intent("line", intent, None, 1, "t", {"utterance_id": "u", "clause_id": clause, "spoken_text_revision": 1})
            self.server.playback(clause, "started", 0, 24000, None, relay=relay)
        heard("a", "explain")
        self.assertEqual(looks(), [], "not at the table")
        self.lay(dealt())
        before = len(looks())
        heard("b", "explain")
        heard("c")
        heard("d", "think")
        self.assertEqual(looks()[before:], ["user", "user", "own_hand"])


if __name__ == "__main__":
    unittest.main()
