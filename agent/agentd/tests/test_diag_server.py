"""In the server, decision events land in traces, /diag/state shows the panel's blocks, /diag/stream resumes."""
import http.client
import json
from pathlib import Path
import sys
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.blacklist import Blacklist  # noqa: E402
from support import NO_LOG, deny_blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.judge import Judge  # noqa: E402
from character.proactive import DWELL, Proactive  # noqa: E402
import test_capture  # noqa: E402
from test_server import HOOK, UI  # noqa: E402
from test_trace_server import TraceServerCase  # noqa: E402
from test_turn import wait_for  # noqa: E402
from support import validate_stream  # noqa: E402

SELECTION = "一段很长的私密选中文字"
TITLE = "某个私密的页面标题"


class HaikuWant:
    name = "haiku"

    def answer(self, state, questions, valid):
        return [{"id": q["id"], "value": True, "prob": 0.9} for q in questions]


class Usage:
    def today(self):
        return {"calls": 3, "input_tokens": 100, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
                "output_tokens": 20, "cost_usd": 0.001, "unpriced": 0, "by_call": {"mouth": 3}}


class DiagCase(TraceServerCase):
    def tearDown(self):
        self.assertEqual(validate_stream(self.request("GET", "/trace/export?with_text=1")[1]["events"]), [])
        self.assertEqual(self.server.trace_errors, 0)
        super().tearDown()

    def state(self, query=""):
        status, body = self.request("GET", f"/diag/state{query}")
        self.assertEqual(status, 200)
        return body

    def decisions(self, kind):
        return self.request("GET", f"/trace/decisions?kind={kind}")[1]["events"]

    def chained(self, events):
        """events oldest first: one trace, each caused by the one before."""
        self.assertEqual(len({e["trace_id"] for e in events}), 1)
        self.assertTrue(all(e["causation_id"] == prev["event_id"] for prev, e in zip(events, events[1:])))


class DecisionTraceTest(DiagCase):
    def test_proactive_gate_judge_and_line_share_one_trace(self):
        self.use_attention()
        self.server.gate = Gate(enabled=True)
        self.server.gate.set_companion(True)
        judge = Judge(HaikuWant())
        self.server.gate.on_decision = judge.on_decision = self.server._decision
        proactive = Proactive(self.server.attention, self.server.gate, self.server.feed.publish,
                              self.server.busy, activity=lambda: None,
                              claim=lambda line_id, text, recheck, reason, material=None:
                              self.server.start_line(line_id, text, reason=reason, material=material) or True,
                              sessions=self.server.registry.snapshot, log=NO_LOG, judge=judge, spawn=lambda f: f())
        now = time.time()
        for i in range(DWELL + 2):
            body = focus_beat(now - DWELL - 1 + i)
            self.server.attention.ingest(body)
            proactive.beat(body)
        self.assertTrue(wait_for(lambda: self.request("GET", "/trace/turns")[1]["turns"]
                                 and not self.server._live_lines))
        turn = self.only_turn()
        self.assertEqual(turn["source"], "proactive")
        events = self.events(turn["trace_id"])
        self.assertEqual([e["kind"] for e in events][:3], ["judge.decided", "gate.decided", "input.received"])
        self.chained(events)
        self.assertEqual(events[0]["attrs"]["answers"][0]["id"], "want_comment")


def focus_beat(ts):
    return {"ts": ts, "front": test_capture.CODE | {"pid": 11}, "mouse": None, "idle_s": 0.0, "locked": False,
            "asleep": False, "focus_role": None, "secure_input": False}


class DiagStateTest(DiagCase):
    def test_texts_show_only_length_and_head_unless_asked(self):
        self.server.share_page_text = True  # Text diagnostics require permitted capture.
        self.use_attention()
        now = time.time()
        for message in ({"type": "selection", "ts": now, "url_host": "github.com", "title": TITLE, "text": SELECTION},
                        {"type": "heartbeat", "ts": now, "url_host": "github.com", "title": TITLE}):
            self.assertEqual(self.request("POST", "/context/browser", message, HOOK)[0], 200)
        plain = json.dumps(self.state(), ensure_ascii=False)
        self.assertNotIn(SELECTION, plain)
        self.assertNotIn(TITLE, plain)
        context = self.state()["context"]
        self.assertEqual(context["selection"]["text"], {"len": len(SELECTION), "head": SELECTION[:8]})
        full = self.state("?with_text=1")["context"]
        self.assertEqual(full["selection"]["text"]["text"], SELECTION)
        self.assertIn(TITLE, json.dumps(full, ensure_ascii=False))

    def test_budget_shows_what_the_meters_report(self):
        self.assertIsNone(self.state()["budget"]["model"])
        self.server.usage = Usage()
        self.assertEqual(self.state()["budget"]["model"], Usage().today())

    def test_an_unsupported_answer_publishes_the_state_once_while_the_clock_runs(self):
        spatial, now, published = self.server.spatial, [time.time()], []
        spatial.clock = lambda: now[0]
        self.server.diag.publish = lambda kind, data: published.append(data)
        clock = types.SimpleNamespace(time=lambda: now[0], monotonic=time.monotonic)
        with mock.patch("daemon.diagnostics.time", clock):
            self.server._diag_check()
            now[0] += 1.0
            spatial._unsupported["sit@window"] = now[0]
            for _ in range(60):
                self.server._diag_check()
                now[0] += 1.0
            self.assertEqual(len(published), 2)
            spatial._unsupported["climb_window_top@window"] = now[0]  # control: a new answer still publishes
            self.server._diag_check()
            self.assertEqual(len(published), 3)


class ContextReasonTest(DiagCase):
    def capture(self, vision=True, clock=time.time):
        self.server.capture = CaptureManager(self.server.feed, Blacklist(deny_blacklist(Path(self.data.name) / "blacklist.json")),
                                             lambda: test_capture.CODE, None, clock=clock,
                                             vision=test_capture.FakeVision() if vision else None)

    def rejected(self):
        return self.state()["context"]["rejected"]

    def test_secure_input_is_no_permission(self):
        self.capture()
        self.server.capture.secure_input(True)
        self.assertEqual(self.server.look()[0], 409)
        self.assertEqual({k: self.rejected()[k] for k in ("state", "detail", "reason")},
                         {"state": "declined", "detail": "secure_input", "reason": "no_permission"})


class DiagStreamTest(DiagCase):
    def open_stream(self, last=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        headers = {"Authorization": f"Bearer {UI}"}
        if last is not None:
            headers["Last-Event-ID"] = last
        conn.request("GET", "/diag/stream", headers=headers)
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.addCleanup(conn.close)
        return conn, response

    def until(self, response, name, seen=None):
        while True:
            event = self.next_event(response)
            if seen is not None:
                seen.append(event)
            if event["event"] == name:
                return event

    def test_reconnect_resumes_after_the_last_event_without_repeats(self):
        conn, response = self.open_stream()
        self.next_event(response)
        self.server.gate.admit("first", "P1")
        seen = self.until(response, "decision")["id"]
        conn.close()
        self.server.gate.admit("second", "P1")
        _, response = self.open_stream(seen)
        replayed = []
        decision = json.loads(self.until(response, "decision", replayed)["data"])
        self.assertEqual(decision["attrs"]["kind"], "second")
        ids = [int(e["id"].rpartition("-")[2]) for e in replayed]
        self.assertTrue(all(i > int(seen.rpartition("-")[2]) for i in ids))
        self.assertEqual(ids, sorted(set(ids)))

    def test_lost_or_foreign_cursor_resets_to_a_full_state(self):
        _, response = self.open_stream()
        boot = self.next_event(response)["id"].rpartition("-")[0]
        for _ in range(600):
            self.server.diag.publish("trace", {})
        for last, reason in ((f"{boot}-1", "cursor_expired"), ("0123abcd-3", "other_process"),
                             (f"{boot}-x", "other_process")):
            with self.subTest(last=last):
                _, response = self.open_stream(last)
                reset = self.next_event(response)
                self.assertEqual((reset["event"], json.loads(reset["data"])), ("reset", {"reason": reason}))
                state = self.next_event(response)
                self.assertEqual((state["event"], state["id"].rpartition("-")[0]), ("state", boot))
                self.assertGreaterEqual(int(state["id"].rpartition("-")[2]), 600)
        _, response = self.open_stream(f"{boot}-{self.server.diag.seq}")  # control: a live cursor resumes
        self.server.gate.admit("third", "P1")
        self.assertEqual(self.until(response, "decision")["event"], "decision")


if __name__ == "__main__":
    unittest.main()
