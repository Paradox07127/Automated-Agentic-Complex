import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.history import History  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
import test_server  # noqa: E402
from support import serve_in_thread, until  # noqa: E402


class GiftTest(unittest.TestCase):
    request = test_server.SayTest.request

    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), test_server.HOOK, test_server.UI,
                                   events_token=test_server.EVENTS, tick_interval=0.01)
        self.server.mouth = test_server.FakeMouth(["谢谢你的礼物。"])
        self.server.mouth.model = "gift-test-model"
        self.server.speech = test_server.FakeRelay()
        self.server.character_agent = test_server.KernelLines(self.server)
        self.thread = serve_in_thread(self.server)
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def feed(self, event):
        return [{k: v for k, v in item["data"].items() if k != "seq"}
                for item in self.server.feed.since(0) if item["event"] == event]

    def test_idle_gift_is_one_answer_and_a_current_conversation_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp) / "agentd.sqlite")
            try:
                history = self.server.history = History(db, character_id="birch")
                conversation = history.conversations.active
                trace = self.server.trace = TraceStore(db, 1)
                status, body = self.request("POST", "/interaction/gift", {"action_id": "receive_gift"})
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
                trace.flush()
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


if __name__ == "__main__":
    unittest.main()
