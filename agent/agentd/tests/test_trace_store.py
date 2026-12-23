import contextlib
import gzip
from datetime import datetime
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.store import open_store  # noqa: E402
from traces.trace_store import TraceStore, forget_text, new_trace_id, read_archive  # noqa: E402

DAY = 86400


class Killed(BaseException):
    """agentd killed mid-write: nothing after the raise runs."""


class TraceStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = open_store(Path(self.tmp.name) / "agentd.db")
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

    def archived(self):
        """The rows of the cold archive beside the store, oldest day first."""
        rows = []
        for file in sorted((Path(self.tmp.name) / "trace-archive").glob("*.jsonl.gz")):
            rows += read_archive(file)[0]
        return rows

    def test_a_sent_event_without_its_required_field_is_refused(self):
        event = {"v": 1, "event_id": new_trace_id(), "trace_id": new_trace_id(), "turn_id": "t1", "turn_generation": 1,
                 "span_id": "0" * 16, "parent_span_id": None, "causation_id": None, "producer": "companion",
                 "producer_epoch": 1, "seq": 1, "kind": "playback.interrupted", "t_wall": "2026-10-19T09:12:04.901-04:00",
                 "t_mono_ms": 1, "status": "ok", "duration_ms": 5,
                 "attrs": {"speech_id": "s1", "clause_id": None, "planned_ms": None}}
        whole = {**event, "attrs": {**event["attrs"], "reason": "stopped"}}
        self.assertEqual(self.trace.ingest([event, whole]), {"accepted": 1, "rejected": [
            {"index": 0, "error": "playback.interrupted needs attrs.reason"}]})

    def test_rows_past_30_days_move_to_the_cold_archive(self):
        old = self.input(text="一个月前的话")
        self.now += 30 * DAY - 1
        self.input()
        self.assertEqual((self.rows(), self.archived()), (2, []))
        self.now += 3601
        self.input()
        self.assertEqual(self.rows(), 2)
        self.assertEqual([(r["trace_id"], json.loads(r["text"])) for r in self.archived()],
                         [(old, {"text": "一个月前的话"})])

    def test_an_archive_killed_mid_write_loses_and_repeats_no_row(self):
        first = self.input(text="我养了一只猫")
        self.now += 3600
        old = [self.input(text="我养了一只猫") for _ in range(3)]
        self.now += 30 * DAY - 3600 + 1
        self.input()
        self.now += 3600
        rows, dumps = [0], json.dumps

        def dying_dumps(value, *args, **kwargs):
            if isinstance(value, dict) and "stored_at" in value:
                rows[0] += 1
                if rows[0] == 2:
                    raise Killed()
            return dumps(value, *args, **kwargs)

        def killed_close(stream):
            stream._close()  # what reached the file stays; no gzip trailer is written

        with mock.patch("traces.trace_store.json.dumps", dying_dumps), \
                mock.patch.object(gzip.GzipFile, "close", killed_close):
            with self.assertRaises(Killed):
                self.input()
        self.db.rollback()
        with self.assertLogs("traces.trace_store", "WARNING") as logged:
            self.assertEqual([r["trace_id"] for r in self.archived()], [first])
        self.assertIn("unreadable", logged.output[0])
        self.trace = self.make()
        self.input(text="你好")
        with self.assertLogs("traces.trace_store", "WARNING"):
            self.trace.forget(["t1"])
        with self.assertNoLogs("traces.trace_store", "WARNING"):  # the member cut short went with the deleted words
            self.assertEqual(sorted(r["trace_id"] for r in self.archived()), sorted([first, *old]))
            self.assertNotIn("猫", json.dumps(self.archived(), ensure_ascii=False))

    def test_an_archive_file_forget_cannot_read_or_rewrite_goes_whole_and_the_forget_returns(self):
        import errno
        import os
        read_bytes, replace = Path.read_bytes, os.replace
        for failing in ("read", "rewrite"):
            with self.subTest(failing):
                self.tearDown()
                self.setUp()
                self.input(text="我养了一只猫")
                self.now += DAY
                other = self.trace.emit("input.received", new_trace_id(), turn_id="t2", turn_generation=1,
                                        attrs={"source": "text"}, texts={"text": "另一段对话"})
                self.trace.flush()
                self.now += 31 * DAY
                self.input(text="你好")
                folder = Path(self.tmp.name) / "trace-archive"
                held, kept = sorted(folder.glob("*.jsonl.gz"))
                before = kept.read_bytes()

                def unreadable(path):
                    if failing == "read" and path.name == held.name:
                        raise OSError(errno.EIO, "read refused")
                    return read_bytes(path)

                def unwritable(source, target):
                    if failing == "rewrite" and Path(target).name == held.name:
                        raise OSError(errno.ENOSPC, "disk full")
                    return replace(source, target)

                with mock.patch.object(Path, "read_bytes", unreadable), \
                        mock.patch("traces.trace_store.os.replace", unwritable), \
                        self.assertLogs("traces.trace_store", "WARNING"):
                    self.assertEqual(self.trace.forget(["t1"]), 1)
                self.assertEqual(sorted(path.name for path in folder.iterdir()), [kept.name])
                self.assertEqual(kept.read_bytes(), before)
                self.assertEqual([json.loads(r["event"])["event_id"] for r in self.archived()], [other])
        # One that cannot be removed either fails the forget, so a conversation deletion stays pending.
        self.input(text="我养了一只猫")
        self.now += 31 * DAY
        self.input(text="你好")
        with mock.patch.object(Path, "read_bytes", side_effect=OSError(errno.EIO, "read refused")), \
                mock.patch.object(Path, "unlink", side_effect=OSError(errno.EIO, "unlink refused")), \
                self.assertLogs("traces.trace_store", "WARNING"), self.assertRaisesRegex(OSError, "unlink refused"):
            self.trace.forget(["t1"])

    def test_a_deletion_recovered_after_a_crash_removes_its_archived_words(self):
        from personal import conversation_deletion
        from personal.history import History
        history = History(self.db, lock=self.trace.lock, character_id="aster")
        history.record(turn_id="t1", source="text", character_id="aster", persona_revision="1",
                       user_text="我养了一只猫", reply="好", state="completed", started_at=1)
        self.input(text="我养了一只猫")
        self.now += 31 * DAY
        self.input(text="你好")
        conversation = history.conversations.get(history.conversations.active)
        with mock.patch("personal.conversation_deletion.forget_archived", side_effect=Killed()), contextlib.suppress(Killed):
            intent, _ = history.conversations.begin_delete(conversation["id"],
                                                           {"expected_version": conversation["revision"]})
            conversation_deletion.finish(self.db, history.lock, conversation["id"], intent, None)
        self.assertIn("猫", json.dumps(self.archived(), ensure_ascii=False))
        conversation_deletion.recover(self.db, history.lock, None)
        [row] = self.archived()
        self.assertIsNone(row["text"])
        self.assertNotIn("猫", row["event"])

    def test_clear_and_a_retention_limit_delete_the_cold_archive(self):
        self.input()
        self.now += 31 * DAY
        self.input()
        self.assertEqual(len(self.archived()), 1)
        self.trace.clear()
        self.assertEqual(self.archived(), [])
        self.input()
        self.now += 31 * DAY
        self.input()
        self.assertEqual(len(self.archived()), 1)
        self.trace.retention = lambda: 7 * DAY
        self.now += 3601
        self.input()
        self.assertEqual(self.archived(), [])

    def test_an_event_still_in_memory_is_cleared_forgotten_with_its_turn_and_stored_at_close(self):
        def held(text):
            self.trace.emit("input.received", new_trace_id(), turn_id="t1", attrs={"source": "text"},
                            texts={"text": text})
        held("我养了一只猫")
        self.assertEqual(self.trace.clear(), 1)
        held("我养了一只猫")
        with self.trace.lock, self.db:
            forget_text(self.db, ["t1"])  # as a conversation's deletion does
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
