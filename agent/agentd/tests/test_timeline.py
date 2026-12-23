"""observation.timeline.Timeline and POST /context/timeline."""
import json
import sqlite3
from pathlib import Path
import sys
import tempfile
import time
import types
import unittest

import support
from support import UI, deny_blacklist
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import DEFAULTS, Blacklist, entry_hides  # noqa: E402
from observation.timeline import KEEP_S, SCHEMA_VERSION, Timeline  # noqa: E402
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
        self.timeline = self.open(Blacklist(deny_blacklist(self.root / "blacklist.json")))

    def tearDown(self):
        self.tmp.cleanup()

    def open(self, blacklist):
        timeline = Timeline(self.root / "timeline.sqlite", blacklist, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        return timeline

    def test_a_file_of_another_schema_version_starts_over(self):
        path = self.root / "old.sqlite"
        db = sqlite3.connect(str(path))
        db.execute("CREATE VIRTUAL TABLE summaries USING fts5(text, screen UNINDEXED, typed UNINDEXED, tokenize='unicode61')")
        db.execute("INSERT INTO summaries (rowid, text, screen, typed) VALUES (?, '旧摘要', 0, 0)", (int(T0),))
        db.execute("CREATE TABLE now (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)")
        db.execute("INSERT INTO now VALUES (1, ?)", (json.dumps({"app": "Code", "since": T0, "actions": []}),))
        db.commit()
        db.close()
        timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        self.assertEqual(timeline.db.execute("PRAGMA user_version").fetchone()[0], SCHEMA_VERSION)
        self.assertEqual(timeline.summaries(), [])
        self.assertIsNone(timeline.now()["app"])
        self.assertEqual(timeline.delete_hidden(lambda window: False), 0)

    def test_a_cleared_span_takes_no_late_record(self):
        self.timeline.clear(since=T0)
        self.assertEqual(self.timeline.ingest([row(self.now - 1), row(self.now + 1)]), 1)

    def test_a_first_record_without_app_or_window_starts_a_window_that_expires(self):
        self.timeline.ingest([row(T0 + 1, app=None, bundle_id=None, window_id=None)])
        self.timeline.expire(self.now)
        reopened = self.open(self.timeline.blacklist)
        self.assertEqual(reopened.state["since"], T0 + 1)
        self.assertEqual(reopened.now()["window"], "server.py")
        reopened.expire(T0 + 1 + KEEP_S + 1)
        self.assertEqual(reopened.segments(), [])
        self.assertIsNone(json.loads(reopened.db.execute("SELECT state FROM now").fetchone()[0])["window"])

    def test_a_stored_window_without_since_goes_at_startup(self):
        self.timeline.ingest([row(T0 + 1)])
        state = {**self.timeline.state, "since": None}
        self.timeline.db.execute("UPDATE now SET state = ?", (json.dumps(state),))
        self.timeline.db.commit()
        reopened = self.open(self.timeline.blacklist)
        self.assertIsNone(reopened.state["window"])
        self.assertIsNone(reopened.state["window_src"])

    def test_deny_mode_drops_blacklisted_apps(self):
        stored = self.timeline.ingest([row(T0 + 1, bundle_id="com.1password.1password"),
                                       row(T0 + 2, app="WeChat", bundle_id="com.tencent.xinWeChat", url_host=None),
                                       row(T0 + 3)])
        self.assertEqual(stored, 1)
        self.assertEqual([r["bundle_id"] for r in self.timeline.records(int(T0))], ["x.Code"])

    def test_allow_mode_keeps_only_allowed_apps(self):
        path = self.root / "allow.json"
        path.write_text(json.dumps({**DEFAULTS, "mode": "allow", "allow": {"bundle_ids": ["x.Code"], "app_names": [], "domains": []}}),
                        encoding="utf-8")
        timeline = Timeline(self.root / "allow.sqlite", Blacklist(path), clock=lambda: self.now)
        self.addCleanup(timeline.close)
        self.assertEqual(timeline.ingest([row(T0 + 1), row(T0 + 2, app="Notes", bundle_id="com.apple.Notes")]), 1)
        self.assertEqual([r["app"] for r in timeline.records(int(T0))], ["Code"])

    def summarize_then_expire(self):
        """A summary of a "server.py" window and, more than an hour later, one of a "网银登录" window; their records
        then expire, as records do a day on. Returns their segments."""
        plain, bank = int(T0) - 7 * 600, int(T0)
        self.timeline.ingest([row(plain + 1), row(bank + 1, window_title="网银登录")])
        self.timeline.add_summary(plain, "codeMarker", self.timeline.revision)
        self.timeline.add_summary(bank, "bankMarker", self.timeline.revision)
        self.timeline.expire(self.now + KEEP_S)
        self.assertEqual(self.timeline.segments(), [])
        return plain, bank

    def test_a_title_rule_added_later_drops_the_summaries_of_its_window(self):
        plain, bank = self.summarize_then_expire()
        self.timeline.blacklist.add("title_patterns", "网银")
        self.assertEqual(self.timeline.delete_hidden(lambda w: entry_hides("title_patterns", "网银", w)), 0)
        self.assertEqual(self.timeline.summarized(), {plain})

    def test_a_title_rule_added_later_drops_the_summaries_that_read_its_window_and_keeps_the_later_ones(self):
        bank = int(T0)
        after, later = bank + 600, bank + 8 * 600  # after reads bank's summary; later reads neither
        for expired in (False, True):
            with self.subTest(expired=expired):
                timeline = Timeline(self.root / f"{expired}.sqlite", Blacklist(deny_blacklist(self.root / f"{expired}.json")),
                                    clock=lambda: self.now)
                self.addCleanup(timeline.close)
                timeline.ingest([row(bank + 1, window_title="网银登录"), row(after + 1), row(later + 1)])
                for segment in (bank, after, later):
                    timeline.add_summary(segment, f"marker{segment}", timeline.revision)
                if expired:
                    timeline.expire(self.now + KEEP_S)
                timeline.blacklist.add("title_patterns", "网银")
                timeline.delete_hidden(lambda w: entry_hides("title_patterns", "网银", w))
                self.assertEqual(timeline.summarized(), {later})
                self.assertEqual(timeline.search_summaries(f"marker{after}"), [])

    def test_a_title_rule_added_later_hides_the_summaries_of_its_window(self):
        plain, bank = self.summarize_then_expire()
        self.timeline.blacklist.add("title_patterns", "网银")
        self.assertEqual(self.timeline.search_summaries("bankMarker"), [])
        self.assertEqual(self.timeline.search_summaries("codeMarker"), [{"segment": plain, "text": "codeMarker"}])
        self.assertEqual(self.timeline.summaries_in(plain, bank + 600), [{"segment": plain, "text": "codeMarker"}])

    def test_a_summary_whose_records_expire_during_the_call_still_goes_with_them(self):
        """A title rule or a revoked consent reaches a summary whether or not its records expired while it was made."""
        bank = int(T0)
        actions = {"title rule": lambda t: (t.blacklist.add("title_patterns", "网银"),
                                            t.delete_hidden(lambda w: entry_hides("title_patterns", "网银", w))),
                   "typed text": lambda t: t.clear_typed_text(), "window text": lambda t: t.clear_trees()}
        for expired in (False, True):
            for name, act in actions.items():
                with self.subTest(expired=expired, action=name):
                    tag = f"{name}-{expired}"
                    timeline = Timeline(self.root / f"{tag}.sqlite",
                                        Blacklist(deny_blacklist(self.root / f"{tag}.json")), clock=lambda: self.now)
                    self.addCleanup(timeline.close)
                    timeline.ingest([row(bank + 1, window_title="网银登录")])
                    revision = timeline.revision  # the records are read and the model is called
                    if expired:
                        timeline.expire(self.now + KEEP_S)
                    timeline.add_summary(bank, "bankMarker", revision)
                    act(timeline)
                    self.assertEqual(timeline.search_summaries("bankMarker"), [])
                    self.assertEqual(timeline.summarized(), set())

    def test_clear_typed_text_and_a_stale_generation_drop_the_text(self):
        generation = self.timeline.typed_generation
        self.timeline.ingest([row(T0 + 1, text="你好")])
        self.assertEqual(self.timeline.clear_typed_text(dry=True), 1)
        self.timeline.clear_typed_text()
        self.timeline.ingest([row(T0 + 2, text="再见")], typed_generation=generation)
        records = self.timeline.records(int(T0))
        self.assertEqual([(r["text"], r["target"]["value"]) for r in records], [(None, None), (None, None)])
        self.assertEqual(records[0]["target"]["title"], "Run")
        self.assertEqual(records[0]["tree"], {"mode": "diff", "text": "+ AXButton Run"})

    def test_cleared_typed_text_is_left_in_neither_the_wal_nor_the_main_file(self):
        target = {**row(0)["target"], "value": "SECRET-VALUE-42"}
        self.timeline.ingest([row(self.now - 5, kind="type", text="SECRET-TYPED-42", target=target)])
        self.timeline.db.execute("PRAGMA wal_checkpoint(PASSIVE)")
        self.timeline.clear_typed_text()
        wal = self.root / "timeline.sqlite-wal"
        for data in (wal.read_bytes() if wal.exists() else b"", (self.root / "timeline.sqlite").read_bytes()):
            self.assertNotIn(b"SECRET-TYPED-42", data)
            self.assertNotIn(b"SECRET-VALUE-42", data)

    def test_what_a_clear_a_reader_blocked_removes_leaves_the_disk_once_the_reader_goes(self):
        marker = "TIMELINE-MARKER-" + "93b4e1" * 6
        target = {**row(0)["target"], "value": marker}
        clears = {"clear": lambda t: t.clear(), "delete_hidden": lambda t: t.delete_hidden(lambda window: True),
                  "clear_typed_text": lambda t: t.clear_typed_text(), "clear_trees": lambda t: t.clear_trees()}
        records = {"clear": {"window_title": marker}, "delete_hidden": {"window_title": marker},
                   "clear_typed_text": {"kind": "type", "text": marker, "target": target},
                   "clear_trees": {"tree": {"mode": "full", "text": marker}}}
        for name, clear in clears.items():
            with self.subTest(name):
                path = self.root / f"{name}.sqlite"
                timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
                self.addCleanup(timeline.close)
                timeline.db.execute("PRAGMA busy_timeout=50")
                timeline.ingest([row(self.now - 5, **records[name])])
                reader = sqlite3.connect(path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM timeline").fetchone()  # its snapshot holds the marker
                clear(timeline)
                wal = Path(f"{path}-wal")
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                timeline.db._idle_checkpoint()  # what the checkpoint thread runs once the retry falls due
                self.assertFalse(marker.encode() in (wal.read_bytes() if wal.exists() else b""), "left in the -wal")
                self.assertFalse(marker.encode() in path.read_bytes(), "left in the main file")

    def test_a_failed_batch_leaves_no_row(self):
        with self.assertRaises(OverflowError):
            self.timeline.ingest([row(T0 + 1), row(T0 + 2, pid=2 ** 63)])
        self.assertEqual(self.timeline.segments(), [])
        self.timeline.ingest([row(T0 + 3)])
        self.assertEqual([r["ts"] for r in self.timeline.records(int(T0))], [T0 + 3])


class TimelineServerTest(unittest.TestCase):
    request = support.request

    def setUp(self):
        support.enable_plugins(self, "screen_awareness")
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", UI)
        self.server.clock = clock
        blacklist = Blacklist(deny_blacklist(state / "blacklist.json"))
        self.server.attention = AttentionStore(state / "attention.sqlite", blacklist, clock=clock)
        self.addCleanup(self.server.attention.close)
        self.server.timeline = Timeline(state / "timeline.sqlite", blacklist, clock=clock)
        self.addCleanup(self.server.timeline.close)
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

    def share_window_text(self, level="window"):
        self.server.capture = types.SimpleNamespace(share_text=True, vision=None, tick=lambda: None)
        self.save(share_window_text=True, screen_context_level=level, share_typed_text=True, share_actions=True)

    def secure_input(self, on):
        front = {"app": "Code", "bundle_id": "x.Code", "pid": 1, "window_id": 9, "title": "server.py"}
        self.assertEqual(self.request("POST", "/context/attention", {"ts": self.now, "front": front, "mouse": None,
                                                                     "idle_s": 0.0, "secure_input": on})[0], 200)

    def stored(self):
        timeline = self.server.timeline
        return [r for s in timeline.segments() for r in timeline.records(s["segment"])]

    def test_the_c6_sample_is_accepted(self):
        sample = json.loads(FIXTURE.read_text(encoding="utf-8"))
        for i, item in enumerate(sample["records"]):
            item["ts"] = self.now - len(sample["records"]) + i
        self.assertEqual(self.request("POST", "/context/timeline", sample),
                         (200, {"stored": len(sample["records"]), "dropped": 0}))

    def test_records_from_an_ended_pause_are_dropped(self):
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 1})[0], 200)
        self.now += 10
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0})[0], 200)
        self.now += 10
        self.assertEqual(self.post(self.record(15), self.record()), (200, {"stored": 1, "dropped": 1}))

    def test_without_share_actions_nothing_is_stored(self):
        for settings in ({"share_actions": False}, {}):
            with self.subTest(settings=settings):
                self.save(share_window_text=True, screen_context_level="window", **settings)
                self.assertEqual(self.post(self.record()), (200, {"paused": True}))
                self.assertEqual(self.stored(), [])

    def test_records_checked_while_share_actions_turns_off_are_not_stored(self):
        self.save(share_actions=True)
        secure = self.server.attention.secure_input

        def turned_off():
            self.save(share_actions=False)
            return secure()
        self.server.attention.secure_input = turned_off
        self.assertEqual(self.post(self.record()), (200, {"paused": True}))
        self.assertEqual(self.stored(), [])
        self.server.attention.secure_input = secure
        self.save(share_actions=True)
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))

    def test_secure_input_keeps_no_text_value_or_tree(self):
        self.server.share_typed_text = True
        self.secure_input(True)
        self.share_window_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        [stored] = self.stored()
        self.assertEqual((stored["tree"], stored["text"], stored["target"]["value"]), (None, None, None))

    def test_records_hidden_by_a_later_rule_are_not_read(self):
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        self.server.timeline.blacklist.add("bundle_ids", "x.Code")
        self.assertEqual(self.stored(), [])

    def test_without_typed_text_text_and_value_go_and_the_tree_stays(self):
        self.share_window_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        [stored] = self.stored()
        self.assertEqual((stored["text"], stored["target"]["value"], stored["target"]["title"]), (None, None, "编辑器"))
        self.assertEqual(stored["tree"], {"mode": "full", "text": "AXWindow server.py"})

    def test_revoking_typed_text_drops_the_kept_text(self):
        self.server.share_typed_text = True
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        self.server.share_typed_text = False
        self.server.sync_privacy()
        [stored] = self.stored()
        self.assertEqual((stored["text"], stored["target"]["value"]), (None, None))

    def test_typed_text_reaches_the_model_only_while_config_json_reads_with_it_shared(self):
        self.server.share_typed_text = True
        shared = json.dumps({"share_typed_text": True, "share_actions": True})
        self.save(share_typed_text=True, share_actions=True)
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        config = Path(self.tmp.name) / "config.json"
        for text, shown in ((shared, True), ("{", False), (shared, True)):
            with self.subTest(config=text):
                config.write_text(text, encoding="utf-8")
                self.assertEqual('"写一半"' in self.server._attention_context(), shown)

    def test_revoking_window_text_drops_the_kept_trees(self):
        self.share_window_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        self.server.capture = None
        self.server.sync_privacy()
        [stored] = self.stored()
        self.assertIsNone(stored["tree"])

    def test_startup_drops_the_kept_trees_only_without_window_text(self):
        from daemon.main import startup_privacy
        timeline = self.server.timeline
        record = self.record()
        timeline.ingest([{**record, "text": None, "target": {**record["target"], "value": None}}])
        [segment] = [s["segment"] for s in timeline.segments()]
        timeline.add_summary(segment, "screen", timeline.revision)
        self.share_window_text("focused")
        startup_privacy(self.server)
        [stored] = self.stored()
        self.assertEqual(stored["tree"], {"mode": "full", "text": "AXWindow server.py"})
        self.assertEqual(timeline.summarized(), {segment})
        self.server.capture = None
        startup_privacy(self.server)
        [stored] = self.stored()
        self.assertIsNone(stored["tree"])
        self.assertEqual(timeline.summarized(), set())

    def test_a_blacklist_entry_with_delete_existing_takes_its_records(self):
        self.assertEqual(self.post(self.record(1), self.record(app="Notes", bundle_id="com.apple.Notes")),
                         (200, {"stored": 2, "dropped": 0}))
        self.assertEqual(self.request("POST", "/blacklist", {"field": "app_names", "value": "Notes",
                                                             "delete_existing": True})[0], 200)
        self.assertEqual([r["app"] for r in self.stored()], ["Code"])


if __name__ == "__main__":
    unittest.main()
