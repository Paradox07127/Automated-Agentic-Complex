"""What she takes in of the window of 一起看: when she looks, what she keeps, and when she speaks."""
import sqlite3
import threading
from types import SimpleNamespace
import unittest
from unittest import mock

import numpy as np

import support  # noqa: F401
from brain.egress import EgressPolicy
from character.viewer import AGAIN, LATEST, NOTHING_NEXT, SILENCE, SOONEST, WORDS, Viewer, parse
from character_agent.harness.transport import HarnessError
from character_agent.services.watch_talk import LOOKS, WatchTalk
from observation.captions import Captions

FILM = {"window_id": 1, "pid": 2, "app": "IINA", "bundle_id": "iina", "title": "film.mkv"}
QUIET = "seen: 两人在桥上说话\nfeel: calm 1\nsay: -"


def scene(seed):
    return np.random.default_rng(seed).integers(0, 256, (72, 128), dtype=np.uint8)


class Session:
    running = True

    def __init__(self, engine):
        self.engine = engine

    def takes_pictures(self, rules, cancelled):
        self.engine.rules = rules
        return self.engine.pictures

    def stream(self, news, *, images=(), **_):
        self.engine.asked.append((news, len(images)))
        answer = self.engine.answers.pop(0) if self.engine.answers else QUIET
        if answer.isidentifier():
            raise HarnessError("incomplete", failure={"code": answer})
        yield {"type": "result", "success": True, "text": answer, "usage": {}}

    def close(self):
        self.engine.closed += 1


class Engine:
    full, backend, auth_source, connection, server = False, "claude", None, None, None

    def __init__(self):
        self.pictures, self.asked, self.answers, self.opened, self.closed, self.metered = True, [], [], 0, 0, 0

    def config(self, background):
        config = {"backend": self.backend, "model": "m"}
        if self.auth_source is not None:
            config["auth_source"] = self.auth_source
        return config

    def _pi_connection(self, config):
        return self.connection

    def route_error(self, config):
        return None

    def _session_factory(self, _, config, **__):
        self.opened += 1
        config["_pi_account"] = self.opened  # as a Pi session names its own
        return Session(self)

    def _model(self, config):
        return config["model"]

    def meter(self, _, config, *__):
        self.metered, self.counted_under = self.metered + 1, config.get("_pi_account")
        if self.full:
            raise sqlite3.OperationalError("database or disk is full")

    def start(self, purpose):
        return None

    def done(self, purpose):
        pass


class ViewerTest(unittest.TestCase):
    def setUp(self):
        self.now, self.seq, self.engine = 0.0, 0, Engine()
        self.faces, self.said, self.alone, self.sends, self.ends = [], [], True, 0, 0
        self.viewer = Viewer(talk=lambda: WatchTalk(self.engine, self.engine), persona=lambda: "", user=lambda: "you", language=lambda: None,
                             masked=lambda text: text.replace("hunter2", "***"), react=self.faces.append,
                             say=lambda text, emotion, still: self.said.append(text) or True, alone=lambda: self.alone,
                             changed=lambda: None, ended=self.ended, clock=lambda: self.now)
        self.viewer.begin("w1", FILM)
        self.addCleanup(self.viewer.end)

    def ended(self):
        self.ends += 1

    def watch(self, seconds, picture=None, lines=()):
        """The shell's part of it, once a second. picture(second) -> what the window shows."""
        for second in range(seconds):
            self.now, self.seq = self.now + 1, self.seq + 1
            told = self.viewer.frame("w1", self.seq, picture(second) if picture else scene(self.seq))
            if told["read"]:
                self.viewer.words("w1", lines(second) if callable(lines) else lines)
            if told["moments"]:
                self.moments, self.sends = told["moments"], self.sends + 1
                self.viewer.picture("w1", "/9j/", False)
            if told["now"]:
                self.viewer.picture("w1", "now", True)
            self.settle()

    def settle(self):
        for thread in sorted(threading.enumerate(), key=lambda thread: thread.name, reverse=True):
            if thread.name in ("watch-look", "watch-close"):
                thread.join(5)

    def test_the_model_is_told_which_window_it_is_without_the_secrets_in_its_title(self):
        self.viewer.begin("w1", {**FILM, "title": "hunter2.mkv"})
        self.assertNotIn("hunter2", self.viewer.told())
        self.watch(int(LATEST))
        self.assertIn('"***.mkv" (IINA)', self.engine.rules)

    def test_a_changed_api_address_gets_a_new_conversation_and_the_old_one_not_a_word_more(self):
        self.engine.backend, first, second = "pi", {"base_url": "https://one.example"}, {"base_url": "https://two.example"}
        talk = WatchTalk(self.engine, self.engine)
        look = lambda: talk.answer(lambda pictures: "", lambda: "So far. ", lambda pictures: "News.", None)  # noqa: E731
        self.engine.connection = first
        look(), look()
        self.assertEqual((self.engine.opened, self.engine.closed), (1, 0))
        self.engine.connection = second
        look()
        self.assertEqual((self.engine.opened, self.engine.closed, self.engine.asked[-1][0]), (2, 1, "So far. News."))
        self.engine.connection = first
        with self.assertRaises(ValueError):
            talk.sum_up("Sum up.")
        self.assertEqual((len(self.engine.asked), self.engine.closed), (3, 2))

    def test_a_changed_title_or_language_starts_a_new_conversation_with_the_new_rules(self):
        state = {"user": "Alice", "language": "English"}
        self.viewer._user, self.viewer._language = lambda: state["user"], lambda: state["language"]
        self.watch(int(LATEST))
        self.assertEqual((self.engine.opened, self.engine.closed), (1, 0))
        self.assertIn("Alice", self.engine.rules)
        self.assertIn("English", self.engine.rules)
        self.watch(int(LATEST))
        self.assertEqual((self.engine.opened, self.engine.closed), (1, 0))
        state["user"] = "Bob"
        self.watch(int(LATEST))
        self.assertEqual((self.engine.opened, self.engine.closed), (2, 1))
        self.assertIn("Bob", self.engine.rules)
        state["language"] = "Japanese"
        self.watch(int(LATEST))
        self.assertEqual((self.engine.opened, self.engine.closed), (3, 2))
        self.assertIn("Japanese", self.engine.rules)

    def test_a_changed_api_key_or_address_for_codex_or_claude_starts_a_new_conversation(self):
        for backend, provider in (("codex", "openai"), ("claude", "anthropic")):
            with self.subTest(backend=backend):
                engine = Engine()
                engine.backend, engine.auth_source = backend, "api_key"
                saved = {"base_url": "https://one.example", "api_key": "sk-secret-one"}
                engine.server = SimpleNamespace(models=SimpleNamespace(snapshot=lambda: {"backends": {provider: dict(saved)}}))
                talk = WatchTalk(engine, engine)
                look = lambda: talk.answer(lambda pictures: "", lambda: "So far. ", lambda pictures: "News.", None)  # noqa: E731
                look(), look()
                self.assertEqual((engine.opened, engine.closed), (1, 0))
                self.assertNotIn("sk-secret-one", repr(talk._route))
                saved["base_url"] = "https://two.example"
                look()
                self.assertEqual((engine.opened, engine.closed, engine.asked[-1][0]), (2, 1, "So far. News."))
                saved["api_key"] = "sk-secret-two"
                look()
                self.assertEqual((engine.opened, engine.closed, engine.asked[-1][0]), (3, 2, "So far. News."))
                self.assertNotIn("sk-secret-two", repr(talk._route))
                saved["base_url"] = "https://three.example"
                with self.assertRaises(ValueError):
                    talk.sum_up("Sum up.")
                self.assertEqual((len(engine.asked), engine.closed), (4, 3))

    def test_a_still_picture_costs_nothing(self):
        self.watch(3)
        self.assertTrue(self.viewer.moving())
        self.watch(300, lambda _: scene(1))
        self.assertEqual((len(self.engine.asked), self.sends, self.viewer.moving()), (1, 1, False))

    def test_a_remark_that_is_held_back_still_shows_on_her_face(self):
        self.viewer._say = lambda *_: False
        self.engine.answers = ["seen: x\nfeel: happy 3\nsay: 哈哈！"]
        self.watch(int(LATEST))
        self.assertEqual(self.faces, ["happy"])

    def test_one_picture_holds_the_whole_stretch_and_the_words_in_it(self):
        self.watch(int(SOONEST), lines=lambda second: ["你说好十二点前睡的"] if 5 <= second < 8 else [])
        (news, pictures), = self.engine.asked
        self.assertEqual(pictures, 1)
        self.assertEqual(news.count("你说好十二点前睡的"), 1)
        self.assertEqual((len(self.moments), self.moments), (4, sorted(self.moments)))
        self.assertEqual(self.moments[-1], self.seq)

    def test_only_the_strongest_moment_is_spoken_and_a_strong_one_shows_on_her_face(self):
        self.engine.answers = ["seen: a\nfeel: happy 1\nsay: 有意思", "seen: b\nfeel: surprised 2\nsay: 哇", "seen: c\nfeel: happy 3\nsay: 白纸黑字，看你往哪赖！"]
        self.watch(3 * int(LATEST))
        self.assertEqual((self.faces, self.said), (["surprised"], ["白纸黑字，看你往哪赖！"]))
        self.assertIn("You said: 白纸黑字", self.viewer.told())

    def test_a_model_that_takes_no_pictures_gets_the_words(self):
        self.engine.pictures = False
        self.watch(3 * int(LATEST), lines=lambda second: [f"line number {second // 4} of it"])
        self.assertEqual(self.viewer.sees, "words")
        self.assertEqual({pictures for _, pictures in self.engine.asked}, {0})
        self.assertLessEqual(self.sends, 1, "no picture is made for it once that is known")

    def test_once_a_model_is_known_to_take_no_pictures_its_next_conversation_starts_with_the_rules_it_runs_by(self):
        self.engine.pictures, started = False, []
        talk = WatchTalk(self.engine, self.engine)
        for self.engine.backend in ("claude", "codex"):
            talk.answer(lambda pictures: f"pictures: {pictures}", lambda: "", lambda pictures: "News.", None)
            started.append(self.engine.rules)
        self.assertEqual(started, ["pictures: True", "pictures: False"])
        self.assertEqual(self.engine.counted_under, 2, "a look is counted under the account of the session that took it")

    def test_of_a_long_film_she_keeps_the_story_of_each_part_and_begins_a_new_conversation_from_it(self):
        self.engine.answers = ["seen: 开场的雨夜\nfeel: calm 0\nsay: -"] + [QUIET] * (LOOKS - 1) + ["林夏为了救弟弟，把信交给了老周。"]
        self.watch((LOOKS + 1) * int(LATEST))
        self.assertEqual((self.engine.opened, len(self.engine.asked)), (2, LOOKS + 2))
        self.assertEqual(len(self.engine.asked), self.engine.metered)
        for told in (self.engine.asked[-1][0], self.viewer.told()):
            self.assertIn("林夏为了救弟弟，把信交给了老周。", told)
            self.assertNotIn("开场的雨夜", told)

    def test_without_the_story_of_a_part_she_keeps_the_lines_of_it(self):
        self.engine.answers = ["seen: 开场的雨夜\nfeel: calm 0\nsay: -"] + [QUIET] * (LOOKS - 1) + ["quota_exhausted"]
        self.watch(LOOKS * int(LATEST) + int(AGAIN + LATEST))
        self.assertIn("开场的雨夜", self.engine.asked[LOOKS + 1][0])
        self.assertIn("开场的雨夜", self.viewer.told())

    def test_after_a_long_silence_a_strong_moment_is_enough_to_speak(self):
        strong = "seen: b\nfeel: surprised 2\nsay: 哇"
        self.engine.answers = [strong] * 40
        self.watch(int(SILENCE) - 1)
        self.assertEqual(self.said, [])
        self.watch(int(LATEST) + 1)
        self.assertEqual(self.said, ["哇"])
        self.watch(int(SILENCE) - int(LATEST) - 1)
        self.assertEqual(self.said, ["哇"])

    def during_the_answer(self, act):
        """act() runs while the model is at its first answer."""
        stream = Session.stream

        def held(session, *args, **kwargs):
            with mock.patch.object(Session, "stream", stream):
                act()
            yield from stream(session, *args, **kwargs)
        return mock.patch.object(Session, "stream", held)

    def test_what_comes_late_from_the_window_before_stays_out_of_this_one(self):
        self.watch(3)
        self.viewer.begin("w2", {**FILM, "title": "second.mkv"})
        self.assertEqual(self.viewer.frame("w1", 9, scene(9)), NOTHING_NEXT)
        for at, lines in enumerate((["a line of the first"], [])):
            self.now += at
            self.viewer.words("w1", lines)
        self.now += LATEST
        self.assertTrue(self.viewer.frame("w2", 1, scene(1))["on"])
        self.viewer._live.happened = self.viewer._live.wanted = True
        self.viewer.picture("w1", "old", True)
        self.viewer.picture("w1", "old", False)
        self.settle()
        self.assertEqual((self.viewer._live.shown, self.engine.asked), (None, []))
        self.assertNotIn("a line of the first", self.viewer.told())

    def test_a_password_under_its_label_is_masked_though_the_two_are_lines_of_their_own(self):
        self.viewer._masked = EgressPolicy().kept
        self.watch(int(SOONEST), lines=lambda second: ["password:", "hunter2"] if second < 3 else [])
        (news, _), = self.engine.asked
        self.assertIn("password:", news)
        self.assertNotIn("hunter2", news + self.viewer.told())

    def test_a_remark_or_a_face_that_fails_does_not_end_her_looking(self):
        def full(*_):
            raise sqlite3.OperationalError("database or disk is full")
        for part, strength in (("_say", 3), ("_react", 2)):
            self.engine.asked, self.engine.answers = [], [f"seen: x\nfeel: happy {strength}\nsay: 哈哈！"]
            with mock.patch.object(self.viewer, part, full), mock.patch.object(threading, "excepthook"):
                self.watch(int(LATEST))
            self.watch(int(LATEST))
            self.assertGreater(len(self.engine.asked), 1, part)

    def test_a_remark_written_down_after_the_end_is_forgotten_too(self):
        def say(*_):
            self.viewer.end()
            self.ends = 0
            return True
        self.viewer._say = say
        self.engine.answers = ["seen: c\nfeel: happy 3\nsay: 太好了！"]
        self.watch(int(LATEST))
        self.assertEqual(self.ends, 1)

    def test_the_words_a_model_is_at_are_in_the_chat_meanwhile_and_once(self):
        told = []
        with self.during_the_answer(lambda: told.append(self.viewer.told())):
            self.watch(int(SOONEST), lines=lambda second: ["记住这个名字"] if second < 3 else [])
        self.assertEqual([text.count("记住这个名字") for text in (*told, self.viewer.told())], [1, 0])

    def test_an_answer_that_comes_once_she_only_answers_shows_nothing_and_is_not_followed_by_a_story(self):
        self.engine.answers = [QUIET] * (LOOKS - 1) + ["seen: c\nfeel: happy 3\nsay: 太好了！"]
        self.watch((LOOKS - 1) * int(LATEST))
        asked = len(self.engine.asked)
        self.assertEqual(asked, LOOKS - 1)
        with self.during_the_answer(lambda: setattr(self, "alone", False)):
            self.watch(int(LATEST))
        self.assertEqual((len(self.engine.asked) - asked, self.faces, self.said), (1, [], []))
        self.assertIn(" c", self.viewer.told())

    def test_words_that_stay_on_a_still_picture_are_read_without_another_look_at_them(self):
        self.alone, reads = False, []
        self.watch(40, lambda _: scene(1), lines=lambda second: reads.append(second) or ["按任意键继续"])
        self.assertEqual(len(reads), 1)
        self.assertEqual(self.viewer.told().count("00:01 按任意键继续"), 1)

    def test_a_failed_model_waits_and_loses_no_words(self):
        self.engine.answers = ["quota_exhausted"]
        self.watch(int(SOONEST), lines=lambda second: ["记住这个名字"] if second < 3 else [])
        self.assertEqual(self.viewer.sees, "no_model")
        self.watch(int(AGAIN) - 5)
        self.assertEqual(len(self.engine.asked), 1)
        self.watch(int(LATEST))
        self.assertIn("记住这个名字", self.engine.asked[1][0])

    def test_a_look_that_cannot_be_recorded_ends_neither_her_looking_nor_the_watch(self):
        self.engine.full = True
        with self.assertLogs("character.viewer", "ERROR"):
            self.watch(int(LATEST))
        self.engine.full = False
        self.watch(int(AGAIN + LATEST))
        self.assertGreater(len(self.engine.asked), 1)
        self.assertEqual(self.viewer.sees, "pictures")

    def test_a_model_that_takes_no_pictures_is_not_asked_about_nothing(self):
        self.engine.pictures = False
        self.watch(5 * int(LATEST), lines=lambda second: ["only here"] if second < 3 else [])
        self.assertEqual(len(self.engine.asked), 1)
        self.assertNotIn("Moments", self.engine.asked[0][0])

    def test_turning_on_masking_hides_words_already_buffered_before_they_are_sent(self):
        egress = EgressPolicy(redact=False)
        self.viewer._masked = egress.kept
        self.engine.answers = ["seen: password: hunter2\nfeel: calm 0\nsay: -", "quota_exhausted"]
        self.watch(int(LATEST))
        self.watch(int(SOONEST), lines=lambda second: ["password:", "hunter2"] if second < 3 else [])
        self.assertEqual(len(self.engine.asked), 2)
        egress.set_redact(True)
        self.assertIn("password:", self.viewer.told())
        self.assertNotIn("hunter2", self.viewer.told())
        self.watch(int(AGAIN))
        self.assertEqual(len(self.engine.asked), 3)
        self.assertIn("password:", self.engine.asked[-1][0])
        self.assertNotIn("hunter2", self.engine.asked[-1][0])

    def test_when_she_only_answers_no_model_looks_but_a_question_gets_the_words_and_a_picture(self):
        self.alone = False
        self.watch(120, lines=lambda second: ["hunter2 is the key"] if second < 3 else [])
        self.assertEqual((self.engine.asked, self.sends), ([], 0))
        self.assertIn("*** is the key", self.viewer.told())
        shown = []
        asking = threading.Thread(target=lambda: shown.append(self.viewer.show(5)))
        asking.start()
        while not self.viewer._live.wanted:
            pass
        self.watch(1)
        asking.join(5)
        self.assertEqual((shown, self.engine.asked), (["now"], []))

    def test_hours_without_a_look_keep_the_newest_words_alone(self):
        self.alone = False
        self.watch(400, lines=lambda second: [f"{chr(0x4e00 + 7 * second)}{chr(0x5e00 + 7 * second)}"])
        self.assertEqual(len(self.viewer._live.words), WORDS)

    def test_a_black_picture_is_told_and_not_sent(self):
        self.watch(60, lambda _: np.zeros((72, 128), np.uint8))
        self.assertEqual((self.viewer.sees, self.sends, self.engine.asked), ("black", 0, []))

    def test_an_answer_that_comes_after_the_end_does_nothing(self):
        ask = self.engine._session_factory

        def factory(*args, **kwargs):
            self.viewer.end()
            return ask(*args, **kwargs)
        self.engine._session_factory = factory
        self.engine.answers = ["seen: c\nfeel: happy 3\nsay: 太好了！"]
        self.watch(int(LATEST))
        self.settle()
        self.assertEqual((self.said, self.faces, self.viewer.told()), ([], [], ""))
        self.assertEqual((self.engine.opened, self.engine.closed), (1, 1))


class ParseTest(unittest.TestCase):
    def test_reads_what_small_models_write(self):
        self.assertEqual(parse("**Seen**: 她敲玻璃\n- feel：surprised, 3\nsay: 「谁啊！」"), ("她敲玻璃", "surprised", 3, "谁啊！"))
        self.assertEqual(parse("seen: x\nfeel: calm 0\nsay: -"), ("x", "calm", 0, None))
        with self.assertRaises(ValueError):
            parse("I cannot help with that.")

    def test_a_line_left_empty_does_not_take_the_next_one(self):
        with self.assertRaises(ValueError):
            parse("seen: \nfeel: sad 3\nsay: hello")
        self.assertEqual(parse("seen: x\nfeel:\nsay: hello"), ("x", None, 0, "hello"))


class CaptionsTest(unittest.TestCase):
    def test_a_line_that_fades_in_and_is_misread_comes_once_in_its_longest_reading(self):
        captions, found = Captions(), []
        for at, lines in enumerate([["今晚十二"], ["只今晚十二点前睡。真的。"], ["今晚十二点前睡。真的"], ["行，这话我可记下了！"], ["行，这话我可记下了"], [], ["今晚十二点前睡。真的。"]]):
            found += captions.read(at, lines)
        self.assertEqual([text for _, text in found], ["只今晚十二点前睡。真的。", "行，这话我可记下了！"])

    def test_a_line_that_holds_an_earlier_one_is_a_line_of_its_own(self):
        for first, second in (("不是", "不是我干的，是他"), ("No.", "No. I will never forgive you"), ("go", "He is a good man and we are going"),
                              ("I don't know who killed him", "I don't know")):
            captions, found = Captions(), []
            for at, lines in enumerate([[first], [first], [], [second], [second], []]):
                found += captions.read(at, lines)
            self.assertEqual([text for _, text in found], [first, second])

    def test_each_line_comes_with_the_name_that_stands_above_it(self):
        captions, found = Captions(), []
        for at, lines in enumerate([["陈千语", "你来了。"], ["陈千语", "坐吧。"], ["佩丽卡", "谢谢你，千语。"], ["陈千语", "别客气。"], []]):
            found += captions.read(at, lines)
        self.assertEqual([text for _, text in found], ["陈千语: 你来了。", "陈千语: 坐吧。", "佩丽卡", "谢谢你，千语。", "陈千语: 别客气。"])

    def texts(self, *readings):
        captions = Captions()
        return [text for at, lines in readings for _, text in captions.read(at, lines)]

    def test_a_line_much_like_one_already_told_is_a_line_of_its_own(self):
        for first, second in (("It is safe now.", "It is not safe now."), ("There are 10 guards.", "There are 20 guards."), ("他是凶手", "他不是凶手")):
            self.assertEqual(self.texts((0, [first]), (1, []), (2, [second]), (3, []), (4, [first]), (5, [])), [first, second])

    def test_a_line_told_while_it_stands_is_not_told_again_for_a_misread_letter(self):
        self.assertEqual(self.texts(*((at, ["Press amy key to go on" if at % 3 == 2 else "Press any key to go on"]) for at in range(20))),
                         ["Press any key to go on"])

    def test_the_same_line_is_news_again_once_it_was_gone_long_enough(self):
        self.assertEqual(self.texts((0, ["快跑！"]), (1, []), (50, ["快跑！"]), (51, [])), ["快跑！", "快跑！"])
        self.assertEqual(self.texts((0, ["快跑！"]), (50, ["快跑！"]), (51, [])), ["快跑！", "快跑！"])

    def test_two_lines_of_one_picture_stay_two(self):
        self.assertEqual(self.texts((0, ["Sam", "Sam is coming."]), (1, ["Sam", "Sam is coming."]), (2, [])), ["Sam", "Sam is coming."])
        self.assertEqual(self.texts((0, ["There are 10 guards.", "There are 20 guards."]), (1, ["There are 20 guards."]), (2, [])),
                         ["There are 10 guards.", "There are 20 guards."])

    def test_writing_that_stays_comes_once(self):
        captions = Captions()
        self.assertEqual(sum(len(captions.read(at, ["CHANNEL 5", "12:03"])) for at in range(100)), 1)


if __name__ == "__main__":
    unittest.main()
