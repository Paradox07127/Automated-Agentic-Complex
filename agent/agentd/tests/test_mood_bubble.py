"""The face over her head: from what she says, what her run does and what waits for the user."""
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character.mood_bubble import MoodBubble  # noqa: E402


def presence(state="idle", run_id=None, mood="normal", waiting=0, reminders=(), chosen="relax"):
    return {"role": {"state": state, "run_id": run_id, "body": {"mood": mood}}, "pending": {
        "waiting": waiting, "reminders": [{"id": name, "state": at} for name, at in reminders]}}, chosen


class MoodBubbleTests(unittest.TestCase):
    def setUp(self):
        self.shown, self.may = [], True
        self.bubble = MoodBubble(lambda event, data: self.shown.append((data["face"], data["held"])), lambda: self.may, lambda: 0.0)

    def faces(self, *values):
        for value in values:
            self.bubble.presence(*value)
        shown, self.shown[:] = list(self.shown), []
        return shown

    def test_a_deed_comes_before_the_feeling_and_plain_talk_shows_nothing(self):
        self.bubble.said("greet", "happy")
        self.bubble.said("explain", "happy")
        self.bubble.said("explain", None)
        self.bubble.said("none", "calm")
        self.assertEqual([face for face, _ in self.shown], ["hello", "happy"])

    def test_a_calm_line_keeps_the_bubble_of_what_it_does(self):
        bubble = MoodBubble(lambda event, data: self.shown.append((data["face"], False)), lambda: True, lambda: 0.0, own=lambda: {"plain": "think"})
        for intent in ("think", "acknowledge", "offer", "explain"):
            bubble.said(intent, "calm")
        self.assertEqual([face for face, _ in self.shown], ["ponder", "ok", "proud", "think"])

    def test_happy_plain_and_sad_show_the_bubble_the_game_gives_her(self):
        """A bubble the app has no picture of changes nothing: she shows what everyone shows."""
        for own, faces in (({"happy": "thumbsup", "plain": "think", "sad": "sigh"}, ["good", "think", "sigh"]),
                           ({"happy": "surprise", "plain": "normal", "sad": "sad"}, ["surprised", "sad"])):
            with self.subTest(own=own):
                self.shown.clear()
                bubble = MoodBubble(lambda event, data: self.shown.append(data["face"]), lambda: True, lambda: 0.0, own=lambda: own)
                for emotion in ("happy", "calm", "sad"):
                    bubble.said("explain", emotion)
                self.assertEqual(self.shown, faces)
        bubble.presence(*presence())
        self.shown.clear()
        for mood in ("low", "happy"):
            bubble.presence(*presence(mood=mood))
        self.assertEqual(self.shown, ["sad", "surprised"])

    def test_a_run_shows_each_of_its_states_once_and_her_thinking_until_it_ends(self):
        self.assertEqual(self.faces(presence("thinking")), [], "what already goes on at the start is no change")
        self.faces(presence())
        self.assertEqual(self.faces(presence("thinking", "r1")), [("think", True)])
        self.assertEqual(self.faces(presence("running_tool", "r1")), [(None, False), ("work", False)])
        self.assertEqual(self.faces(presence("thinking", "r1"), presence("running_tool", "r1")), [])
        self.assertEqual(self.faces(presence("done", "r1")), [("good", False)])
        self.assertEqual(self.faces(presence("thinking", "r2")), [("think", True)])
        self.assertEqual(self.faces(presence("done", "r2")), [(None, False)], "an answer without work is no feat")

    def test_a_new_question_shows(self):
        self.faces(presence())
        self.assertEqual(self.faces(presence(waiting=1)), [("look", False)])
        self.assertEqual(self.faces(presence()), [], "an answered one is no news")

    def test_her_mood_shows_once_as_it_gets_better_or_worse_and_not_as_only_her_vigour_changes(self):
        self.faces(presence())
        steps = [("lively", None), ("normal", None), ("lazy", None), ("down", "sigh"), ("low", "sad"), ("low", None), ("down", "sigh"),
                 ("normal", "grin"), ("pleased", "proud"), ("happy", "happy"), ("delighted", "cheer"), ("happy", "happy"),
                 ("normal", None), ("low", "sad"), ("lazy", "grin"), ("down", "sigh"), ("lively", "grin")]
        for mood, face in steps:
            with self.subTest(mood=mood):
                self.assertEqual(self.faces(presence(mood=mood)), [(face, False)] if face else [])

    def test_a_yawn_or_a_fidget_does_not_show_her_mood_again(self):
        self.faces(presence(), presence(mood="low"))
        for activity, mood in (("fidget", "normal"), ("yawn", "sleepy"), ("react", "sad")):
            self.assertEqual(self.faces(presence(chosen=activity, mood=mood), presence(mood="low")), [], activity)
        self.assertEqual(self.faces(presence(chosen="react", mood="happy"), presence(mood="pleased")), [("proud", False)])

    def test_a_mood_that_a_touch_brings_does_not_take_the_place_of_her_first_face(self):
        now = [0.0]
        self.bubble._clock = lambda: now[0]
        self.faces(presence())
        self.bubble.first("sulky")
        self.assertEqual(self.faces(presence(mood="happy")), [("sulky", False)])
        now[0] = 60.0
        self.assertEqual(self.faces(presence(), presence(mood="happy")), [("happy", False)])

    def test_a_reminder_shows_when_it_comes_due_not_when_it_is_set(self):
        self.faces(presence())
        self.assertEqual(self.faces(presence(reminders=[("t1", "on")])), [])
        self.assertEqual(self.faces(presence(reminders=[("t1", "due")]), presence(reminders=[("t1", "due")])), [("hurry", False)])

    def test_a_word_said_as_her_thinking_begins_does_not_leave_it_up_for_good(self):
        shown, saying = [], []
        def publish(event, data):
            if data["face"] == "think":  # she speaks on another thread just before this goes out
                saying.append(threading.Thread(target=bubble.said, args=("greet", None)))
                saying[0].start(); saying[0].join(0.2)
            shown.append((data["face"], data["held"]))
        bubble = MoodBubble(publish, lambda: True, lambda: 0.0)
        for state in ("idle", "thinking"):
            bubble.presence(*presence(state, "r1"))
        saying[0].join(5)
        bubble.presence(*presence("done", "r1"))
        self.assertNotEqual(shown[-1], ("think", True))

    def test_hidden_or_dancing_she_shows_nothing(self):
        self.faces(presence())
        self.may = False
        self.bubble.said("greet", None)
        self.bubble.show("ponder")
        self.assertEqual(self.faces(presence("thinking", "r1")), [])

    def test_at_the_card_table_only_the_game_and_her_answers_give_her_a_face(self):
        shown = []
        bubble = MoodBubble(lambda event, data: shown.append(data["face"]), lambda: True, at_table=lambda: True)
        bubble.presence(*presence())
        for state in ("thinking", "running_tool", "done"):
            bubble.presence(*presence(state, "r1"))
        self.assertEqual(shown, [])
        bubble.played("smug")
        bubble.said("greet", None)
        self.assertEqual(shown, ["grin", "hello"])


if __name__ == "__main__":
    unittest.main()
