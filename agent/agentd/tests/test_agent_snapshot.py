import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.history import History
from daemon.agentd_server import AgentdServer
from infra.store import open_store
from sessions.tasks import TaskLedger
import test_server
from support import enable_plugins, serve_in_thread

HOOK, UI = "hook-token", "ui-token"


class AgentSnapshotTest(unittest.TestCase):
    request = test_server.ServerTest.request

    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=3600)
        self.addCleanup(self.server.server_close)
        self.port = self.server.server_port
        self.thread = serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.shutdown)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        lock = threading.RLock()
        self.server.history = History(self.db, lock=lock, clock=lambda: 100, character_id="birch")
        self.server.tasks = TaskLedger(self.db, lock=lock, clock=lambda: 100)

    def snapshot(self):
        status, body = self.request("GET", "/agent/snapshot")
        self.assertEqual(status, 200, body)
        return body

    def feed(self, snapshot):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        self.addCleanup(conn.close)
        watermark = f"{snapshot['stream_epoch']}-{snapshot['seq']}"
        conn.request("GET", "/feed?after=" + watermark, headers={"Authorization": f"Bearer {UI}"})
        response = conn.getresponse()
        self.addCleanup(response.close)
        self.assertEqual(response.status, 200)
        items, item = [], {}
        while True:
            line = response.fp.readline().decode()
            if line == ": heartbeat\n":
                break
            if line.startswith(("id: ", "event: ", "data: ")):
                key, _, value = line.rstrip("\n").partition(": ")
                item[key] = json.loads(value) if key == "data" else value
            elif line == "\n" and item:
                items.append(item)
                item = {}
        response.close()
        conn.close()
        return items

    def test_change_during_snapshot_arrives_after_its_watermark(self):
        feed = self.server.feed
        before = feed.publish("test", {"value": "before"})
        conversations = self.server.history.conversations
        read = conversations.list
        def change(character):
            task = self.server.tasks.create("d" * 32, "claude", self.tmp.name, "during snapshot", "read_only")
            feed.publish("task", {"task": task})
            return read(character)
        with patch.object(conversations, "list", side_effect=change):
            snapshot = self.snapshot()
        self.assertEqual(snapshot["seq"], before["seq"])
        task = next(t for t in snapshot["tasks"]["tasks"] if t["task_id"] == "d" * 32)
        items = self.feed(snapshot)
        self.assertEqual([item["event"] for item in items], ["stream", "task"])
        self.assertEqual(items[1]["data"], {"seq": before["seq"] + 1, "task": task})

if __name__ == "__main__":
    unittest.main()
