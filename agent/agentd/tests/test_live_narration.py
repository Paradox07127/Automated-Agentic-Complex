"""While she operates the desktop: one local announcement before the first write, a short line after verified steps."""
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_live_commands as commands

RECEIPT_KEYS = {"op", "planned", "sent", "verified", "actor", "reason"}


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
