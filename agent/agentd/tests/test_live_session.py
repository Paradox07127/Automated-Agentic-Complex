"""A collaboration from the user's words to the mouse and keyboard (live/session.py, live/turn.py), with a scripted model and desktop."""
import json
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from live_support import Collaboration, page, ProviderError, until
from infra import plugins
from live.commands import Command
from live.geometry import pixel
from live.turn import step_of
from live.provider import Preferences

DONE = '["done","好了"]\n'
BUTTONS = page((100, 50, "Save", "lightgrey"), (190, 50, "Send", "lightgrey"))
SWAPPED = page((100, 50, "Send", "lightgrey"), (190, 50, "Save", "lightgrey"))


class WorkTest(unittest.TestCase):
    def setUp(self):
        self.c = Collaboration(self)

    def kinds(self):
        return [step["kind"] for step in self.c.desktop.inputs]

    def test_steps_go_out_in_order_at_their_place_on_the_screen_and_the_result_is_looked_at_before_the_end(self):
        c = self.c
        c.say("写上明天买牛奶", '["click",100,50,"正文"]\n["type","明天买牛奶"]\n["key","cmd+s"]\n["done","写好了"]\n', DONE)
        c.over()
        click, text, key = c.desktop.inputs
        self.assertEqual((click["x"], click["y"], click["button"], click["count"]), (200, 100, "left", 1))
        self.assertEqual((text["text"], key["key"], key["modifiers"]), ("明天买牛奶", "s", ["cmd"]))
        self.assertEqual(len(c.talk.asked), 2)
        self.assertNotEqual(*c.talk.pictures)
        self.assertEqual("".join(c.lines), "好了")
        self.assertEqual(c.notices()[-1], "ready")

    def test_a_scroll_down_the_page_turns_the_wheel_down(self):
        # The helper takes a wheel's sign: below 0 is down and to the right (C12 control.input).
        def reply(text, cancelled):
            yield '["scroll",100,50,300]\n'
            until(lambda: self.c.desktop.inputs)
            self.c.frame("scrolled", changed=34, changed_rows=[[17, 0, 17]] * 2)
            yield '["scroll",100,50,-300,40]\n'
        self.c.say("往下翻", reply, DONE)
        self.c.over()
        self.assertEqual([(s["dx"], s["dy"]) for s in self.c.desktop.inputs], [(0, -600), (-80, 600)])

    def test_a_place_in_a_picture_of_any_size_is_the_same_place_on_the_screen(self):
        state = self.c.live.state()
        self.assertEqual((state["frame_side"], state["frame_patches"]), self.c.chat.picture_limit)
        side = {"x": -1920, "y": 200, "width": 1920, "height": 1080}
        for name, screen, large in (("1512x982 points at 2x", (1512, 982), (1588, 1031)), ("1440p at 100 %, in pixels", (2560, 1440), (2256, 1269)),
                                    ("4K at 200 %, in pixels", (3840, 2160), (2016, 1134)), ("4K at 100 %", (3840, 2160), (2576, 1449)), ("an older Claude", (2560, 1440), (1456, 819))):
            with self.subTest(name):
                screen, large = ({"x": 0, "y": 0, "width": w, "height": h} for w, h in (screen, large))
                small = {"x": large["width"] + 1, "y": 40, "width": 318, "height": 178}
                frame = {"screens": [screen, side], "views": [large, small]}
                for x, y in ((3, 3), (screen["width"] // 3, screen["height"] // 2), (screen["width"] - 4, screen["height"] - 4)):
                    step = step_of(Command("click", pixel(screen, large, x, y)), frame)
                    self.assertAlmostEqual(step["x"], x, delta=screen["width"] / large["width"] + .1)
                    self.assertAlmostEqual(step["y"], y, delta=screen["height"] / large["height"] + .1)

    def test_every_kind_of_input_is_written_as_the_helper_reads_it(self):
        self.c.say("都做一遍", '["double",10,20,"a"]\n["click",10,20,"b","cmd"]\n["right",1,2]\n["move",3,4]\n["drag",10,20,100,50,"alt"]\n'
                   '["scroll",5,6,30]\n["key","down",3]\n["type","好"]\n', DONE)
        self.c.over()
        self.assertEqual(self.kinds(), ["click", "click", "click", "move", "drag", "scroll", "key", "text"])
        self.assertEqual((self.c.desktop.inputs[4]["points"], self.c.desktop.inputs[4]["modifiers"]), ([[20, 40], [200, 100]], ["alt"]))

    def test_typing_after_a_key_still_goes_out(self):
        self.c.say("在地址栏输入", '["key","cmd+l"]\n["type","example.com"]\n["key","return"]\n', DONE)
        self.c.over()
        self.assertEqual(self.kinds(), ["key", "text", "key"])

    def test_after_a_pick_from_a_menu_the_model_sees_the_screen_without_it(self):
        c = self.c
        c.desktop.menu = True
        c.say("选周六", '["click",10,10,"周六"]\n', DONE)
        until(lambda: c.desktop.inputs)
        c.frame(b"the menu, still fading")
        time.sleep(.36)
        c.frame(b"the menu is gone")
        c.over()
        self.assertNotEqual(c.talk.pictures[1], b"the menu, still fading")

    def test_a_picture_from_before_the_step_is_not_told_as_the_screen_now(self):
        c = self.c
        for newer in (False, True):
            with self.subTest(newer=newer), patch("live.turn.FRESH_WAIT", 1 if newer else .05):
                c.talk.asked.clear()
                c.say("点保存", '["click",10,10]\n', DONE)
                if newer:
                    c.over()
                until(lambda: not c.turn)
                self.assertEqual("This is the screen now" in c.talk.asked[1], newer)

    def test_a_picture_that_came_after_the_step_but_was_taken_before_it_is_not_told_as_the_screen_now(self):
        c = self.c
        with patch("live.turn.FRESH_WAIT", .05):
            c.say("点保存", '["click",10,10]\n', DONE)
            until(lambda: c.desktop.inputs)
            c.frame(b"late", at=time.time() - 5)
            until(lambda: not c.turn)
        self.assertEqual(c.talk.pictures[1], b"late")
        self.assertNotIn("This is the screen now", c.talk.asked[1])
        self.assertIn("The picture is from before that", c.talk.asked[1])

    def test_an_old_picture_is_told_as_one_after_the_user_said_more_too(self):
        c = self.c

        def more(text, cancelled):
            yield '["click",10,10]\n'
            until(lambda: c.desktop.inputs)
            c.say("再点一次")
            until(cancelled)
        with patch("live.turn.FRESH_WAIT", .05):
            c.say("点保存", more, DONE)
            until(lambda: not c.turn)
        self.assertIn("再点一次", c.talk.asked[1])
        self.assertIn("The picture is from before your last input", c.talk.asked[1])

    def test_a_picture_that_may_show_what_the_user_did_is_not_told_as_older(self):
        c, watch = self.c, self.c.desktop.call

        def call(run, name, args, **options):
            if args == {"aside": True}:  # the shell answers some time after the user's last input
                c.frame()
                time.sleep(.05)
            return watch(run, name, args, **options)
        c.desktop.call = call

        def writing(text, cancelled):
            yield '["click",10,10]\n'
            until(cancelled)
        for stage, reply in (("think", writing), ("view", '["click",10,10]\n')):
            with self.subTest(stage), patch("live.turn.FRESH_WAIT", .3):
                for seen in (c.talk.asked, c.talk.pictures, c.desktop.inputs):
                    seen.clear()
                c.say("保存", reply, DONE)
                until(lambda: c.desktop.inputs and c.turn.doing["stage"] == stage)
                c.input("aside", token="character:" + c.turn.run_id)
                until(lambda: not c.turn)
                self.assertEqual(c.talk.pictures[1], f"picture-{c.seq}")
                self.assertIn("used the mouse or the keyboard themselves", c.talk.asked[1])
                self.assertNotIn("The picture is from before", c.talk.asked[1])
                self.assertNotIn("This is the screen now", c.talk.asked[1])

    def test_a_change_of_the_window_in_front_does_not_end_the_work(self):
        c = self.c
        c.say("切到浏览器再点搜索", '["click",10,440,"浏览器"]\n', '["click",300,40,"搜索"]\n', DONE)
        until(lambda: c.desktop.inputs)
        c.live.invalidate(c.session_id)
        c.frame(window=9, pid=90)
        c.over()
        self.assertEqual(len(c.desktop.inputs), 2)

    def test_the_button_moved_after_the_model_saw_the_second_page(self):
        c = self.c

        def old_position(text, cancelled):
            c.frame(SWAPPED)
            yield '["click",100,50,"save draft"]\n["key","return"]\n'

        c.say("只存为草稿", '["click",10,10]\n', old_position, '["click",190,50,"save draft"]\n', DONE)
        until(lambda: c.desktop.inputs)
        c.frame(BUTTONS)
        until(lambda: len(c.desktop.inputs) >= 2)
        c.over(jpeg=SWAPPED)
        self.assertEqual([s.get("x") for s in c.desktop.inputs], [20, 380])
        self.assertEqual(c.talk.pictures[2], SWAPPED)

    def test_a_button_swap_before_or_after_typing_drops_the_old_click_but_keeps_the_text(self):
        for late in (None, 0, .12):  # seconds from the typing to its picture; None: the buttons changed places before it
            with self.subTest(late=late):
                c = Collaboration(self)
                c.frame(BUTTONS)

                def reply(text, cancelled):
                    if late is None:
                        c.frame(SWAPPED)
                    yield '["type","明天见"]\n["click",100,50,"存草稿"]\n["key","return"]\n'

                if late is not None:
                    c.desktop.after = lambda step: step["kind"] == "text" and threading.Timer(late, c.frame, [SWAPPED]).start()
                c.say("填上明天见，只存稿", reply, '["click",190,50,"存草稿"]\n', DONE)
                until(lambda: len(c.talk.asked) > 1)
                c.over(jpeg=SWAPPED)
                self.assertEqual([step.get("text", step.get("x")) for step in c.desktop.inputs], ["明天见", 380])

    def test_a_button_that_typing_makes_usable_is_clicked_without_another_look(self):
        c = self.c
        c.frame(page((60, 50, "", None), (190, 50, "Send", "gainsboro")))
        usable = page((60, 50, "see you there, at ten", None), (190, 50, "Send", "blue"))
        c.desktop.after = lambda step: step["kind"] == "text" and c.frame(usable)
        c.say("回他明天见", '["click",60,50]\n["type","see you there, at ten"]\n["click",190,50,"发送"]\n', DONE)
        until(lambda: len(c.talk.asked) > 1)
        c.over(jpeg=usable)
        self.assertEqual(self.kinds(), ["click", "text", "click"])
        self.assertEqual(len(c.talk.asked), 2)

    def test_a_click_after_typing_goes_out_when_the_screen_shows_nothing_new(self):
        c = self.c
        with patch("live.turn.PAINT", .05):
            c.say("填上", '["type","好"]\n["click",10,10]\n', DONE)
            until(lambda: len(c.desktop.inputs) == 2)

    def test_a_button_whose_label_keeps_changing_is_clicked_after_one_more_look(self):
        c, words = self.c, ("Wait", "Send", "Skip", "Next", "Open")

        def tick(n=[0]):
            n[0] += 1
            c.frame(page((100, 50, words[n[0] % 5], "lightgrey")))

        def reply(text, cancelled):
            tick()
            yield '["click",100,50,"重发"]\n'
        tick()
        c.desktop.after = lambda step: tick()
        c.say("重发一次", reply, reply, DONE, DONE)
        until(lambda: tick() or not c.turn)
        self.assertEqual(self.kinds(), ["click"])
        self.assertEqual(len(c.talk.asked), 3)

    def test_what_she_did_herself_in_the_row_does_not_count_as_a_change_of_its_button(self):
        for last in ('["click",190,50,"发送"]\n', '["hold",190,50,"发送"]\n["click",190,50,"发送"]\n'):
            with self.subTest(last), patch("live.turn.HOLD", .05):
                c = Collaboration(self)
                c.frame(page((190, 50, "Send", "lightgrey")))
                typed = page((90, 50, "see you there, at ten", None), (190, 50, "Send", "lightgrey"))
                c.desktop.after = lambda step: step["kind"] == "text" and c.frame(typed)
                c.say("回他", '["click",60,50]\n["type","see you there, at ten"]\n' + last, DONE)
                until(lambda: len(c.talk.asked) > 1)
                c.over(jpeg=typed)
                self.assertEqual(c.desktop.inputs[-1]["kind"], "click")
                self.assertEqual(len(c.talk.asked), 2)

    def test_a_stroke_goes_on_from_the_end_of_the_last_one(self):
        c = self.c
        drawn = page((150, 50, "-" * 24, None))
        c.desktop.after = lambda step: c.frame(drawn)
        c.say("画一条线", '["drag",100,50,200,50]\n["drag",200,50,300,50]\n', DONE)
        until(lambda: len(c.talk.asked) > 1)
        c.over(jpeg=drawn)
        self.assertEqual(self.kinds(), ["drag", "drag"])
        self.assertEqual(len(c.talk.asked), 2)

    def test_a_drag_from_a_place_that_another_drag_changed_is_looked_at_again(self):
        c = self.c
        c.frame(BUTTONS)
        c.desktop.after = lambda step: step["kind"] == "drag" and c.frame(SWAPPED)
        c.say("把两个都拖走", '["drag",300,200,400,300]\n["drag",100,50,400,300]\n', '["drag",190,50,400,300]\n', DONE)
        until(lambda: len(c.talk.asked) > 1)
        c.over(jpeg=SWAPPED)
        self.assertEqual([step["points"][0] for step in c.desktop.inputs], [[600, 400], [380, 100]])

    def test_motion_elsewhere_leaves_the_step_alone(self):
        c = self.c
        films = [page((100, 50, "Save", "lightgrey"), *((x, 50, word, None) for x in range(400, 800, 60))) for word in ("abcd", "wxyz")]

        def reply(text, cancelled):
            # A video plays in the target's row, as it did before she looked.
            for n in range(4):
                c.frame(films[n % 2], changed=48, changed_rows=[[14, 11, 25]] * 8)
            yield '["click",100,50]\n'
        c.frame(films[1], changed=48, changed_rows=[[14, 11, 25]] * 8)
        c.say("点下面的按钮", reply, DONE)
        c.over(jpeg=films[0], changed=48, changed_rows=[[14, 11, 25]] * 8)
        self.assertEqual(self.kinds(), ["click"])
        self.assertEqual(len(c.talk.asked), 2)

    def test_rows_that_change_places_drop_a_click_on_the_button_every_row_has(self):
        def rows(*names):
            return page(*((120, y, name, None) for y, name in zip((50, 80), names)), *((700, y, "Delete", None) for y in (50, 80)))
        click, hold = '["click",700,%d,"删除"]\n', '["hold",700,%d,"删除"]\n["click",700,%d,"删除"]\n'
        for names in (("invoice for January 2027", "meeting notes of Monday"), ("File 01", "File 02")):
            for steps in ("", '["click",300,50]\n["type","x"]\n["key","down"]\n'):
                for act in (click, hold):
                    with self.subTest(names=names, steps=steps, act=act), patch("live.turn.HOLD", .05):
                        c, before, after = Collaboration(self), rows(*names), rows(*names[::-1])
                        c.frame(before)

                        def reply(text, cancelled):
                            if not steps:
                                c.frame(after)
                            yield steps + act.replace("%d", "50")
                        c.desktop.after = lambda step: step["kind"] == "key" and c.frame(after)
                        c.say("删掉第一个", reply, click % 80, DONE)
                        until(lambda: len(c.talk.asked) > 1)
                        c.over(jpeg=after)
                        self.assertEqual([step["y"] for step in c.desktop.inputs if step.get("x") == 1400 and step["kind"] == "click"], [160])

    def test_a_click_is_dropped_where_only_a_small_part_of_what_changed_lies_under_it(self):
        """At the edge of a button, beside the place her pointer left, beside a large short name, and beside a video."""
        film = {"changed": 48, "changed_rows": [[8, 4, 12]] * 8}
        for what, before, after, steps, moved in (
                ("edge", page((100, 50, "OK", "lightgrey")), page((100, 50, "No", "lightgrey")), '["click",130,50,"保存"]\n', {}),
                ("pointer", page((100, 50, "F1", "lightgrey")), page((100, 50, "F2", "lightgrey")), '["click",100,50,"F1"]\n', {}),
                ("video", *(page((110, 50, name, None), (260, 50, word, None), (700, 50, "Open", None)) for name, word in (("Alice", "abcd"), ("Bob", "wxyz"))),
                 '["click",700,50,"打开"]\n', film)):
            with self.subTest(what):
                c = Collaboration(self)
                if moved:
                    c.frame(after, **moved)
                c.frame(before, **moved)

                def reply(text, cancelled):
                    if what == "pointer":
                        yield '["move",130,50]\n'
                        until(lambda: c.desktop.inputs)
                    c.frame(after, **moved)
                    yield steps
                c.say("点它", reply, DONE)
                until(lambda: len(c.talk.asked) > 1)
                c.over(jpeg=after)
                self.assertNotIn("click", [step["kind"] for step in c.desktop.inputs])

    def test_the_mouse_moving_in_the_row_of_the_button_changes_nothing(self):
        c = self.c
        rows = lambda *under: page((120, 50, "Alice", None), (700, 50, "Delete", None), under=under)
        c.frame(rows(300, 48), pointer=dict(x=600, y=96))

        def reply(text, cancelled):
            c.frame(rows(460, 42), pointer=dict(x=920, y=84))
            yield '["click",700,50,"删除"]\n'
        c.say("删掉", reply, DONE)
        until(lambda: len(c.talk.asked) > 1)
        c.over(jpeg=rows(460, 42), pointer=dict(x=920, y=84))
        self.assertEqual(self.kinds(), ["click"])

    def test_a_clock_does_not_hide_that_the_button_became_the_other_one_again(self):
        c = self.c
        shows = lambda label, minute: page((100, 50, label, "lightgrey"), (400, 50, f"14:{minute}", None))

        def first(text, cancelled):
            c.frame(shows("Send", 10))
            yield '["click",100,50,"存草稿"]\n'
            until(lambda: c.turn._steps)
            c.frame(shows("Save", 11))
        c.frame(shows("Save", 10))
        c.desktop.after = lambda step: c.frame(shows("Send", 12))
        c.say("存稿", first, '["hold",100,50,"存草稿"]\n["click",100,50,"存草稿"]\n', DONE, DONE)
        until(lambda: not c.turn)
        self.assertEqual(self.kinds(), ["move"])

    def test_rows_that_change_back_drop_the_click_on_the_row_she_went_over_to(self):
        c = self.c
        there, back = (page(*((120, y, name, None) for y, name in zip((50, 80), names)), *((700, y, "Delete", None) for y in (50, 80)))
                       for names in (("Alice", "Bob"), ("Bob", "Alice")))

        def reply(y, picture):
            def write(text, cancelled):
                c.frame(picture)
                yield f'["click",700,{y},"删除"]\n'
            return write
        c.frame(there)
        c.say("删掉 Alice", reply(50, back), reply(80, there), '["click",700,50,"删除"]\n', DONE)
        until(lambda: len(c.talk.asked) > 2)
        c.over(jpeg=there)
        self.assertEqual([step["y"] for step in c.desktop.inputs], [100])

    def test_a_clock_beside_the_button_does_not_keep_the_countdown_from_ending(self):
        c, seconds = self.c, iter(range(10, 99))
        tick = lambda: c.frame(page((100, 50, "Pay", "lightgrey"), (400, 50, f"14:{next(seconds)}", None)))
        tick()
        steps = '["hold",100,50,"付款"]\n["click",100,50,"付款"]\n'
        c.desktop.after = lambda step: tick()
        with patch("live.turn.HOLD", .05):
            c.say("付款", steps, steps, DONE, DONE)
            until(lambda: len(c.talk.asked) > 2 or not c.turn)
            until(lambda: tick() or not c.turn)
        self.assertEqual(self.kinds()[-1], "click")

    def test_a_reordered_list_between_draft_and_submit_uses_the_new_rows_and_pointer(self):
        c = self.c
        c.input("draft_begin", draft_id="d")
        c.talk.replies.append('["click",10,10]\n')
        c.input("draft_words", draft_id="d", text="点这个", activity={"pointer": {"x": 20, "y": 20}})
        until(lambda: c.turn and c.turn._heard)
        c.frame("sorted", changed=14, changed_rows=[[7, 0, 15], [0, 0, 0], [0, 0, 0], [7, 0, 15]])
        c.input("draft_ready", draft_id="d")
        c.say("点这个。", '["click",10,110]\n', DONE, draft_id="d", activity={"pointer": {"x": 20, "y": 220}})
        until(lambda: c.desktop.inputs)
        c.over()
        self.assertEqual([step["y"] for step in c.desktop.inputs], [220])
        self.assertIn("pointer at (10, 110)", c.talk.asked[1])
        self.assertEqual(c.talk.pictures[1], "sorted")

    def test_a_refused_step_is_told_with_its_reason_and_what_came_after_it_is_dropped(self):
        c = self.c
        c.desktop.refuse["click"] = "elevated_window"
        c.say("点那个", '["click",10,10,"银行"]\n["type","不该输入"]\n', '["done","那个窗口我操作不了。"]\n')
        c.over()
        self.assertEqual(c.desktop.inputs, [])
        self.assertIn('click "银行"', c.talk.asked[1])
        self.assertIn("runs as administrator", c.talk.asked[1])
        self.assertIn("操作不了", c.panel().get("label", "") or "".join(c.lines))

    def test_a_key_no_keyboard_has_is_named_to_the_model(self):
        self.c.say("静音", '["key","volumemute"]\n', DONE)
        self.c.over()
        self.assertIn("line 1 (no key volumemute)", self.c.talk.asked[1])

    def test_a_line_that_cannot_be_read_is_told_and_the_steps_before_it_stand(self):
        c = self.c
        c.say("做", '["click",10,10]\n["press",1,2]\n["type","x"]\n', DONE)
        c.over()
        self.assertEqual(self.kinds(), ["click"])
        self.assertIn("Carried out: click. Not carried out: line 2 (press)", c.talk.asked[1])

    def test_the_user_can_change_or_remove_the_limit_on_empty_rounds(self):
        for count, rounds in ((3, 3), (4, 4), (0, 6)):
            with self.subTest(count=count):
                c = self.c if count == 3 else Collaboration(self, preferences=lambda: Preferences(stall_count=count))
                c.say("做", *['["press",1,2]\n'] * 5, DONE)
                c.over()
                self.assertEqual(len(c.talk.asked), rounds)

    def test_a_cut_reply_does_not_count_as_stalled_when_a_step_went_out(self):
        def cut(text, cancelled):
            yield '["scroll",10,10,300]\n'
            raise ProviderError("response_incomplete")
        self.c.say("往下翻到结尾", cut, cut, cut, DONE)
        self.c.over()
        self.assertEqual(self.kinds(), ["scroll"] * 3)
        self.assertEqual("".join(self.c.lines), "好了")

    def test_a_system_prompt_that_takes_no_input_from_her_is_named_to_the_user(self):
        c = self.c
        c.desktop.call = lambda run, name, args, **o: {"error": {"code": "secure_input"}} if name == "desktop_input" else {}
        c.say("做", *['["click",10,10]\n'] * 5)
        c.over()
        self.assertIn("Not carried out: click, as a system prompt is open", c.talk.asked[1])
        self.assertIn("系统", "".join(c.lines))

    def test_a_step_whose_answer_was_lost_is_told_as_one_that_may_have_been_done(self):
        for how in ("alone", "words"):
            with self.subTest(how):
                c = self.c = Collaboration(self)
                c.desktop.refuse["click"] = {"error": {"code": "native_error"}}
                c.desktop.gate = threading.Event()
                c.say("发出去", '["click",10,10,"发送"]\n["key","return"]\n')
                until(lambda: c.turn.acts and c.desktop.watches)
                if how == "words":
                    c.say("快点")
                c.talk.replies.append(DONE)
                c.desktop.gate.set()
                c.over()
                self.assertIn('Whether this was carried out is not known: click "发送"', c.talk.asked[1])
                self.assertNotIn("Nothing of your last reply", c.talk.asked[1])
                self.assertNotIn("Not carried out", c.talk.asked[1])
                self.assertEqual(c.desktop.inputs, [])

    def test_a_lost_shell_ends_the_request_also_when_the_user_just_spoke(self):
        c = self.c
        c.desktop.refuse["click"] = {"error": {"code": "bridge_timeout"}}
        c.desktop.gate = threading.Event()
        c.say("发出去", '["click",10,10,"发送"]\n')
        until(lambda: any(a and a.get("op") == "click" for _, a in c.trace))
        c.say("快点")
        c.desktop.gate.set()
        c.over()
        self.assertEqual(len(c.talk.asked), 1)
        self.assertIn("等待电脑回应超时", "".join(c.lines))
        c.say("发出去了吗", '["say","我看看。"]\n')
        c.over()
        self.assertIn('is not known: click "发送"', c.talk.asked[1])

    def test_nothing_is_opened_once_the_shell_says_stop(self):
        c = self.c

        def reply(text, cancelled):
            yield '["click",10,10]\n'
            until(lambda: c.desktop.inputs)
            c.desktop.refuse["watch"] = {"error": {"code": "stopped"}}
            yield '["open","备忘录"]\n'
        with patch("live.turn.launch_target", return_value=("/n.app", False)), patch("live.turn.launch") as launch:
            c.say("记一下", reply)
            c.over()
        launch.assert_not_called()
        self.assertIn("停止操作电脑", "".join(c.lines))

    def test_when_every_try_is_refused_she_says_so_and_not_that_she_could_not_read_the_step(self):
        c = self.c
        with patch("live.turn.launch_target", return_value=None):
            c.say("打开做表格的软件", *['["open","表格"]\n'] * 3)
            c.over()
        self.assertIn("试了几次都没办成", "".join(c.lines))

    def test_the_stop_key_works_for_as_long_as_she_has_the_mouse(self):
        # app/electron/src/main/stream/live.ts takes it for these alone.
        c = self.c

        def reply(text, cancelled):
            yield '["click",10,10]\n'
            until(lambda: c.desktop.inputs)
            c.live.invalidate(c.session_id)
        with patch("live.turn.FRESH_WAIT", .05), patch("live.sites.results", return_value=[]):
            c.say("查一下再填", reply, '["search","汇率"]\n', DONE)
            until(lambda: "readingView" in c.notices())
            c.over()
        told = [data for event, data in c.events if event == "live.notice"]
        acting = told[[data["code"] for data in told].index("acting"):-1]
        self.assertEqual([data for data in acting if data["code"] not in ("acting", "yielding") and not data.get("monitor")], [])

    def test_what_the_user_says_meanwhile_reaches_the_same_conversation_and_drops_the_steps_not_yet_done(self):
        c = self.c
        c.desktop.gate = threading.Event()
        c.say("填三行", '["type","一"]\n["type","二"]\n["type","三"]\n')
        until(lambda: any(a and a.get("op") == "type" for _, a in c.trace))
        c.say("只要第一行就行", DONE)
        c.desktop.gate.set()
        c.over()
        self.assertEqual([step["text"] for step in c.desktop.inputs], ["一"])
        self.assertIn("\nUser: 只要第一行就行", c.talk.asked[1])
        self.assertIn("only this was carried out: type", c.talk.asked[1])
        self.assertEqual(c.talk.resets, 0)

    def test_a_question_in_the_middle_does_not_end_the_work_before_it(self):
        c = self.c
        c.say("都加进购物车", '["click",10,10]\n', '["say","七十六元"]\n', '["click",20,20]\n', DONE)
        until(lambda: c.desktop.inputs)
        c.say("这个多少钱")
        c.over()
        self.assertEqual(len(c.desktop.inputs), 2)
        self.assertIn("七十六元", c.lines)

    def test_a_question_before_her_first_step_does_not_end_the_request_either(self):
        c = self.c
        first = threading.Event()

        def slow(text, cancelled):
            first.set()
            until(cancelled)
            yield ""
        c.say("加进购物车", slow, '["say","七十六元"]\n', '["click",20,20]\n', DONE)
        first.wait(3)
        c.say("这个多少钱")
        c.over()
        self.assertEqual(len(c.desktop.inputs), 1)

    def test_words_that_come_just_as_she_ends_are_still_worked_on(self):
        c = self.c
        say = c.live._live.reactor.say

        def late(text, **options):
            c.live._live.reactor.say = say
            c.live._live.turn.join("还有鸡蛋", None, False)
            say(text, **options)
        c.live._live.reactor.say = late
        c.say("写牛奶", DONE, '["type","鸡蛋"]\n', DONE)
        c.over()
        self.assertEqual([step["text"] for step in c.desktop.inputs], ["鸡蛋"])
        self.assertIn("\nUser: 还有鸡蛋", c.talk.asked[1])

    def test_text_cut_short_is_told_as_far_as_it_got(self):
        c = self.c
        call = c.desktop.call

        def second_refused(run, name, args, **options):
            if name == "desktop_input" and c.desktop.inputs:
                return {"error": {"code": "elevated_window"}}
            return call(run, name, args, **options)
        c.desktop.call = second_refused
        c.say("写长一点", '["type","' + "好" * 750 + '"]\n', DONE)
        c.over()
        self.assertIn("Carried out: type, only its first 500 characters. Not carried out: type, as that window runs as administrator", c.talk.asked[1])

    def test_she_waits_for_the_users_own_hands_and_goes_on_from_what_they_left(self):
        c = self.c
        c.desktop.refuse["click"] = "user_paused"
        c.say("点", '["click",10,10]\n["click",20,20]\n', '["click",30,30]\n', DONE)
        c.over()
        self.assertEqual([step["x"] for step in c.desktop.inputs], [60])
        self.assertIn({"aside": True}, c.desktop.watches)
        self.assertIn("used the mouse or the keyboard themselves", c.talk.asked[1])
        self.assertIn("yielding", c.notices())

    def test_a_touch_just_as_she_goes_on_is_waited_out_too(self):
        c = self.c
        c.desktop.gate = threading.Event()
        c.desktop.refuse["click"] = "user_paused"
        c.say("点", '["click",10,10]\n', '["click",30,30]\n', DONE)
        turn, step = c.turn, c.turn.journal.step

        def touched(stage, *args, **attrs):
            step(stage, *args, **attrs)
            if stage == "resume":
                turn.journal.step = step
                turn.step_aside()
        turn.journal.step = touched
        c.desktop.gate.set()
        c.over()
        self.assertEqual(c.desktop.watches.count({"aside": True}), 2)
        self.assertEqual([step["x"] for step in c.desktop.inputs], [60])

    def test_work_the_user_goes_on_with_for_long_is_theirs(self):
        c = self.c
        c.desktop.refuse["click"] = "user_paused"
        watch = c.desktop.call
        c.desktop.call = lambda run, name, args, **o: {"error": {"code": "user_paused"}} if args == {"aside": True} else watch(run, name, args, **o)
        c.live._live.jobs["task"] = "succeeded"
        c.say("点", '["click",10,10]\n')
        c.over()
        self.assertEqual(c.desktop.inputs, [])
        self.assertIn("交给你", "".join(c.lines))
        self.assertIn("有结果了", "".join(c.lines))

    def held(self):
        """The countdown on the screen, if there is one."""
        shown = next((data["annotations"] for event, data in reversed(self.c.events) if event == "annotations"), [])
        return next((mark for mark in shown if mark["kind"] == "hold"), None)

    def test_a_hold_nobody_interrupts_lets_the_next_steps_out_once_it_is_over(self):
        c, acts = self.c, []

        def changed(place):
            if place and (act := place.get("act")):
                acts.append((act, time.monotonic(), self.kinds(), self.held(), c.panel()))
        c.guide.on_change(changed)
        with patch("live.turn.HOLD", .3):
            c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50,"付款"]\n', DONE)
            c.over()
        (hover, began, inputs, mark, panel), (press, ended, before_click, *_) = acts
        self.assertEqual((hover, inputs, press, before_click), ("hover", ["move"], "press", ["move"]))
        self.assertEqual((mark["draw_ms"], mark["rect"]["x"] + mark["rect"]["width"] / 2), (300, 200))
        self.assertEqual((panel["code"], panel["hint"]), ("acting", "5 秒后付 76 元，动一下鼠标就取消"))
        self.assertGreaterEqual(ended, began + mark["draw_ms"] / 1000)
        self.assertEqual((self.kinds(), c.desktop.holds, self.held()), (["move", "click"], [True, False], None))
        self.assertIn("All those steps were carried out.", c.talk.asked[1])
        self.assertNotIn("stopped you", "".join(c.talk.asked))
        self.assertIn({"ran_out": True}, [{"ran_out": a.get("ran_out")} for _, a in c.trace if a["stage"] == "hold"])
        self.assertNotIn("付", repr(c.trace))

    def test_an_act_whose_window_changed_during_its_countdown_is_looked_at_again_and_may_still_be_done(self):
        c = self.c
        c.desktop.refuse["click"] = "target_changed"
        with patch("live.turn.HOLD", .05):
            c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50,"付款"]\n["key","return"]\n',
                  '["hold",120,50,"付 76 元"]\n["click",120,50,"付款"]\n["click",10,10]\n', DONE)
            c.over()
        self.assertEqual([(step["kind"], step["x"]) for step in c.desktop.inputs], [("move", 200), ("move", 240), ("click", 240), ("click", 20)])
        self.assertEqual(c.desktop.counted, [False, False, True, False])  # only the first step after a countdown
        self.assertIn('Not carried out: click "付款", as the window there moved or changed while you counted down.', c.talk.asked[1])
        self.assertNotIn("The user stopped you", "".join(c.talk.asked))

    def test_relocate_a_moving_target_without_waiting_out_the_old_countdown(self):
        c = self.c
        c.frame(BUTTONS)
        c.say("只存稿，先倒数", '["hold",100,50,"存草稿"]\n["click",100,50,"存草稿"]\n', DONE)
        until(self.held)
        c.frame(SWAPPED)
        until(lambda: not c.turn, 1)
        self.assertEqual(self.kinds(), ["move"])
        self.assertEqual(c.talk.pictures[1], SWAPPED)
        self.assertIn("count down again", c.talk.asked[1])
        self.assertNotIn("The user stopped you", c.talk.asked[1])

    def test_a_swap_after_the_countdown_still_stops_a_late_return_key(self):
        c = self.c

        def reply(text, cancelled):
            yield '["hold",100,50,"存草稿"]\n'
            until(lambda: any(a["stage"] == "hold" for _, a in c.trace))
            c.frame(SWAPPED)
            yield '["key","return"]\n'

        c.frame(BUTTONS)
        with patch("live.turn.HOLD", .05):
            c.say("只存稿，先倒数", reply, '["hold",190,50,"存草稿"]\n["click",190,50,"存草稿"]\n', DONE)
            until(lambda: len(c.talk.asked) > 1)
            c.over(jpeg=SWAPPED)
        self.assertEqual([(s["kind"], s.get("x")) for s in c.desktop.inputs], [("move", 200), ("move", 380), ("click", 380)])
        self.assertEqual(c.desktop.counted, [False, False, True])

    def test_a_countdown_ends_for_good_once_the_button_was_another_one(self):
        """Also when it is back before the user has finished speaking, where she looked again after an earlier swap, and where she aims high."""
        for y in (46, 50):
            for again in (False, True):
                with self.subTest(y=y, again=again):
                    c = Collaboration(self)
                    here, there = (page((100, 50, a, "lightgrey"), (190, 50, b, "lightgrey"), under=(100, y)) for a, b in (("Save", "Send"), ("Send", "Save")))
                    c.frame(BUTTONS)
                    steps = f'["hold",100,{y},"存草稿"]\n["click",100,{y},"存草稿"]\n'

                    def first(text, cancelled):
                        c.frame(SWAPPED)
                        yield f'["click",100,{y},"存草稿"]\n'
                        until(lambda: c.turn._steps)
                        c.frame(BUTTONS)
                    c.desktop.after = lambda step: c.frame(here, pointer=dict(x=200, y=2 * y))
                    c.say("存稿，先倒数", *([first] if again else []), steps, DONE, DONE)
                    until(lambda: c.turn and (c.turn.doing or {}).get("stage") == "count")
                    c.input("draft_begin", draft_id="d")
                    c.frame(there, pointer=dict(x=200, y=2 * y))
                    time.sleep(.05)
                    c.frame(here, pointer=dict(x=200, y=2 * y))
                    c.input("draft_discard", draft_id="d")
                    until(lambda: not c.turn)
                    self.assertEqual([step["kind"] for step in c.desktop.inputs], ["move"])

    def test_the_button_lighting_up_under_her_own_pointer_does_not_end_the_countdown(self):
        c = self.c
        c.frame(BUTTONS)
        lit = page((100, 50, "Save", "silver"), (190, 50, "Send", "lightgrey"), under=(100, 50))
        c.desktop.after = lambda step: c.frame(lit, changed=14, changed_rows=[[0, 0, 0], [7, 0, 7], [7, 0, 7]], pointer=dict(x=200, y=100))
        with patch("live.turn.HOLD", .05):
            c.say("存稿，先倒数", '["hold",100,50,"存草稿"]\n["click",100,50,"存草稿"]\n', DONE)
            until(lambda: len(c.talk.asked) > 1)
            c.over(jpeg=lit)
        self.assertEqual(self.kinds(), ["move", "click"])
        self.assertEqual(len(c.talk.asked), 2)

    def test_a_step_that_never_went_out_makes_no_picture_old(self):
        c = self.c
        c.desktop.refuse["click"] = "target_changed"
        with patch("live.turn.HOLD", .3), patch("live.turn.FRESH_WAIT", .05):
            c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50,"付款"]\n', DONE)
            until(self.held)
            c.frame(b"covered")
            until(lambda: not c.turn)
        self.assertEqual(c.talk.pictures[1], b"covered")
        self.assertIn("This is the screen now", c.talk.asked[1])

    def test_the_users_hands_or_words_during_a_hold_stop_the_act_for_the_rest_of_the_request(self):
        for how, told in (("aside", "used the mouse or the keyboard themselves"), ("words", "\nUser: 先看看运费")):
            with self.subTest(how):
                c = self.c = Collaboration(self)
                c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50,"付款"]\n', '["scroll",100,50,30]\n', DONE)
                until(self.held)
                if how == "aside":
                    self.assertEqual(c.input("aside", token="character:" + c.turn.run_id)[0], 200)
                else:
                    c.say("先看看运费")
                until(lambda: not self.held(), 1)
                c.over()
                self.assertEqual(self.kinds(), ["move", "scroll"])
                self.assertIn(told, c.talk.asked[1])
                self.assertIn("Nothing of your last reply was carried out.", c.talk.asked[1])
                for prompt in c.talk.asked[1:3]:
                    self.assertIn('The user stopped you before this: "付 76 元". Do not do it unless they ask for it again. ', prompt)

    def test_a_touch_at_the_very_end_of_a_hold_stops_the_act_too(self):
        c = self.c
        c.desktop.refuse["click"] = "user_paused"
        with patch("live.turn.HOLD", .05):
            c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50,"付款"]\n', DONE)
            c.over()
        self.assertIn('The user stopped you before this: "付 76 元".', c.talk.asked[1])

    def test_the_ring_of_a_hold_stands_around_its_point_also_at_the_edge(self):
        self.c.say("付款", '["hold",3,448,"付 76 元"]\n')
        rect = until(self.held)["rect"]
        self.assertEqual((rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] / 2), (6, 896))

    def says(self, text, draft="d"):
        self.c.input("draft_begin", draft_id=draft)
        self.c.input("draft_words", draft_id=draft, text=text)
        return lambda: (self.c.input("draft_ready", draft_id=draft), self.c.input("text", draft_id=draft, text=text, request_id=draft))

    def test_an_mm_while_she_works_holds_her_next_step_only_until_it_is_final(self):
        c, go = self.c, threading.Event()

        def reply(text, cancelled):
            yield '["click",10,10,"那一班"]\n'
            go.wait(5)
            yield '["click",20,20,"存草稿"]\n'
        c.say("存那一班", reply, DONE)
        until(lambda: self.kinds() == ["click"])
        final = self.says("嗯，我知道了。")
        go.set()
        until(lambda: c.turn.waiting_for_words)
        self.assertEqual(self.kinds(), ["click"])
        final()
        until(lambda: self.kinds() == ["click"] * 2)
        c.over()
        self.assertEqual(len(c.talk.asked), 2, "the reply under way was carried out to its end")
        self.assertEqual("".join(c.lines), "好了")

    def test_an_mm_during_her_countdown_stops_it_like_all_words(self):
        c = self.c
        with patch("live.turn.HOLD", .2):
            c.say("付款，先倒数", '["hold",10,10,"付款"]\n["click",10,10]\n', DONE)
            until(lambda: c.turn and (c.turn.doing or {}).get("stage") == "count")
            self.says("嗯")()
            c.over()
        self.assertEqual(self.kinds(), ["move"])
        self.assertIn("The user stopped you before this", c.talk.asked[1])

    def test_an_mm_that_can_mean_more_than_go_on_reaches_the_model(self):
        """It answers her question, gives her the mouse back, or takes back a pause."""
        for what in ("Do you want the earlier train", "一番早い便でいいですか。空席は二つです。", "mouse", "pause"):
            with self.subTest(what):
                c = self.c = Collaboration(self)

                def reply(text, cancelled):
                    yield '["click",10,10]\n'
                    if what not in ("mouse", "pause"):
                        yield json.dumps(["say", what], ensure_ascii=False) + "\n" + '["click",20,20]\n'
                    until(cancelled)

                def paused(text, cancelled):
                    until(cancelled)
                    yield ""
                c.say("订票", reply, *([paused] if what == "pause" else []), DONE)
                until(lambda: c.desktop.inputs and (what in ("mouse", "pause") or c.turn._said))
                still, call = threading.Event(), c.desktop.call
                c.desktop.call = lambda run, name, args, **o: still.wait(3) and {} if name == "desktop_watch" else call(run, name, args, **o)
                if what == "mouse":
                    c.input("aside", token="character:" + c.turn.run_id)
                if what == "pause":
                    c.say("我先看看金额，先别付")
                    until(lambda: len(c.talk.asked) > 1)
                n = len(c.talk.asked)
                self.says("好的")()
                still.set()
                until(lambda: len(c.talk.asked) > n)
                self.assertIn("好的", c.talk.asked[n])
                c.over()

    def test_a_hold_that_runs_out_while_the_user_speaks_waits_for_what_they_say(self):
        for phase, sent in (("text", ["move"]), ("draft_discard", ["move", "click"])):
            with self.subTest(phase), patch("live.turn.HOLD", .1):
                c = self.c = Collaboration(self)
                c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50,"付款"]\n', DONE)
                until(self.held)
                self.assertEqual(c.input("draft_begin", draft_id="d")[0], 200)
                time.sleep(.3)
                self.assertEqual(self.kinds(), ["move"])
                self.assertEqual(c.input("draft_ready", draft_id="d")[0], 200)
                self.assertEqual(c.input(phase, draft_id="d", **({"text": "先别付"} if phase == "text" else {}))[0], 200)
                c.over()
                self.assertEqual(self.kinds(), sent)

    def test_a_stop_ends_the_work_at_once_and_the_collaboration_goes_on(self):
        c = self.c
        c.desktop.gate = threading.Event()
        c.say("填", '["type","一"]\n["type","二"]\n')
        until(lambda: c.turn and c.turn.acts)
        self.assertEqual(c.input("text", text="停")[0], 200)
        c.desktop.gate.set()
        self.assertIsNone(c.turn)
        time.sleep(.05)
        self.assertLessEqual(len(c.desktop.inputs), 1)
        c.say("现在呢", '["say","停好了"]\n')
        c.over()
        self.assertEqual(c.lines[-1], "停好了")

    def test_after_a_stop_the_next_request_tells_which_steps_of_the_stopped_reply_ran(self):
        c = self.c
        c.say("写给小明", '["click",10,10,"正文"]\n["wait",10]\n["click",20,20,"发送"]\n')
        until(lambda: c.turn._steps)
        c.live._live.jobs["task"] = "succeeded"
        self.assertEqual(c.input("interrupt", token=c.turn.input_id)[0], 200)
        self.assertIn("有结果了", "".join(c.lines))
        for told in (True, False):
            c.say("发出去了吗", '["say","没有。"]\n')
            c.over()
            self.assertEqual('only these were carried out: click "正文"' in c.talk.asked[-1], told)

    def test_a_question_is_answered_without_touching_the_computer(self):
        c = self.c
        c.say("这是什么", '["say","一张报名表。"]\n', request_id="q1")
        c.over()
        self.assertEqual((c.desktop.inputs, c.desktop.watches, c.panel()["label"]), ([], [], "一张报名表。"))

    def test_an_earlier_answer_does_not_stand_for_a_later_request(self):
        c = self.c
        c.say("多少钱", '["click",10,10]\n', '["say","七十六元"]\n', request_id="a")
        c.asks(3)
        c.say("加进购物车", request_id="b")
        c.asks(4)
        c.talk.replies.append('["done"]\n')
        c.over()
        self.assertEqual(c.panel(), {"code": "ready"})

    def test_no_picture_goes_out_when_the_user_does_not_want_the_screen_looked_at(self):
        c = self.c
        c.say("别看屏幕，直接告诉我一加一等于几", '["say","二"]\n')
        c.over()
        self.assertEqual(c.talk.pictures, [None])

    def test_a_search_service_that_is_off_is_told_to_the_model_and_does_not_end_the_request(self):
        from live.desktop import Refused
        c = self.c
        with patch("live.sites.results", side_effect=Refused("search_disabled")):
            c.say("明天天气怎么样", '["search","明天天气"]\n', '["say","我打开浏览器看看。"]\n')
            c.over()
        self.assertIn("Web search is switched off", c.talk.asked[1])
        self.assertIn("我打开浏览器看看。", c.lines)

    def test_what_a_search_found_is_told_though_the_reply_broke_off_after_it(self):
        def cut(text, cancelled):
            yield '["search","汇率"]\n'
            raise ProviderError("response_incomplete")
        c = self.c
        with patch("live.sites.results", return_value=[{"title": "今日汇率", "host": "a.example", "excerpt": "7.1"}]):
            c.say("汇率多少", cut, '["say","七点一。"]\n')
            c.over()
        self.assertIn("今日汇率", c.talk.asked[1])

    def test_a_wait_the_user_cut_short_is_not_told_as_done(self):
        c = self.c
        c.say("等它加载", '["wait",10]\n')
        until(lambda: any(a and a.get("op") == "wait" for _, a in c.trace))
        c.say("别等了，点刷新", DONE)
        c.over()
        self.assertIn("Nothing of your last reply was carried out", c.talk.asked[1])

    def test_a_connection_lost_in_the_middle_goes_on_with_the_same_request(self):
        c = self.c
        c.say("两步", '["click",10,10]\n', ProviderError("connection_lost"), '["click",20,20]\n', DONE)
        c.over()
        self.assertEqual(len(c.desktop.inputs), 2)
        self.assertIn("两步", c.talk.asked[2])
        self.assertEqual([a["stage"] for _, a in c.trace if a["stage"] in ("receipt", "reconnected")], ["receipt", "reconnected", "receipt"])

    def test_a_connection_lost_before_she_answers_still_tells_her_what_her_steps_did(self):
        c = self.c
        c.say("发出去", '["click",10,10,"发送"]\n', ProviderError("connection_lost"), DONE)
        c.over()
        self.assertEqual(len(c.desktop.inputs), 1)
        self.assertIn("All those steps were carried out.", c.talk.asked[2])
        self.assertNotIn("Nothing of your last reply", c.talk.asked[2])

    def test_her_first_input_is_held_back_when_another_window_came_to_the_front_after_her_picture(self):
        def late(text, cancelled):
            c.frame("chat", window=9, pid=90)
            yield '["type","会议记录"]\n'
        c = self.c
        c.say("写进这个编辑器", late, DONE)
        until(lambda: len(c.talk.asked) >= 2 or c.desktop.inputs)
        self.assertEqual(c.desktop.inputs, [])
        self.assertIn("Not carried out: type, as another window came to the front", c.talk.asked[1])
        self.assertEqual(c.talk.pictures[1], "chat")

    def test_connections_that_each_fail_before_a_whole_reply_are_not_opened_for_ever(self):
        c = self.c

        def fails(text, cancelled):
            yield '["click",10,10]\n'
            raise ProviderError("connection_lost")
        c.say("点", *[fails] * 4)
        until(lambda: not c.live.state()["on"])
        self.assertEqual((len(c.talk.asked), c.live.state()["ended"]), (2, "connection_lost"))

    def test_every_step_is_traced_without_the_users_words_or_what_was_typed(self):
        c = self.c
        c.say("写上秘密二字", '["type","秘密"]\n["click",10,10,"保存"]\n', DONE)
        c.over()
        told = repr(c.trace)
        self.assertNotIn("秘密", told)
        self.assertNotIn("保存", told)
        rounds = [a for _, a in c.trace if a["stage"] == "round"]
        self.assertEqual(len(rounds), 2)
        self.assertIn("first_ms", rounds[0])

    def test_the_time_of_a_reply_leaves_out_what_its_steps_took(self):
        c = self.c
        c.say("等一下再点", '["wait",0.6]\n["click",10,10]\n', DONE)
        c.over()
        self.assertLess(next(a["reply_ms"] for _, a in c.trace if a["stage"] == "round"), 500)

    def test_the_wait_for_a_new_picture_and_the_wait_for_stillness_are_timed_apart(self):
        c = self.c
        c.say("点一下", '["click",10,10]\n', DONE)
        until(lambda: c.desktop.inputs)
        time.sleep(.3)
        c.frame()
        until(lambda: not c.turn)
        settle = next(a for _, a in c.trace if a["stage"] == "settle")
        self.assertGreaterEqual(settle["fresh_ms"], 250)
        self.assertEqual(settle["pictures"], 0)
        self.assertLessEqual(settle["fresh_ms"] + settle["still_ms"], settle["settle_ms"] + 1)

    def test_a_spinner_does_not_hold_her_as_a_page_that_scrolls_does_and_she_still_gets_the_newest_picture(self):
        c = self.c
        # None: a picture that was compared with none tells neither movement nor rest.
        for changes, least, most in (((4,), 90, 300), ((400,), 480, 700), ((None,), 90, 300), ((400, None), 480, 700)):
            with self.subTest(changes=changes), patch("live.turn.QUIET", .1), patch("live.turn.SETTLE", .5):
                c.trace.clear()
                c.talk.pictures.clear()
                c.say("点一下", '["click",10,10]\n', DONE)
                until(lambda: c.desktop.inputs)
                while c.turn and len(c.talk.pictures) < 2:
                    c.frame(changed=changes[c.seq % len(changes)])
                    newest = f"picture-{c.seq}"
                    time.sleep(.03)
                until(lambda: not c.turn)
                settle = next(a for _, a in c.trace if a["stage"] == "settle")
                self.assertTrue(least <= settle["still_ms"] <= most, settle)
                self.assertGreater(settle["pictures"], 1)
                self.assertGreaterEqual(int(c.talk.pictures[1].split("-")[1]), int(newest.split("-")[1]) - 1)
                c.desktop.inputs.clear()


class StageTest(unittest.TestCase):
    """What the bar is told that she is at, and why a request ended."""

    def setUp(self):
        # Windows' clock stands for 15 ms at a time: two stages of one kind would be told as one.
        clock, now = time.time, [0.]

        def ticking():
            now[0] = max(clock(), now[0] + 1e-5)
            return now[0]
        patcher = patch("time.time", ticking)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.c = Collaboration(self)

    def told(self):
        return [data for event, data in self.c.events if event == "live.notice"]

    def steps(self):
        """Each step once, as the numbers tell them apart."""
        found = {}
        for data in self.told():
            if step := data.get("step"):
                self.assertEqual(found.setdefault(step["n"], step), step)
        self.assertEqual(list(found), sorted(found))
        return list(found.values())

    def stages(self):
        return [" ".join(filter(None, (step["stage"], step.get("op"), step.get("name")))) for step in self.steps()]

    def test_each_wait_and_each_input_is_told_in_order(self):
        c, began = self.c, time.time()
        c.say("写上", '["click",10,10,"正文"]\n["type","秘密"]\n', DONE)
        c.over()
        self.assertEqual(self.stages(), ["think", "act click 正文", "think", "act type", "think", "view", "look"])
        self.assertEqual([step["n"] for step in self.steps()], list(range(1, 8)))
        since = [step["since"] for step in self.steps()]
        self.assertEqual(since, sorted(since))
        self.assertTrue(began <= since[0] and since[-1] <= time.time())
        self.assertNotIn("秘密", str(self.told()))
        self.assertNotIn("step", self.told()[-1])
        self.assertNotIn("step", c.live.state())

    def test_the_input_is_told_before_it_goes_out_and_the_state_tells_the_same(self):
        c = self.c
        c.desktop.gate = threading.Event()
        c.say("保存", '["click",10,10,"' + "很" * 30 + '"]\n', DONE)
        step = until(lambda: (now := c.live.state().get("step")) and now["stage"] == "act" and now)
        self.assertEqual((c.desktop.inputs, step["name"], step), ([], "很" * 23 + "…", self.steps()[-1]))
        c.desktop.gate.set()
        c.over()

    def test_a_search_a_wait_and_an_opened_window_are_told(self):
        c = self.c
        with patch("live.sites.results", return_value=[]), patch("live.turn.launch_target", return_value=("/n.app", False)), \
                patch("live.turn.launch"), patch("live.turn.OPEN_WAIT", .02):
            c.say("查", '["search","私事"]\n', '["wait",0.02]\n["open","备忘录"]\n', DONE)
            c.over()
        self.assertEqual(self.stages(), ["think", "search", "think", "think", "view", "think", "act open 备忘录", "view", "think", "view", "look"])
        self.assertNotIn("私事", str(self.told()))

    def test_a_countdown_is_told_with_the_act(self):
        c = self.c
        with patch("live.turn.HOLD", .05):
            c.say("付款", '["hold",100,50,"付 76 元"]\n["click",100,50]\n', DONE)
            c.over()
        self.assertEqual(self.stages(), ["think", "act hold 付 76 元", "count 付 76 元", "think", "act click", "think", "view", "look"])

    def test_the_hands_of_the_user_are_told_until_she_goes_on(self):
        c, watch, still = self.c, self.c.desktop.call, threading.Event()

        def call(run, name, args, **options):
            if args == {"aside": True}:
                still.wait(3)
            return watch(run, name, args, **options)
        c.desktop.call = call

        def reply(text, cancelled):
            yield '["click",10,10]\n'
            until(cancelled)
        c.say("保存", reply, DONE)
        until(lambda: self.stages() == ["think", "act click", "think"])
        c.input("aside", token="character:" + c.turn.run_id, kind="drag")
        until(lambda: "yielding" in c.notices())
        self.assertEqual(self.stages()[-1], "user")
        still.set()
        c.over()
        self.assertEqual(self.stages()[self.stages().index("user"):], ["user", "view", "look"])
        self.assertEqual([a["kind"] for _, a in c.trace if a["stage"] == "aside"], ["drag"])

    def test_a_lost_connection_is_told_and_then_what_it_was_before(self):
        c = self.c
        c.say("点", '["click",10,10]\n', ProviderError("connection_lost"), DONE)
        c.over()
        self.assertEqual(self.stages(), ["think", "act click", "think", "view", "look", "reconnect", "look", "view", "think"])
        self.assertEqual(self.steps()[6]["since"], self.steps()[4]["since"])

    def test_a_reply_that_counts_no_more_brings_no_step_back(self):
        for stopped in (True, False):
            go = threading.Event()
            self.addCleanup(go.set)
            with self.subTest(stopped=stopped), patch("live.sites.results", side_effect=lambda *_: go.wait(3) and []):
                c = self.c = Collaboration(self)
                c.say("查", '["search","汇率"]\n')
                until(lambda: self.stages()[-1:] == ["search"])
                if stopped:
                    c.input("interrupt", token=c.turn.input_id)
                    self.assertNotIn("step", self.told()[-1])
                    self.assertNotIn("step", c.live.state())
                c.say("算了，点保存", '["click",10,10]\n', DONE)
                go.set()
                c.over()
                self.assertEqual(self.stages(), ["think", "search", "think", "act click", "think", "view", "look"])

    def test_no_step_is_told_while_the_words_may_go_on(self):
        c = self.c
        c.input("draft_begin", draft_id="d")
        c.input("draft_words", draft_id="d", text="点一下保存")
        c.asks(1)
        asked = time.time()
        self.assertEqual((self.steps(), "step" in c.live.state()), ([], False))
        c.input("draft_ready", draft_id="d")
        time.sleep(.01)
        c.say("点一下保存。", draft_id="d")
        step, = self.steps()
        self.assertEqual((step["n"], step["stage"]), (1, "think"))
        self.assertLessEqual(step["since"], asked)
        c.talk.replies.append(DONE)
        c.over()

    def test_what_is_missing_is_told_until_the_next_request(self):
        for code, need in (("ax_permission_required", "accessibility"), ("permission_denied", "accessibility"),
                           ("input_monitor_unavailable", "input_monitoring"), ("computer_use_off", "computer_use"),
                           ("disabled", "computer_use"), ("desktop_busy", "busy"), ("screen_locked", None)):
            for request in (None, "r"):
                with self.subTest(code=code, request=request):
                    c = self.c = Collaboration(self)
                    c.desktop.refuse["click"] = code
                    c.say("点", '["click",10,10]\n', **({"request_id": request} if request else {}))
                    c.over()
                    panel = c.panel()
                    self.assertEqual(panel["code"], "answer" if request else "ready")
                    self.assertEqual([part.get("need") for part in (self.told()[-1], panel, c.live.state())], [need] * 3)
                    c.say("这是什么", '["say","一张表。"]\n', request_id="next")
                    c.over()
                    self.assertFalse([part for part in (self.told()[-1], c.panel(), c.live.state()) if "need" in part])

    def test_a_picture_that_failed_is_told_where_the_request_wanted_one(self):
        for words, error, need in (("这是什么", "capture_failed", "picture"), ("别看屏幕，直接说", "capture_failed", None), ("这是什么", None, None)):
            with self.subTest(words=words, error=error), patch("live.turn.VIEW_WAIT", .01):
                c = self.c = Collaboration(self)
                c.live.invalidate(c.session_id)

                def reply(text, cancelled):
                    c.live.invalidate(c.session_id, error=error)
                    yield '["say","看不到。"]\n'
                c.say(words, reply)
                until(lambda: not c.turn)
                self.assertEqual([part.get("need") for part in (self.told()[-1], c.panel(), c.live.state())], [need] * 3)

    def test_what_she_said_stays_readable_while_she_acts_and_goes_to_the_panel_alone(self):
        c, go = self.c, threading.Event()
        self.addCleanup(go.set)

        def rest(text, cancelled):
            go.wait(3)
            yield '["hold",100,50,"付 76 元"]\n'
        with patch("live.turn.HOLD", .1):
            c.say("付款", '["say","先点付款。"]\n["click",10,10,"付款"]\n', rest, DONE)
            until(lambda: self.stages()[-1:] == ["look"])
            self.assertEqual(c.panel(), {"code": "acting", "token": c.turn.input_id, "label": "先点付款。\n✓ 点了「付款」"})
            go.set()
            until(lambda: self.stages()[-1:] == ["count 付 76 元"])
            self.assertEqual(c.panel()["label"], "先点付款。\n5 秒后付 76 元，动一下鼠标就取消")
            c.over()
        acting = [data for data in self.told() if data["code"] == "acting"]
        self.assertTrue(acting)
        for data in acting:
            self.assertEqual((data.get("private"), "hint" in data, "label" in data), (True, False, False))
        self.assertNotIn("先点付款", str([data for event, data in c.events if event in ("live", "live.notice")]))


class ResultTest(unittest.TestCase):
    """What a request came to, for the journal and for her."""

    def setUp(self):
        self.c = Collaboration(self)
        self.reactor = self.c.live._live.reactor

    def came_to(self, *results):
        ends = [a["result"] for _, a in self.c.trace if a["stage"] == "end"]
        self.assertEqual((ends, self.reactor.result), (list(results), results[-1]))

    def test_the_model_says_what_a_request_came_to(self):
        c = self.c
        for kind in ("did", "could_not", "ask", "answer"):
            c.say("保存", '["click",10,10]\n', f'["done","一句话","{kind}"]\n')
            c.over()
        self.assertEqual(c.lines, ["一句话"] * 4)
        self.came_to("did", "could_not", "ask", "answer")

    def test_a_kind_without_a_sentence_is_not_spoken(self):
        c = self.c
        c.say("保存", '["click",10,10]\n', '["done","did"]\n')
        c.over()
        self.assertEqual(c.lines, [])
        self.came_to("did")

    def test_a_picture_that_came_while_she_answered_cannot_confirm_a_result_she_did_not_see(self):
        felt = []
        c = Collaboration(self, feels=lambda *reaction: felt.append(reaction))

        def late(text, cancelled):
            c.frame()
            yield '["done","存好了。","did"]\n'
        with patch("live.turn.FRESH_WAIT", .05):
            c.say("选第一行并保存", '["click",10,10]\n["key","cmd+s"]\n', late)
            until(lambda: not c.turn)
        self.assertEqual((len(c.talk.asked), c.live._live.reactor.result, felt), (2, None, []))
        self.assertIn("确认", "".join(c.lines))
        self.assertNotIn("存好了", "".join(c.lines))

    def test_a_repeated_last_sentence_is_spoken_once_and_keeps_the_result(self):
        for kind, reaction in (("answer", []), ("did", ["celebrate"]), ("could_not", ["apologize"])):
            with self.subTest(kind=kind):
                felt = []
                c = Collaboration(self, feels=lambda line, clause, intent, emotion: felt.append(intent))
                c.say("看第二行", '["click",10,10]\n["click",20,20]\n',
                      '["say","先看这里。"]\n["say","这是第二行。"]\n' + f'["done","这是第二行。","{kind}"]\n')
                c.over()
                self.assertEqual((c.lines, felt), (["先看这里。", "这是第二行。"], reaction))

    def test_an_end_without_a_known_kind_is_an_end_all_the_same(self):
        c, ends = self.c, ('["done"]', '["done","好了"]', '["done","好了","secret"]', '["done","好了",["did"]]', '["done","好了",null]', '["say","好了"]')
        for end in ends:
            c.say("保存", '["done","好了","did"]\n')
            c.over()
            c.say("这是什么", end + "\n")
            c.over()
        self.assertEqual(len(c.talk.asked), 2 * len(ends))
        self.assertEqual(c.lines, ["好了"] * (2 * len(ends) - 1))
        self.came_to(*["did", None] * len(ends))
        self.assertNotIn("secret", repr(c.trace))

    def test_a_kind_written_before_the_user_said_more_does_not_stand_for_what_came_after(self):
        c = self.c
        say = self.reactor.say

        def late(text, **options):
            self.reactor.say = say
            c.turn.join("还有鸡蛋", None, False)
            say(text, **options)
        self.reactor.say = late
        c.say("写牛奶", '["done","写好了","did"]\n', '["say","没有鸡蛋。"]\n', '["say","不用写了。"]\n')
        c.over()
        self.came_to(None)

    def test_an_error_is_a_failure_whatever_she_had_done(self):
        c = self.c
        c.desktop.refuse["click"] = "screen_locked"
        c.say("点", '["click",10,10]\n')
        c.over()
        self.came_to("failed")
        c.say("再点", ProviderError("quota"))
        until(lambda: not c.live._live)
        self.came_to("failed", "failed")

    def test_every_way_the_user_stops_her_is_a_stop(self):
        def button(c):
            c.input("interrupt", token=c.turn.input_id)

        def computer_control(c):
            c.desktop.refuse["click"] = {"error": {"code": "stopped"}}
            c.talk.replies.append('["click",10,10]\n')
            c.over()
        for stop in (button, computer_control, lambda c: c.input("text", text="停"), lambda c: c.input("end")):
            with self.subTest(stop):
                self.setUp()
                self.c.say("填")
                self.c.asks(1)
                stop(self.c)
                self.came_to("stopped")

    def test_work_the_user_goes_on_with_is_taken_over(self):
        c = self.c
        c.desktop.refuse["click"] = "user_paused"
        call = c.desktop.call
        c.desktop.call = lambda run, name, args, **o: {"error": {"code": "user_paused"}} if args == {"aside": True} else call(run, name, args, **o)
        c.say("点", '["click",10,10]\n')
        c.over()
        self.came_to("taken_over")

    @patch.dict(plugins.resolved, personal_agent=True)
    def test_work_given_to_the_background_is_handed_off(self):
        c = self.c
        c.controller.jobs = Mock()
        c.controller.jobs.store.get.return_value = {"state": "queued"}
        c.controller.submit_job = Mock(return_value={"job_id": "task", "title": "发票"})
        c.say("在后台填发票", '["handoff"]\n')
        c.over()
        self.came_to("handed_off")

    def test_words_the_user_had_not_finished_came_to_nothing(self):
        c = self.c
        c.input("draft_begin", draft_id="d")
        c.input("draft_words", draft_id="d", text="点一下保存")
        c.asks(1)
        c.input("end")
        self.came_to(None)


class VoiceTest(unittest.TestCase):
    def setUp(self):
        self.c = Collaboration(self)
        self.c.input("draft_begin", draft_id="d")

    def words(self, text):
        self.assertEqual(self.c.input("draft_words", draft_id="d", text=text)[0], 200)

    def test_an_answer_to_words_still_being_spoken_is_ready_and_waits_for_the_last_of_them(self):
        c = self.c
        c.talk.replies += ['["click",10,10]\n', DONE]
        self.words("点一下保存")
        c.asks(1)
        time.sleep(.05)
        self.assertEqual(c.desktop.inputs, [])
        c.input("draft_ready", draft_id="d")
        c.say("点一下保存。", draft_id="d")
        c.over()
        self.assertEqual((len(c.desktop.inputs), len(c.talk.asked)), (1, 2))

    def test_steps_for_a_window_that_went_away_while_the_user_spoke_are_asked_anew(self):
        c = self.c
        c.input("draft_begin", draft_id="d")
        c.talk.replies += ['["click",10,10]\n', '["click",30,30]\n', DONE]
        c.input("draft_words", draft_id="d", text="点确定")
        until(lambda: c.talk.asked)
        c.frame(window=8, pid=80)
        c.input("draft_ready", draft_id="d")
        c.input("text", draft_id="d", text="点确定")
        c.over(window=8, pid=80)
        self.assertEqual([step["x"] for step in c.desktop.inputs], [60])
        self.assertIn("nothing of that reply was carried out", c.talk.asked[1])

    def test_words_that_went_on_are_asked_anew_and_nothing_of_the_first_answer_goes_out(self):
        c = self.c
        c.talk.replies += ['["click",10,10]\n']
        self.words("点一下保存")
        c.asks(1)
        self.words("点一下保存旁边的取消")
        c.talk.replies += ['["click",50,50]\n', DONE]
        c.input("draft_ready", draft_id="d")
        c.say("点一下保存旁边的取消", draft_id="d")
        c.over()
        self.assertEqual([step["x"] for step in c.desktop.inputs], [100])

    def test_a_recording_whose_end_was_lost_on_the_way_keeps_neither_the_next_one_nor_a_typed_request_out(self):
        c = self.c
        self.assertEqual(c.input("draft_begin", draft_id="e")[0], 200)
        self.assertEqual(c.input("draft_words", draft_id="d", text="点")[0], 409)
        c.say("这是什么", '["say","一张表"]\n')
        c.over()
        self.assertEqual((c.lines[-1], c.live.state()["phase"]), ("一张表", "sharing"))

    def test_the_words_of_a_recording_that_was_dropped_are_not_asked(self):
        c = self.c
        with patch("live.session.STABLE", .05):
            self.words("点一下保存")
            c.input("draft_begin", draft_id="e")
            time.sleep(.2)
        self.assertEqual(c.talk.asked, [])

    def test_a_request_that_is_sent_again_leaves_the_recording_after_it_alone(self):
        c = self.c
        c.input("draft_discard", draft_id="d")
        c.say("这是什么", '["say","一张表"]\n', request_id="r1")
        c.over()
        for phase, fields in (("text", {"text": "这是什么", "request_id": "r1"}), ("draft_begin", {"draft_id": "e", "request_id": "r2"})):
            with self.subTest(phase):
                c.input("draft_begin", draft_id="e", request_id="r2")
                self.assertEqual(c.input(phase, **fields)[0], 200)
                self.assertTrue(c.live._live.drafting)
                self.assertEqual(c.input("draft_words", draft_id="e", text="那这个")[0], 200)

    def test_a_spoken_stop_stops_before_the_sentence_is_final(self):
        c = self.c
        c.input("draft_discard", draft_id="d")
        c.desktop.gate = threading.Event()
        c.say("填", '["type","一"]\n["type","二"]\n')
        until(lambda: c.turn and c.turn.acts)
        c.input("draft_begin", draft_id="e")
        self.assertIsNotNone(c.turn)
        c.input("draft_words", draft_id="e", text="停")
        self.assertIsNone(c.turn)
        c.desktop.gate.set()

    def test_a_stop_while_the_final_words_are_on_their_way_holds_for_them_too(self):
        c = self.c
        c.talk.replies.append('["click",10,10]\n')
        self.words("点一下保存")
        c.asks(1)
        c.input("draft_ready", draft_id="d")
        self.assertEqual(c.input("interrupt", token=c.turn.input_id)[0], 200)
        c.say("点一下保存。", draft_id="d")
        self.assertIsNone(c.turn)
        c.say("这是什么", '["say","一张表。"]\n')
        c.over()
        self.assertEqual((len(c.talk.asked), c.desktop.inputs), (2, []))

    def test_a_spoken_stop_with_nothing_at_work_ends_the_collaboration_though_its_first_sound_was_asked_about(self):
        c = self.c
        self.words("听")
        c.asks(1)
        self.words("停")
        c.input("draft_ready", draft_id="d")
        c.input("text", draft_id="d", text="停")
        self.assertFalse(c.live.state()["on"])

    def test_of_two_drafts_in_one_step_of_the_clock_only_the_newer_is_asked(self):
        c = self.c
        with patch("live.session.time", SimpleNamespace(monotonic=lambda: 1.0)), patch("live.session.STABLE", .05):
            self.words("点一下保存")
            self.words("点一下保存旁边的取消")
            until(lambda: c.talk.asked)
            time.sleep(.1)
        self.assertEqual(c.live._live.task, 1)
        self.assertIn("取消", c.talk.asked[0])


if __name__ == "__main__":
    unittest.main()
