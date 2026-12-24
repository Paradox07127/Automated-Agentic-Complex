from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.history import History  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_server  # noqa: E402
from support import give_stores, HANG, serve_in_thread, until  # noqa: E402


class GiftTest(unittest.TestCase):
    request = test_server.SayTest.request

    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), test_server.HOOK, test_server.UI,
                                   events_token=test_server.EVENTS, tick_interval=0.01)
        give_stores(self, self.server)
        self.server.mouth = test_server.FakeMouth(["谢谢你的礼物。"])
        self.server.speech = test_server.FakeRelay()
        self.server.character_agent = test_server.KernelLines(self.server)
        self.thread = serve_in_thread(self.server)
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def feed(self, event):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == event]

    def test_idle_gift_is_one_answer_and_a_current_conversation_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp) / "agentd.sqlite")
            try:
                history = self.server.history = History(db, character_id="birch")
                conversation = history.conversations.active
                self.assertEqual(self.request("POST", "/interaction/gift", {"action_id": "receive_gift"})[0], 202)
                until(self, lambda: any(line["final"] for line in self.feed("line")) and not self.server._live_lines,
                      timeout=2)
                [line_id] = {line["line_id"] for line in self.feed("line")}
                self.assertEqual(sum(line["final"] for line in self.feed("line")), 1)
                [turn] = history.conversations.turns(conversation)["turns"]
                self.assertEqual((turn["turn_id"], turn["source"], turn["user_text"], turn["reply"], turn["state"]),
                                 (line_id, "gift", "（送了你一份礼物）", "谢谢你的礼物。", "completed"))
                self.assertEqual(self.server.mouth.calls[0][0], "（送了你一份礼物）")
                self.assertIn(("speak", line_id, "谢谢你的礼物。"), self.server.speech.calls)
            finally:
                self.server.history = None
                db.close()

    def test_a_tap_a_gift_and_a_character_switch_at_once_have_one_line_at_a_time(self):
        self.server.set_character("aster")
        hold, asked = self.server._switch_lock, threading.Event()
        self.addCleanup(asked.set)
        answer = self.server.mouth.stream
        # No line ends before all three are in; the thanks for a gift that finds her speaking come after that line.
        self.server.mouth.stream = lambda *args: (chunk for _ in [asked.wait(HANG)] for chunk in answer(*args))
        calls = (lambda: self.server.tap(), lambda: self.server.gift({}), lambda: self.server.set_character("birch"))
        done = []
        with hold:  # all three wait for it, then go together
            threads = [threading.Thread(target=lambda call=call: done.append(call()), daemon=True) for call in calls]
            for thread in threads:
                thread.start()
        for thread in threads:
            thread.join(HANG)
        self.assertEqual((len(done), self.server.character), (3, "birch"))
        self.assertLessEqual(len(self.server._live_lines), 1)
        asked.set()
        until(self, lambda: not self.server._live_lines, timeout=HANG)
