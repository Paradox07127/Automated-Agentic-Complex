import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.history import History  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
import test_server  # noqa: E402
from support import serve_in_thread, HANG  # noqa: E402
from support import until  # noqa: E402


class GiftTest(unittest.TestCase):
    request = test_server.SayTest.request
    next_item = test_server.FeedServerCase.next_item

    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), test_server.HOOK, test_server.UI,
                                   events_token=test_server.EVENTS, tick_interval=0.01)
        self.server.mouth = test_server.FakeMouth(["谢谢你的礼物。"])
        self.server.mouth.model = "gift-test-model"
        self.server.speech = test_server.FakeRelay()
        self.server.character_agent = test_server.KernelLines(self.server)
        self.rows = []
        self.server.history = SimpleNamespace(record=lambda **row: self.rows.append(row), conversations=SimpleNamespace(active=None))
        self.thread = serve_in_thread(self.server)
        self.addCleanup(self.stop)

    def stop(self):
        self.server.resetting = False
        self.server.switch = None
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def feed(self, event):
        return [{k: v for k, v in item["data"].items() if k != "seq"}
                for item in self.server.feed.since(0) if item["event"] == event]

    def gift(self, body=None):
        return self.request("POST", "/interaction/gift", {} if body is None else body)

    def test_idle_gift_is_one_answer_and_a_current_conversation_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp) / "agentd.sqlite")
            try:
                history = self.server.history = History(db, character_id="birch")
                conversation = history.conversations.active
                trace = self.server.trace = TraceStore(db, 1)
                status, body = self.gift({"action_id": "receive_gift"})
                self.assertEqual(status, 202)
                self.assertEqual(set(body), {"gift_id"})
                self.assertRegex(body["gift_id"], r"^[0-9a-f]+$")
                until(self, lambda: any(line["final"] for line in self.feed("line")) and not self.server._live_lines,
                      timeout=2)
                [line_id] = {line["line_id"] for line in self.feed("line")}
                self.assertEqual(sum(line["final"] for line in self.feed("line")), 1)
                [turn] = history.conversations.turns(conversation)["turns"]
                self.assertEqual((turn["turn_id"], turn["source"], turn["user_text"], turn["reply"], turn["state"]),
                                 (line_id, "gift", "（送了你一份礼物）", "谢谢你的礼物。", "completed"))
                self.assertEqual(self.server.mouth.calls[0][0], "（送了你一份礼物）")
                self.assertIn(("speak", line_id, "谢谢你的礼物。"), self.server.speech.calls)
                roots = [json.loads(row[0]) for row in trace.db.execute(
                    "SELECT event FROM trace_events WHERE kind='input.received'")]
                self.assertEqual(len(roots), 1)
                self.assertEqual((roots[0]["attrs"]["source"], roots[0]["attrs"]["action_ids"]),
                                 ("gift", ["receive_gift"]))
                self.assertNotIn("receive_gift", json.dumps(self.server.feed.since(0), ensure_ascii=False))
                self.assertNotIn("receive_gift", json.dumps(turn, ensure_ascii=False))
                self.assertEqual(self.server.trace_errors, 0)
            finally:
                self.server.trace = self.server.history = None
                db.close()

    def test_busy_gift_keeps_the_live_line_and_answers_after_it(self):
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        mouth = self.server.mouth
        stream = mouth.stream

        def held(text, context):
            if text == "继续说":
                entered.set()
                release.wait(2)
            yield from stream(text, context)

        mouth.stream = held
        status, current = self.request("POST", "/say", {"text": "继续说"})
        self.assertEqual(status, 202)
        self.assertTrue(entered.wait(2))
        cancel, generation = self.server._line_cancel, self.server.turn_generation
        calls = list(self.server.speech.calls)
        status, gift = self.gift()
        self.assertEqual(status, 202)
        self.assertFalse(cancel.is_set())
        self.assertEqual((self.server.turn_generation, self.server.speech.calls), (generation, calls))
        release.set()
        until(self, lambda: len(self.rows) == 2 and not self.server._live_lines, timeout=HANG)
        self.assertEqual([(row["source"], row["state"]) for row in self.rows], [("text", "completed"), ("gift", "completed")])
        self.assertEqual(self.rows[0]["turn_id"], current["line_id"])
        lines = self.feed("line")
        end = next(i for i, line in enumerate(lines) if line["line_id"] == current["line_id"] and line["final"])
        self.assertTrue(all(line["line_id"] != current["line_id"] for line in lines[end + 1:]))
        self.assertEqual(self.server.speech.calls, calls + [
            ("speak", current["line_id"], "谢谢你的礼物。"),
            ("speak", self.rows[1]["turn_id"], "谢谢你的礼物。")])

    def test_switch_and_reset_hold_gifts_until_the_tick_can_answer(self):
        for field, value in (("switch", {"expires_at": time.time() + 30}), ("resetting", True)):
            with self.subTest(field=field):
                setattr(self.server, field, value)
                before = len(self.rows)
                status, gift = self.gift()
                self.assertEqual(status, 202)
                time.sleep(0.03)
                self.assertEqual(len(self.rows), before)
                setattr(self.server, field, None if field == "switch" else False)
                until(self, lambda: len(self.rows) == before + 1 and not self.server._live_lines, timeout=HANG)
                self.assertEqual(self.rows[-1]["source"], "gift")


if __name__ == "__main__":
    unittest.main()
