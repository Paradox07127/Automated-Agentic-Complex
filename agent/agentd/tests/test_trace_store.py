import contextlib
import gzip
from datetime import datetime
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.localtime import local  # noqa: E402
from infra.store import open_store  # noqa: E402
from traces.trace_store import TraceStore, new_trace_id, read_archive  # noqa: E402
from support import validate_stream  # noqa: E402

SAMPLE = Path(__file__).with_name("trace-sample.ndjson")
DAY = 86400


class Killed(BaseException):
    """agentd killed mid-write: nothing after the raise runs."""


def sample():
    return [json.loads(line) for line in SAMPLE.read_text(encoding="utf-8").splitlines() if line.strip()]


def epoch(wall):
    return datetime.fromisoformat(wall).timestamp()


class TraceStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = open_store(Path(self.tmp.name) / "agentd.db")
        self.now = epoch("2026-10-19T09:12:04.901-04:00")
        self.mono = 100.0
        self.trace = self.make()

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def make(self, **kwargs):
        return TraceStore(self.db, 3, clock=lambda: self.now, mono=lambda: self.mono, **kwargs)

    def rows(self):
        return self.db.execute("SELECT COUNT(*) FROM trace_events").fetchone()[0]

    def kinds(self):
        return [e["kind"] for e in self.trace.export()]

    def input(self, text="你看我这段代码哪里有问题", source="text"):
        trace_id = new_trace_id()
        self.trace.emit("input.received", trace_id, turn_id="t1", turn_generation=1, attrs={"source": source},
                        texts={"text": text})
        return trace_id

    def test_turn_without_text_strips_head_snippets(self):
        trace_id = self.input(text="秘密口令不该泄露")
        self.trace.emit("dispatch.proposed", trace_id, turn_id="t1", turn_generation=1,
                        attrs={"request_id": "r1", "detail": {"text": {"len": 4, "head": "秘密口令"}}})
        plain = self.trace.turn(trace_id, with_text=False)
        dumped = json.dumps(plain, ensure_ascii=False)
        self.assertNotIn('"head"', dumped)
        self.assertNotIn("秘密口令", dumped)
        self.assertEqual(plain["events"][0]["attrs"]["text"], {"len": 8})
        self.assertEqual(plain["events"][1]["attrs"]["detail"], {"text": {"len": 4}})
        full = self.trace.turn(trace_id, with_text=True)
        self.assertEqual(full["events"][0]["attrs"]["text"]["head"], "秘密口令不该泄露")

    def test_daily_cap_keeps_decisions_and_ends_and_reports_drops(self):
        self.trace = self.make(daily_cap=5, dropped_every=3)
        trace_id = new_trace_id()

        def started(status="ok"):
            self.trace.emit("model.started", trace_id, status=status, attrs={"model": "m", "call": "character_agent"})

        for _ in range(5):
            started()
        first_drop = self.now
        self.trace.emit("model.first_token", trace_id)
        self.now += 1
        self.trace.emit("gate.decided", trace_id, status="blocked",
                        attrs={"kind": "comment", "level": "P2", "speak": False, "reason": None})
        started(status="failed")
        self.trace.emit("playback.ended", trace_id, attrs={"speech_id": "s", "clause_id": None}, duration_ms=5)
        self.assertEqual(self.kinds(), ["model.started"] * 5 + ["gate.decided", "model.started", "playback.ended"])
        self.assertEqual(self.trace.export()[6]["status"], "failed")

        playback = sample()[9]
        self.assertEqual(self.trace.ingest([playback]), {"accepted": 1, "rejected": []})
        started()
        dropped = self.trace.export()[-1]
        self.assertEqual(dropped["kind"], "trace.dropped")
        self.assertEqual(dropped["attrs"]["count"], 3)
        self.assertAlmostEqual(epoch(dropped["attrs"]["since"]), first_drop, places=3)
        self.assertIsNone(dropped["turn_id"])
        self.assertNotEqual(dropped["trace_id"], trace_id)
        self.assertEqual(self.rows(), 9)

        started()
        self.now += DAY
        started()
        self.assertEqual(self.kinds()[-2:], ["trace.dropped", "model.started"])
        self.assertEqual(self.trace.export()[-2]["attrs"]["count"], 1)
        self.assertEqual(validate_stream(self.trace.export(with_text=True)), [])

    def test_companion_and_avatar_post_only_their_own_kinds(self):
        base = sample()[9]
        own = {"playback.started": {"speech_id": "s", "clause_id": None}, "motion.started": {"behavior_id": None, "clip": "c"},
               "ui.submitted": {}, "trace.dropped": {"count": 1, "since": base["t_wall"]}}
        agentd = {"motion.blend": {"from": "dialog", "to": "relax", "from_clip": "a", "to_clip": "b", "gap_cm": None,
                                   "blend_s": 0.3, "skipped": False},
                  "window.decided": {"why": "w", "peek": 0, "push": 0, "covered": None, "mask": []},
                  "gate.decided": {"kind": "comment", "level": "P2", "speak": False, "reason": None}}
        events = [{**base, "event_id": f"d0d0d0d0-0000-4000-8000-{n:012d}", "seq": n + 1, "kind": kind, "attrs": attrs}
                  for n, (kind, attrs) in enumerate({**own, **agentd}.items())]
        for event in events:
            event.pop("duration_ms", None)
        self.assertEqual(self.trace.ingest(events), {"accepted": len(own), "rejected": [
            {"index": index, "error": "kind_not_allowed"} for index in range(len(own), len(events))]})

    def archived(self):
        """The rows of the cold archive beside the store, oldest day first."""
        rows = []
        for file in sorted((Path(self.tmp.name) / "trace-archive").glob("*.jsonl.gz")):
            rows += read_archive(file)
        return rows

    def stored_row(self):
        """The newest row of trace_events, as the archive keeps it."""
        columns = [c[1] for c in self.db.execute("PRAGMA table_info(trace_events)")][1:]
        return dict(zip(columns, self.db.execute("SELECT * FROM trace_events ORDER BY id DESC LIMIT 1").fetchone()[1:]))

    def test_an_archive_pass_appends_to_the_day_s_file_without_reading_it(self):
        for _ in range(2):
            self.trace.emit("motion.state", new_trace_id(), attrs={"phase": "cycle_end"})
            self.now += 2 * 3600
        self.now += 7 * DAY - 4 * 3600 + 1
        self.input()
        file = Path(self.tmp.name) / "trace-archive" / "2026-10-19.jsonl.gz"
        before, opened, real = file.read_bytes(), [], gzip.open

        def tapped(name, mode="rb", *args, **kwargs):
            opened.append(mode)
            return real(name, mode, *args, **kwargs)

        self.now += 2 * 3600
        with mock.patch("traces.trace_store.gzip.open", tapped):
            self.input()
        self.assertEqual(opened, ["wt"])
        self.assertEqual(file.read_bytes()[:len(before)], before)
        self.assertEqual([r["kind"] for r in self.archived()], ["motion.state", "motion.state"])

    def test_a_file_written_whole_reads_alone_and_with_members_appended_after_it(self):
        brief = self.input(text="我养了一只猫")
        self.now += 3600
        self.trace.emit("motion.state", new_trace_id(), attrs={"phase": "cycle_end"})
        motion = self.stored_row()
        self.db.execute("DELETE FROM trace_events WHERE event_id = ?", (motion["event_id"],))
        self.db.commit()
        file = Path(self.tmp.name) / "trace-archive" / "2026-10-19.jsonl.gz"
        file.parent.mkdir()
        with gzip.open(file, "wt", encoding="utf-8") as stream:  # how a pass wrote the file before it appended
            stream.write(json.dumps(motion, ensure_ascii=False) + "\n")
        before = file.read_bytes()
        self.assertEqual(read_archive(file), [motion])
        self.now += 30 * DAY - 3600 + 1
        self.input()
        self.assertEqual(file.read_bytes()[:len(before)], before)
        self.assertEqual([(r["trace_id"], r["kind"]) for r in read_archive(file)],
                         [(brief, "input.received"), (motion["trace_id"], "motion.state")])
        self.trace.forget(["t1"])
        brief_row, motion_row = read_archive(file)
        self.assertEqual((brief_row["text"], motion_row), (None, motion))
        self.assertNotIn("猫", brief_row["event"])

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

    def test_the_motion_lane_s_diagnostic_rows_move_to_the_cold_archive_after_7_days_the_brief_s_after_30(self):
        def stored(kind):
            self.trace.emit(kind, new_trace_id(), attrs={"phase": "cycle_end", "clip": "c", "behavior_id": "b"})
            return self.db.execute("SELECT * FROM trace_events ORDER BY id DESC LIMIT 1").fetchone()

        columns = [c[1] for c in self.db.execute("PRAGMA table_info(trace_events)")][1:]
        first = [stored(kind) for kind in ("motion.state", "body.state", "motion.started", "behavior.receipt")]
        self.now += 2 * 3600
        later = stored("motion.chosen")  # the same day, archived by the next pass
        self.now += 7 * DAY - 3600
        self.input()
        self.assertEqual(sorted(k for (k,) in self.db.execute("SELECT kind FROM trace_events")),
                         ["behavior.receipt", "input.received", "motion.chosen", "motion.started"])
        self.now += 2 * 3600
        self.input()
        self.assertEqual(sorted(k for (k,) in self.db.execute("SELECT kind FROM trace_events")),
                         ["behavior.receipt", "input.received", "input.received", "motion.started"])
        self.assertEqual(self.archived(), [dict(zip(columns, row[1:])) for row in (*first[:2], later)])
        self.now += 23 * DAY
        self.input()
        self.assertEqual([r["kind"] for r in self.archived()],
                         ["motion.state", "body.state", "motion.started", "behavior.receipt", "motion.chosen"])

    def test_a_retention_limit_keeps_the_motion_lane_s_rows_as_long_as_the_others(self):
        self.trace.retention = lambda: 30 * DAY
        self.trace.emit("motion.state", new_trace_id(), attrs={"phase": "cycle_end"})
        self.now += 8 * DAY
        self.input()
        self.assertEqual((self.rows(), self.archived()), (2, []))

    def test_forget_blanks_the_words_of_archived_turns(self):
        self.input(text="我养了一只猫")
        self.now += 31 * DAY
        self.input(text="你好")
        self.trace.forget(["t1"])
        [row] = self.archived()
        self.assertIsNone(row["text"])
        self.assertNotIn("猫", row["event"])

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

    def test_an_archive_retried_after_its_rows_were_kept_stores_each_row_once(self):
        old = [self.input() for _ in range(2)]
        self.now += 31 * DAY
        # agentd dies after the archive took the rows and before they leave trace_events
        self.db.set_authorizer(lambda action, table, *args: sqlite3.SQLITE_DENY
                               if action == sqlite3.SQLITE_DELETE and table == "trace_events" else sqlite3.SQLITE_OK)
        with self.assertLogs("traces.trace_store", "WARNING"):
            self.input()
        self.db.set_authorizer(None)
        self.assertEqual((len(self.archived()), self.rows()), (2, 3))
        self.trace = self.make()
        self.input()
        self.assertEqual((sorted(r["trace_id"] for r in self.archived()), self.rows()), (sorted(old), 2))

    def test_a_failed_archive_pass_keeps_its_rows_and_runs_again_an_hour_later(self):
        old = self.input()
        blocked = Path(self.tmp.name) / "trace-archive" / "2026-10-19.jsonl.gz"
        blocked.mkdir(parents=True)  # the day's archive file cannot be read or replaced
        self.now += 31 * DAY
        with self.assertLogs("traces.trace_store", "WARNING") as logged:
            self.assertIsNotNone(self.trace.emit("input.received", new_trace_id(), turn_id="t2"))
            self.now += 60
            self.assertEqual(self.trace.ingest([sample()[9]])["accepted"], 1)
        self.assertEqual((len(logged.output), self.rows()), (1, 3))
        blocked.rmdir()
        self.now += 3600
        self.input()
        self.input()
        self.assertEqual(([r["trace_id"] for r in self.archived()], self.rows()), ([old], 4))

    def test_a_day_whose_archive_file_cannot_be_written_holds_back_only_its_own_rows(self):
        first = self.input()
        self.now += DAY
        second = self.input()
        folder = Path(self.tmp.name) / "trace-archive"
        blocked = folder / f"{local(self.now).date().isoformat()}.jsonl.gz"
        blocked.mkdir(parents=True)
        self.now += 31 * DAY
        sizes = []
        for _ in range(3):
            with self.assertLogs("traces.trace_store", "WARNING"):
                self.input()
            sizes.append(sum(file.stat().st_size for file in folder.glob("*.jsonl.gz") if file.is_file()))
            self.now += 3600
        self.assertEqual(len(set(sizes)), 1)
        self.assertEqual([t for (t,) in self.db.execute("SELECT trace_id FROM trace_events ORDER BY id")][:1], [second])
        blocked.rmdir()
        self.input()
        self.assertEqual(sorted(r["trace_id"] for r in self.archived()), sorted([first, second]))

    def test_a_shorter_retention_keeps_the_archived_rows_it_still_covers(self):
        old = self.input(text="一个月前的话")
        self.now += 23 * DAY
        cut, kept, stored = new_trace_id(), new_trace_id(), self.now
        self.trace.emit("motion.state", cut, attrs={"phase": "cycle_end"})
        self.now += 60
        self.trace.emit("motion.state", kept, attrs={"phase": "cycle_end"})
        self.now += 8 * DAY
        self.input()
        self.assertEqual(sorted(r["trace_id"] for r in self.archived()), sorted([old, cut, kept]))
        self.trace.retention = lambda: 30 * DAY
        self.now = stored + 30 * DAY + 30  # past the one, within the other
        self.input()
        self.assertEqual([r["trace_id"] for r in self.archived()], [kept])

    def test_an_unreadable_archive_file_is_kept_and_the_write_still_returns(self):
        broken = bytearray(gzip.compress(b'{"event_id": "e"}\n'))
        broken[10] = 0xFF  # an invalid deflate block
        for name, content in (("bad json", gzip.compress(b'{"event_id": \n')),
                              ("bad utf-8", gzip.compress(b'{"event_id": "\xff"}\n')),
                              ("bad deflate", bytes(broken))):
            with self.subTest(name):
                self.tearDown()
                self.setUp()
                old = self.input()
                file = Path(self.tmp.name) / "trace-archive" / "2026-10-19.jsonl.gz"
                file.parent.mkdir()
                file.write_bytes(content)
                self.now += 31 * DAY
                self.assertIsNotNone(self.trace.emit("input.received", new_trace_id(), turn_id="t2"))
                self.assertEqual((self.rows(), file.read_bytes()[:len(content)]), (1, content))
                with self.assertLogs("traces.trace_store", "WARNING") as logged:
                    self.assertEqual([r["trace_id"] for r in self.archived()], [old])
                self.assertEqual(len(logged.output), 1)
                with self.assertLogs("traces.trace_store", "WARNING"):
                    self.trace.forget(["t2"])  # a turn with no archived row: the bytes that may hold its words still go
                self.assertNotIn(content, file.read_bytes())
                with self.assertNoLogs("traces.trace_store", "WARNING"):
                    self.assertEqual([r["trace_id"] for r in self.archived()], [old])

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

    def test_a_failed_archive_drop_leaves_the_write_stored(self):
        self.input()
        self.trace.retention = lambda: 7 * DAY
        folder = Path(self.tmp.name) / "trace-archive"
        folder.write_text("", encoding="utf-8")  # a file where the archive folder goes cannot be removed as one
        self.now += 3601
        with self.assertLogs("traces.trace_store", "WARNING") as logged:
            self.assertEqual(self.trace.ingest([sample()[9]])["accepted"], 1)
        self.assertEqual((len(logged.output), self.rows(), self.trace.purged_at), (1, 2, self.now))

    def test_an_archive_pass_deletes_one_chunk_per_hold_of_the_store_lock(self):
        for _ in range(5):
            self.input()
        self.now += 31 * DAY
        changes, db = [], self.db

        class CountingLock:
            """The rows each hold changed."""
            lock = threading.Lock()

            def __enter__(self):
                self.lock.acquire()
                self.at = db.total_changes

            def __exit__(self, *exc):
                changes.append(db.total_changes - self.at)
                self.lock.release()

        self.trace = self.make(lock=CountingLock())
        with mock.patch("traces.trace_store.ARCHIVE_CHUNK", 2):
            self.input()
        self.assertEqual((len(self.archived()), self.rows(), max(changes)), (5, 1, 2))

    def test_an_archive_pass_writes_each_chunk_before_it_reads_the_next(self):
        for _ in range(5):
            self.input()
        self.now += 31 * DAY
        written, real = [], gzip.open

        def tapped(file, mode="rb", *args, **kwargs):
            stream = real(file, mode, *args, **kwargs)
            lines = stream.writelines
            stream.writelines = lambda rows: written.append(len(rows := list(rows))) or lines(rows)
            return stream

        with mock.patch("traces.trace_store.ARCHIVE_CHUNK", 2), mock.patch("traces.trace_store.gzip.open", tapped):
            self.input()
        self.assertEqual((written, len(self.archived()), self.rows()), ([2, 2, 1], 5, 1))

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

    @contextlib.contextmanager
    def held_archive(self):
        """Starts a write whose archive pass waits inside its gzip rewrite until `release` is set."""
        entered, release, real = threading.Event(), threading.Event(), gzip.open

        def held_open(file, mode="rb", *args, **kwargs):
            if "w" in mode and not isinstance(file, (str, Path)):  # the archive pass writes through its raw file
                entered.set()
                release.wait(10)
            return real(file, mode, *args, **kwargs)

        with mock.patch("traces.trace_store.gzip.open", held_open):
            archiving = threading.Thread(target=self.input)
            archiving.start()
            try:
                self.assertTrue(entered.wait(5))
                yield release
            finally:
                release.set()
                archiving.join(10)

    def test_a_store_write_finishes_while_an_archive_pass_rewrites_its_file(self):
        self.input(text="一个月前的话")
        self.now += 31 * DAY
        with self.held_archive():
            other = threading.Thread(target=self.input, kwargs={"text": "同时写的话"})
            other.start()
            other.join(2)
            self.assertFalse(other.is_alive())
        other.join(10)
        self.assertEqual((self.rows(), len(self.archived())), (2, 1))

    def test_forget_during_an_archive_pass_leaves_no_words_in_the_archive(self):
        self.input(text="我养了一只猫")
        self.now += 31 * DAY
        with self.held_archive() as release:
            forgetting = threading.Thread(target=self.trace.forget, args=(["t1"],))
            forgetting.start()
            forgetting.join(0.5)
            release.set()
            forgetting.join(10)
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

    def test_export_drops_text_and_heads_unless_asked(self):
        self.input()
        nested = {"text": {"len": 3, "head": "秘密的"}, "inner": [{"len": 2, "head": "密码"}]}
        self.trace.emit("dispatch.proposed", new_trace_id(), attrs={"request_id": "r1", "detail": nested})
        plain = json.dumps(self.trace.export(), ensure_ascii=False)
        self.assertNotIn('"head"', plain)
        self.assertNotIn('"text": {"text"', plain)
        self.assertNotIn("你看", plain)
        exported = self.trace.export()
        self.assertEqual(exported[0]["attrs"]["text"], {"len": 12})
        self.assertEqual(exported[1]["attrs"]["detail"], {"text": {"len": 3}, "inner": [{"len": 2}]})
        full = self.trace.export(with_text=True)
        self.assertEqual(full[0]["attrs"]["text"]["head"], "你看我这段代码哪")
        self.assertEqual(full[0]["text"], {"text": "你看我这段代码哪里有问题"})


if __name__ == "__main__":
    unittest.main()
