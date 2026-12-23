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
from infra.store import truncate_owed  # noqa: E402
from observation.attention import AFK_AFTER, AttentionStore  # noqa: E402
from observation.blacklist import DEFAULTS, Blacklist  # noqa: E402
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


def beat(ts, front, idle=0.0, mouse=None, **extra):
    return {"ts": ts, "front": front, "mouse": mouse, "idle_s": idle, "locked": False, "asleep": False,
            "secure_input": False, **extra}


def raw(ts, kind="value", **extra):
    return {"ts": ts, "kind": kind, "app": "Code", "bundle_id": "com.microsoft.VSCode", "window": "server.py",
            "url_host": None, "doc": "/w/server.py", "role": "AXTextArea", "subrole": None, "label": "编辑器",
            "value": "写一半的句子", "value_len": 6, "shrink": 0, "edits": 1, **extra}


class AttentionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.blacklist = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.store = self.open("attention.sqlite")

    def open(self, name):
        self.path = Path(self.tmp.name) / name
        store = AttentionStore(self.path, self.blacklist, clock=lambda: self.now)
        self.addCleanup(store.close)
        return store

    def feed(self, start, seconds, front, step=1.0, **kw):
        t = start
        while t <= start + seconds:
            self.now = t
            self.store.ingest(beat(t, front, **kw))
            t += step

    def items(self, by="app", since=T0 - 1, until=None):
        return {i["key"]: i["seconds"] for i in self.store.summary(since, until or self.now + 1, by)["items"]}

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

    def test_a_read_from_any_time_gives_the_spans_that_reach_it(self):
        rng, spans, at = random.Random(7), [], T0
        for i in range(120):
            start = at + rng.choice((0.0, rng.uniform(0, 9000)))
            length = 30 * 3600.0 if i == 40 else rng.choice((0.0, rng.uniform(0, 4000)))
            spans.append((start, length, {"app": f"App{i}"}))
            at = start + length
        self.store.db.executemany("INSERT INTO events (bucket, start, duration, data) VALUES ('window', ?, ?, ?)",
                                  [(start, length, json.dumps(data)) for start, length, data in spans])
        edges = [edge for start, length, _ in spans for edge in (start, start + length, start + length / 2)]
        for since in edges + [T0 - 10, at + 10]:
            self.assertEqual([(e["start"], e["duration"], e["data"]) for e in self.store.events("window", since)],
                             [span for span in spans if span[0] + span[1] >= since])
            until = since + rng.uniform(0, 40 * 3600)
            self.assertEqual(self.store._range("window", since, until),
                             [(max(s, since), min(s + d, until), data) for s, d, data in spans
                              if s < until and s + d > since])

    def test_a_hidden_front_window_and_one_beats_ago_have_no_window_id(self):
        self.store.ingest(beat(T0, CODE))
        self.assertEqual(self.store.front_window_id(), 2)
        self.now += 6
        self.assertIsNone(self.store.front_window_id())
        hides = Path(self.tmp.name) / "hides.json"
        hides.write_text(json.dumps({**DEFAULTS, "mode": "deny", "bundle_ids": [CODE["bundle_id"]]}), encoding="utf-8")
        self.store.blacklist = Blacklist(hides)
        self.store.ingest(beat(self.now, CODE))
        self.assertIsNone(self.store.front_window_id())

    def test_secure_input_drops_the_title_and_the_typed_text(self):
        self.feed(T0, 3, SAFARI, secure_input=True)
        self.store.ingest_events([raw(T0 + 3)])
        [event] = self.store.events("window")
        self.assertNotIn("title", event["data"])
        self.assertEqual(event["data"]["app"], "Safari")
        self.store.ingest(beat(T0 + 4, CODE))
        self.store.ingest_events([raw(T0 + 4)])
        self.assertEqual([e["value"] for e in self.store.recent_events(T0)], [None, "写一半的句子"])

    def test_url_host_never_keeps_a_path(self):
        self.feed(T0, 3, {**SAFARI, "url_host": "github.com/me/secret"})
        self.assertIsNone(self.store.events("window")[0]["data"]["url_host"])

    def browse(self, ts, kind="heartbeat", **fields):
        self.now = ts
        self.store.ingest_browser({"type": kind, "ts": ts, "url_host": "github.com", "title": "PR",
                                   "audible": False, "visible": True, "tab_id": 1, "window_focused": True, **fields})

    def test_windows_chrome_window_borrows_extension_hosts(self):
        self.browse(T0)
        self.feed(T0, 10, {"app": "Google Chrome", "bundle_id": "chrome.exe", "title": "PR", "url_host": None})
        self.browse(T0 + 10)
        self.assertEqual(self.items("domain"), {"github.com": 10.0})

    def test_page_text_is_dropped_while_secure_input_is_on(self):
        self.feed(T0, 1, SAFARI, secure_input=True)
        self.browse(T0 + 2, "page", text="密码框旁边的正文")
        self.browse(T0 + 3, "selection", text="选中")
        self.assertEqual(attention_context(self.store), [])
        # Control: the next heartbeat clears secure_input and text is kept again.
        self.feed(T0 + 4, 1, SAFARI)
        self.browse(T0 + 6, "selection", text="选中")
        self.assertEqual([c["text"] for c in attention_context(self.store)], ["选中"])

    def test_selection_belongs_to_its_tab(self):
        self.browse(T0, "selection", text="A 的选中", browser_session="S1", tab_id=1, document_id="D1")
        self.browse(T0 + 1, browser_session="S1", tab_id=1, document_id="D1")
        self.assertEqual(self.store.latest_selection()["text"], "A 的选中")  # control: still on tab A
        # Same host and title; tab B's document is not known yet.
        self.browse(T0 + 2, browser_session="S1", tab_id=2, document_id=None)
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

    def test_beats_and_browser_messages_from_before_a_clear_are_not_stored(self):
        for delete in (lambda: self.store.delete_since(T0), self.store.clear_tables):
            with self.subTest(delete=delete):
                self.now = T0 + 10
                delete()
                self.store.ingest(beat(T0 + 9, SAFARI))
                self.store.ingest_browser({"type": "heartbeat", "ts": T0 + 9, "url_host": "github.com", "title": "PR"})
                self.store.ingest_browser({"type": "page", "ts": T0 + 9, "url_host": "github.com", "title": "PR", "text": "正文"})
                self.assertEqual([e["ts"] for e in self.store.ingest_events([raw(T0 + 9), raw(T0 + 11)])], [T0 + 11])
                self.assertEqual((self.store.events("window"), self.store.events("browser"), attention_context(self.store)),
                                 ([], [], []))

    def test_input_never_reaches_sqlite(self):
        sensed = {"input": {"keys_10s": 31, "key_idle_s": 0.4, "moves_10s": 7}, "front_audio_out": True}
        self.feed(T0, 2, {**CODE, "category": "public.app-category.developer-tools"}, **sensed)
        self.assertEqual(self.store.inputs(300)[-1],
                         {"ts": T0 + 2, **sensed, "category": "public.app-category.developer-tools"})
        self.store.close()
        db = sqlite3.connect(str(self.path))
        self.addCleanup(db.close)
        stored = json.dumps([db.execute(f"SELECT * FROM {t}").fetchall() for t in ("events", "context")])
        # the declared category stays in memory; only the app category it resolves to is kept
        for word in ("keys_10s", "key_idle_s", "moves_10s", "input", "front_audio_out", "app-category", "developer-tools"):
            self.assertNotIn(word, stored)
        self.assertIn("server.py", stored)

    def test_what_a_delete_a_reader_blocked_removes_leaves_the_disk_once_the_reader_goes(self):
        marker = "mc7-marker-" + "7c41d2" * 8

        def fill(kind="value"):
            self.store.ingest_events([raw(T0 + i, kind=kind, value=marker) for i in range(20)])

        def context():
            self.store.db.execute("INSERT INTO context (ts, kind, url_host, title, text) VALUES (?, 'page', 'a.example', '页',"
                                  " ?)", (T0, marker))
            self.store.db.commit()
        deletes = {"delete_since": (fill, lambda s: s.delete_since(T0)),
                   "delete_hidden": (fill, lambda s: s.delete_hidden(lambda data: True)),
                   "clear_tables": (fill, lambda s: s.clear_tables()),
                   "clear_browser_text": (context, lambda s: s.clear_browser_text()),
                   "clear_typed_text": (fill, lambda s: s.clear_typed_text()),
                   "clear_agent_sessions": (lambda: fill("agent"), lambda s: s.clear_agent_sessions())}
        for name, (write, delete) in deletes.items():
            with self.subTest(name):
                self.store = self.open(f"{name}.sqlite")
                self.store.db.execute("PRAGMA busy_timeout=50")
                write()
                reader = sqlite3.connect(self.path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM events_raw").fetchone()  # its snapshot holds the marker
                delete(self.store)
                wal = Path(f"{self.path}-wal")
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                truncate_owed()  # as the daemon does each minute
                on_disk = b"".join(f.read_bytes() for f in (self.path, wal) if f.exists())
                self.assertFalse(marker.encode() in on_disk, "left in the -wal or the main file")

    def test_with_the_daily_brief_off_the_users_time_is_tallied_and_hers_is_not(self):
        with patch.dict(plugins.resolved, daily_brief=False):
            self.feed(T0, 10, CODE)
            self.store.her(T0, "sit")
            self.store.her(T0 + 10, "sit")
            self.store.clip(T0, "wave", 1.0)
            day = datetime.fromtimestamp(T0).date().isoformat()
            hours, clips = self.store.rollup(day, day)
            self.assertEqual(({key.split(":")[0] for _, _, key in hours}, clips), ({"active", "app"}, {}))


MARK = re.compile(r"zq[bcdfghjkmnpqrstvwxz]{10}")  # what test_clear_properties.marker makes
LISTS_SEEDS = range(10)
LISTS_STEPS = 16
INTEGRATION = "integration-token"
RECALL_LINE = "刚才那个网页说了什么"  # asks for the page read before too
# What the app, her model and an outside agent read of what was observed; the blacklist page itself lists the entries.
LISTS_READS = ("/observation/sources", "/observation/briefs", "/task-understanding", "/episodes", "/brief/day",
               "/trace/events", "/memory/export", "/memory/tasks", "/memory/sessions")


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
              "mode": (1, lambda: {"mode": rng.choice(("allow", "deny"))})}
    names = [name for name, (weight, _) in makers.items() for _ in range(weight)]
    steps = [(name, makers[name][1]()) for name in (rng.choice(names) for _ in range(LISTS_STEPS))]
    if not any(name == "add" for name, _ in steps):
        steps.insert(rng.randrange(len(steps)), ("add", makers["add"][1]()))
    added = [args["entry"] for name, args in steps if name == "add"]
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

    def text(self, window, text):
        return {**self.front(window), "text": text, "source": "ax", "secure_input": False, "request_id": None}

    def observe(self, window):
        """Seven seconds of beats on window, then its typed text, its timeline records, its text and its page."""
        world, ts = self.world, time.time()
        for _ in range(7):
            world.now += 1
            self.post("/user/coarse", {"ts": world.now, "idle_s": 0, "window": {"front": self.front(window)}})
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
        # A window held for no time is left out, and Windows' clock moves on only every 16 ms.
        reads += [("GET /integration/timeline", world.request("GET", f"/integration/timeline?until={time.time() + 1}",
                                                              token=INTEGRATION)[1], window["title"]),
                  ("current window", [attention.focus(), attention.focus_snapshot(), attention.dwell()], window["title"]),
                  ("front window", [attention.front_window(window["app"]), attention.front_window_id()],
                   str(self.window_id(window)))]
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
            return {"title": "十分钟", "summary": " ".join(MARK.findall(text)), "threads": []}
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
        log.put_day("day", today, {"headline": f"今天写{mark}", "body": {"projects": [], "open_loops": []},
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
            places[f"search {mark}"] = dump([timeline.search_summaries(mark),
                                             knowledge.call("knowledge_search", {"query": mark, "sources": remembered}),
                                             server.episodes.search(mark, k=50)])
        today, now = datetime.fromtimestamp(time.time()).date(), time.time()
        log = server.worklog
        places["remembered"] = dump([
            knowledge.call("knowledge_search", {"query": "", "sources": remembered}), world.controller.observations.context(),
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
