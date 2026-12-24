from datetime import datetime
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.store import open_activity  # noqa: E402
from traces.trace_store import TraceStore, new_trace_id  # noqa: E402

DAY = 86400


class TraceStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = open_activity(Path(self.tmp.name) / "activity.sqlite")
        self.now = datetime.fromisoformat("2026-10-19T09:12:04.901-04:00").timestamp()
        self.trace = self.make()

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def make(self):
        return TraceStore(self.db, 3, clock=lambda: self.now, mono=lambda: 100.0)

    def rows(self):
        return self.db.execute("SELECT COUNT(*) FROM trace_events").fetchone()[0]

    def input(self, text="你看我这段代码哪里有问题"):
        trace_id = new_trace_id()
        self.trace.emit("input.received", trace_id, turn_id="t1", turn_generation=1, attrs={"source": "text"},
                        texts={"text": text})
        self.trace.flush()
        return trace_id

    def test_a_sent_event_without_its_required_field_is_refused(self):
        event = {"v": 1, "event_id": new_trace_id(), "trace_id": new_trace_id(), "turn_id": "t1", "turn_generation": 1,
                 "span_id": "0" * 16, "parent_span_id": None, "causation_id": None, "producer": "companion",
                 "producer_epoch": 1, "seq": 1, "kind": "playback.interrupted", "t_wall": "2026-10-19T09:12:04.901-04:00",
                 "t_mono_ms": 1, "status": "ok", "duration_ms": 5,
                 "attrs": {"speech_id": "s1", "clause_id": None, "planned_ms": None}}
        whole = {**event, "attrs": {**event["attrs"], "reason": "stopped"}}
        self.assertEqual(self.trace.ingest([event, whole]), {"accepted": 1, "rejected": [
            {"index": 0, "error": "playback.interrupted needs attrs.reason"}]})

    def kinds(self):
        return [kind for kind, in self.db.execute("SELECT kind FROM trace_events ORDER BY id")]

    def test_kept_history_still_drops_events_past_30_days_and_motion_events_past_7(self):
        self.input()
        self.now += 23 * DAY
        self.trace.emit("motion.chosen", new_trace_id(), attrs={"clip_id": "a"})
        self.trace.emit("cancel.requested", new_trace_id(), attrs={})
        self.trace.flush()
        self.now += 8 * DAY
        self.trace.emit("motion.chosen", new_trace_id(), attrs={"clip_id": "b"})
        self.trace.flush()
        self.assertEqual(self.kinds(), ["cancel.requested", "motion.chosen"])

    def test_a_shorter_retention_holds_and_a_long_backlog_goes_in_several_writes(self):
        for _ in range(5):
            self.trace.emit("cancel.requested", new_trace_id(), attrs={})
        self.trace.flush()
        self.trace.retention, self.now = lambda: 7 * DAY, self.now + 8 * DAY
        with mock.patch("traces.trace_store.PURGE_ROWS", 2):
            left = []
            for _ in range(4):
                self.trace.emit("input.received", new_trace_id(), attrs={"source": "text"})
                left.append(self.kinds().count("cancel.requested"))
        self.assertEqual(left, [3, 1, 0, 0])

    def test_an_event_still_in_memory_is_cleared_forgotten_with_its_turn_and_stored_at_close(self):
        def held(text):
            self.trace.emit("input.received", new_trace_id(), turn_id="t1", attrs={"source": "text"},
                            texts={"text": text})
        held("我养了一只猫")
        self.assertEqual(self.trace.clear(), 1)
        held("我养了一只猫")
        self.trace.forget(["t1"])
        held("你好")
        self.trace.store_at_once()
        [forgotten, kept] = self.db.execute("SELECT event, text FROM trace_events ORDER BY id").fetchall()
        self.assertNotIn("猫", str(forgotten))
        self.assertIn("你好", str(kept))
        held("再见")  # agentd still ends its turns after the store's close
        self.assertEqual(self.rows(), 3)

    def test_a_turn_read_drops_text_and_heads_unless_asked(self):
        self.input()
        nested = {"text": {"len": 3, "head": "秘密的"}, "inner": [{"len": 2, "head": "密码"}]}
        self.trace.emit("dispatch.proposed", new_trace_id(), attrs={"request_id": "r1", "detail": nested})
        self.trace.flush()
        ids = [i for i, in self.trace.db.execute("SELECT trace_id FROM trace_events ORDER BY id")]
        read = lambda with_text: [e for i in ids for e in self.trace.turn(i, with_text)["events"]]  # noqa: E731
        plain = json.dumps(read(False), ensure_ascii=False)
        self.assertNotIn('"head"', plain)
        self.assertNotIn('"text": {"text"', plain)
        self.assertNotIn("你看", plain)
        exported = read(False)
        self.assertEqual(exported[0]["attrs"]["text"], {"len": 12})
        self.assertEqual(exported[1]["attrs"]["detail"], {"text": {"len": 3}, "inner": [{"len": 2}]})
        full = read(True)
        self.assertEqual(full[0]["attrs"]["text"]["head"], "你看我这段代码哪")
        self.assertEqual(full[0]["text"], {"text": "你看我这段代码哪里有问题"})


if __name__ == "__main__":
    unittest.main()
