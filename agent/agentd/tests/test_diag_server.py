"""/diag/state gives the user's texts only when asked to, and its stream sends what changed."""
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_trace_server import TraceServerCase  # noqa: E402
from support import give_stores, trace_events, validate_stream  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402

TITLE = "某个私密的窗口标题"


class ObservationBlockTest(unittest.TestCase):
    def test_one_expiry_scan_for_all_retained_observations(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"), patch.object(AgentdServer, "_tick_loop"):
            server = AgentdServer(("127.0.0.1", 0), "hook", "ui")
        give_stores(self, server)
        self.addCleanup(server.server_close)
        capture = server.capture
        capture.share_text = True
        for window in range(1, 33):
            self.assertEqual(capture.look(window)[0], 202)
        with patch.object(capture, "_expire", wraps=capture._expire) as expire:
            block = server.diag_state(block="observation")["observation"]
        self.assertEqual((len(block["pending"]), expire.call_count), (32, 1))


class DiagStateTest(TraceServerCase):
    def tearDown(self):
        self.assertEqual(validate_stream(trace_events(self.server.trace)), [])
        self.assertEqual(self.server.trace_errors, 0)
        super().tearDown()

    def state(self, query=""):
        status, body = self.request("GET", f"/diag/state{query}")
        self.assertEqual(status, 200)
        return body

    def test_texts_show_only_length_and_head_unless_asked(self):
        self.server.share_screen_text = True  # Text diagnostics require permitted capture.
        self.use_attention()
        now = time.time()
        front = {"app": "Code", "window_id": 1, "title": TITLE}
        for ago in (6, 3, 0):
            self.assertEqual(self.request("POST", "/user/coarse", {"ts": now - ago, "idle_s": 0, "window": {"front": front}})[0], 200)
        plain = json.dumps(self.state(), ensure_ascii=False)
        self.assertNotIn(TITLE, plain)
        self.assertEqual(self.state()["context"]["window"]["title"], {"len": len(TITLE), "head": TITLE[:8]})
        self.assertIn(TITLE, json.dumps(self.state("?with_text=1")["context"], ensure_ascii=False))

    def test_one_block_alone_and_a_push_of_the_changed_block(self):
        whole = self.state()
        self.assertEqual(self.state("?block=connections"), {"connections": whole["connections"]})
        self.assertEqual(self.request("GET", "/diag/state?block=nope")[0], 400)
        self.server._diag_check()
        self.server._diag_check()
        seq = self.server.diag.seq
        self.server.registry.mood = "happy"
        self.server._diag_check()
        item, = self.server.diag.since(seq)
        self.assertEqual((item["event"], set(item["data"])), ("blocks", {"seq", "body"}))
        self.assertEqual(item["data"]["body"]["mood"], "happy")
