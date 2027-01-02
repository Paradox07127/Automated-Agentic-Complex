"""A collaboration around its work (live/session.py, live/reactor.py): her voice and her marks, the user's dictation, the pictures it takes,
its sleep and its end, a lost connection, and what the panel, the chat and the background tasks bring to it."""
import threading
import time
import unittest
from unittest.mock import Mock, patch

from live_support import Collaboration, ProviderError, Talk, Timers, Voice, until
from brain.markers import EMOTIONS
from character.guide import LINGER, MARKS
from infra import plugins
from live.intent import no_view
from live.session import IDLE_SECONDS

DONE = '["done","好了"]\n'


def held(*lines):
    """A reply that writes lines and then goes on until it is cut."""
    def answer(text, cancelled):
        yield from lines
        until(cancelled)
    return answer


class Companion(unittest.TestCase):
    def setUp(self):
        for name, seconds in (("turn.FRESH_WAIT", .1), ("turn.OPEN_WAIT", .1), ("session.STABLE", .02)):
            fast = patch("live." + name, seconds)
            fast.start()
            self.addCleanup(fast.stop)

    def shown(self, c):
        return next((data["annotations"] for event, data in reversed(c.events) if event == "annotations"), [])

    def draft(self, c, phase, ident="d", **fields):
        status, body = c.input(phase, draft_id=ident, **fields)
        self.assertEqual(status, 200, body)


class VoiceAndMarksTest(Companion):
    def setUp(self):
        super().setUp()
        self.relay, self.told = Voice(), []
        self.c = Collaboration(self, self.relay, speech_cancelled=lambda *cut: self.told.append(cut))

    def test_a_mark_comes_with_the_words_about_it_and_the_end_takes_both_away(self):
        c = self.c
        c.say("保存在哪", held('["ring","save",100,50,40,20]\n["say","请先点这里。然后"]\n'))
        until(lambda: self.relay.clauses)
        self.assertEqual(self.shown(c), [])
        c.live.reached("s1")
        self.assertEqual(self.shown(c)[0]["rect"], {"x": 200, "y": 100, "width": 80, "height": 40})
        self.assertTrue(c.live.stop())
        self.assertEqual((self.shown(c), self.relay.cut), ([], ["u1"]))
        last = [data for event, data in c.events if event == "line"][-1]
        self.assertTrue(last["final"] and last["cancelled"])
        self.assertEqual(c.frame(), (409, {"error": "no_session"}))

    def test_a_scroll_keeps_back_the_marks_there_that_wait_for_her_words(self):
        c = self.c
        c.say("讲讲这张表", held('["ring","a",100,50,40,20]\n["say","先看这里。"]\n["ring","b",200,90,40,20]\n["say","再看这里。"]\n'))
        until(lambda: len(self.relay.clauses) == 2)
        c.live.reached("s1")
        [ring] = self.shown(c)
        c.guide.gone(ring["id"], "window_gone")
        c.live.reached("s2")
        self.assertEqual([m["id"] for m in self.shown(c) if m["id"] != ring["id"]], [])

    def test_talking_over_her_stops_her_voice_and_not_her_work(self):
        c = self.c
        c.desktop.gate = threading.Event()
        c.say("点保存", '["say","我来点保存。"]\n["click",10,10]\n', DONE)
        until(lambda: c.turn.acts)
        turn = c.turn
        self.draft(c, "draft_begin")
        self.assertEqual(self.told, [("s1", "client_cancel")])
        self.assertIs(c.turn, turn)
        self.draft(c, "draft_discard")
        c.desktop.gate.set()
        c.over()
        self.assertEqual(len(c.desktop.inputs), 1)

    def test_a_sentence_without_an_end_is_said_before_the_step_after_it_and_not_with_the_next_answer(self):
        c = self.c
        c.desktop.gate = threading.Event()
        c.desktop.refuse["click"] = "user_paused"
        c.say("发出去", '["say","我来按发送"]\n["click",10,10]\n', '["say","你来吧"]\n', '["done"]\n')
        until(lambda: c.turn.acts)
        self.assertEqual(self.relay.clauses, ["我来按发送"])
        c.desktop.gate.set()
        c.over()
        self.assertEqual((self.relay.clauses, self.relay.begun), (["我来按发送", "你来吧"], 2))

    def test_the_model_learns_how_much_of_its_last_answer_the_user_heard(self):
        c = self.c
        c.say("讲讲这张表", '["say","第一列是日期。第二列是金额。"]\n')
        c.over()
        self.relay.heard = "第一列是日期。"
        self.draft(c, "draft_begin")
        self.draft(c, "draft_ready")
        c.say("金额怎么算的", '["say","含税。"]\n', draft_id="d")
        c.over()
        self.assertIn('cut your last answer off after hearing "第一列是日期。"', c.talk.asked[1])

    def test_an_answer_cut_by_a_discarded_draft_during_her_work_is_not_told_after_it(self):
        c = self.c
        self.relay.heard = "我来"
        c.desktop.gate = threading.Event()
        c.say("点保存", '["say","我来点保存。"]\n["click",10,10]\n', '["done"]\n')
        until(lambda: c.turn.acts)
        self.draft(c, "draft_begin")
        self.draft(c, "draft_discard")
        c.desktop.gate.set()
        c.over()
        c.say("这是什么", '["say","一张表。"]\n')
        c.over()
        self.assertNotIn("cut your last answer off", c.talk.asked[2])

    def test_an_answer_cut_long_ago_is_not_told_as_the_last_one(self):
        c = self.c
        self.relay.heard = "我来"
        c.say("点保存", held('["say","我来点保存。"]\n["click",10,10]\n'))
        until(lambda: c.desktop.inputs)
        self.draft(c, "draft_begin")
        self.draft(c, "draft_ready")
        c.say("再点确认", '["done"]\n', draft_id="d")
        c.over()
        self.assertIn('cut your last answer off after hearing "我来"', c.talk.asked[1])
        c.say("这是什么", '["say","一张表。"]\n')
        c.over()
        self.assertNotIn("cut your last answer off", c.talk.asked[2])

    def test_the_end_of_a_background_task_waits_until_she_has_spoken(self):
        c, speaking = self.c, [True]
        self.relay.busy = lambda: speaking[0]
        c.live._live.jobs.update(a=None, b=None)
        for ident in ("a", "b"):
            c.live.job_updated(ident, "succeeded")
        self.assertEqual(self.relay.clauses, [])
        speaking.clear()
        speaking.append(False)
        c.live.expire()
        self.assertEqual("".join(self.relay.clauses).count("有结果了"), 1)

    def test_nothing_is_spoken_into_the_users_open_microphone_and_the_recording_goes_on(self):
        for end in (DONE, ProviderError("response_failed")):
            with self.subTest(end):
                relay = Voice()
                c = Collaboration(self, relay)
                c.desktop.gate = threading.Event()
                c.say("点保存", '["click",10,10]\n', end)
                until(lambda: c.turn.acts)
                self.draft(c, "draft_begin")
                c.events.clear()
                c.desktop.gate.set()
                c.over()
                self.assertEqual(relay.clauses, [])
                self.assertTrue(c.lines)
                self.assertLessEqual(set(c.notices()), {"ready", "acting"})  # any other code ends the recording on the bar
                self.draft(c, "draft_ready")
                c.say("这是什么", '["say","一张表。"]\n', draft_id="d")
                c.over()
                self.assertEqual(relay.clauses, ["一张表。"])

    def test_a_spoken_request_is_acknowledged_at_once_and_a_typed_or_discarded_one_is_not(self):
        c, relay = self.c, self.relay

        def listen(reactor, frame, current):
            reactor._listening = ticket = object()
            reactor._prepared = ticket, relay, "嗯，我在。", object()
        with patch("live.reactor.Reactor.listen", listen):
            for text, spoken in (("这是什么", True), ("这是什么", False), (None, True), ("等等", True)):
                with self.subTest(text=text, spoken=spoken):
                    relay.clauses.clear()
                    if spoken:
                        self.draft(c, "draft_begin")
                        self.draft(c, "draft_ready" if text else "draft_discard")
                    if text:
                        c.say(text, *['["say","一张表。"]\n'] * (text == "这是什么"), **({"draft_id": "d"} if spoken else {}))
                        c.over()
                    self.assertEqual(relay.clauses, ["嗯，我在。"] * (spoken and text == "这是什么") + ["一张表。"] * (text == "这是什么"))


class MarksTest(Companion):
    def test_closing_her_mark_ends_an_explanation_and_not_her_work(self):
        for works in (False, True):
            with self.subTest(works=works):
                c = Collaboration(self)
                c.say("怎么保存", held(*['["click",10,10]\n'] * works, '["ring","save",100,50,40,20]\n'))
                until(lambda: any(a["kind"] == "ring" and a["rect"]["width"] == 80 for a in self.shown(c)))
                mark = next(a for a in self.shown(c) if a["rect"]["width"] == 80)
                c.live._live.jobs["task"] = "succeeded"
                self.assertTrue(c.guide.gone(mark["id"], "user"))
                self.assertEqual((c.turn is not None, "有结果了" in "".join(c.lines)), (works, not works))

    def test_a_mark_of_the_last_answer_is_gone_before_a_spoken_question_is_asked(self):
        c = Collaboration(self)
        c.say("保存在哪", '["ring","save",100,50,40,20]\n["say","在这里。"]\n')
        c.over()
        mark = next(a for a in self.shown(c) if a["kind"] == "ring")
        self.draft(c, "draft_begin")
        self.draft(c, "draft_words", text="那取消呢")
        c.asks(2)
        self.assertEqual(self.shown(c), [])
        self.draft(c, "draft_ready")
        c.say("那取消呢", draft_id="d")
        c.guide.gone(mark["id"], "user")
        self.assertIsNotNone(c.turn)

    def test_a_mark_that_fits_nowhere_is_told_with_the_steps_and_drops_none_of_them(self):
        c = Collaboration(self)
        with patch("live.reactor.Reactor.draw", return_value=False):
            c.say("点确定", '["box","a",10,10,20,20]\n["point",10,10,20,20,"确定"]\n["click",15,15,"确定"]\n', DONE)
            c.over()
        self.assertEqual(len(c.desktop.inputs), 1)
        self.assertIn('All those steps were carried out. Not drawn: box a, point, as that place is not in the large view', c.talk.asked[1])

    def test_marks_past_the_most_that_stay_up_are_told_and_what_she_said_stays_the_answer(self):
        c = Collaboration(self)
        c.say("标出这些按钮", "".join(f'["label","m{n}",100,{40 * n + 5},80,30,"第{n}"]\n' for n in range(MARKS + 2)) + '["say","都在这里。"]\n', '["done"]\n', request_id="a")
        c.over()
        self.assertIn(f"Not drawn: label m{MARKS}, label m{MARKS + 1}, as {MARKS} marks are up", c.talk.asked[1])
        self.assertNotIn("carried out", c.talk.asked[1])
        self.assertEqual((c.lines, c.panel()["label"]), (["都在这里。"], "都在这里。"))

    def test_a_drawing_with_more_marks_than_stay_up_keeps_its_first(self):
        c = Collaboration(self)
        c.say("标出这些按钮", held(*(f'["label","m{n}",100,{40 * n + 5},80,30,"第{n}"]\n' for n in range(MARKS + 2)), '["label","m0",100,5,80,30,"改过"]\n'))
        until(lambda: any(a["text"] == "改过" for a in self.shown(c)))
        self.assertEqual({a["text"] for a in self.shown(c)}, {"改过", *(f"第{n}" for n in range(1, MARKS))})

    def test_replies_that_draw_some_of_their_marks_do_not_end_the_request_as_unreadable(self):
        c = Collaboration(self)
        many = "".join(f'["label","m{n}",100,{40 * n + 5},80,30,"第{n}"]\n' for n in range(MARKS + 1))
        c.say("标出这些按钮", many, many, many, '["done","标好了。","answer"]\n')
        c.over()
        self.assertEqual(c.lines, ["标好了。"])

    def test_marks_that_answer_a_question_stay_after_the_answer(self):
        c = Collaboration(self)
        c.say("保存在哪", '["point",100,50,40,20,"保存"]\n["say","在这里。"]\n')
        c.over()
        self.assertEqual([bool(a.get("fading")) for a in self.shown(c)], [False])

    def acted(self, line, receipt, focus=dict(x=0, y=0, width=1600, height=900)):
        """Her one mark and the place she looks at, while the input of line is out and once its receipt is there."""
        c, looks = Collaboration(self), []
        c.guide.on_change(looks.append)
        c.frame(focus=focus)
        c.desktop.gate = threading.Event()
        c.desktop.refuse[line[2:line.index('"', 2)]] = {"input_at": time.time(), "menu": False, **receipt}
        c.say("做", held(line, '["say","好"]\n'), DONE)
        until(lambda: c.turn.acts and self.shown(c))
        seen = [(self.shown(c), looks[-1]["rect"])]
        c.desktop.gate.set()
        until(lambda: c.turn._sent and c.lines)
        seen.append((self.shown(c), looks[-1]["rect"]))
        c.over()
        self.assertEqual([m.get("fading") for m in self.shown(c)], [True])
        return seen

    def test_her_mark_and_her_look_go_to_where_the_press_landed(self):
        for snapped, left in ((dict(x=260, y=206), 232), (dict(x=203, y=201), 172), (None, 172)):
            with self.subTest(snapped):
                before, after = self.acted('["click",100,100]\n', {"snapped": snapped and {**snapped, "role": "AXButton", "label": None}})
                self.assertEqual([look["x"] for _, look in (before, after)], [172, left])
                (ring,), (landed,) = before[0], after[0]
                self.assertEqual((ring["rect"]["x"], landed["rect"]["x"]), (172, left))
                self.assertEqual(ring["id"], landed["id"])  # the same press: a new mark would be drawn, and ripple, twice

    def test_a_drag_is_marked_from_its_start_to_its_end_and_she_looks_at_the_end_once_it_is_done(self):
        # Dragging a title bar moves the window: its marks would move along.
        (before, start), (after, end) = self.acted('["drag",100,60,300,160]\n', {"snapped": None}, dict(x=100, y=40, width=1000, height=700))
        self.assertEqual(before, after)
        (arrow,) = before

        def middle(r):
            return r["x"] + r["width"] / 2, r["y"] + r["height"] / 2
        self.assertEqual((arrow["kind"], arrow["act"], arrow.get("window_id")), ("arrow", True, None))
        self.assertEqual((arrow["from"], middle(arrow["rect"])), ({"x": 200, "y": 120}, (600, 320)))
        self.assertEqual((middle(start), middle(end)), ((200, 120), (600, 320)))


class LookTest(Companion):
    """What her body is told of a request: where to look, and how."""

    WINDOW = dict(x=100, y=40, width=1000, height=700)

    def setUp(self):
        super().setUp()
        self.c, self.looks = Collaboration(self), []
        self.c.frame(focus=self.WINDOW)
        self.c.guide.on_change(self.looks.append)

    def told(self):
        """Each look once, as (gesture, x of its place): a place in the window runs from its left edge, one of a press too."""
        found = [(look.get("gesture"), look.get("rect") and look["rect"]["x"]) if look else None for look in self.looks]
        return [look for look, before in zip(found, [None, *found]) if look != before]

    def over(self):
        self.c.over(focus=self.WINDOW)

    def test_typed_words_turn_her_to_the_window_until_the_answer_is_over(self):
        self.c.say("这是什么", '["say","一张表。"]\n')
        self.over()
        self.assertEqual(self.told(), [("think", 0), None])

    def test_spoken_words_keep_her_at_the_window_from_the_first_one_until_she_acts(self):
        for ahead in (True, False):  # whether the model was asked before the last word
            with self.subTest(ahead=ahead):
                self.setUp()
                c = self.c
                self.draft(c, "draft_begin")
                if ahead:
                    self.draft(c, "draft_words", text="点一下")
                    until(lambda: c.talk.asked)
                    self.draft(c, "draft_words", text="点一下保存")
                    until(lambda: len(c.talk.asked) == 2)
                self.draft(c, "draft_ready")
                self.assertEqual(self.told(), [("look", 0)])
                c.say("点一下保存", '["click",100,50]\n', DONE, draft_id="d")
                self.over()
                self.assertEqual(self.told()[:3], [("look", 0), ("think", 0), ("live", 72)])

    def test_words_that_come_to_nothing_bring_her_back_to_the_user(self):
        def sleep(c):
            self.draft(c, "draft_ready")
            c.live._live.active -= 61
            c.live.expire()
        ends = {"dropped": lambda c: self.draft(c, "draft_discard"), "left on the bar": sleep,
                "a wait": lambda c: (self.draft(c, "draft_ready"), c.input("text", draft_id="d", text="等等"))}
        for name, end in ends.items():
            with self.subTest(name):
                self.setUp()
                self.draft(self.c, "draft_begin")
                end(self.c)
                self.assertEqual(self.told(), [("look", 0), None])

    def test_she_does_not_turn_to_the_screen_when_the_user_does_not_want_it_looked_at(self):
        for spoken in (False, True):
            with self.subTest(spoken=spoken):
                self.setUp()
                if spoken:
                    self.draft(self.c, "draft_begin")
                    self.draft(self.c, "draft_ready")
                self.c.say("不用看屏幕，帮我把这句话说短一点", held('["say","好。"]\n'), **({"draft_id": "d"} if spoken else {}))
                until(lambda: self.c.lines)
                self.assertEqual(self.told(), [("look", 0), None] if spoken else [])

    def test_she_turns_from_the_screen_when_the_user_says_so_while_she_works(self):
        for first in ('', '["click",100,50]\n'):
            with self.subTest(first=first):
                self.setUp()
                self.c.say("这是什么", held(first) if first else held())
                until(lambda: self.c.turn.acts if first else self.told())
                self.c.say("不用看屏幕，直接说", held('["say","好。"]\n'))
                until(lambda: self.c.lines)
                self.assertIsNone(self.told()[-1])

    def test_moving_the_mouse_is_no_press(self):
        self.c.say("移到那里", held('["move",100,50]\n'))
        until(lambda: self.c.desktop.inputs)
        self.assertEqual({look["act"] for look in self.looks if look and "act" in look}, {"hover"})

    def test_a_step_that_ends_while_the_user_works_does_not_turn_her_back_to_it(self):
        c, call, still = self.c, self.c.desktop.call, threading.Event()
        self.addCleanup(still.set)
        c.desktop.call = lambda run, name, args, **options: (args == {"aside": True} and still.wait(3), call(run, name, args, **options))[1]
        c.desktop.gate = threading.Event()
        c.say("拖过去", held('["drag",100,60,300,160]\n'), DONE)
        until(lambda: c.turn.doing and c.turn.doing["stage"] == "act")
        c.input("aside", token="character:" + c.turn.run_id)
        c.desktop.gate.set()
        until(lambda: c.turn._sent)
        time.sleep(.05)
        self.assertEqual(self.told()[-1], ("user", None))

    def test_typing_and_keys_keep_her_where_she_last_clicked_or_at_the_window(self):
        keys = '["type","好"]\n["key","enter"]\n'
        self.c.say("填上", '["click",100,50]\n' + keys, DONE)
        until(lambda: len(self.c.desktop.inputs) == 3)
        self.assertEqual(self.told(), [("think", 0), ("live", 72)])
        self.over()
        self.setUp()
        self.c.say("按一下", keys, DONE)
        self.over()
        *looks, end = self.told()
        self.assertEqual(({x for _, x in looks}, looks[0][0], end), ({0}, "think", None))

    def test_a_recording_dropped_during_her_work_leaves_her_eyes_on_it(self):
        self.c.say("按一下", held('["key","enter"]\n'))
        until(lambda: self.c.turn._sent)
        self.draft(self.c, "draft_begin")
        self.draft(self.c, "draft_discard")
        self.assertNotIn(None, self.told())

    def test_for_the_hands_of_the_user_she_looks_at_them_and_then_at_her_last_place_again(self):
        c, call, still = self.c, self.c.desktop.call, threading.Event()
        self.addCleanup(still.set)
        c.desktop.call = lambda run, name, args, **options: (args == {"aside": True} and still.wait(3), call(run, name, args, **options))[1]
        c.say("保存", held('["click",100,50]\n'), DONE)
        until(lambda: c.turn.doing and c.turn.doing["stage"] == "think" and c.desktop.inputs)
        c.input("aside", token="character:" + c.turn.run_id)
        self.assertEqual(self.told(), [("think", 0), ("live", 72), ("user", None)])
        still.set()
        self.over()
        self.assertEqual(self.told()[3:], [("look", 172), None])  # on the screen: the user may have moved the window

    def test_with_a_question_of_hers_she_looks_at_the_user_until_the_answer(self):
        c = self.c
        c.say("保存", '["click",100,50]\n', '["done","存到哪里？","ask"]\n')
        self.over()
        self.assertEqual(self.told()[-1], ("user", None))
        c.say("桌面", held('["say","好。"]\n'))
        until(lambda: c.turn and c.turn.doing)
        self.assertEqual(self.told()[-1], ("think", 0))


class LetGoTest(Companion):
    """What she wrote or drew for the user to read stays up; her look, and with it her pose and her unit, does not."""

    BOX, NOTE = '["box","a",100,50,40,20]\n', '["note","b",200,50,100,40,"六月最多"]\n'
    told = LookTest.told

    def setUp(self, voiced=True):
        super().setUp()
        self.time, self.relay, self.speaking, self.looks = Timers(), Voice() if voiced else None, True, []
        if voiced:
            self.relay.busy = lambda: self.speaking
        self.c = Collaboration(self, self.relay, timer=self.time)
        self.c.guide.on_change(self.looks.append)

    def explained(self, *lines):
        """An explanation with these lines is over, and the user hears its sentence."""
        self.c.say("哪个月花得最多", "".join(lines) or self.BOX + self.NOTE + '["done","六月最多。","answer"]\n')
        self.c.over()
        self.c.live.reached("s1")

    def up(self):
        return [a["kind"] for a in self.shown(self.c)]

    def test_her_look_ends_a_while_after_her_last_word_and_all_she_drew_stays(self):
        self.explained()
        self.time.go(30)
        self.assertEqual(self.told()[-1], ("live", 200), "she speaks")
        self.speaking = False
        self.time.go(LINGER - .1)
        self.assertEqual(self.told()[-1], ("live", 200), "the user may still look where she points")
        self.time.go(1)
        self.assertEqual((self.told()[-1], self.up()), (None, ["box", "note"]))

    def test_without_a_voice_her_look_lasts_longer_after_a_longer_text(self):
        for text, lasts in (("好。", LINGER + .3), ("六月花得最多，" * 10, LINGER + 10)):
            with self.subTest(text):
                self.setUp(voiced=False)
                self.explained(self.NOTE, f'["say","{text}"]\n')
                self.time.go(lasts - .2)
                self.assertEqual(self.told()[-1], ("live", 400))
                self.time.go(5)
                self.assertEqual((self.told()[-1], self.up()), (None, ["note"]))

    def test_the_next_request_has_her_eyes_at_once_and_keeps_them(self):
        self.explained(self.NOTE, '["done","六月最多。","answer"]\n')
        self.speaking = False
        self.time.go(LINGER / 2)
        self.c.say("框出七月", held(self.BOX, '["say","七月在这里。"]\n'))
        until(lambda: self.c.turn and self.c.turn.doing)
        self.assertEqual((self.told()[-1], self.up()), (("think", 0), ["note"]))
        until(lambda: len(self.relay.clauses) == 2)
        self.c.live.reached("s2")
        self.time.go(60)
        self.assertEqual(self.told()[-1], ("live", 200))

    def test_she_looks_at_the_window_as_soon_as_the_user_speaks_again(self):
        self.explained()
        self.draft(self.c, "draft_begin")
        self.time.go(60)
        self.assertEqual(self.told()[-1], ("look", 0))

    def test_closing_one_of_her_notes_neither_ends_nor_prolongs_her_look(self):
        other = '["note","c",200,150,100,40,"比平均多四成"]\n'
        self.explained(other, self.NOTE, '["done","六月最多。","answer"]\n')
        self.speaking = False
        self.time.go(LINGER / 2)
        self.c.guide.gone(self.shown(self.c)[0]["id"], "user")
        self.assertEqual(self.told()[-1], ("live", 400))
        self.time.go(LINGER / 2 + .5)
        self.assertIsNone(self.told()[-1])

    def test_after_a_question_about_a_place_she_looks_at_the_user_again(self):
        self.explained(self.BOX, '["done","是这一行吗？","ask"]\n')
        self.assertEqual(self.told()[-1], ("live", 200))
        self.speaking = False
        self.time.go(LINGER + 1)
        self.assertEqual((self.told()[-1], self.up()), (("user", None), ["box"]))


class FeelingTest(Companion):
    """What her voice, her face and her body are told of what she says, and of how a request ended."""

    CLICK, GLAD, SORRY = '["click",10,10]\n', ("celebrate", "happy"), ("apologize", "sad")

    def setUp(self, voiced=True):
        super().setUp()
        self.relay, self.felt = Voice() if voiced else None, []
        self.c = Collaboration(self, self.relay, feels=lambda line, clause, *felt: self.felt.append((clause and clause["clause_id"], *felt)))

    def test_a_sentence_is_said_and_shown_with_the_feeling_she_gave_it(self):
        c = self.c
        for emotion in EMOTIONS:
            self.assertIn(emotion, c.rules)
        c.say("讲讲", '["say","真好看。","happy"]\n["say","一共三列。"]\n["say","就这些。","dancing"]\n')
        c.over()
        self.assertEqual((self.relay.emotions, self.felt), (["happy", None, None], []))
        for clause in ("s1", "s2", "s3"):
            c.live.reached(clause)
        self.assertEqual(self.felt, [("s1", "none", "happy"), ("s2", "none", None)])

    def test_words_that_are_only_shown_bring_her_feeling_along_but_not_while_the_user_speaks(self):
        for speaks in (False, True):
            with self.subTest(speaks=speaks):
                self.setUp(voiced=False)
                c = self.c
                c.desktop.gate = threading.Event()
                c.say("保存", self.CLICK, self.CLICK, '["say","真好看。","happy"]\n["done","存好了","did"]\n')
                until(lambda: c.turn.acts)
                if speaks:
                    self.draft(c, "draft_begin")
                c.desktop.gate.set()
                c.over()
                self.assertEqual(self.felt, [] if speaks else [(None, "none", "happy"), (None, *self.GLAD)])

    def test_the_end_of_a_request_shows_once_what_it_came_to(self):
        cases = [("did", 0, None), ("did", 1, None), ("did", 2, self.GLAD), ("did", 3, self.GLAD), ("could_not", 0, self.SORRY),
                 ("could_not", 1, None), ("could_not", 2, self.SORRY), ("ask", 2, None), ("answer", 2, None), ("other", 2, None)]
        for kind, steps, shown in cases:
            with self.subTest(kind, steps=steps):
                self.setUp()
                self.c.say("做", *[self.CLICK] * steps, f'["done","这是第一句话。这是第二句话。","{kind}"]\n')
                self.c.over()
                self.assertEqual(self.felt, [], "she has not said it yet")
                for clause in ("s1", "s2"):
                    self.c.live.reached(clause)
                self.assertEqual((self.felt, self.relay.emotions), ([("s1", *shown)] if shown else [], [shown and shown[1]] * 2))

    def test_an_act_she_counted_down_to_is_one_step(self):
        with patch("live.turn.HOLD", .02):
            self.c.say("付了", '["hold",10,10,"付款"]\n' + self.CLICK, '["done","付好了","did"]\n')
            self.c.over()
        self.c.live.reached("s1")
        self.assertEqual((len(self.c.desktop.inputs), self.felt), (2, []))

    def test_an_error_is_told_with_regret(self):
        self.c.desktop.refuse["text"] = "screen_locked"
        self.c.say("写上", self.CLICK + '["type","牛奶"]\n')
        self.c.over()
        self.c.live.reached("s1")
        self.assertEqual((self.felt, self.relay.emotions[0]), ([("s1", *self.SORRY)], "sad"))

    def test_an_end_without_a_sentence_is_shown_with_the_last_one_or_at_once_when_that_was_heard(self):
        for heard in (False, True):
            with self.subTest(heard=heard):
                self.setUp()
                c = self.c

                def end(text, cancelled):
                    yield '["say","都存好了。"]\n'
                    until(lambda: self.relay.clauses)
                    if heard:
                        c.live.reached("s1")
                    yield '["done","did"]\n'
                c.say("保存", self.CLICK, self.CLICK, end)
                c.over()
                c.live.reached("s1")
                self.assertEqual(self.felt, [(None if heard else "s1", *self.GLAD)])

    def test_new_words_of_the_user_end_it(self):
        for heard in (False, True):
            with self.subTest(heard=heard):
                self.setUp()
                c = self.c
                c.say("保存", self.CLICK, self.CLICK, '["done","存好了","did"]\n')
                c.over()
                if heard:
                    c.live.reached("s1")
                self.draft(c, "draft_begin")
                c.live.reached("s1")
                self.assertEqual(self.felt, [("s1", *self.GLAD), (None, "none", None)] if heard else [])

    def test_a_request_that_is_ended_for_her_shows_nothing(self):
        def takes_over(c):
            with c.live._lock:
                c.live._taken_over(c.live._live)
        for end in (lambda c: c.input("interrupt", token=c.turn.input_id), lambda c: c.live.stop("card_table"), takes_over):
            with self.subTest(end):
                self.setUp()
                self.c.say("保存", self.CLICK, self.CLICK, held())
                self.c.asks(3)
                end(self.c)
                self.c.live.reached("s1")
                self.assertEqual((self.felt, self.relay.emotions), ([], [None] * len(self.relay.clauses)))


class DisplaysTest(Companion):
    NEAR, FAR = dict(x=0, y=0, width=1920, height=1080), dict(x=-1280, y=100, width=1280, height=800)

    def setUp(self):
        super().setUp()
        c = self.c = Collaboration(self)
        self.stale = []

        def shell():
            """The large view is 960 by 600 at most, the other display 320 pixels wide at its right."""
            if c.live.state().get("display"):
                self.stale.append(send(self.NEAR, self.FAR)[1]["reason"])
                return send(self.FAR, self.NEAR, chosen=True)
            return send(self.NEAR, self.FAR)

        def send(large, small, **fields):
            c.seq += 1
            return c.live.frame(c.seq, f"picture-{c.seq}", 1280, 640, 7, time.time(), [large, small],
                                [dict(x=0, y=0, width=960, height=540 if large is self.NEAR else 600), dict(x=960, y=0, width=320, height=180 if small is self.NEAR else 200)],
                                1000, large, 70, c.session_id, **fields)
        c.frame = shell
        shell()

    def test_a_mark_lands_on_the_display_it_was_drawn_on_and_takes_those_on_another_away(self):
        # The shell shows the marks of one display, the first one's (app/electron/src/main/annotation-overlay.ts).
        c = self.c
        c.say("框出它们", held('["box","here",100,50,20,10]\n["box","there",980,20,10,10]\n["box","gap",1000,400,5,5]\n["label","end",990,40,40,20,"完"]\n'))
        until(lambda: any(a.get("text") == "完" for a in self.shown(c)))
        self.assertIn(dict(x=200, y=100, width=40, height=20), [a["rect"] for event, data in c.events if event == "annotations" for a in data["annotations"]])
        self.assertEqual([a["rect"] for a in self.shown(c)][:-1], [dict(x=-1200, y=180, width=40, height=40)])

    def test_an_answer_whose_note_lies_on_no_display_waits_until_she_knows(self):
        c = self.c
        c.say("这是什么", '["label","gap",1000,400,5,5,"表"]\n["done","一张表。","answer"]\n', '["label","gap",100,50,40,20,"表"]\n["done","一张表。","answer"]\n')
        c.over()
        self.assertIn("Not drawn: label gap, as", c.talk.asked[1])
        self.assertEqual((c.lines, [a["text"] for a in self.shown(c)]), (["一张表。"], ["表"]))

    def test_asking_for_the_display_that_is_large_already_changes_nothing(self):
        c = self.c
        epoch = c.live._live.view_epoch
        c.say("点确定", '["display",1]\n["click",480,300,"确定"]\n', DONE)
        c.over()
        self.assertEqual((len(c.desktop.inputs), c.live._live.view_epoch), (1, epoch))
        self.assertIn("large view already", c.talk.asked[1])

    def test_a_display_of_which_no_picture_came_is_not_told_as_shown(self):
        c = self.c
        with patch("live.turn.VIEW_WAIT", .1):
            c.say("看看那边", '["display",2]\n', DONE)
            until(lambda: len(c.talk.asked) == 2)
        self.assertIn("There is no picture of the screen now", c.talk.asked[1])
        self.assertNotRegex(c.talk.asked[1], "This is the (screen|display)")

    def test_she_turns_to_another_display_to_act_there_and_the_next_request_begins_at_the_users(self):
        c = self.c
        c.say("点那边的确定", '["click",1000,50,"确定"]\n', '["display",2]\n', '["click",480,300,"确定"]\n', DONE)
        c.over()
        self.assertIn("small view", c.talk.asked[1])
        self.assertEqual([(step["x"], step["y"]) for step in c.desktop.inputs], [(-640, 500)])
        self.assertIn("stale_capture", self.stale)
        self.assertNotIn("display", c.live.state())
        self.assertTrue(c.frame()[1]["taken"])


class LifeTest(Companion):
    def setUp(self):
        super().setUp()
        self.now = 100.0

    def open(self, **options):
        return Collaboration(self, clock=lambda: self.now, **options)

    def rest(self, c, seconds=IDLE_SECONDS):
        self.now += seconds
        c.live.expire()

    def test_an_idle_minute_stops_the_capture_and_the_user_coming_back_starts_it_again(self):
        c = self.open()
        capture = c.live.state()["capture_id"]
        c.say("这一页讲了什么", '["say","价格。"]\n')
        c.over()
        self.rest(c, IDLE_SECONDS - 1)
        self.assertEqual((c.live.state()["capture_id"], c.live.state()["receiving"]), (capture, True))
        c.live._live.jobs["running"] = None  # a background task of hers needs no picture
        self.rest(c, 1)
        state = c.live.state()
        self.assertEqual((state["on"], state["phase"], state["receiving"], state.get("capture_id")), (True, "dormant", False, None))
        self.assertEqual(c.frame()[1]["reason"], "stale_capture")
        self.assertEqual(c.input("presence")[0], 200)
        state = c.live.state()
        self.assertEqual(state["phase"], "waiting")
        self.assertNotIn(state["capture_id"], (None, capture))
        self.assertTrue(c.frame()[1]["taken"])
        self.assertFalse(c.talk.closed)

    def test_editing_a_spoken_correction_does_not_keep_the_screen_or_the_old_click_alive(self):
        c = self.open()
        c.say("只存草稿", request_id="first")
        until(lambda: c.talk.asked)
        self.draft(c, "draft_begin")
        self.draft(c, "draft_words", text="我想换")
        c.talk.replies.append('["click",10,10]\n')
        until(lambda: c.desktop.inputs or c.live.state().get("step", {}).get("stage") == "user")
        self.draft(c, "draft_ready")
        self.rest(c)
        self.assertEqual(c.live.state()["phase"], "dormant")
        c.say("换成第二个", DONE, draft_id="d")
        c.over()
        self.assertEqual(c.desktop.inputs, [])
        self.assertIn("只存草稿", c.talk.asked[-1])

    def test_a_draft_left_on_the_bar_lets_her_sleep_and_can_still_be_sent(self):
        c = self.open()
        self.draft(c, "draft_begin")
        self.rest(c)
        self.assertEqual(c.live.state()["phase"], "listening")
        c.talk.replies.append('["say","旧答案"]\n')
        self.draft(c, "draft_words", text="讲个笑话")
        c.asks(1)
        self.draft(c, "draft_ready")
        self.rest(c)
        self.assertEqual(c.live.state()["phase"], "dormant")
        c.say("讲个笑话", '["say","一个笑话。"]\n', draft_id="d")
        c.over()
        self.assertEqual(c.lines, ["一个笑话。"])

    def test_a_card_left_until_she_sleeps_is_withdrawn_and_a_late_stop_does_not_wake_her(self):
        c = self.open()
        c.live.review_offer("在标题旁边画个圈")()
        token = c.panel()["token"]
        self.rest(c)
        for phase in ("confirm", "interrupt"):
            self.assertEqual(c.input(phase, token=token)[0], 409)
        self.assertEqual(c.live.state()["phase"], "dormant")

    def test_a_picture_from_after_the_computer_slept_is_not_taken(self):
        c = self.open()
        self.now += 8 * 3600  # the wait for the idle minute stood still
        self.assertEqual(c.frame()[1]["reason"], "stale_capture")

    @unittest.skipUnless(hasattr(time, "clock_gettime"), "time.monotonic counts the sleep of Windows")
    def test_the_idle_minute_goes_on_while_the_mac_sleeps(self):
        with patch("time.clock_gettime", lambda clock: {time.CLOCK_MONOTONIC: self.now}[clock]):
            c = Collaboration(self)
            self.rest(c)
            self.assertTrue(c.live.state().get("dormant"))

    def test_a_stop_while_it_opens_leaves_nothing_on(self):
        c = self.open()
        c.live.stop()
        go, entered = threading.Event(), threading.Event()
        late = Talk()

        def connect(rules, preferences):
            entered.set()
            go.wait(3)
            return late
        c.chat.talk = connect
        opening = threading.Thread(target=c.live.start)
        opening.start()
        entered.wait(3)
        self.assertTrue(c.live.stop())
        go.set()
        opening.join(3)
        self.assertFalse(c.live.state()["on"])
        until(lambda: late.closed)

    def test_a_stop_with_nothing_at_work_ends_the_collaboration_and_a_wait_does_not(self):
        c = self.open()
        c.input("text", text="算了")
        self.assertEqual((c.live.state()["on"], c.notices()[-1]), (True, "interrupted"))
        c.input("text", text="停")
        self.assertFalse(c.live.state()["on"])


class PicturesTest(Companion):
    def test_what_is_on_the_screen_while_all_is_paused_reaches_the_model_neither_then_nor_as_the_last_picture(self):
        c = Collaboration(self)
        c.hidden = True
        self.assertEqual(c.frame()[1], {"taken": False, "reason": "paused"})
        self.assertFalse(c.live.state()["receiving"])
        c.hidden = False
        c.say("这是什么", '["say","一张表。"]\n')
        until(lambda: "readingView" in c.notices())
        c.frame("after the pause")
        until(lambda: c.talk.asked)
        c.over()
        self.assertEqual(c.talk.pictures, ["after the pause"])

    def test_a_window_that_may_not_be_shown_is_told_at_once_and_is_no_failure_of_the_capture(self):
        c = Collaboration(self)
        c.live.invalidate(c.session_id)
        c.say("这是什么", '["say","看不到。"]\n')
        until(lambda: "readingView" in c.notices())
        c.live.invalidate(c.session_id, error="blocked")
        self.assertNotIn("capture_error", c.live.state())
        until(lambda: not c.turn, 1)
        self.assertIn("no picture of the screen now: blocked", c.talk.asked[0])

    def test_forbidding_a_view_starts_a_new_conversation_with_only_the_words(self):
        for joined in (False, True):
            with self.subTest(joined=joined):
                c = Collaboration(self)
                c.say("我叫小雨", held() if joined else '["say","记下了"]\n')
                until(lambda: c.talk.pictures if joined else not c.turn)
                c.say("别看屏幕，我叫什么", DONE)
                until(lambda: not c.turn)
                self.assertEqual(c.talk.pictures, ["picture-1", None])
                self.assertEqual(c.talk.resets, 1)
                self.assertIn("我叫小雨", c.talk.asked[1])
                if not joined:
                    self.assertIn("记下了", c.talk.asked[1])
                c.say("只用文字回答", DONE)
                until(lambda: not c.turn)
                c.say("再看看屏幕", DONE)
                until(lambda: not c.turn)
                self.assertEqual(c.talk.pictures[2:], [None, "picture-1"])
                self.assertEqual(c.talk.resets, 1)

    def test_not_wanting_to_be_looked_at_holds_for_the_work_under_way_too(self):
        c = Collaboration(self)
        c.say("点保存", held('["click",10,10]\n'))
        until(lambda: c.desktop.inputs)
        c.say("别看我的屏幕了", '["display",1]\n', '["key","return"]\n', held())
        until(lambda: len(c.talk.asked) == 4)
        c.say("那二加二呢", '["done","四。"]\n', activity=dict(events=[dict(kind="click", label="客户发票", ago=1.2)], pointer=dict(x=400, y=300)))
        c.over()
        self.assertEqual((c.talk.pictures[1:], len(c.desktop.inputs)), ([None] * 4, 1))
        self.assertEqual([asked.count("so you have no picture") for asked in c.talk.asked], [0, 1, 0, 0, 0])
        for asked in c.talk.asked[2:4]:
            self.assertIn("does not want you to look at the screen", asked)
        self.assertNotRegex(c.talk.asked[4], "客户发票|pointer")

    def test_what_the_user_did_is_not_told_once_they_forbid_looking_before_the_first_question(self):
        c = Collaboration(self)
        c.live.invalidate(c.session_id)
        c.say("这个呢", activity=dict(events=[dict(kind="click", label="客户发票", ago=1.2)]))
        c.say("别看我的屏幕", '["done","好。"]\n')
        c.over()
        self.assertNotIn("客户发票", "".join(c.talk.asked))

    def test_words_against_looking_are_told_from_words_about_what_is_shown(self):
        for text in ("Please don't look at what is shown on my screen", "Ignore whatever's on my screen", "请不要截取或读取我屏幕上的任何内容", "画面を見たり、使ったりしないで",
                     "画面に映っているものを見ないでください", "不用屏幕，直接告诉我", "不要上传截图，点保存", "只要不看屏幕，怎么答都行", "画面を使わずに保存して",
                     "不要看我现在的屏幕", "I don't want you to look at my screen", "画面を読まずに答えて",
                     "Summarize my notes without capturing or sharing my screen", "No need to look at the screen. Make this sentence shorter",
                     "请勿看我的屏幕", "切勿截屏", "勿读取屏幕内容", "Don't look at my screens. What is 12 times 8?", "Don't use my displays", "ignore what's on my screens",
                     "don't look at either of my screens", "don't look at my windows", "Ignore either of the windows", "勿看显示器", "请勿查看我的显示器",
                     "画面を確認しないで", "画面を見ないで", "画面を使わないで", "画面を読まないで", "画面を読み取らないで", "画面を共有しないで",
                     "画面を撮らないで", "画面をとらないで", "画面をキャプチャしないで"):
            with self.subTest(text):
                self.assertTrue(no_view(text), text)
        for text in ("Read the screen, don't share it", "Why is there no content on my screen?", "不要保存，读一下屏幕上的内容", "保存しないで、画面の内容を読んで",
                     "要不要看屏幕右边那个", "I don't see the window, bring it back", "看看我的屏幕", "看我现在的屏幕", "Don't look away from my screen", "I want you to look at my screen",
                     "Don't close this window", "Don't use Windows shortcuts", "请勿关闭屏幕", "请勿打扰，看一下屏幕",
                     "what do my windows look like", "看看我的显示器", "画面を確認して", "I don't see my windows"):
            self.assertFalse(no_view(text), text)

    def test_what_the_user_just_did_is_told_masked_and_in_the_pixels_of_the_picture(self):
        c = Collaboration(self)
        c.say("这个呢", '["say","好。"]\n', activity=dict(events=[dict(kind="click", label="写给 alice@example.com", role="button", ago=1.2)], pointer=dict(x=400, y=300)))
        c.over()
        self.assertIn("1.2 s ago click", c.talk.asked[0])
        self.assertIn("pointer at (200, 150)", c.talk.asked[0])
        self.assertNotIn("alice", c.talk.asked[0])
        c.say("别看屏幕，二加二等于几", '["say","四。"]\n', activity=dict(events=[dict(kind="click", label="客户发票", ago=1.2)], pointer=dict(x=600, y=400)))
        c.over()
        self.assertNotRegex(c.talk.asked[1], r"客户发票|pointer at|alice|1.2 s ago")
        self.assertIn("这个呢", c.talk.asked[1])


class DraftTest(Companion):
    def test_discarding_a_draft_does_not_release_a_click_into_a_different_window_after_typing(self):
        c = Collaboration(self)

        def typing(text, cancelled):
            yield '["type","明天见"]\n'
            until(lambda: c.desktop.inputs)
            self.draft(c, "draft_begin")
            self.draft(c, "draft_words", text="那还是")
            yield '["click",20,20]\n'

        c.say("填完再保存", typing, DONE)
        until(lambda: c.live.state().get("step", {}).get("stage") == "user")
        c.frame(window=8, pid=80)
        self.draft(c, "draft_discard")
        c.over(window=8, pid=80)
        self.assertEqual([step["kind"] for step in c.desktop.inputs], ["text"])

    @patch("live.turn.launch")
    @patch("live.turn.launch_target", return_value=("https://example.com", True))
    def test_turning_off_control_while_speaking_also_stops_a_pending_launch(self, resolve, launch):
        c = Collaboration(self)
        c.say("打开网站")
        until(lambda: c.talk.asked)
        self.draft(c, "draft_begin")
        self.draft(c, "draft_words", text="我想")
        c.talk.replies.append('["open","example.com"]\n')
        until(lambda: c.live.state().get("step", {}).get("stage") == "user")
        with patch.dict(plugins.resolved, computer_use=False):
            self.draft(c, "draft_discard")
            c.over()
        launch.assert_not_called()
        self.assertEqual(c.live.state()["need"], "computer_use")

    def test_the_next_click_waits_for_a_correction_or_runs_if_the_recording_is_discarded(self):
        for finish in ("text", "draft_discard"):
            with self.subTest(finish):
                c = Collaboration(self)
                c.say("选最便宜的直达车")
                until(lambda: c.talk.asked)
                self.draft(c, "draft_begin")
                self.draft(c, "draft_words", text="我更在意")
                c.talk.replies.append('["click",10,10]\n')
                until(lambda: c.desktop.inputs or c.live.state().get("step", {}).get("stage") == "user")
                self.draft(c, "draft_words", text="我更在意到达时间")
                self.draft(c, "draft_ready")
                self.assertEqual(c.desktop.inputs, [])
                self.assertEqual(len(c.talk.asked), 1)
                if finish == "text":
                    c.say("改选最早到的", '["click",90,10]\n', DONE, draft_id="d")
                else:
                    c.talk.replies.append(DONE)
                    self.draft(c, "draft_discard")
                c.over()
                self.assertEqual([s["x"] for s in c.desktop.inputs], [180 if finish == "text" else 20])
                self.assertNotIn("我更在意", c.talk.asked[1])
                if finish == "text":
                    self.assertIn("直达车", c.talk.asked[1])
                    self.assertIn("改选最早到的", c.talk.asked[1])

    def test_a_stop_while_she_works_holds_the_incoming_words_even_if_they_change(self):
        for first in ("点一下", "等等"):
            with self.subTest(first):
                c = Collaboration(self)
                c.say("填表", held('["click",10,10]\n'))
                until(lambda: c.desktop.inputs)
                token = c.turn.input_id
                self.draft(c, "draft_begin")
                self.draft(c, "draft_words", text=first)
                self.assertEqual(c.input("interrupt", token=token)[0], 200)
                self.assertEqual(c.notices()[-1], "interrupted")
                self.draft(c, "draft_words", text="点一下发送")
                self.draft(c, "draft_ready")
                self.assertFalse(c.input("text", draft_id="d", request_id="old", text="点一下发送")[1]["ok"])
                self.assertIsNone(c.turn)
                c.say("先看一下", DONE, request_id="manual")
                c.over()
                self.assertEqual((len(c.talk.asked), len(c.desktop.inputs)), (2, 1))
                self.assertTrue(c.talk.asked[-1].endswith("User: 先看一下"))

    def test_a_discarded_draft_leaves_nothing_of_the_answer_that_was_ready_for_it(self):
        c = Collaboration(self)
        self.draft(c, "draft_begin")
        c.talk.replies.append('["say","好的。"]\n["click",10,10]\n')
        self.draft(c, "draft_words", text="点审核")
        c.asks(1)
        self.draft(c, "draft_discard")
        self.assertIsNone(c.turn)
        c.say("这是什么", '["say","一张表。"]\n')
        c.over()
        self.assertEqual((c.desktop.inputs, c.lines), ([], ["一张表。"]))


    def test_words_heard_again_unchanged_do_not_ask_again(self):
        c = Collaboration(self)
        self.draft(c, "draft_begin")
        c.talk.replies.append('["say","一张表。"]\n')
        for ago in (1, 1.4):
            self.draft(c, "draft_words", text="这是什么", activity=dict(events=[dict(kind="click", ago=ago)]))
            c.asks(1)
        self.draft(c, "draft_ready")
        c.say("这是什么。", draft_id="d")
        c.over()
        self.assertEqual((len(c.talk.asked), c.lines), (1, ["一张表。"]))


class RequestsTest(Companion):
    def test_a_spoken_correction_stops_the_old_reply_before_submission_and_keeps_the_request(self):
        correction = "等等，改一下，不管价格了，选最早到的"
        for partials in (["先别发"], [correction], ["等等", correction], ["Wait. Pick the earliest train."]):
            with self.subTest(partials=partials):
                c = Collaboration(self)
                c.say("只选直达，写好草稿", held('["click",10,10]\n'))
                until(lambda: c.desktop.inputs)
                self.draft(c, "draft_begin")
                for text in partials:
                    self.draft(c, "draft_words", text=text)
                self.assertIsNone(c.turn)
                self.draft(c, "draft_ready")
                c.say(partials[-1], DONE, draft_id="d")
                c.over()
                self.assertEqual(len(c.talk.asked), 2)
                self.assertIn("只选直达", c.talk.asked[-1])
                self.assertTrue(c.talk.asked[-1].endswith("User: " + partials[-1]))

    @patch.dict(plugins.resolved, personal_agent=True)
    def test_an_edited_correction_keeps_the_cancelled_countdown_out_of_the_new_job(self):
        c = Collaboration(self)
        c.controller.jobs = Mock()
        c.controller.jobs.store.get.return_value = {"state": "queued"}
        c.controller.submit_job = Mock(return_value={"job_id": "task", "title": "说明"})
        c.say("回复小明", '["hold",10,10,"发给小明"]\n["click",10,10,"发送"]\n')
        until(lambda: any(mark["kind"] == "hold" for mark in self.shown(c)))
        self.draft(c, "draft_begin")
        self.draft(c, "draft_words", text="等等，改成明天")
        self.draft(c, "draft_ready")
        edited = "不用看屏幕，去后台写一份说明"
        c.say(edited, '["handoff"]\n', draft_id="d")
        c.over()
        self.assertIn('The user stopped you before this: "发给小明"', c.talk.asked[-1])
        self.assertTrue(c.talk.asked[-1].endswith("User: " + edited))
        self.assertIsNone(c.talk.pictures[-1])
        self.assertEqual(c.controller.submit_job.call_args.args, (edited,) * 3)
        self.assertEqual([step["kind"] for step in c.desktop.inputs], ["move"])

    def test_a_stop_during_a_hold_lets_nothing_out_and_takes_the_countdown_away(self):
        c = Collaboration(self)
        c.say("回复他", '["hold",10,10,"把「好的」发给小明"]\n["click",10,10,"发送"]\n')
        until(lambda: any(mark["kind"] == "hold" for mark in self.shown(c)))
        self.assertEqual(c.input("interrupt", token=c.turn.input_id)[0], 200)
        self.assertEqual((self.shown(c), c.notices()[-1]), ([], "interrupted"))
        time.sleep(.05)
        self.assertEqual(([step["kind"] for step in c.desktop.inputs], c.notices()[-1]), (["move"], "interrupted"))

    def test_a_request_delivered_twice_is_done_once_and_only_its_own_answer_stands_on_the_bar(self):
        c = Collaboration(self)
        c.say("这是什么", '["say","一张表。"]\n', request_id="a")
        c.say("这是什么", request_id="a")
        c.over()
        c.say("这是什么", request_id="a")
        self.assertEqual((len(c.talk.asked), c.notices()[-1]), (1, "ready"))
        self.assertEqual(c.panel(), dict(code="answer", token="a", label="一张表。"))
        self.assertTrue(c.live.state()["panel_answer"])
        c.say("合计多少", held('["say","19919"]\n'), request_id="b")
        self.assertEqual((c.panel()["code"], c.panel()["token"]), ("responding", c.turn.input_id))
        c.input("interrupt", token=c.turn.input_id)
        self.assertEqual(c.panel(), {"code": "ready"})
        self.assertNotIn("一张表", str([data for event, data in c.events if event in ("live", "live.notice")]))

    def test_the_chat_hands_a_request_over_only_with_the_users_yes_and_for_the_screen_it_was_about(self):
        c, text = Collaboration(self), "在增长最大的行旁边画个圈"
        for words in ("别用实时协作，帮我标注", "Don't use Realtime", "リアルタイム共有を使わないで", "停"):
            self.assertIsNone(c.live.review_offer(words))
        old = c.live.review_offer(text)
        c.frame(window=8)
        self.assertIn("error", old())

        def pending():
            self.assertEqual(c.live.review_offer(text)()["effect"], "not_executed")
            self.assertIsNone(c.live.review_offer(text))
            self.assertIn(text, c.panel()["label"])
            self.assertNotIn("API", c.panel()["label"])  # a signed-in account serves it
            self.assertNotIn(text, str(c.events))
            return c.panel()["token"]
        second = c.live.review_offer(text)
        self.assertEqual(c.input("decline", token=pending())[0], 200)
        self.assertIn("error", second())
        revoked = pending()
        c.live.invalidate(c.session_id)
        self.assertEqual(c.input("confirm", token=revoked)[0], 409)
        c.frame()
        token = pending()
        self.assertEqual(c.talk.asked, [])
        c.talk.replies.append('["say","画好了。"]\n')
        self.assertEqual(c.input("confirm", token=token)[0], 200)
        c.over()
        self.assertEqual(c.input("confirm", token=token)[0], 409)
        self.assertEqual([asked.count(text) for asked in c.talk.asked], [1])

    def test_only_a_capture_failure_the_shell_ended_on_ends_the_collaboration(self):
        c = Collaboration(self)
        c.live.invalidate(c.session_id, error="capture_failed")
        self.assertTrue(c.live.state()["on"])
        c.live.invalidate(c.session_id, error="capture_failed", end=True)
        self.assertEqual((c.live.state()["on"], c.live.state()["ended"]), (False, "capture_failed"))

    @patch.dict(plugins.resolved, personal_agent=True)
    def test_a_background_task_gets_the_users_words_alone_and_its_end_is_told_once_between_requests(self):
        for quick in (False, True):  # done before the hand-over is
            with self.subTest(quick=quick):
                c, goal = Collaboration(self), "在后台整理会议要点"
                c.controller.jobs = Mock()
                c.controller.jobs.store.get.return_value = {"state": "succeeded" if quick else "queued"}
                c.controller.submit_job = Mock(return_value={"job_id": "task", "title": "会议要点"})
                c.say("屏幕上是什么", '["say","机密报表。"]\n')
                c.over()
                c.say(goal, '["handoff"]\n')
                c.over()
                self.assertEqual(c.controller.submit_job.call_args.args, (goal,) * 3)
                self.assertTrue(c.controller.submit_job.call_args.kwargs["words_only"])
                self.assertIn("「会议要点」已交给后台", "".join(c.lines))
                if not quick:
                    self.draft(c, "draft_begin")
                    c.live.job_updated("other", "failed")
                    c.live.job_updated("task", "succeeded")
                    self.assertNotIn("有结果了", "".join(c.lines))
                    self.draft(c, "draft_discard")
                c.live.job_updated("task", "succeeded")
                self.assertEqual("".join(c.lines).count("有结果了"), 1)
                self.assertNotIn("没完成", "".join(c.lines))
                self.assertEqual(len(c.talk.asked), 2)


    @patch.dict(plugins.resolved, personal_agent=True)
    def test_work_already_begun_is_handed_over_as_such_and_not_once_the_user_said_more(self):
        c = Collaboration(self)
        c.controller.jobs = Mock()
        c.controller.jobs.store.get.return_value = {"state": "queued"}

        def submit(*args, valid, **options):
            if len(c.talk.asked) == 2:
                c.say("先别交给后台")
            if not valid():
                raise ValueError("run_cancelled")
            return {"job_id": "task", "title": "发票"}
        c.controller.submit_job = Mock(side_effect=submit)
        c.say("把发票都填好", '["click",10,10]\n', '["handoff"]\n', '["handoff"]\n')
        c.over()
        self.assertIn("\nUser: 先别交给后台", c.talk.asked[2])
        self.assertEqual("".join(c.lines).count("已交给后台"), 1)
        title, request, task = c.controller.submit_job.call_args.args
        self.assertEqual((title, task.startswith(request)), (request, True))
        self.assertIn("already done", task)


class ConnectionTest(Companion):
    GOAL = "点保存再点确认"

    def lost(self, *before):
        """A collaboration whose connection was lost while GOAL is at work and is not open again before self.go is set."""
        c, self.go, self.fresh = Collaboration(self), threading.Event(), Talk()
        self.addCleanup(self.go.set)

        def reply(text, cancelled):
            yield from before
            until(lambda: len(c.desktop.inputs) == len(before))
            raise ProviderError("connection_lost")

        def connect(rules, preferences):
            self.go.wait(3)
            if self.fresh is None:
                raise ProviderError("chat_unavailable")
            return self.fresh
        c.chat.talk = connect
        c.say(self.GOAL, reply)
        until(lambda: c.live._live.reopening)
        c.talk = self.fresh
        return c

    def test_what_was_done_before_the_loss_is_told_and_not_sent_again(self):
        c = self.lost('["click",10,10,"保存"]\n')
        c.talk.replies += ['["click",20,20,"确认"]\n', DONE]
        self.go.set()
        c.over()
        self.assertEqual([step["x"] for step in c.desktop.inputs], [20, 40])
        self.assertIn('only this was carried out: click "保存"', c.talk.asked[0])
        self.assertIn(self.GOAL, c.talk.asked[0].split("Now:")[-1])

    def test_a_stop_while_it_reconnects_drops_the_request(self):
        for when in ("before", "after"):
            with self.subTest(when):
                c = self.lost()
                c.input("text", text="停下")
                if when == "after":
                    self.go.set()
                    until(lambda: not c.live._live.reopening)
                self.assertEqual((c.turn, c.notices()[-1], c.live.state()["on"]), (None, "interrupted", True))
                c.say("这是什么", '["say","一张表。"]\n')
                self.go.set()
                c.over()
                now = c.talk.asked[0].split("Now:")[-1]
                self.assertNotIn(self.GOAL, now)
                self.assertNotIn("connection was lost", now)

    def test_a_lost_connection_is_shown_and_can_be_stopped(self):
        c = self.lost()
        self.assertEqual(c.live.state()["phase"], "reconnecting")
        shown = [(event, data.get("phase") or data.get("token")) for event, data in c.events if event in ("live", "live.notice")]
        self.assertEqual(shown[-2:], [("live", "reconnecting"), ("live.notice", c.turn.input_id)])

    def test_a_cut_request_is_told_again_where_the_conversation_does_not_keep_it(self):
        for cut in ("words", "hands"):
            with self.subTest(cut):
                c = Collaboration(self)
                c.talk.keeps_cut = False
                c.say(self.GOAL, held('["click",10,10,"保存"]\n'))
                until(lambda: c.desktop.inputs and c.turn._steps)
                c.talk.replies.append(DONE)
                if cut == "words":
                    c.say("快一点")
                else:
                    c.input("aside", token="character:" + c.turn.run_id)
                c.over()
                self.assertIn(self.GOAL, c.talk.asked[1])

    def test_words_typed_while_it_reconnects_go_along_with_the_request(self):
        c = self.lost()
        c.say("不用点确认了", DONE)
        self.go.set()
        c.over()
        self.assertIn(self.GOAL, c.talk.asked[0])
        self.assertIn("\nUser: 不用点确认了", c.talk.asked[0])

    def test_an_end_while_it_reconnects_and_a_connection_that_cannot_open_leave_nothing_on(self):
        c = self.lost()
        fresh = self.fresh
        c.live.stop()
        self.go.set()
        until(lambda: fresh.closed)
        self.assertEqual((c.live.state()["on"], fresh.asked), (False, []))
        c = self.lost()
        self.fresh = None
        self.go.set()
        until(lambda: not c.live.state()["on"])
        self.assertEqual(c.live.state()["ended"], "chat_unavailable")


if __name__ == "__main__":
    unittest.main()
