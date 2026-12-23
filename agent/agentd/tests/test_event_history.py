"""A reply written in two parts under a failed check's notice is shown, said and kept once."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.presentation import PreparedReply  # noqa: E402
import test_playback_server  # noqa: E402
import test_server  # noqa: E402
from test_turn import wait_for  # noqa: E402

PARTS, NOTICE = ("我看一下。", "我写好了报告。"), "这次检查没有通过。"


class NoticedLines(test_server.KernelLines):
    """A run that writes its answer in two final items, as the Claude runner does, and whose check then failed."""

    def prepare(self, line_id, text, cancel, *args, **options):
        for index, part in enumerate(PARTS):
            cancel.answer.delta(part, f"item-{index}")
        return PreparedReply(self.server.mouth, NOTICE + "\n\n" + "".join(PARTS), "test")


class NoticedAnswerTest(test_playback_server.PlaybackCase):
    def test_a_failed_check_notice_adds_only_itself_after_a_two_part_answer(self):
        self.server.character_agent = NoticedLines(self.server)
        _body, events = self.line("写份报告")
        self.assertTrue(wait_for(lambda: not self.server._live_lines and self.server.mouth.history))
        [utterance] = self.relay._utterances.values()
        self.assertTrue(utterance.finished.wait(5))  # every clause synthesized
        shown = "".join(e["text_delta"] for e in events)
        spoken = "".join(b["text"] for _, b in self.tts.bodies)
        for text in (shown, spoken, self.server.mouth.history[-1][1]["content"]):
            for part in (*PARTS, NOTICE):
                self.assertEqual(text.count(part), 1, repr(text))


if __name__ == "__main__":
    unittest.main()
