from datetime import datetime
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra import plugins  # noqa: E402
from observation.attention import AFK_AFTER, AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402

T0 = 1792300000.0
SAFARI = {"app": "Safari", "bundle_id": "com.apple.Safari", "pid": 10, "window_id": 1, "title": "新闻"}
CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2, "title": "server.py"}


def attention_context(attention):
    """The context rows of an AttentionStore, oldest first."""
    with attention.lock:
        rows = attention.db.execute("SELECT ts, kind, url_host, title, text FROM context ORDER BY ts").fetchall()
    return [dict(zip(("ts", "kind", "url_host", "title", "text"), row)) for row in rows]


def beat(ts, front, idle=0.0, mouse=None, **extra):
    return {"ts": ts, "front": front, "mouse": mouse, "idle_s": idle, "locked": False, "asleep": False,
            "focus_role": None, "secure_input": False, **extra}


class AttentionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.store = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                    Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), clock=lambda: self.now)
        self.addCleanup(self.store.close)

    def feed(self, start, seconds, front, step=1.0, **kw):
        t = start
        while t <= start + seconds:
            self.now = t
            self.store.ingest(beat(t, front, **kw))
            t += step

    def items(self, by="app", since=T0 - 1, until=None):
        return {i["key"]: i["seconds"] for i in self.store.summary(since, until or self.now + 1, by)["items"]}

    def test_out_of_order_heartbeat_is_ignored(self):
        self.feed(T0, 5, SAFARI)
        self.store.ingest(beat(T0 + 2, CODE))
        self.assertEqual([e["data"]["app"] for e in self.store.events("window")], ["Safari"])

    def test_afk_time_is_not_active_and_is_backdated_to_last_input(self):
        self.feed(T0, 20, SAFARI)
        # No input after T0 + 20: idle grows until it crosses the AFK threshold.
        t = T0 + 21
        while t <= T0 + 20 + AFK_AFTER + 30:
            self.now = t
            self.store.ingest(beat(t, SAFARI, idle=t - (T0 + 20)))
            t += 1
        summary = self.store.summary(T0 - 1, self.now + 1, "app")
        self.assertAlmostEqual(summary["active_s"], 20.0, delta=1.0)
        self.assertGreater(summary["afk_s"], AFK_AFTER)
        # Once AFK is seen, the time since the last input counts as AFK too.
        self.assertLessEqual(self.items()["Safari"], 21.0)

    def test_locked_screen_is_afk(self):
        self.feed(T0, 10, SAFARI)
        self.feed(T0 + 11, 10, SAFARI, locked=True)
        self.assertAlmostEqual(self.items()["Safari"], 10.0, delta=1.0)

    def test_focus_snapshot_uses_observed_time_and_expires(self):
        self.feed(T0, 6, SAFARI)
        snapshot = self.store.focus_snapshot()
        self.assertEqual(snapshot["focus"]["app"], "Safari")
        self.assertLessEqual(snapshot["observed_at"], self.now)
        self.now += 120
        self.assertIsNone(self.store.focus_snapshot())

    def test_her_own_window_stays_hidden_and_marked_own(self):
        self.feed(T0, 6, {"app": "<hidden>", "own": True})
        self.assertEqual(self.store.focus(), {"app": "<hidden>", "own": True})
        self.feed(T0 + 7, 6, {"app": "<hidden>", "own": "yes"})
        self.assertEqual(self.store.focus(), {"app": "<hidden>"})
        self.feed(T0 + 14, 6, {**SAFARI, "own": True})  # only a hidden window can be hers
        self.assertNotIn("own", self.store.focus())

    def test_secure_input_drops_the_title(self):
        self.feed(T0, 3, SAFARI, secure_input=True)
        [event] = self.store.events("window")
        self.assertNotIn("title", event["data"])
        self.assertEqual(event["data"]["app"], "Safari")

    def test_blacklisted_window_is_hidden_on_receive(self):
        keychain = {"app": "Keychain Access", "bundle_id": "com.apple.keychainaccess", "title": "login"}
        self.feed(T0, 3, keychain)
        [event] = self.store.events("window")
        self.assertEqual(event["data"], {"app": "<hidden>"})

    def test_domain_summary_uses_url_host_and_hides_blacklisted_hosts(self):
        self.feed(T0, 5, {**SAFARI, "url_host": "github.com"})
        self.feed(T0 + 6, 4, {**SAFARI, "window_id": 3, "title": "网银", "url_host": "mybank.icbc.com.cn"})
        self.feed(T0 + 11, 3, CODE)
        self.assertEqual(self.items("domain"), {"github.com": 6.0})
        self.assertEqual(self.store.events("window")[1]["data"], {"app": "<hidden>"})

    def test_app_and_title_summaries_leave_out_a_window_blacklisted_later(self):
        notes = {"app": "Notes", "bundle_id": "com.apple.Notes", "pid": 12, "window_id": 4, "title": "清单"}
        self.feed(T0, 5, SAFARI)
        self.feed(T0 + 6, 4, CODE)
        self.feed(T0 + 11, 3, notes)
        self.assertEqual(set(self.items("app")), {"Safari", "Code", "Notes"})
        self.store.blacklist.add("app_names", "Safari")
        self.assertEqual(set(self.items("app")), {"Code", "Notes"})
        self.assertEqual(set(self.items("title")), {"server.py", "清单"})
        self.store.blacklist.add("title_patterns", r"server\.py")
        self.assertEqual(set(self.items("app")), {"Notes"})
        self.assertEqual(set(self.items("title")), {"清单"})

    def test_current_window_reads_leave_out_a_window_blacklisted_later(self):
        self.feed(T0, 6, SAFARI)
        self.store.blacklist.add("title_patterns", r"server\.py")
        self.assertEqual(self.store.focus()["app"], "Safari")
        self.assertEqual(self.store.focus_snapshot()["focus"]["app"], "Safari")
        self.assertEqual(self.store.dwell()[2]["app"], "Safari")
        self.assertEqual(self.store.front_window("Safari"), 1)
        self.store.blacklist.add("title_patterns", "新闻")
        self.assertIsNone(self.store.focus())
        self.assertIsNone(self.store.focus_snapshot())
        self.assertIsNone(self.store.dwell())
        self.assertIsNone(self.store.front_window("Safari"))

    def test_url_host_never_keeps_a_path(self):
        self.feed(T0, 3, {**SAFARI, "url_host": "github.com/me/secret"})
        self.assertIsNone(self.store.events("window")[0]["data"]["url_host"])

    def browse(self, ts, kind="heartbeat", **fields):
        self.now = ts
        self.store.ingest_browser({"type": kind, "ts": ts, "url_host": "github.com", "title": "PR",
                                   "audible": False, "visible": True, "tab_id": 1, "window_focused": True, **fields})

    def test_safari_window_never_borrows_chrome_extension_data(self):
        self.browse(T0)
        self.feed(T0, 10, {**SAFARI, "url_host": None})
        self.browse(T0 + 10)
        self.assertEqual(self.items("domain"), {})

    def test_windows_chrome_window_borrows_extension_hosts(self):
        self.browse(T0)
        self.feed(T0, 10, {"app": "Google Chrome", "bundle_id": "chrome.exe", "title": "PR", "url_host": None})
        self.browse(T0 + 10)
        self.assertEqual(self.items("domain"), {"github.com": 10.0})

    def test_blacklisted_host_is_hidden_and_its_text_dropped(self):
        self.browse(T0, url_host="mybank.icbc.com.cn", title="账户")
        self.browse(T0 + 1, "page", url_host="mybank.icbc.com.cn", text="余额 100")
        self.browse(T0 + 2, "selection", url_host="mybank.icbc.com.cn", text="100")
        self.assertEqual(self.store.events("browser")[0]["data"],
                         {"url_host": "<hidden>", "audible": False, "window_focused": False, "visible": False})
        self.assertEqual(attention_context(self.store), [])

    def test_page_text_is_dropped_while_secure_input_is_on(self):
        self.feed(T0, 1, SAFARI, secure_input=True)
        self.browse(T0 + 2, "page", text="密码框旁边的正文")
        self.browse(T0 + 3, "selection", text="选中")
        self.assertEqual(attention_context(self.store), [])
        # Control: the next heartbeat clears secure_input and text is kept again.
        self.feed(T0 + 4, 1, SAFARI)
        self.browse(T0 + 6, "selection", text="选中")
        self.assertEqual([c["text"] for c in attention_context(self.store)], ["选中"])

    def add_domain(self, host):
        path = Path(self.tmp.name) / "blacklist.json"
        policy = json.loads(path.read_text(encoding="utf-8"))
        path.write_text(json.dumps({**policy, "domains": policy["domains"] + [host]}), encoding="utf-8")

    def test_probe_selection_is_dropped_under_secure_input_or_a_new_blacklist(self):
        self.browse(T0, "selection", url_host="example.test", title="Synthetic", text="SYNTHETIC_SELECTION")
        self.browse(T0 + 1, url_host="example.test", title="Synthetic")
        self.assertEqual(self.store.latest_selection()["text"], "SYNTHETIC_SELECTION")  # control
        self.store.ingest(beat(T0 + 2, SAFARI, secure_input=True))
        self.assertIsNone(self.store.latest_selection())
        self.store.ingest(beat(T0 + 3, SAFARI))
        self.assertIsNone(self.store.latest_selection())  # resume needs a fresh sample
        self.browse(T0 + 3, url_host="example.test", title="Synthetic")
        self.browse(T0 + 3, "selection", url_host="example.test", title="Synthetic", text="SYNTHETIC_SELECTION")
        self.assertEqual(self.store.latest_selection()["text"], "SYNTHETIC_SELECTION")  # control
        self.add_domain("example.test")
        self.assertIsNone(self.store.latest_selection())

    def test_selection_belongs_to_its_tab(self):
        self.browse(T0, "selection", text="A 的选中", browser_session="S1", tab_id=1, document_id="D1")
        self.browse(T0 + 1, browser_session="S1", tab_id=1, document_id="D1")
        self.assertEqual(self.store.latest_selection()["text"], "A 的选中")  # control: still on tab A
        # Same host and title; tab B's document is not known yet.
        self.browse(T0 + 2, browser_session="S1", tab_id=2, document_id=None)
        self.assertIsNone(self.store.latest_selection())

    def test_page_text_belongs_to_its_revision(self):
        ids = {"browser_session": "S1", "tab_id": 1, "document_id": "D1"}
        self.browse(T0, "page", text="第一版", revision=1, **ids)
        self.browse(T0 + 1, revision=1, **ids)
        self.assertEqual(self.store.current_page()["text"], "第一版")  # control
        self.browse(T0 + 2, revision=2, **ids)  # same URL and title, content changed
        self.assertIsNone(self.store.current_page())
        self.browse(T0 + 3, "page", text="第二版", revision=2, **ids)
        self.assertEqual(self.store.current_page()["text"], "第二版")

    def test_a_browser_restart_drops_the_old_selection(self):
        self.browse(T0, "selection", text="选中", browser_session="S1", tab_id=1, document_id=None)
        self.browse(T0 + 1, browser_session="S1", tab_id=1, document_id=None)
        self.assertEqual(self.store.latest_selection()["text"], "选中")  # control
        self.browse(T0 + 2, browser_session="S2", tab_id=1, document_id=None)  # tab id reused
        self.assertIsNone(self.store.latest_selection())

    def test_unfocused_browser_stops_domain_time_and_withholds_context(self):
        chrome = {"app": "Google Chrome", "bundle_id": "com.google.Chrome", "title": "PR"}
        self.browse(T0)
        self.browse(T0 + 1, "page", text="old page")
        self.browse(T0 + 1, "selection", text="old selection")
        self.feed(T0, 30, chrome)
        self.browse(T0 + 10, window_focused=False, visible=False, audible=True)
        self.browse(T0 + 30, window_focused=False, visible=False, audible=True)
        self.assertIsNone(self.store.current_page())
        self.assertIsNone(self.store.latest_selection())
        self.assertEqual(self.items("domain"), {"github.com": 10.0})

    def test_sleep_blocks_inflight_text_and_requires_a_fresh_browser_heartbeat_after_wake(self):
        self.browse(T0)
        self.browse(T0 + 1, "page", text="before sleep")
        self.browse(T0 + 1, "selection", text="before sleep selection")
        self.feed(T0 + 2, 0, SAFARI, asleep=True)
        self.assertIsNone(self.store.current_page())
        self.assertIsNone(self.store.latest_selection())
        self.assertFalse(self.store.browser_summary(T0, self.now)["focused"])
        before = len(attention_context(self.store))
        self.browse(T0 + 3, "page", text="inflight while asleep")
        self.browse(T0 + 3, "selection", text="inflight while asleep selection")
        self.assertEqual(len(attention_context(self.store)), before)
        self.feed(T0 + 20, 0, SAFARI)
        self.browse(T0 + 4)  # pre-wake queued heartbeat must not reopen capture
        self.browse(T0 + 4, "page", text="queued before wake")
        self.assertIsNone(self.store.current_page())
        self.assertEqual(len(attention_context(self.store)), before)
        self.browse(T0 + 21)
        self.browse(T0 + 21, "page", text="fresh after wake")
        self.assertEqual(self.store.current_page()["text"], "fresh after wake")

    def metrics(self, ts, **extra):
        identity = {"browser_session": "S", "tab_id": 1, "document_id": "D", "revision": 1}
        payload = {"scroll_percent": 25, "max_scroll_percent": 60, "media": {
            "kind": "video", "state": "paused", "position_s": 42, "duration_s": 180,
            "playback_rate": 1.5, "muted": False}, "tab_count": 4, "audible_tab_count": 1}
        self.browse(ts, **identity)
        self.browse(ts + 0.1, "metrics", **{**identity, "metrics": payload, **extra})
        return payload

    def test_metrics_are_ui_only_ephemeral_and_do_not_store_urls_or_titles_in_public_data(self):
        payload = self.metrics(T0)
        summary = self.store.browser_summary(T0, self.now)
        self.assertEqual(summary["current"]["media"], payload["media"])
        self.assertEqual(summary["samples_received"], 1)
        self.assertNotIn("title", summary["current"])
        self.assertNotIn("document_id", summary["current"])
        self.assertEqual(attention_context(self.store), [])
        self.assertNotIn("scroll_percent", str(self.store.events("browser")))
        self.assertIsNone(self.store.browser_summary(T0, T0 + 16)["current"])

    def test_metrics_hidden_on_blur_secure_input_blacklist_and_clear(self):
        self.metrics(T0)
        self.browse(T0 + 1, window_focused=False)
        self.assertIsNone(self.store.browser_summary(T0, self.now)["current"])
        self.metrics(T0 + 2)
        self.feed(T0 + 3, 1, SAFARI, secure_input=True)
        self.assertIsNone(self.store.browser_summary(T0, self.now)["current"])
        self.feed(T0 + 5, 1, SAFARI)
        self.metrics(T0 + 7)
        self.store.blacklist.add("domains", "github.com")
        self.assertIsNone(self.store.browser_summary(T0, self.now)["current"])
        self.store.clear_tables()
        self.assertEqual(self.store.browser_summary(T0, self.now)["samples_received"], 0)

    def test_beats_and_browser_messages_from_before_a_clear_are_not_stored(self):
        self.now = T0 + 10
        self.store.clear_tables()
        self.store.ingest(beat(T0 + 9, SAFARI))
        self.store.ingest_browser({"type": "heartbeat", "ts": T0 + 9, "url_host": "github.com", "title": "PR"})
        self.store.ingest_browser({"type": "page", "ts": T0 + 9, "url_host": "github.com", "title": "PR", "text": "正文"})
        self.assertEqual((self.store.events("window"), self.store.events("browser"), attention_context(self.store)), ([], [], []))


class InputRingTest(unittest.TestCase):
    """Input counts, mic apps and front audio stay in a 300 s memory ring, never in SQLite."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.path = Path(self.tmp.name) / "attention.sqlite"
        self.store = AttentionStore(self.path, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")),
                                    clock=lambda: self.now)
        self.addCleanup(self.store.close)

    def sensed(self, ts):
        self.now = ts
        self.store.ingest(beat(ts, {**CODE, "category": "public.app-category.developer-tools"},
                               input={"keys_10s": 31, "key_idle_s": 0.4, "moves_10s": 7},
                               front_audio_out=True))

    def test_input_never_reaches_sqlite(self):
        for i in range(3):
            self.sensed(T0 + i)
        self.assertEqual(self.store.inputs(300)[-1],
                         {"ts": T0 + 2, "input": {"keys_10s": 31, "key_idle_s": 0.4, "moves_10s": 7},
                          "front_audio_out": True,
                          "category": "public.app-category.developer-tools"})
        self.store.close()
        db = sqlite3.connect(str(self.path))
        self.addCleanup(db.close)
        stored = json.dumps([db.execute(f"SELECT * FROM {t}").fetchall() for t in ("events", "context")])
        # the declared category stays in the ring; only the app category it resolves to is kept
        for word in ("keys_10s", "key_idle_s", "moves_10s", "input", "front_audio_out", "app-category", "developer-tools"):
            self.assertNotIn(word, stored)
        self.assertIn("server.py", stored)
        self.store = AttentionStore(self.path, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")))
        self.addCleanup(self.store.close)
        self.assertEqual(self.store.inputs(300), [])


def raw(ts, kind="value", **extra):
    return {"ts": ts, "kind": kind, "app": "Code", "bundle_id": "com.microsoft.VSCode", "window": "server.py",
            "url_host": None, "doc": "/w/server.py", "role": "AXTextArea", "subrole": None, "label": "编辑器",
            "value": "写一半的句子", "value_len": 6, "shrink": 0, "edits": 1, **extra}


class RawEventsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.blacklist = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.store = AttentionStore(Path(self.tmp.name) / "attention.sqlite", self.blacklist, clock=lambda: self.now)
        self.addCleanup(self.store.close)

    def rows(self):
        return self.store.db.execute("SELECT ts, kind, value FROM events_raw ORDER BY ts, id").fetchall()

    def test_blacklisted_events_are_dropped_on_ingest(self):
        events = [raw(T0, bundle_id="com.1password.1password"), raw(T0, app="<hidden>"),
                  raw(T0, url_host="pay.paypal.com"), raw(T0 + 1)]
        self.assertEqual(self.store.ingest_events(events), (1, 3))
        self.assertEqual(self.rows(), [(T0 + 1, "value", "写一半的句子")])

    def test_clear_typed_text_drops_values_only(self):
        self.store.ingest_events([raw(T0), raw(T0 + 1, "prompt", app="claude", value="帮我看看")])
        self.store.clear_typed_text()
        row, prompt = self.store.recent_events(T0)
        self.assertEqual((row["kind"], row["value"], row["value_len"], row["label"]), ("value", None, 6, "编辑器"))
        self.assertEqual((prompt["kind"], prompt["value"]), ("prompt", None))

    def test_a_batch_checked_before_clear_typed_text_keeps_no_text(self):
        generation = self.store.typed_generation
        self.store.clear_typed_text()
        events = [raw(T0), raw(T0 + 1, "prompt", app="claude", value="帮我看看")]
        self.assertEqual(self.store.ingest_events(events, typed_generation=generation), (2, 0))
        self.assertEqual(self.rows(), [(T0, "value", None), (T0 + 1, "prompt", None)])
        generation = self.store.typed_generation
        self.assertEqual(self.store.ingest_events(events, typed_generation=generation), (2, 0))
        self.assertEqual(self.rows(), [(T0, "value", None), (T0, "value", "写一半的句子"),
                                       (T0 + 1, "prompt", None), (T0 + 1, "prompt", "帮我看看")])

    def test_events_from_before_a_delete_are_not_stored_after_it(self):
        for delete in (lambda: self.store.delete_since(T0), self.store.clear_tables):
            with self.subTest(delete=delete):
                self.now = T0 + 10
                delete()
                self.assertEqual(self.store.ingest_events([raw(T0 + 5), raw(T0 + 10), raw(T0 + 11)]), (1, 2))
                self.assertEqual([r[0] for r in self.rows()], [T0 + 11])
                self.store.clear_tables()

    def test_value_is_not_kept_while_secure_input_is_on(self):
        self.store.ingest(beat(T0, CODE, secure_input=True))
        self.store.ingest_events([raw(T0)])
        self.store.ingest(beat(T0 + 1, CODE))
        self.store.ingest_events([raw(T0 + 1)])
        self.assertEqual(self.rows(), [(T0, "value", None), (T0 + 1, "value", "写一半的句子")])


class SecureDeleteTest(unittest.TestCase):
    MARKER = "mc7-marker-" + "7c41d2" * 8

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "attention.sqlite"
        self.blacklist = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.store = AttentionStore(self.path, self.blacklist, clock=lambda: T0)
        self.addCleanup(lambda: self.store.close())

    def fill(self, n=20):
        self.store.ingest_events([raw(T0 + i, value=self.MARKER) for i in range(n)])

    def on_disk(self):
        files = [self.path, Path(f"{self.path}-wal"), Path(f"{self.path}-journal")]
        return b"".join(f.read_bytes() for f in files if f.exists())

    def test_delete_since_leaves_no_bytes_of_the_rows(self):
        self.fill()
        self.store.delete_since(T0)
        self.assertNotIn(self.MARKER.encode(), self.on_disk())

    def test_delete_hidden_leaves_no_bytes_of_the_rows(self):
        self.fill()
        self.blacklist.add("bundle_ids", "com.microsoft.VSCode")
        self.store.delete_hidden(self.blacklist.hides)
        self.assertNotIn(self.MARKER.encode(), self.on_disk())

    def test_clear_tables_leaves_no_bytes_of_the_rows(self):
        self.fill()
        self.store.clear_tables()
        self.assertNotIn(self.MARKER.encode(), self.on_disk())


class RollupTest(unittest.TestCase):
    """The daily brief's day x hour rollup: active seconds by app category, her stances, and the clips she played."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.store = self.open()
        self.addCleanup(lambda: self.store.close())
        switches = patch.dict(plugins.resolved, daily_brief=True)
        switches.start()
        self.addCleanup(switches.stop)
        self.hour = datetime.fromtimestamp(T0).replace(minute=0, second=0, microsecond=0).timestamp() + 3600
        self.day = datetime.fromtimestamp(self.hour).date().isoformat()

    def open(self):
        return AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                              Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), clock=lambda: self.now)

    def feed(self, start, seconds, front, **kw):
        for n in range(int(seconds) + 1):
            self.now = start + n
            self.store.ingest(beat(start + n, front, **kw))

    def hours(self, first=None, last=None):
        return self.store.rollup(first or self.day, last or self.day)[0]

    def at(self, key, hour=None):
        when = datetime.fromtimestamp(self.hour if hour is None else hour)
        return self.hours(when.date().isoformat(), when.date().isoformat()).get((when.date().isoformat(), when.hour, key))

    def test_clips_add_up_per_day_and_outlive_a_reopen(self):
        self.store.clip(self.hour, "wave", 1.5)
        self.store.clip(self.hour + 5, "wave", 2.0)
        self.store.clip(self.hour + 86400, "wave", 1.0)
        self.store.close()
        self.store = self.open()
        self.assertEqual(self.store.rollup(self.day, self.day)[1], {(self.day, "wave"): (2, 3.5)})

    def test_nothing_is_tallied_while_the_daily_brief_is_off(self):
        plugins.resolved["daily_brief"] = False
        self.feed(self.hour, 10, CODE)
        self.store.her(self.hour, "sit")
        self.store.her(self.hour + 10, "sit")
        self.store.clip(self.hour, "wave", 1.0)
        self.assertEqual(self.store.rollup(self.day, self.day), ({}, {}))

    def test_the_seconds_before_a_beat_belong_to_the_app_and_presence_of_the_beat_before(self):
        self.now = self.hour + 5
        self.store.ingest(beat(self.hour, CODE))
        self.store.ingest(beat(self.hour + 5, SAFARI))
        self.assertEqual((self.at("app:coding"), self.at("app:browsing")), (5, None))
        self.store.ingest(beat(self.hour + 10, CODE, idle=AFK_AFTER))
        self.store.ingest(beat(self.hour + 15, CODE))
        self.assertEqual(self.at("active"), 5)


if __name__ == "__main__":
    unittest.main()
