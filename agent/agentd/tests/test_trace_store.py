from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import sqlite3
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
        self.path = Path(self.tmp.name) / "activity.sqlite"
        self.db = open_activity(self.path)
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
            self.trace.emit("line.parsed", new_trace_id(), turn_id="t1", texts={"text": text})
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

    def test_words_forgotten_while_the_store_refuses_a_write_are_not_stored_later(self):
        self.trace.emit("line.parsed", new_trace_id(), turn_id="t1", texts={"text": "我养了一只猫"})
        self.db.execute("""CREATE TEMP TRIGGER refuse BEFORE INSERT ON trace_events BEGIN SELECT RAISE(ABORT, 'write refused'); END""")
        with self.assertRaises(sqlite3.Error):
            self.trace.forget(["t1"])
        self.db.execute("DROP TRIGGER refuse")
        self.trace.flush()
        [row] = self.db.execute("SELECT event, text FROM trace_events").fetchall()
        self.assertNotIn("猫", str(row))

    def test_another_reader_sees_turn_boundaries_without_a_tick(self):
        ident = new_trace_id()
        with closing(sqlite3.connect(self.path)) as other:
            def kinds():
                return [row[0] for row in other.execute("SELECT kind FROM trace_events ORDER BY id")]
            self.trace.emit("input.received", ident, turn_id="t1", attrs={"source": "text"}, texts={"text": "你好"})
            self.assertEqual(kinds(), ["input.received"])
            self.trace.emit("turn.settled", ident, turn_id="t1", attrs={"state": "completed"})
            self.assertEqual(kinds(), ["input.received", "turn.settled"])

    def test_a_same_millisecond_reply_follows_its_cause_and_forgetting_drops_the_error_text(self):
        ident = new_trace_id()
        cause = self.trace.emit("speech.finished", ident, producer="tts", turn_id="t1")
        self.trace.emit("turn.settled", ident, turn_id="t1", causation_id=cause, status="failed",
                        attrs={"state": "failed", "error_code": "unavailable", "error_message": "private detail"})
        self.trace.forget(["t1"])
        first, last = self.trace.turn(ident, with_text=True)["events"]
        self.assertEqual(first["event_id"], last["causation_id"])
        self.assertEqual(last["attrs"], {"state": "failed", "error_code": "unavailable"})

    def test_a_failed_batch_neither_leaks_a_partial_write_nor_loses_the_retry(self):
        trace_id = new_trace_id()
        self.trace.emit("model.started", trace_id)
        self.trace.emit("model.finished", trace_id)
        self.db.execute("""CREATE TEMP TRIGGER fail_last BEFORE INSERT ON trace_events WHEN NEW.kind='model.finished'
                           BEGIN SELECT RAISE(ABORT, 'write refused'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.trace.flush()
        self.db.commit()  # another writer uses the same activity store
        self.assertEqual(self.rows(), 0)
        self.db.execute("DROP TRIGGER fail_last")
        self.trace.flush()
        self.assertEqual(self.kinds(), ["model.started", "model.finished"])

    @mock.patch("traces.trace_store.DAILY_CAP", 1)
    def test_a_restart_does_not_charge_failures_and_reports_only_drops_since_clear(self):
        def emit(status="ok"):
            return self.trace.emit("motion.started", new_trace_id(), status=status)
        emit("failed")
        self.trace.flush()
        self.trace = self.make()
        self.assertIsNotNone(emit())
        self.assertIsNone(emit())
        self.trace.clear()
        self.assertIsNotNone(emit())
        self.assertIsNone(emit())
        self.trace.store_at_once()
        self.assertEqual([attrs["count"] for _, _, attrs in self.trace.attrs(["trace.dropped"], 0)], [1])

    def test_a_turn_read_drops_text_and_heads_unless_asked(self):
        trace_id = self.input()
        self.trace.emit("turn.settled", trace_id, turn_id="t1", status="failed",
                        attrs={"state": "failed", "error_code": "unavailable", "error_message": "private detail"})
        nested = {"text": {"len": 3, "head": "秘密的"}, "inner": [{"len": 2, "head": "密码"}]}
        self.trace.emit("approval.opened", new_trace_id(), attrs={"request_id": "r1", "detail": nested})
        self.trace.flush()
        ids = list(dict.fromkeys(i for i, in self.trace.db.execute("SELECT trace_id FROM trace_events ORDER BY id")))
        read = lambda with_text: [e for i in ids for e in self.trace.turn(i, with_text)["events"]]  # noqa: E731
        plain = json.dumps(read(False), ensure_ascii=False)
        self.assertNotIn('"head"', plain)
        self.assertNotIn('"text": {"text"', plain)
        self.assertNotIn("你看", plain)
        self.assertNotIn("error_message", plain)
        self.assertNotIn("private detail", plain)
        exported = read(False)
        self.assertEqual(exported[0]["attrs"]["text"], {"len": 12})
        self.assertEqual(exported[1]["attrs"], {"state": "failed", "error_code": "unavailable"})
        self.assertEqual(exported[2]["attrs"]["detail"], {"text": {"len": 3}, "inner": [{"len": 2}]})
        full = read(True)
        self.assertEqual(full[0]["attrs"]["text"]["head"], "你看我这段代码哪")
        self.assertEqual(full[0]["text"], {"text": "你看我这段代码哪里有问题"})
        self.assertEqual(full[1]["attrs"]["error_message"], "private detail")

    def test_non_terminal_observation_failure_or_cancel_does_not_override_completed_turn(self):
        for status in ("cancelled", "failed"):
            trace_id = self.input()
            self.trace.emit("observation.settled", trace_id, turn_id="t1", status=status, attrs={"state": status})
            self.trace.emit("model.finished", trace_id, turn_id="t1", status="ok")
            self.trace.emit("line.parsed", trace_id, turn_id="t1", status="ok", texts={"text": "好的"})
            self.trace.emit("speech.requested", trace_id, turn_id="t1", attrs={"speech_id": "s1"})
            self.trace.emit("playback.ended", trace_id, turn_id="t1", producer="tts", attrs={"speech_id": "s1"})
            self.trace.emit("turn.settled", trace_id, turn_id="t1", attrs={"state": "completed"})
            self.assertEqual(self.trace.turns(trace_id=[trace_id])[0]["result"], "completed", status)

    def test_scripted_turn_without_model_classifies_by_playback_completion(self):
        def emit_scripted(speech=False, ended=False):
            trace_id = new_trace_id()
            self.trace.emit("input.received", trace_id, turn_id="t1", attrs={"source": "pet"}, texts={"text": ""})
            self.trace.emit("line.parsed", trace_id, turn_id="t1", status="ok", texts={"text": "别戳我"})
            if speech:
                self.trace.emit("speech.requested", trace_id, turn_id="t1", attrs={"speech_id": "s1"})
            if ended:
                self.trace.emit("playback.ended", trace_id, turn_id="t1", producer="tts", attrs={"speech_id": "s1"})
            self.trace.emit("turn.settled", trace_id, turn_id="t1", attrs={"state": "completed"})
            return self.trace.turns(trace_id=[trace_id])[0]["result"]

        self.assertEqual(emit_scripted(), "text_generated")
        self.assertEqual(emit_scripted(speech=True, ended=True), "completed")
        self.assertEqual(emit_scripted(speech=True, ended=False), "unknown")
