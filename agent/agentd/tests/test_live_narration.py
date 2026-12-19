"""While she operates the desktop: one local announcement before the first write, a short line after verified steps."""
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
import test_live_commands as commands
from live.guidance import announcement, done, narrated, progress
from live.journal import Journal
from live.turn import message

RECEIPT_KEYS = {"op", "planned", "sent", "verified", "actor", "reason"}


class Wording(unittest.TestCase):
    def test_templates_name_the_step_by_kind_in_each_language(self):
        cases = [
            (("press", "审核"), "我来点「审核」。", "I'll click “审核”.", "「审核」を押します。",
             "点了「审核」。", "Clicked “审核”.", "「审核」を押しました。"),
            (("set_value", "备注"), "我来填「备注」。", "I'll fill in “备注”.", "「备注」に入力します。",
             "填好了「备注」。", "Filled in “备注”.", "「备注」に入力しました。"),
            (("key", "cmd+s"), "我来按一下Cmd+S。", "I'll press Cmd+S.", "Cmd+Sを押します。",
             "按了Cmd+S。", "Pressed Cmd+S.", "Cmd+Sを押しました。"),
            (("drag", "anything"), "我来拖动一下。", "I'll drag it.", "ドラッグします。",
             "拖好了。", "Dragged it.", "ドラッグしました。"),
            (("click", ""), "我来操作这一步。", "I'll do this step.", "この操作をします。",
             "这一步操作过了。", "I did that step.", "この操作をしました。"),
        ]
        for (kind, title), *texts in cases:
            step = narrated(kind, title)
            got = [announcement(step, lang) for lang in ("zh-Hans", "en", "ja")] + \
                  [done(step, lang) for lang in ("zh-Hans", "en", "ja")]
            self.assertEqual(got, texts, kind)
        self.assertEqual(narrated("insert_text", "正文"), narrated("set_value", "正文"))
        self.assertIsNone(narrated("scroll", "列表"))

    def test_a_right_click_and_a_double_click_are_named_as_such(self):
        cases = [
            (("right_click", "Dark Mode"), "我来右键点「Dark Mode」。", "I'll right-click “Dark Mode”.",
             "「Dark Mode」を右クリックします。", "右键点了「Dark Mode」。", "Right-clicked “Dark Mode”.",
             "「Dark Mode」を右クリックしました。"),
            (("double_click", "报告"), "我来双击「报告」。", "I'll double-click “报告”.", "「报告」をダブルクリックします。",
             "双击了「报告」。", "Double-clicked “报告”.", "「报告」をダブルクリックしました。"),
        ]
        for (kind, title), *texts in cases:
            step = narrated(kind, title)
            got = [announcement(step, lang) for lang in ("zh-Hans", "en", "ja")] + \
                  [done(step, lang) for lang in ("zh-Hans", "en", "ja")]
            self.assertEqual(got, texts, kind)

    def test_a_title_is_one_short_line(self):
        self.assertEqual(narrated("press", "保存\n 草稿\x07\t"), ("press", "保存 草稿"))
        long = "预算明细" * 15
        kind, title = narrated("press", long)
        self.assertEqual(len(long), 60)
        self.assertEqual((len(title), title), (24, long[:23] + "…"))

    def test_the_bar_lists_the_last_three_verified_steps_after_the_format_labels(self):
        steps = [narrated("press", name) for name in ("一", "二", "三", "四")]
        receipts = [{"verified": True, "format": "bold"}]
        self.assertEqual(progress(receipts, "zh-Hans", steps), "✓ 加粗 · 点了「二」 · 点了「三」 · 点了「四」")
        self.assertEqual(progress(receipts, "en"), "✓ Bold")
        self.assertEqual(progress([], "ja", steps[:1]), "✓ 「一」を押しました")
        self.assertEqual(progress([], "zh-Hans"), "")


class Narration(unittest.TestCase):
    def setUp(self):
        self.s = commands.DesktopStream()
        self.addCleanup(self.s.doCleanups)
        self.s.setUp()
        self.now = time.monotonic()
        self.s.live._clock = lambda: self.now
        self.at_dispatch = []

    def lines(self):
        texts = {}
        for name, data in self.s.events:
            if name == "line":
                texts[data["line_id"]] = texts.get(data["line_id"], "") + data["text_delta"]
        return list(texts.values())

    def hint(self):
        return [d.get("hint") for name, d in self.s.events if name == "live.notice" and d["code"] == "acting"][-1]

    def steps(self, gap, verified=True):
        def act(_):
            self.at_dispatch.append(self.lines())
            self.now += gap
            return dict(verified=verified)
        self.s.after = act

    def three(self, gap, verified=True):
        self.s.actions = {"1": "准备", "2": "执行", "3": "确认"}
        self.steps(gap, verified)
        self.s.request("点击准备，再点击执行，再点击确认")
        for name in ("准备", "执行", "确认"):
            self.s.emit("click", name)
        self.s.done()

    def test_one_verified_click_is_announced_before_dispatch_and_only_its_result_follows(self):
        self.steps(0)
        self.s.request("点击审核")
        self.s.emit("click", "审核")
        self.s.done()
        self.assertEqual(self.s.dispatches, ["3"])
        self.assertEqual(self.at_dispatch, [["我来点「审核」。"]])
        self.assertEqual(self.lines(), ["我来点「审核」。", message("verified", "zh-Hans")])
        self.assertEqual(self.hint(), "✓ 点了「审核」")

    def test_steps_three_seconds_apart_are_reported_except_the_last(self):
        with patch.object(Journal, "step", autospec=True, side_effect=Journal.step) as step:
            self.three(3)
        self.assertEqual(self.s.dispatches, ["1", "2", "3"])
        self.assertEqual(self.lines(), ["我来点「准备」。", "点了「准备」。", "点了「执行」。", message("verified", "zh-Hans")])
        self.assertEqual(self.hint(), "✓ 点了「准备」 · 点了「执行」 · 点了「确认」")
        narrations = [c.kwargs for c in step.call_args_list if c.args[1] == "narrate"]
        self.assertEqual(narrations, [dict(kind="announce", step=1), dict(kind="progress", step=1),
                                      dict(kind="progress", step=2)])

    def test_steps_close_together_are_not_all_spoken(self):
        self.three(.5)
        self.assertEqual(self.s.dispatches, ["1", "2", "3"])
        spoken = self.lines()
        self.assertEqual(spoken[0], "我来点「准备」。")
        self.assertLessEqual(sum(line.startswith("点了") for line in spoken), 1)
        self.assertEqual(spoken[-1], message("verified", "zh-Hans"))
        self.assertEqual(self.hint(), "✓ 点了「准备」 · 点了「执行」 · 点了「确认」")

    def test_an_accepted_but_unverified_step_gets_no_progress_line(self):
        self.three(3, verified=False)
        self.assertNotIn("点了", "".join(self.lines()))
        self.assertEqual(self.lines()[0], "我来点「准备」。")

    def test_a_step_behind_a_confirmation_card_is_not_announced(self):
        original = self.s.client.call
        def consistent(*args, **kwargs):
            value = original(*args, **kwargs)
            value["tree"] = value["tree"].split("\n5 static text")[0]
            return value
        self.s.client.call = consistent
        self.steps(0)
        self.s.request("请点击发送")
        self.s.emit("click", "发送")
        review = self.s.notice("review")
        self.assertEqual(self.lines(), [])
        self.s.live.input(dict(session_id=self.s.session, phase="confirm", mode="act", token=review["token"]), None)
        self.s.done()
        self.assertEqual(self.s.dispatches, ["2"])
        self.assertEqual(self.at_dispatch, [[]])
        self.assertNotIn("我来", "".join(self.lines()))

    def test_a_refused_step_is_not_announced(self):
        self.s.request("点击审核")
        self.s.emit("click", "保存草稿")
        self.s.done()
        self.assertFalse(self.s.dispatches)
        self.assertNotIn("我来", "".join(self.lines()))

    def test_a_reviewed_title_is_reported_as_pressed_and_the_result_is_unchanged(self):
        self.s.actions = {"1": "付款成功", "3": "审核"}
        original = self.s.client.call
        def consistent(*args, **kwargs):
            value = original(*args, **kwargs)
            value["tree"] = value["tree"].split("\n5 static text")[0]
            return value
        self.s.client.call = consistent
        self.steps(3)
        self.s.request("点击付款成功，再点击审核")
        self.s.emit("click", "付款成功")
        review = self.s.notice("review")
        self.s.live.input(dict(session_id=self.s.session, phase="confirm", mode="act", token=review["token"]), None)
        self.assertTrue(support.wait_for(lambda: self.s.dispatches == ["1"]))
        self.s.emit("click", "审核")
        self.s.done()
        self.assertEqual(self.s.dispatches, ["1", "3"])
        self.assertEqual(self.lines(), ["点了「付款成功」。", message("verified", "zh-Hans")])

    def test_a_long_title_is_cut(self):
        title = "预算明细" * 15
        self.s.actions = {"3": title}
        self.steps(0)
        self.s.request("点击" + title)
        self.s.emit("click", title)
        self.s.done()
        self.assertEqual(self.lines()[0], "我来点「" + title[:23] + "…」。")

    def test_english_and_japanese(self):
        for language, label, goal, first in (("en", "Review", "Click Review", "I'll click “Review”."),
                                             ("ja", "確認", "確認をクリックしてください", "「確認」を押します。")):
            with self.subTest(language=language):
                self.s.events.clear()
                self.s.dispatches.clear()
                self.s.live._language = lambda: language
                self.s.actions = {"3": label}
                self.steps(0)
                self.s.request(goal)
                self.s.emit("click", label)
                self.s.done()
                self.assertEqual(self.lines(), [first, message("verified", language)])

    def test_the_model_never_receives_the_spoken_lines(self):
        self.three(3)
        self.assertEqual(self.s.provider.texts, ["点击准备，再点击执行，再点击确认"])
        sent = str(self.s.provider.receipts)
        for line in self.lines()[:-1]:
            self.assertNotIn(line.strip("。"), sent)
        for title in ("准备", "执行", "确认"):
            self.assertNotIn(title, sent)
        self.assertTrue(all(set(r) <= RECEIPT_KEYS for r in self.s.provider.receipts))


if __name__ == "__main__":
    unittest.main()
