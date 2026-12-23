from datetime import datetime
import json
from pathlib import Path
import random
import re
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra import plugins  # noqa: E402
from observation.attention import AFK_AFTER, AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.summary import summarize  # noqa: E402
from observation.timeline import SEGMENT_S  # noqa: E402
from support import HANG, add_episode, deny_blacklist, wait_for  # noqa: E402
from test_clear_properties import HOOK, UI, World, marker, tables  # noqa: E402

T0 = 1792300000.0
SAFARI = {"app": "Safari", "bundle_id": "com.apple.Safari", "pid": 10, "window_id": 1, "title": "新闻"}
CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2, "title": "server.py"}


def attention_context(attention):
    """The context rows of an AttentionStore, oldest first."""
    with attention.lock:
        rows = attention.db.execute("SELECT ts, kind, url_host, title, text FROM context ORDER BY ts").fetchall()
    return [dict(zip(("ts", "kind", "url_host", "title", "text"), row)) for row in rows]


class FetchCount:
    """A connection that counts the rows its queries hand back."""

    class Rows(list):
        def fetchall(self):
            return list(self)

        def fetchone(self):
            return self[0] if self else None

    def __init__(self, db):
        self.db, self.rows = db, 0

    def execute(self, *args):
        rows = self.Rows(self.db.execute(*args).fetchall())
        self.rows += len(rows)
        return rows

    def __getattr__(self, name):
        return getattr(self.db, name)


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

    def test_a_long_history_of_the_shown_page_is_not_fetched(self):
        ids = {"browser_session": "S1", "tab_id": 1, "document_id": "D1", "revision": 1}
        with self.store.lock, self.store.db:
            self.store.db.executemany("INSERT INTO context (ts, kind, url_host, title, text, browser_session, tab_id,"
                                      " document_id, revision) VALUES (?, 'page', 'github.com', 'PR', ?, 'S1', 1, 'D1', 1)",
                                      [(T0 - 3600 - i, f"旧正文 {i}") for i in range(1000)])
        self.browse(T0, **ids)
        self.assertIsNone(self.store.current_page())  # control: its latest row is stale
        self.browse(T0 + 1, "page", text="正文", **ids)
        db = self.store.db
        self.store.db = counted = FetchCount(db)
        try:
            self.assertEqual(self.store.current_page()["text"], "正文")
        finally:
            self.store.db = db
        self.assertEqual(counted.rows, 1)

    def test_the_same_page_text_again_adds_no_row_and_keeps_its_time(self):
        ids = {"browser_session": "S1", "tab_id": 1, "document_id": "D1", "revision": 1}
        self.browse(T0, **ids)
        self.browse(T0, "page", text="正文", **ids)
        self.browse(T0 + 300, **ids)
        self.browse(T0 + 300, "page", text="正文", **ids)
        page = {"ts": T0 + 300, "url_host": "github.com", "title": "PR", "text": "正文"}
        self.assertEqual(attention_context(self.store), [{**page, "kind": "page"}])
        self.browse(T0 + 899, **ids)  # 600 s fresh from the second message only
        self.assertEqual(self.store.current_page(), page)
        self.browse(T0 + 900, "page", text="正文", title="PR 2", **ids)
        self.browse(T0 + 901, "page", text="新正文", title="PR 2", **ids)
        self.assertEqual([(c["title"], c["text"]) for c in attention_context(self.store)],
                         [("PR", "正文"), ("PR 2", "正文"), ("PR 2", "新正文")])
        self.browse(T0 + 902, url_host="example.test", title="Other")
        self.assertEqual(self.store.recent_page(), {**page, "ts": T0 + 901, "title": "PR 2", "text": "新正文"})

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

    def test_what_a_delete_a_reader_blocked_removes_leaves_the_disk_once_the_reader_goes(self):
        def context(store):
            store.db.execute("INSERT INTO context (ts, kind, url_host, title, text) VALUES (?, 'page', 'a.example', '页',"
                             " ?)", (T0, self.MARKER))
            store.db.commit()
        deletes = {"delete_since": (self.fill, lambda s: s.delete_since(T0)),
                   "delete_hidden": (self.fill, lambda s: s.delete_hidden(lambda data: True)),
                   "clear_tables": (self.fill, lambda s: s.clear_tables()),
                   "clear_browser_text": (lambda: context(self.store), lambda s: s.clear_browser_text()),
                   "clear_typed_text": (self.fill, lambda s: s.clear_typed_text()),
                   "clear_agent_sessions": (lambda: self.store.ingest_events(
                       [raw(T0 + i, kind="agent", value=self.MARKER) for i in range(20)]),
                       lambda s: s.clear_agent_sessions())}
        for name, (fill, delete) in deletes.items():
            with self.subTest(name):
                self.path = Path(self.tmp.name) / f"{name}.sqlite"
                self.store = AttentionStore(self.path, self.blacklist, clock=lambda: T0)
                self.addCleanup(self.store.close)
                self.store.db.execute("PRAGMA busy_timeout=50")
                fill()
                reader = sqlite3.connect(self.path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM events_raw").fetchone()  # its snapshot holds the marker
                delete(self.store)
                self.assertTrue(self.MARKER.encode() in Path(f"{self.path}-wal").read_bytes(),
                                "the reader did not block the checkpoint")
                reader.close()
                self.store.db._idle_checkpoint()  # what the checkpoint thread runs once the retry falls due
                self.assertFalse(self.MARKER.encode() in self.on_disk(), "left in the -wal or the main file")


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


MARK = re.compile(r"zq[bcdfghjkmnpqrstvwxz]{10}")  # what test_clear_properties.marker makes
LISTS_SEEDS = range(10)
LISTS_STEPS = 16
INTEGRATION = "integration-token"
RECALL_LINE = "刚才那个网页说了什么"  # asks for the page read before too
# What the app, her model and an outside agent read of what was observed; the blacklist page itself lists the entries.
LISTS_READS = ("/attention/browser", "/context/timeline/summaries", "/day/segments", "/observation/state",
               "/observation/sources", "/observation/briefs", "/task-understanding", "/episodes", "/brief/day",
               "/history", "/trace/export", "/memory/export", "/memory/tasks", "/memory/sessions")


class Watched(World):
    """agentd as test_clear_properties assembles it, its model double keeping every prompt it is sent and the
    attention store on a clock the test moves, so a window holds the focus for as long as its beats say."""

    def __init__(self, case):
        self.prompts = []
        super().__init__(case)
        self.server.integration_token = INTEGRATION
        self.now = time.time() - 900
        self.server.attention.clock = lambda: self.now

    def script(self, session, prompt, options):
        self.prompts.append(json.dumps([prompt, options], ensure_ascii=False, default=str))
        yield from super().script(session, prompt, options)


class Lists:
    """The entries the test added, and the mode: which of its windows they hide. A window of no app or site is a
    record from no window, of which only its text, the title, is judged; {"windows": [...]}, a record made of several."""

    def __init__(self):
        self.entries, self.mode = set(), "deny"

    def hides(self, window):
        if "windows" in window:
            return any(self.hides(made) for made in window["windows"])
        app, host = window.get("app"), window.get("url_host")
        return app is not None and ("app_names", app) in self.entries \
            or host is not None and ("domains", host) in self.entries \
            or any(field == "title_patterns" and value in (window.get("title") or "") for field, value in self.entries) \
            or self.mode == "allow" and bool(app or host)  # the allow lists stay empty


def lists_plan(rng):
    """Steps (name, args) over three apps, three titles and two sites, each named by a marker; at least one entry
    is added, and the last steps remove one added in deny mode and observe a window again."""
    apps = [marker(rng) for _ in range(3)]
    titles = [f"标题{marker(rng)}" for _ in range(3)]
    sites = [f"{marker(rng)}.test" for _ in range(2)]
    window = lambda: {"app": rng.choice(apps), "title": rng.choice(titles),  # noqa: E731
                      "url_host": rng.choice(sites + [None])}
    entry = lambda: rng.choice([("app_names", rng.choice(apps)), ("title_patterns", rng.choice(titles)),  # noqa: E731
                                ("domains", rng.choice(sites))])
    makers = {"observe": (8, lambda: {"window": window()}), "chat": (2, lambda: {}), "summarize": (2, lambda: {}),
              "episode": (2, lambda: {"window": window()}),
              "work": (2, lambda: {"windows": [window() for _ in range(rng.choice((1, 2)))]}),
              "unwindowed": (2, lambda: {"title": rng.choice(titles)}),
              "add": (4, lambda: {"entry": entry(), "delete_existing": rng.random() < 0.3}),
              "remove": (3, lambda: {"entry": entry()}), "restore": (1, lambda: {}),
              "mode": (1, lambda: {"mode": rng.choice(("allow", "deny"))}),
              "in_flight": (2, lambda: {"window": window(), "entry": entry()})}
    names = [name for name, (weight, _) in makers.items() for _ in range(weight)]
    steps = [(name, makers[name][1]()) for name in (rng.choice(names) for _ in range(LISTS_STEPS))]
    if not any(name in ("add", "in_flight") for name, _ in steps):
        steps.insert(rng.randrange(len(steps)), ("add", makers["add"][1]()))
    added = [args["entry"] for name, args in steps if name in ("add", "in_flight")]
    return steps + [("mode", {"mode": "deny"}), ("remove", {"entry": rng.choice(added)}),
                    ("observe", {"window": window()})]


class ListsRun:
    """One plan carried out on a fresh Watched: each item is a marker and the window it was observed in."""

    def __init__(self, world):
        self.world, self.lists, self.items, self.shown_after_remove = world, Lists(), [], 0
        self.window_ids, self.removed, self.episode_ids = {}, False, []
        self.dropped = set()  # the markers that arrived while the lists hid their window

    def item(self, mark, window, collected=True):
        """mark, which arrives now from window, which carries its app, title and site along; not collected: stored
        by her memory, from what it read before."""
        self.items.append((mark, window))
        names = (window.get("app"), window.get("title"), (window.get("url_host") or "").removesuffix(".test"))
        self.items += [(name, window) for name in names if name]
        if collected and self.lists.hides(window):
            self.dropped.add(mark)

    def kept(self):
        """{place: text} of what agentd keeps: every table of every SQLite file and capture's windows and requests."""
        world, capture = self.world, self.world.server.capture
        places = {}
        for path in sorted(world.root.rglob("*")):
            if not path.is_file():
                continue
            # The header only, unbuffered: on Windows SQLite holds byte-range locks past it in an open -shm file.
            with path.open("rb", buffering=0) as stream:
                header = stream.read(16)
            if header == b"SQLite format 3\x00":
                places.update(tables(path, path.relative_to(world.root).as_posix()))
        with capture._lock:
            places["capture"] = json.dumps([capture.windows, capture.observations], ensure_ascii=False, default=str)
        return places

    def post(self, path, body, token=UI):
        status, answer = self.world.request("POST", path, body, token)
        assert status in (200, 202), (path, status, answer)
        return answer

    def window_id(self, window):
        return self.window_ids.setdefault((window["app"], window["title"]), len(self.window_ids) + 10)

    def front(self, window):
        return {"app": window["app"], "bundle_id": f"test.{window['app']}", "window_id": self.window_id(window),
                "title": window["title"], "url_host": window["url_host"]}

    def text(self, window, text, **pages):
        return {**self.front(window), "text": text, "source": "ax", "secure_input": False, "request_id": None, **pages}

    def observe(self, window):
        """Seven seconds of beats on window, then its typed text, its timeline records, its text and its page."""
        world, ts = self.world, time.time()
        for _ in range(7):
            world.now += 1
            self.post("/context/attention", {"ts": world.now, "idle_s": 0, "front": self.front(window)})
        typed, said, shown, page = (marker(world.rng) for _ in range(4))
        self.post("/context/events", {"events": [{"ts": ts, "kind": "value", "app": window["app"],
                                                  "window": window["title"], "url_host": window["url_host"],
                                                  "value": f"输入{typed}"}]})
        self.post("/context/timeline", {"records": [
            {"ts": ts, "kind": "window", "app": window["app"], "window_title": window["title"],
             "url_host": window["url_host"]},
            {"ts": ts + 0.5, "kind": "text_input", "app": window["app"], "window_title": window["title"],
             "url_host": window["url_host"], "text": f"写了{said}"}]})
        self.post("/context/text", self.text(window, f"正文{shown}"))
        for mark in (typed, said, shown):
            self.item(mark, window)
        if window["url_host"]:
            tab = {"url_host": window["url_host"], "title": window["title"], "browser_session": "s", "tab_id": 1}
            self.post("/context/browser", {"type": "heartbeat", "ts": world.now, **tab}, HOOK)
            self.post("/context/browser", {"type": "page", "ts": world.now, **tab, "text": f"网页{page}"}, HOOK)
            self.item(page, {"url_host": window["url_host"], "title": window["title"]})
        if not self.lists.hides(window):
            return self.shown(window)
        return []

    def shown(self, window):
        """The failures of the reads that show a window no entry hides: the time by app and by title, the current
        window and the outside agent's timeline."""
        world, failures = self.world, []
        attention, span = world.server.attention, f"since={world.now - 3600}&until={world.now + 1}"
        reads = [(f"GET /attention/summary?by={by}", world.request("GET", f"/attention/summary?by={by}&{span}")[1],
                  window[key]) for by, key in (("app", "app"), ("title", "title"))]
        reads += [("GET /integration/timeline", world.request("GET", "/integration/timeline", token=INTEGRATION)[1],
                   window["title"]),
                  ("current window", [attention.focus(), attention.focus_snapshot(), attention.dwell()], window["title"]),
                  ("front window", attention.front_window(window["app"]), str(self.window_id(window)))]
        for name, read, mark in reads:
            if mark not in json.dumps(read, ensure_ascii=False, default=str):
                failures.append(f"{name} leaves out {mark}, which no entry hides: {read}")
        self.shown_after_remove += self.removed and not failures
        return failures

    def chat(self):
        world = self.world
        status, body = world.request("POST", "/say", {"text": RECALL_LINE, "source": "text"})
        assert status == 202, (status, body)
        assert wait_for(lambda: not world.server._live_lines, HANG)
        return []

    def summarize(self):
        """The segment of now summarized by a model that repeats every marker it reads."""
        def run(instructions, evidence, current):
            text = json.dumps(evidence, ensure_ascii=False)
            return {"title": "十分钟", "summary": " ".join(MARK.findall(text)), "threads": [], "not_seen": []}
        summarize(self.world.server.timeline, int(time.time() // SEGMENT_S) * SEGMENT_S, run)
        return []

    def episode(self, window):
        """An activity summary of window as her memory stores one: its app, site and title, and a marker."""
        mark, now = marker(self.world.rng), time.time()
        ident = add_episode(self.world.server.episodes, now - 600, now, f"在做{mark}", projects=[{"subject": "写东西"}],
                            apps=[window["app"]], hosts=[window["url_host"]] if window["url_host"] else [],
                            titles=[window["title"]])
        self.episode_ids.append(ident)
        self.item(mark, window, False)
        return self.stored(mark, window, ("GET /episodes", "/episodes"), ["episodes"])

    def work(self, windows):
        """A coding session in each window's app, labelled with its title, the card they went to and the day summary
        of them, which also names a session since deleted, as her work memory stores them; only the sessions name the
        windows."""
        log, mark, now = self.world.server.worklog, marker(self.world.rng), time.time()
        made, sessions = [], []
        for n, window in enumerate(windows):
            window, said = {"app": window["app"], "title": window["title"]}, marker(self.world.rng)
            session = log.add_segment("agent_session", window["title"], now - 600 - n, now, input_sha256=said,
                                      requires=[], sources=[], agent=window["app"])
            log.complete_segment(session, {"title": f"写{said}", "status": "active", "next_steps": []})
            self.item(said, window, False)
            made.append(window)
            sessions.append(session)
        card = log.upsert_task({"project": None, "title": f"任务{mark}", "goal": "g", "goal_authority": "inferred",
                                "status": "active", "status_authority": "inferred", "progress": f"写了{mark}",
                                "next_step": None, "blockers": [], "first_at": now, "last_at": now, "requires": []})
        for session in sessions:
            log.assign(session, card)
        today = datetime.fromtimestamp(now).date().isoformat()
        log.put_day("day", today, {"timezone": "UTC", "headline": f"今天写{mark}", "body": {"projects": [], "open_loops": []},
                                   "inject": f"写{mark}", "partial": True, "sources": [*sessions, "ses-gone"],
                                   "requires": []})
        window = {"windows": made}
        self.item(mark, window, False)
        failures = self.stored(mark, window, ("GET /memory/tasks", "/memory/tasks"), ["tasks", "days"])
        if not self.lists.hides(window) and log.day(today) is None:
            failures.append(f"the day summary of {mark} is left out, which no entry hides")
        return failures

    def unwindowed(self, title):
        """An activity summary of a chat and a card of her own errand, neither from any window, that mention title."""
        server, now = self.world.server, time.time()
        said, errand = marker(self.world.rng), marker(self.world.rng)
        window = {"app": None, "url_host": None, "title": title}
        self.episode_ids.append(add_episode(server.episodes, now - 600, now, f"聊到{said}", f"说起{title}",
                                            projects=[{"subject": "闲聊"}]))
        server.worklog.upsert_task({"project": None, "title": f"差事{errand}", "goal": "g", "goal_authority": "inferred",
                                    "status": "active", "status_authority": "inferred", "progress": f"查了{title}",
                                    "next_step": None, "blockers": [], "first_at": now, "last_at": now,
                                    "requires": []})
        self.item(said, window, False)
        self.item(errand, window, False)
        return self.stored(said, window, ("GET /episodes", "/episodes"), ["episodes"]) \
            + self.stored(errand, window, ("GET /memory/tasks", "/memory/tasks"), ["tasks"])

    def stored(self, mark, window, route, sources):
        """The failures of a route and her knowledge search that leave out mark, stored just now, while no entry hides
        window."""
        if self.lists.hides(window):
            return []
        world = self.world
        reads = [(route[0], world.request("GET", route[1])[1]),
                 ("knowledge_search", world.controller.knowledge().call("knowledge_search",
                                                                        {"query": mark, "sources": sources}))]
        return [f"{name} leaves out {mark}, which no entry hides: {read}" for name, read in reads
                if mark not in json.dumps(read, ensure_ascii=False, default=str)]

    def add(self, entry, delete_existing):
        answer = self.post("/blacklist", {"field": entry[0], "value": entry[1], "delete_existing": delete_existing})
        assert answer["added"] == (entry not in self.lists.entries), (entry, answer)
        self.lists.entries.add(entry)
        return []

    def remove(self, entry):
        status, answer = self.world.request("DELETE", "/blacklist", {"field": entry[0], "value": entry[1]})
        assert status == 200 and answer["removed"] == (entry in self.lists.entries), (entry, status, answer)
        self.removed = self.removed or answer["removed"]
        self.lists.entries.discard(entry)
        return []

    def restore(self):
        status, answer = self.world.request("POST", "/blacklist/defaults")
        assert status == 200, (status, answer)
        return []

    def mode(self, mode):
        self.post("/blacklist/mode", {"mode": mode})
        self.removed = self.removed or self.lists.mode == "allow" and mode == "deny"
        self.lists.mode = mode
        return []

    def in_flight(self, window, entry):
        """A window's text in two pages with the entry added between them."""
        first, second = marker(self.world.rng), marker(self.world.rng)
        pages = {"snapshot_id": first, "snapshot_pages": 2}
        self.item(first, window)
        self.post("/context/text", self.text(window, f"前半{first}", snapshot_page=0, **pages))
        self.add(entry, False)
        self.item(second, window)
        self.post("/context/text", self.text(window, f"后半{second}", snapshot_page=1, **pages))
        return []

    def hidden(self):
        """The markers every item of which the lists hide now."""
        marks = {}
        for mark, window in self.items:
            marks[mark] = marks.get(mark, True) and self.lists.hides(window)
        return {mark for mark, hidden in marks.items() if hidden}

    def exits(self, hidden, prompts):
        """{exit: text} of every way out of what was observed: the reads, a turn's context and the model's prompts."""
        world, server = self.world, self.world.server
        attention, timeline, capture = server.attention, server.timeline, server.capture
        dump = lambda value: json.dumps(value, ensure_ascii=False, default=str)  # noqa: E731
        places = {f"GET {route}": dump(world.request("GET", route)[1]) for route in LISTS_READS}
        for by in ("app", "title", "domain"):
            route = f"/attention/summary?by={by}&since={world.now - 3600}&until={world.now + 1}"
            places[f"GET {route}"] = dump(world.request("GET", route)[1])
        places["GET /integration/timeline"] = dump(world.request("GET", "/integration/timeline", token=INTEGRATION)[1])
        knowledge = world.controller.knowledge()
        remembered = ["episodes", "tasks", "days"]
        for mark in sorted({MARK.search(mark)[0] for mark in hidden}):
            places[f"search {mark}"] = dump([world.request("GET", f"/context/timeline/summaries?q={mark}")[1],
                                             timeline.search_summaries(mark),
                                             knowledge.call("knowledge_search", {"query": mark, "sources": remembered}),
                                             server.episodes.search(mark, k=50)])
        today, now = datetime.fromtimestamp(time.time()).date(), time.time()
        log = server.worklog
        places["remembered"] = dump([
            knowledge.call("knowledge_search", {"query": "", "sources": remembered}),
            [knowledge.call("knowledge_read", {"source": "episodes", "id": str(i)}) for i in self.episode_ids],
            server.episodes.between(now - 86400, now + 1), server.day_arc(today.isoformat()),
            log.inject(now), log.tasks(), [log.sessions_for_task(card["id"]) for card in log.tasks()],
            log.sessions_on(today.isoformat()), log.pending_sessions(), log.day(today.isoformat())])
        places["turn context"] = server.context(said=RECALL_LINE)
        places["model prompts"] = "\n".join(prompts)
        places["current window"] = dump([attention.focus(), attention.focus_snapshot(), attention.dwell(),
                                         [attention.front_window(window["app"]) for _, window in self.items
                                          if window.get("app")]])
        places["pages"] = dump([attention.current_page(), attention.latest_selection(), attention.recent_page()])
        places["typed"] = dump(attention.recent_events(0))
        places["timeline"] = dump([timeline.now(), [timeline.records(s["segment"]) for s in timeline.segments()],
                                   timeline.summaries()])
        # A request's own record is matched to the focus window before it is read; the diagnostics page reads it alone.
        places["capture"] = dump([capture.window_text(), capture.view(), [
            world.request("GET", f"/diag/observations/{record['request_id']}")[1]
            for record in capture.observations_snapshot()]])
        return places


class BlacklistChangeProperties(unittest.TestCase):
    """After any change of the blacklist, nothing it hides leaves by any exit, whether it was stored before, arrives
    after or was on its way; a window an entry no longer hides is read again."""

    def carry_out(self, seed, steps):
        world = Watched(self)
        world.rng = random.Random(f"{seed}-markers")
        try:
            run, failures = ListsRun(world), []
            for index, (name, args) in enumerate(steps):
                prompts = len(world.prompts)
                failures += [f"step {index} {name}: {f}" for f in getattr(run, name)(**args)]
                hidden = run.hidden()
                if hidden:
                    for place, text in run.exits(hidden, world.prompts[prompts:]).items():
                        leaked = sorted(mark for mark in hidden if mark in text)
                        if leaked:
                            failures.append(f"step {index} {name}: {place} holds {leaked}")
                if failures:
                    break
            # What arrived while its window was hidden is not even kept: the collectors' lists are checked on receive.
            for place, text in run.kept().items() if not failures else ():
                if stored := sorted(mark for mark in run.dropped if mark in text):
                    failures.append(f"{place} keeps {stored}, which arrived while hidden")
            return failures, run.shown_after_remove
        finally:
            world.close()

    def test_nothing_a_change_of_the_lists_hides_leaves_by_any_exit_and_what_it_stops_hiding_is_read_again(self):
        shown_after_remove = 0
        for seed in LISTS_SEEDS:
            steps = lists_plan(random.Random(seed))
            failures, shown = self.carry_out(seed, steps)
            shown_after_remove += shown
            if failures:
                self.fail(f"seed {seed}, steps:\n" + "\n".join(f"  {name} {args}" for name, args in steps)
                          + "\n" + "\n".join(failures))
        self.assertGreater(shown_after_remove, 0, "no window was observed again after an entry went")


if __name__ == "__main__":
    unittest.main()
