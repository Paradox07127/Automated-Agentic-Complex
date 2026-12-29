"""/diag/state gives only the length and head of the user's texts, and its stream sends what changed."""
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_trace_server import TraceServerCase  # noqa: E402
from support import trace_events, validate_stream  # noqa: E402
from traces.trace_store import new_trace_id  # noqa: E402

TITLE = "某个私密的窗口标题"


class DiagStateTest(TraceServerCase):
    def tearDown(self):
        self.assertEqual(validate_stream(trace_events(self.server.trace)), [])
        self.assertEqual(self.server.trace_errors, 0)
        super().tearDown()

    def state(self, query=""):
        status, body = self.request("GET", f"/diag/state{query}")
        self.assertEqual(status, 200)
        return body

    def test_texts_show_only_length_and_head(self):
        self.server.share_screen_text = True  # Text diagnostics require permitted capture.
        self.use_attention()
        now = time.time()
        front = {"app": "Code", "window_id": 1, "title": TITLE}
        for ago in (6, 3, 0):
            self.assertEqual(self.request("POST", "/user/coarse", {"ts": now - ago, "idle_s": 0, "window": {"front": front}})[0], 200)
        plain = json.dumps(self.state(), ensure_ascii=False)
        self.assertNotIn(TITLE, plain)
        self.assertEqual(self.state()["context"]["window"]["title"], {"len": len(TITLE), "head": TITLE[:8]})

    def test_her_mood_its_last_changes_and_what_did_not_show_for_a_week(self):
        server, now = self.server, time.time()
        ticked = lambda chosen, cause: server.trace.emit("behavior.ticked", new_trace_id(), attrs={  # noqa: E731
            "chosen": chosen, "mood": "normal", "reason": "rules", "cause": cause, "previous": None})
        dispatched = lambda kind, act: server.trace.emit("behavior.dispatched", new_trace_id(), attrs={  # noqa: E731
            "behavior_id": "b", "behavior_type": kind, "target_kind": None, "act": act, "window_id": None})
        server.trace.clock = lambda: now - 8 * 86400
        ticked("guard", "tool_run")
        server.trace.clock = lambda: now
        ticked("relax", "routine:stretch")
        dispatched("sit", "tea")
        dispatched("sit", None)
        dispatched("idle", None)
        server.proactive_log.shown("old", "thought", "stuck", None, "x", None, None, now - 8 * 86400)
        server.proactive_log.shown("new", "thought", "started", None, "x", None, None, now)
        server.mood.felt("gift")
        server.mood.felt("praise")
        body = self.request("GET", "/diag/mood")[1]
        self.assertEqual((body["on"], body["word"], [(c["before"], c["after"], c["group"]) for c in body["changes"]]),
                         (True, "happy", [("pleased", "happy", "talk"), ("normal", "pleased", "touch")]))
        self.assertGreater(body["numbers"]["x"], .14)
        self.assertEqual(body["unseen"], {"moods": ["low", "down", "lively", "lazy"], "acts": ["read", "quiet_sit", "walk", "observe", "guard"],
                                          "lines": ["comment", "back", "break", "stuck", "session", "repeat"]})
        server.mood.switch(False)
        body = self.request("GET", "/diag/mood")[1]
        self.assertEqual((body["on"], body["word"], body["numbers"], body["unseen"]["moods"]), (False, "normal", None, []))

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
