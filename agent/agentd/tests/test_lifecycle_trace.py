"""A cleared trace store: the motion lane writes after it as if nothing came before."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
from personal.history import History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from traces.trace_store import TraceStore, new_trace_id  # noqa: E402

SIGNAL = {"source": "coarse", "key": "presence", "value": "present", "revision": 1}
REFUSAL = {"behavior_type": "perform", "trigger_source": "tick", "trigger_event": "hold", "priority": 0,
           "channels": ["full_body"], "reason": "busy"}


class TraceClearTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = server = AgentdServer(("127.0.0.1", 48811), "hook-token", "ui-token")
        self.addCleanup(server.server_close)
        server._stopped.set()
        server._ticker.join(2)
        server.history = History(db, character_id="aster")
        server.memory = Memory(db)
        server.trace = TraceStore(db, producer_epoch=server.registry.epoch)

    def refuse(self):
        self.server.motion_lane.write("behavior.refused", new_trace_id(), None, REFUSAL)

    def test_a_refusal_repeated_across_a_clear_is_written_again_and_points_at_no_cleared_row(self):
        for clear in ("clear_history", "reset"):
            with self.subTest(clear=clear):
                for _ in range(3):
                    self.refuse()
                if clear == "reset":
                    self.assertEqual(self.server.reset()[0], 200)
                else:
                    self.server.clear_history()
                self.refuse()
                self.server.motion_lane.write("signal.changed", new_trace_id(), None, SIGNAL, input=True)
                events = self.server.trace.export()
                ids = {e["event_id"] for e in events}
                self.assertEqual([e["kind"] for e in events], ["behavior.refused", "signal.changed"])
                self.assertTrue(all(e["causation_id"] is None or e["causation_id"] in ids for e in events))
                self.server.trace.clear()

    def test_a_cleared_history_leaves_no_trace_words_in_the_diag_replay_and_keeps_its_streams_open(self):
        self.server._trace("motion.fallback", new_trace_id(), attrs={"reason": "timeout"},
                           texts={"prompt": "waves at the lighthouse"})
        self.server.diag.publish("state", {"gate": "open"})
        self.assertIn("waves at", str(self.server.diag.since(0)))
        epoch = self.server.diag.stream_state()["stream_epoch"]
        self.server.clear_history()
        self.assertEqual([item["event"] for item in self.server.diag.since(0)], ["state"])
        self.assertEqual(self.server.diag.stream_state()["stream_epoch"], epoch)


if __name__ == "__main__":
    unittest.main()
