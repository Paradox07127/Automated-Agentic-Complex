"""What she and the user did together of late: how it is kept, where it comes from, and the turn that is told of it."""
import unittest
import unittest.mock

import support
import test_server
from character.mood import WHY, WHY_ABOVE, WHY_ASKED  # noqa: E402
from character.together import KEPT, LASTS, MERGES, TOLD, Together, played  # noqa: E402
from test_character_agent_integration import IntegrationFixture  # noqa: E402

USER, HER = "user", "character"


def twenty_one(winner, hp=2, phase="game_over", places=None, sides=(USER, HER)):
    return {"phase": phase, "round": 6, "max_hp": 10, "winner": winner, "places": places or {},
            "sides": {side: {"hp": hp if side == winner or phase != "game_over" else 0} for side in sides}}


def dou_dizhu(landlord, winner, phase="game_over"):
    return {"mode": "landlord", "phase": phase, "landlord": landlord, "winner": winner, "counts": [0 if i == winner else 3 + i for i in range(3)]}


class TogetherTest(unittest.TestCase):
    def setUp(self):
        self.now, self.shown = 0.0, "aster"
        self.together = Together(lambda: self.shown, lambda: self.now)

    def told(self):
        """Each thing told, the oldest first."""
        text, _ = self.together.told()
        before, after = TOLD.split("{}")
        return text.removeprefix(before).removesuffix(after).split("; ") if text else []

    def test_repeats_close_together_are_one_with_a_count_and_go_after_an_hour(self):
        self.assertEqual(self.together.told(), ("", frozenset()))
        for minute, kind in ((0, "pat"), (1, "pat"), (2, "drag"), (3, "pat"), (4, "chat")):
            self.now = minute * 60.0
            self.together.did(kind)
        self.now = 10 * 60.0
        self.assertEqual(self.told(), ["8 min ago the user picked you up and moved you", "7 min ago the user patted your head 3 times"])
        self.assertEqual(self.together.told()[1], {"pat", "drag"})
        self.now = 3 * 60 + MERGES + 1
        self.together.did("pat")
        self.assertEqual(self.told()[-1], "just now the user patted your head")
        self.now = 2 * 60 + LASTS + 1
        self.assertEqual([thing.split("the user")[1] for thing in self.told()], [" patted your head 3 times", " patted your head"])
        self.now += LASTS
        self.assertEqual(self.together.told(), ("", frozenset()))

    def test_only_the_latest_few_are_kept(self):
        for turn in range(KEPT + 3):
            self.now += 60
            self.together.game("aster", twenty_one(USER, hp=turn + 1))
        self.assertEqual(len(self.told()), KEPT)
        self.assertIn(f"{KEPT + 3} of 10", self.told()[-1])

    def test_each_has_her_own_and_a_hidden_one_takes_nothing(self):
        self.together.did("pat")
        self.shown = "birch"
        self.assertEqual(self.told(), [])
        self.together.did("gift")
        self.shown = None
        self.together.did("pinch")
        self.together.dance_began("mmd_song", "Song")
        self.assertEqual(self.told(), [])
        self.shown = "aster"
        self.assertEqual(self.told(), ["just now the user patted your head"])
        self.together.reset("aster")
        self.assertEqual(self.told(), [])
        self.shown = "birch"
        self.assertEqual(self.told(), ["just now the user gave you a gift"])
        self.together.reset()
        self.assertEqual(self.told(), [])

    def test_a_dance_is_told_as_whole_only_once_that_dance_completed_and_stays_hers_who_danced_it(self):
        self.together.dance_began("mmd_song", "Song")
        self.assertEqual(self.told(), ['just now the user had you dance to "Song"'])
        self.now = 17
        self.together.dance_completed("mmd_other")
        self.assertEqual(self.told(), ['just now the user had you dance to "Song"'])
        self.together.dance_began("mmd_song", "Song")
        self.assertEqual(self.told(), ['just now the user had you dance to "Song" 2 times'], "she still dances")
        self.shown, self.now = "birch", 253
        self.together.dance_completed("mmd_song")
        self.assertEqual(self.told(), [])
        self.shown = "aster"
        self.assertEqual(self.told(), ['just now the user had you dance to "Song" 2 times, the last time to the end'])
        self.together.dance_began("mmd_other", "Other")
        self.together.reset()
        self.together.dance_completed("mmd_other")
        self.assertEqual(self.told(), [], "cleared while she danced")

    def test_a_game_tells_who_won_and_how_close_it_was(self):
        for game, words in (
                (twenty_one(USER), "you and the user played twenty-one: the user won in round 6 with 2 of 10 health left"),
                (twenty_one(HER, 9), "you and the user played twenty-one: you won in round 6 with 9 of 10 health left"),
                (twenty_one(None), "you and the user played twenty-one: nobody won, the last ones left all fell in round 6"),
                (twenty_one("guest1", places={"guest1": 1, HER: 2, USER: 3}, sides=(USER, "guest1", HER)),
                 "you and the user played twenty-one with 1 more at the table: another player won in round 6 with 2 of 10 health left, "
                 "places: you 2, the user 3"),
                (twenty_one(None, 4, "shop"), "you and the user played twenty-one and left it unfinished in round 6, health left: the user 4, you 4"),
                (dou_dizhu(0, 0), "you and the user played Dou Dizhu with a third player: the user was the landlord and won, "
                                  "cards left: the user 0, you 4, the third player 5"),
                (dou_dizhu(1, 0), "you and the user played Dou Dizhu with a third player: you were the landlord and lost, "
                                  "cards left: the user 0, you 4, the third player 5"),
                (dou_dizhu(None, None, "bid"), "you and the user played Dou Dizhu with a third player and left it unfinished")):
            with self.subTest(words):
                self.assertEqual(played(game), words)


class TogetherSourcesTest(test_server.FeedServerCase):
    request = support.request

    def told(self):
        return self.server.together.told()[0]

    def post(self, path, body, status=204):
        self.assertEqual(self.request("POST", path, body)[0], status)

    def dance(self, *phases, action="mmd_waltz"):
        for phase in phases:
            self.post("/behavior/action_played", {"id": action, "phase": phase})

    def test_touches_a_gift_and_a_dance_reach_her_and_a_clear_of_the_chat_or_her_memory_takes_them(self):
        self.enterContext(unittest.mock.patch.object(self.server.characters, "motion_titles", lambda cid: {"mmd_waltz": "蜜月", "wave": "Wave"}))
        for path in ("/memory?scope=history", "/memory?scope=facts", "/memory?scope=character_facts&character=aster"):
            with self.subTest(path=path):
                self.post("/interaction/record", {"kind": "pat"})
                self.request("POST", "/interaction/tap", {"character_id": "aster", "region": "head"})
                self.request("POST", "/interaction/tap", {"character_id": "aster", "region": "arm"})
                self.post("/interaction/record", {"kind": "drag"})
                self.post("/interaction/gift", {"character_id": "aster"}, 202)
                self.dance("started", "completed", action="wave")
                self.dance("rejected")
                self.dance("started", "completed")
                self.assertEqual(self.told(), TOLD.format(
                    'just now the user patted your head; just now the user picked you up and moved you; just now the user gave you a gift; '
                    'just now the user had you dance to "蜜月" to the end'))
                self.assertEqual(self.request("DELETE", path)[0], 200)
                self.assertEqual(self.told(), "")
                self.server.clock = lambda at=self.server.clock() + 60: at  # the next touch is no second word of the last
        self.dance("started", "interrupted")
        self.dance("started", "completed", action="wave")
        self.assertIn('dance to "蜜月"', self.told())
        self.assertNotIn("to the end", self.told(), "she was hidden or stopped, and another motion ended")
        self.server.character = None
        self.dance("started")

    def test_with_mood_changes_off_she_still_knows(self):
        self.server.mood.switch(False)
        self.post("/interaction/record", {"kind": "pat"})
        self.assertIn("patted your head", self.told())


class TogetherTurnTest(IntegrationFixture):
    def asked(self, text="在吗"):
        """(the prompt, the system prompt) of the next message."""
        self.line(text)
        support.until(self, lambda: not self.server._live_lines, support.HANG)
        call = next(session for session in reversed(self.sessions) if session.calls).calls[-1]
        return call["prompt"], call["system_prompt"]

    def test_a_reply_to_the_user_is_told_and_nothing_else_is(self):
        calm, system = self.asked()
        self.assertNotIn("did together", calm)
        self.server.together.did("pat")
        self.server.together.dance_began("mmd_mail", "me@example.com")
        self.server.together.game(self.server.character, twenty_one(USER, 1))
        prompt, after = self.asked()
        self.assertEqual(after, system, "it must not end the session")
        for words in ("patted your head", "the user won in round 6 with 1 of 10", 'dance to "[已遮蔽:邮箱]"'):
            self.assertEqual(prompt.count(words), 1, words)
        self.assertTrue(self.server.claim_line("own", "（主动搭话）"))
        support.until(self, lambda: not self.server._live_lines, support.HANG)
        self.assertNotIn("did together", self.sessions[-1].calls[-1]["prompt"])

    def test_a_mood_whose_cause_is_told_with_it_names_it_once(self):
        self.server.mood.felt("pat")
        self.assertIn(WHY_ASKED.format(WHY["pat"]), self.asked()[0])
        self.server.together.did("pat")
        prompt, _ = self.asked()
        self.assertIn(WHY_ABOVE.format("the pat on your head"), prompt)
        self.assertEqual(prompt.count("patted your head"), 1)


if __name__ == "__main__":
    unittest.main()
