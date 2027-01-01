"""observation.timeline.Timeline and POST /context/timeline."""
import json
import sqlite3
import subprocess
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import MagicMock

import support
from support import UI, KernelLines, typed
from infra.store import path_of, truncate_owed  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist, entry_deletes  # noqa: E402
from observation.timeline import KEEP_S, SCHEMA_VERSION, SEGMENT_S, Timeline  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402

T0 = 1_800_000_000.0  # a segment start
FIXTURE = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "fixtures" / "context-timeline.json"


def row(ts, **extra):
    """One checked record as _timeline_record returns it."""
    return {"ts": ts, "kind": "click", "app": "Code", "bundle_id": "x.Code", "pid": 7, "window_id": 3,
            "window_title": "server.py", "url_host": None,
            "target": {"role": "AXButton", "subrole": None, "title": "Run", "description": None,
                       "identifier": "run", "value": "写一半"},
            "keys": None, "text": None, "tree": {"mode": "diff", "text": "+ AXButton Run"}, **extra}


class TimelineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.root = Path(self.tmp.name)
        self.now = T0 + 3000
        self.timeline = self.open(Blacklist(self.root / "blacklist.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def open(self, blacklist):
        return support.open_timeline(self, self.root / "timeline.sqlite", blacklist, clock=lambda: self.now)

    def test_previous_revision_stays_in_the_same_field_and_page(self):
        for i, key in enumerate(("identifier", "title", "description", "url_host")):
            with self.subTest(key=key):
                start = T0 + i * SEGMENT_S

                def edit(second, source):
                    target = {"role": "AXTextField"}
                    page = {}
                    if key == "url_host":
                        page[key] = source
                    else:
                        target[key] = source
                    return typed(start + second, f"edit {second}", doc=None, target=target, **page)
                self.timeline.ingest([edit(0, "subject.test"), edit(1, "recipient.test"), edit(2, "subject.test")])
                first, _, last = self.timeline.records(start)
                self.assertEqual(self.timeline.before(last), first["id"])

    def test_a_file_of_another_schema_version_starts_over(self):
        path = self.root / "old.sqlite"
        db = sqlite3.connect(str(path))
        db.execute("CREATE TABLE now (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)")
        db.execute("INSERT INTO now VALUES (1, ?)", (json.dumps({"app": "Code", "since": T0, "actions": []}),))
        db.commit()
        db.close()
        timeline = support.open_timeline(self, path, self.timeline.blacklist, clock=lambda: self.now)
        self.assertEqual(timeline.db.execute("PRAGMA user_version").fetchone()[0], SCHEMA_VERSION)
        self.assertIsNone(timeline.now()["app"])
        self.assertEqual(timeline.delete_hidden(lambda window: False), set())

    def test_a_word_of_a_stored_summary_finds_it_until_it_is_deleted(self):
        summaries, segment, text = self.timeline.summaries, int(T0), "# 修复导出分页\n用户在修复 parser 的分页问题，测试已经通过"
        self.assertTrue(summaries.add(segment, text, 1, 0, set(), lambda: True))
        for query in ("分页", "导出", "测试", "修复导出分页", "Parser", "parser 分页"):
            self.assertEqual(summaries.search(query), [{"segment": segment, "text": text}], query)
        self.assertEqual(summaries.search("parser 预算"), [])
        summaries.delete_permissions(["window_text"])
        self.assertEqual(summaries.latest(), [])
        path = self.root / "timeline.store"
        self.assertNotIn("分页".encode(), path.read_bytes() + Path(f"{path}-wal").read_bytes())

    def test_a_cleared_span_takes_no_late_record_even_after_a_restart(self):
        self.timeline.ingest([row(T0 - 1, app="Mail"), row(T0 + 1)])
        self.timeline.clear(since=T0 + 1)
        self.assertEqual(self.timeline.ingest([row(self.now - 1)]), 0)
        self.timeline.close()
        self.timeline = self.open(self.timeline.blacklist)
        self.assertEqual(self.timeline.ingest([row(self.now - 1), row(self.now + 1)]), 1)

    def test_a_clear_made_while_the_clock_was_ahead_stops_no_record_after_a_restart(self):
        self.now += 3600
        self.timeline.clear()
        self.now -= 3600
        self.timeline.close()
        self.timeline = self.open(self.timeline.blacklist)
        self.assertEqual(self.timeline.ingest([row(self.now + 1)]), 1)

    def test_clearing_a_span_keeps_the_window_and_the_actions_from_before_it(self):
        self.timeline.ingest([row(T0), row(T0 + 1, window_id=4)])
        self.timeline.clear(since=T0 + 2)
        now = self.timeline.now()
        self.assertEqual((now["app"], now["window_id"], [a["ts"] for a in now["actions"]]), ("Code", 4, [T0, T0 + 1]))
        self.timeline.clear(since=T0 + 1)
        now = self.timeline.now()
        self.assertEqual((now["app"], [a["ts"] for a in now["actions"]]), (None, [T0]))

    def test_a_clear_that_cannot_be_stored_deletes_nothing_later(self):
        timeline = self.timeline
        timeline.ingest([row(T0)])
        for sql in ("PRAGMA foreign_keys = ON", "CREATE TABLE parent (id INTEGER PRIMARY KEY)",
                    "CREATE TABLE child (id REFERENCES parent DEFERRABLE INITIALLY DEFERRED)",
                    "CREATE TRIGGER refuse_commit AFTER INSERT ON now BEGIN INSERT INTO child VALUES (1); END"):
            timeline.db.execute(sql)
        with self.assertRaises(sqlite3.IntegrityError):
            timeline.clear()
        timeline.db.execute("DROP TRIGGER refuse_commit")
        self.assertEqual(timeline.now()["app"], "Code")
        timeline.ingest([row(T0 + 1, kind="focus")])
        self.assertEqual([r["ts"] for r in timeline.records(T0)], [T0])

    def test_a_packaged_apps_draft_goes_with_either_app_id(self):
        package = "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"
        draft = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", """
            import { NO_ENTRIES } from './attention.ts';
            import { filterRecord, timelineRecord } from './timeline.ts';
            const window = {app: 'Notepad', bundleId: process.argv[1], pid: 7, windowId: 3, title: 'notes', urlHost: null};
            const input = {...timelineRecord('text_input', Number(process.argv[2]), window), text: 'private draft'};
            const capture = {window: {...window, exe: 'Notepad.exe'}, incognito: false, secureInput: false};
            console.log(JSON.stringify(filterRecord(input, capture, NO_ENTRIES, [],
              {allowText: true, allowTypedText: true, senseCounts: true})));
        """, package, str(T0)], cwd=Path(__file__).resolve().parents[3] / "app/electron/src/common"))
        timeline = self.timeline
        self.assertEqual(timeline.ingest([draft, typed(T0, "keep", app="Notepad", bundle_id="other.exe")]), 2)
        for value in (package, "notepad.exe"):
            timeline.blacklist.add("bundle_ids", value)
            self.assertEqual([r["text"] for r in timeline.records(T0)], ["keep"], value)
            timeline.blacklist.remove("bundle_ids", value)
        timeline.delete_hidden(lambda w: entry_deletes("bundle_ids", "notepad.exe", w))
        self.assertEqual([r["text"] for r in timeline.records(T0)], ["keep"])

    def test_excluding_an_app_that_was_only_in_front_leaves_the_summary_made_from_a_page(self):
        page = row(T0 + 2, kind="page", app=None, bundle_id=None, window_title="Spec", url_host="docs.test", target=None,
                   tree={"mode": "page", "text": "the spec"})
        self.timeline.ingest([row(T0 + 1, kind="focus", app="Mail", target=None, tree=None), page])
        revision = self.timeline.revision
        self.assertTrue(self.timeline.add_summary(int(T0), "# read the spec", revision))
        for app, segments, kinds in (("Mail", set(), ["page"]), (None, {int(T0)}, [])):
            with self.subTest(app=app):
                self.assertEqual(self.timeline.delete_hidden(lambda window: window["app"] == app), segments)
                self.assertEqual([kind for kind, in self.timeline.db.execute("SELECT kind FROM timeline")], kinds)
                self.assertEqual(self.timeline.revision == revision, not segments)

    def test_a_summary_goes_after_30_days_or_with_the_shorter_history_retention(self):
        ages = {31: int(T0) - 31 * 86400, 8: int(T0) - 8 * 86400, 1: int(T0) - 86400}
        for retention, kept in ((None, {8, 1}), (30 * 86400, {8, 1}), (7 * 86400, {1})):
            with self.subTest(retention=retention):
                self.timeline.summaries.clear()
                for segment in ages.values():
                    self.assertTrue(self.timeline.add_summary(segment, "分页", self.timeline.revision))
                self.timeline.summaries.retention = lambda: retention
                self.timeline.summaries.expire(T0)
                self.assertEqual(self.timeline.summaries.summarized(), {ages[age] for age in kept})
                revision = self.timeline.revision
                self.timeline.summaries.expire(T0)
                self.assertEqual(self.timeline.revision, revision)

    def test_what_was_judged_before_a_kind_was_taken_back_is_stored_without_that_kind(self):
        text = {"target": {"role": "AXStaticText", "title": "账单", "value": "余额"}, "text": "再见", "kind": "text_input"}
        for gone, shown in ((set(), ("账单", "余额", "再见", "+ AXButton Run")), ({"typed_text"}, ("账单", None, None, "+ AXButton Run")),
                            ({"window_text"}, (None, "余额", "再见", None)), ({"agent_sessions"}, ("账单", "余额", "再见", "+ AXButton Run"))):
            with self.subTest(gone=gone):
                self.timeline.clear()
                self.now += 1
                self.assertEqual(self.timeline.ingest([row(self.now, **text)], lambda: gone), 1)
                [r] = self.timeline.records(int(T0) + 3000 // 600 * 600)
                self.assertEqual((r["target"]["title"], r["target"]["value"], r["text"], r["tree"] and r["tree"]["text"]), shown)

    def test_a_file_with_a_damaged_page_starts_over_empty(self):
        path = self.root / "damaged.sqlite"
        timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
        timeline.ingest([row(self.now - n, window_title="x" * 400) for n in range(200)])
        timeline.close()
        data = path.read_bytes()
        path.write_bytes(data[:3 * 4096] + b"\xff" * (len(data) - 3 * 4096))
        timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        self.assertEqual(timeline.ingest([row(self.now)]), 1)
        self.assertEqual(timeline.db.execute("SELECT COUNT(*) FROM timeline").fetchone()[0], 1)

    def test_opening_the_timeline_drops_no_record_and_reads_no_other_file(self):
        path = self.root / "sound.sqlite"
        timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
        timeline.ingest([row(self.now), row(self.now - KEEP_S + 60)])
        timeline.close()
        damaged = sqlite3.DatabaseError("database disk image is malformed")
        damaged.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
        summaries = MagicMock(summarized=MagicMock(side_effect=damaged))
        timeline = Timeline(path, self.timeline.blacklist, summaries, clock=lambda: self.now + 120)
        self.addCleanup(timeline.close)
        self.assertEqual(timeline.db.execute("SELECT COUNT(*) FROM timeline").fetchone()[0], 2)

    def test_clear_typed_text_leaves_the_rest_of_the_record(self):
        self.timeline.ingest([row(T0 + 1, text="你好", value_len=2)])
        self.assertEqual(self.timeline.clear_typed_text(dry=True), 1)
        self.timeline.clear_typed_text()
        [r] = self.timeline.records(int(T0))
        self.assertEqual((r["text"], r["value_len"], r["target"]["value"], r["target"]["title"]), (None, 2, None, "Run"))
        self.assertEqual(r["tree"], {"mode": "diff", "text": "+ AXButton Run"})

    def test_what_a_clear_a_reader_blocked_removes_leaves_the_disk_once_the_reader_goes(self):
        marker = "TIMELINE-MARKER-" + "93b4e1" * 6
        target = {**row(0)["target"], "value": marker}
        clears = {"clear": lambda t: t.clear(), "delete_hidden": lambda t: t.delete_hidden(lambda window: True),
                  "clear_typed_text": lambda t: t.clear_typed_text(), "clear_screen": lambda t: t.clear_screen()}
        records = {"clear": {"window_title": marker}, "delete_hidden": {"window_title": marker},
                   "clear_typed_text": {"kind": "type", "text": marker, "target": target},
                   "clear_screen": {"window_title": marker, "tree": {"mode": "full", "text": marker}}}
        for name, clear in clears.items():
            with self.subTest(name):
                path = self.root / f"{name}.sqlite"
                timeline = support.open_timeline(self, path, self.timeline.blacklist, clock=lambda: self.now)
                timeline.db.execute("PRAGMA busy_timeout=50")
                timeline.ingest([row(self.now - 5, **records[name])])
                reader = sqlite3.connect(path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM timeline").fetchone()  # its snapshot holds the marker
                clear(timeline)
                wal = Path(f"{path}-wal")
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                truncate_owed()  # as the daemon does each minute
                self.assertFalse(marker.encode() in (wal.read_bytes() if wal.exists() else b""), "left in the -wal")
                self.assertFalse(marker.encode() in path.read_bytes(), "left in the main file")


class TimelineServerTest(unittest.TestCase):
    request = support.request

    def setUp(self):
        support.enable_plugins(self, "screen_awareness")
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", UI)
        support.give_stores(self, self.server, state)
        self.server.character_agent = KernelLines(self.server)
        self.server.clock = clock
        blacklist = Blacklist(state / "blacklist.json")
        self.server.attention = AttentionStore(state / "attention.sqlite", blacklist, clock=clock)
        self.addCleanup(self.server.attention.close)
        support.open_timeline(self, state / "timeline.sqlite", blacklist, self.server, clock=clock)
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.tmp.cleanup()

    def record(self, ago=0.0, **extra):
        return {"ts": self.now - ago, "kind": "text_input", "app": "Code", "bundle_id": "x.Code", "pid": 1,
                "window_id": 9, "window_title": "server.py", "url_host": None,
                "target": {"role": "AXTextArea", "subrole": None, "title": "编辑器", "description": None,
                           "identifier": "editor", "value": "写一半"},
                "keys": None, "text": "写一半", "tree": {"mode": "full", "text": "AXWindow server.py"}, **extra}

    def post(self, *records):
        return self.request("POST", "/context/timeline", {"records": list(records)})

    def save(self, **settings):
        path = Path(self.tmp.name) / "config.json"
        path.write_text(json.dumps(settings), encoding="utf-8")
        self.server.privacy_config = str(path)

    def share_screen_text(self):
        self.server.capture.share_text = True
        self.save(share_screen_text=True, share_typed_text=True)

    def secure_input(self, on):
        front = {"app": "Code", "bundle_id": "x.Code", "pid": 1, "window_id": 9, "title": "server.py"}
        self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0.0, "window": {
            "front": front, "mouse": None, "secure_input": on}})[0], 200)

    def stored(self):
        timeline = self.server.timeline
        return [r for s in timeline.segments() for r in timeline.records(s["segment"])]

    def test_the_files_shrink_after_many_rows_were_deleted_a_part_of_it_each_minute(self):
        databases = {path_of(store.db): store.db for store in self.server.seen_stores.values()}
        self.assertEqual(sorted(Path(path).stem for path in databases), ["activity", "agentd", "attention", "timeline"])
        for db in databases.values():
            db.execute("CREATE TABLE many (text)")
            with db:
                db.executemany("INSERT INTO many VALUES (zeroblob(4000))", [()] * 1500)
            db.truncate_wal()
        full = {path: Path(path).stat().st_size for path in databases}
        for db in databases.values():
            with db:
                db.execute("DELETE FROM many")
        self.server._expire()
        left = {path: db.execute("PRAGMA freelist_count").fetchone()[0] for path, db in databases.items()}
        for _ in range(6):
            self.server._expire()
        for path, size in full.items():
            with self.subTest(Path(path).name):
                self.assertGreater(left[path], 900)  # writers wait for what one turn gives back
                self.assertLess(Path(path).stat().st_size, size - 1400 * 4096)

    def test_the_c6_sample_is_accepted(self):
        sample = json.loads(FIXTURE.read_text(encoding="utf-8"))
        for i, item in enumerate(sample["records"]):
            item["ts"] = self.now - len(sample["records"]) + i
        self.assertEqual(self.request("POST", "/context/timeline", sample),
                         (200, {"stored": len(sample["records"]), "dropped": 0}))

    def test_records_from_an_ended_pause_are_dropped(self):
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True})[0], 200)
        self.now += 10
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False})[0], 200)
        self.now += 10
        self.assertEqual(self.post(self.record(15), self.record()), (200, {"stored": 1, "dropped": 1}))

    def test_without_share_screen_text_only_the_input_is_stored_and_shown_to_nobody_as_an_action(self):
        self.server.share_typed_text = True
        shown = {"app": "Code", "tree": {"mode": "full", "text": "AXWindow server.py"}}
        for settings in ({"share_screen_text": False}, {}):
            with self.subTest(settings=settings):
                self.save(share_typed_text=True, **settings)
                self.server.timeline.clear()
                self.now += 1
                self.assertEqual(self.post(self.record(kind="click", target={"role": "AXButton", "title": "Pay"}, **shown),
                                           self.record(kind="window", **shown), self.record(kind="shortcut", keys="cmd+s"),
                                           self.record(kind="focus", doc="/w/server.py", text=None), self.record(value_len=3)),
                                 (200, {"stored": 2, "dropped": 3}))
                rows = self.server.timeline.db.execute("SELECT kind, window_title, doc, text, tree_text, value_len FROM timeline ORDER BY id").fetchall()
                self.assertEqual(rows, [("focus", None, None, None, None, None), ("text_input", None, None, "写一半", None, 3)])
                self.assertIsNone(self.server.timeline.now()["app"])

    def test_one_typed_sentence_is_stored_once_and_goes_with_the_last_fifteen_minutes_and_an_older_one_stays(self):
        self.server.share_typed_text = True
        sentence = "ONE-SENTENCE-" + "5b1e" * 6
        self.save(share_typed_text=True, share_screen_text=True)
        self.server.timeline.ingest([typed(self.now - 1800, "older")])
        self.assertEqual(self.post(typed(self.now, sentence, target={"role": "AXTextArea", "value": None})), (200, {"stored": 1, "dropped": 0}))

        def copies():
            state = Path(self.tmp.name)
            for path in state.glob("*.sqlite"):
                db = sqlite3.connect(path)
                db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                db.close()
            return sum(path.read_bytes().count(sentence.encode()) for path in state.rglob("*") if path.is_file())
        self.assertEqual(copies(), 1)
        self.assertEqual(self.request("DELETE", "/observation?range=15m")[0], 200)
        self.assertEqual((copies(), [r["text"] for r in self.stored()]), (0, ["older"]))

    def test_secure_input_keeps_no_text_value_or_tree(self):
        self.server.share_typed_text = True
        self.secure_input(True)
        self.share_screen_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        [stored] = self.stored()
        self.assertEqual((stored["tree"], stored["text"], stored["target"]["value"]), (None, None, None))

    def test_without_typed_text_text_and_value_go_and_the_tree_stays(self):
        self.share_screen_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        [stored] = self.stored()
        self.assertEqual((stored["text"], stored["target"]["value"], stored["target"]["title"]), (None, None, "编辑器"))
        self.assertEqual(stored["tree"], {"mode": "full", "text": "AXWindow server.py"})

    def test_revoking_one_kind_drops_every_record(self):
        self.server.share_screen_text = self.server.share_typed_text = True
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        self.server.share_typed_text = False
        self.server.sync_privacy()
        self.assertEqual(self.stored(), [])

    def test_clear_screen_leaves_only_what_was_typed_and_nothing_shown_around_it(self):
        self.server.share_typed_text = True
        self.share_screen_text()
        self.assertEqual(self.post(self.record(kind="window", target=None, text=None, tree=None), self.record(kind="click", text=None),
                                   self.record(kind="shortcut", keys="cmd+s", target=None, text=None, tree=None), self.record()),
                         (200, {"stored": 4, "dropped": 0}))
        self.server.timeline.clear_screen()
        [stored] = self.stored()
        self.assertEqual((stored["kind"], stored["text"], stored["target"]["title"], stored["tree"]), ("text_input", "写一半", None, None))
        self.assertEqual(self.server.timeline.db.execute("SELECT app, window_title, url_host FROM timeline").fetchall(), [("Code", None, None)])
        self.assertEqual([a["kind"] for a in self.server.timeline.now()["actions"]], ["text_input"])

    def test_startup_drops_the_kept_trees_only_without_window_text(self):
        from daemon.start_observation import startup_privacy
        timeline = self.server.timeline
        record = self.record()
        timeline.ingest([{**record, "text": None, "target": {**record["target"], "value": None}}])
        [segment] = [s["segment"] for s in timeline.segments()]
        self.share_screen_text()
        self.server.share_screen_text = True
        timeline.add_summary(segment, "screen", timeline.revision)
        startup_privacy(self.server)
        [stored] = self.stored()
        self.assertEqual(stored["tree"], {"mode": "full", "text": "AXWindow server.py"})
        self.assertEqual(timeline.summaries.summarized(), {segment})
        self.save(share_screen_text=False, share_typed_text=True)
        startup_privacy(self.server)
        self.assertEqual(self.stored(), [])
        self.assertEqual(timeline.summaries.summarized(), set())
