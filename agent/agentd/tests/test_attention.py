import contextlib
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

from character.behavior import category  # noqa: E402
from infra import plugins  # noqa: E402
from infra.store import truncate_owed  # noqa: E402
from observation.activity import read  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import DEFAULTS, Blacklist  # noqa: E402
from observation.summary import summarize  # noqa: E402
from observation.timeline import SEGMENT_S  # noqa: E402
from observation.user_now import AWAY_AFTER  # noqa: E402
from support import HANG, add_episode, add_session, earlier, wait_for  # noqa: E402
from test_clear_properties import World, tables  # noqa: E402

T0 = 1792300000.0
SAFARI = {"app": "Safari", "bundle_id": "com.apple.Safari", "pid": 10, "window_id": 1, "title": "新闻"}
CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2, "title": "server.py"}


def beat(ts, front, idle=0.0, mouse=None, **extra):
    return {"ts": ts, "front": front, "mouse": mouse, "idle_s": idle, "locked": False, "asleep": False,
            "secure_input": False, **extra}


class AttentionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.blacklist = Blacklist(Path(self.tmp.name) / "blacklist.json")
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
            self.store.ingest(beat(t, front, **kw), absent=False)
            t += step

    def items(self, since=T0 - 1, until=None):
        return {i["key"]: i["seconds"] for i in self.store.summary_with_break(since, until or self.now + 1)[0]["items"]}

    def test_afk_time_is_not_active_and_is_backdated_to_last_input(self):
        self.feed(T0, 20, SAFARI)
        # No input after T0 + 20: idle grows until it crosses the AFK threshold.
        t = T0 + 21
        while t <= T0 + 20 + AWAY_AFTER + 30:
            self.now = t
            self.store.ingest(beat(t, SAFARI, idle=t - (T0 + 20)), absent=t - (T0 + 20) >= AWAY_AFTER)
            t += 1
        summary = self.store.summary_with_break(T0 - 1, self.now + 1)[0]
        self.assertAlmostEqual(summary["active_s"], 20.0, delta=1.0)
        self.assertGreater(summary["afk_s"], AWAY_AFTER)
        # Once AFK is seen, the time since the last input counts as AFK too.
        self.assertLessEqual(self.items()["Safari"], 21.0)

    def test_active_time_lasts_until_the_last_input_also_between_two_beats(self):
        for ts, idle, absent in ((0, 0, False), (5, 0, False), (8, 1, True)):
            self.now = T0 + ts
            self.store.ingest(beat(self.now, SAFARI, idle=idle), absent=absent)
        self.assertEqual(list(self.store.afk_runs(T0, T0 + 8)), [(T0, T0 + 7, "not-afk"), (T0 + 7, T0 + 8, "afk")])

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
            until = since + rng.uniform(0, 40 * 3600)
            self.assertEqual(self.store._range("window", since, until),
                             [(max(s, since), min(s + d, until), data) for s, d, data in spans
                              if s < until and s + d > since])

    def test_a_hidden_front_window_and_one_beats_ago_have_no_window_id(self):
        self.store.ingest(beat(T0, CODE), absent=False)
        self.assertEqual(self.store.front_window_id(), 2)
        self.now += 6
        self.assertIsNone(self.store.front_window_id())
        hides = Path(self.tmp.name) / "hides.json"
        hides.write_text(json.dumps({**DEFAULTS, "bundle_ids": [CODE["bundle_id"]]}), encoding="utf-8")
        self.store.blacklist = Blacklist(hides)
        self.store.ingest(beat(self.now, CODE), absent=False)
        self.assertIsNone(self.store.front_window_id())

    def test_chat_cannot_recall_a_password_span_in_the_same_browser_window(self):
        self.feed(T0, 6, {**SAFARI, "url_host": "news.example"})
        self.feed(T0 + 7, 2, {**SAFARI, "url_host": "login.example"}, secure_input=True)
        self.feed(T0 + 10, 1, {"app": "<hidden>", "own": True})
        self.store.close()
        reopened = self.open("attention.sqlite")
        self.assertTrue(read(reopened, T0)["focus"]["own"])
        self.assertNotIn("login.example", str(read(reopened, T0)))

    def test_progress_titles_keep_the_same_gaze(self):
        for elapsed in range(0, 13, 2):
            window = {**CODE, "title": f"Building {elapsed}/20"}
            self.feed(T0 + elapsed, 0, window)
        self.assertEqual(self.store.dwell()[1], 12)
        self.assertEqual((self.store.focus(), self.store.focus_snapshot()),
                         (window, {"focus": window, "observed_at": self.now}))
        self.now += 6
        self.assertEqual((self.store.focus(), self.store.focus_snapshot()), (None, None))

    def test_secure_input_drops_the_title(self):
        self.feed(T0, 3, SAFARI, secure_input=True)
        [(_, _, data)] = self.store._range("window", T0, self.now)
        self.assertNotIn("title", data)
        self.assertEqual(data["app"], "Safari")

    def test_every_browser_counts_as_browsing_also_a_channel_a_small_one_and_one_from_the_store(self):
        for bundle in ("com.google.Chrome", "com.apple.Safari", "com.apple.SafariTechnologyPreview", "com.kagi.kagimacOS",
                       "app.zen-browser.zen", "com.operasoftware.OperaGX", "org.mozilla.nightly", "net.librewolf.librewolf",
                       "firefox.exe", "zen.exe", "librewolf.exe", "Mozilla.Firefox_n80bbvh6b1yt2!App",
                       "Mozilla.FirefoxNightly_n80bbvh6b1yt2!App", "Mozilla.MozillaFirefoxBeta_n80bbvh6b1yt2!App",
                       "TheBrowserCompany.Dia_ttt1ap7aakyb4!Dia"):
            with self.subTest(bundle):
                self.assertEqual(category({"bundle_id": bundle}), "browsing")

    def test_url_host_never_keeps_a_path(self):
        self.feed(T0, 3, {**SAFARI, "url_host": "github.com/me/secret"})
        self.assertIsNone(self.store._range("window", T0, self.now)[0][2]["url_host"])

    def test_beats_from_before_a_clear_are_not_stored(self):
        for delete in (lambda: self.store.clear(T0), self.store.clear):
            with self.subTest(delete=delete):
                self.now = T0 + 10
                delete()
                self.store.ingest(beat(T0 + 9, SAFARI), absent=False)
                self.assertEqual(self.store.db.execute("SELECT * FROM events").fetchall(), [])

    def test_a_delete_that_fails_halfway_deletes_nothing(self):
        later = T0 + 31 * 86400
        deletes = {"since": (T0 + 20, lambda s: s.clear(T0)), "all": (T0 + 20, lambda s: s.clear()),
                   "delete_hidden": (T0 + 20, lambda s: s.delete_hidden(lambda data: True)),
                   "expire": (later, lambda s: s.expire(later))}
        for name, (now, delete) in deletes.items():
            with self.subTest(name):
                self.store = self.open(f"halfway-{name}.sqlite")
                db = self.store.db
                self.feed(T0, 10, SAFARI)
                self.feed(T0 + 11, 9, CODE)
                self.store.clip(T0, "wave", 1.0)
                self.store._flush_tally(force=True)
                self.store._flush_open(commit=True)
                shown = lambda: [db.execute(f"SELECT * FROM {table}").fetchall() for table in ("events", "rollup", "clips")]  # noqa: E731
                kept = shown()
                last = ("events WHEN old.id = (SELECT MAX(id) FROM main.events)" if name == "delete_hidden" else "clips")
                db.execute(f"CREATE TEMP TRIGGER refuse BEFORE DELETE ON main.{last} BEGIN SELECT RAISE(ABORT, 'refused'); END")
                self.now = now
                with self.assertRaisesRegex(sqlite3.IntegrityError, "refused"):
                    delete(self.store)
                self.assertEqual((db.in_transaction, shown()), (False, kept))
                db.execute("DROP TRIGGER refuse")
                if now != later:
                    self.feed(T0 + 21, 4, CODE)
                    self.assertEqual(self.store._range("window", T0, self.now)[-1][:2], (T0 + 11, T0 + 25))

    def test_input_never_reaches_sqlite(self):
        sensed = {"input": {"keys_10s": 31, "key_idle_s": 0.4, "moves_10s": 7}, "front_audio_out": True}
        self.feed(T0, 2, {**CODE, "category": "public.app-category.developer-tools"}, **sensed)
        self.assertEqual(self.store.app_category(CODE), "public.app-category.developer-tools")
        self.store.close()
        db = sqlite3.connect(str(self.path))
        self.addCleanup(db.close)
        stored = json.dumps(db.execute("SELECT * FROM events").fetchall())
        # the declared category stays in memory; only the app category it resolves to is kept
        for word in ("keys_10s", "key_idle_s", "moves_10s", "input", "front_audio_out", "app-category", "developer-tools"):
            self.assertNotIn(word, stored)
        self.assertIn("server.py", stored)

    def test_what_a_delete_a_reader_blocked_removes_leaves_the_disk_once_the_reader_goes(self):
        marker = "mc7-marker-" + "7c41d2" * 8

        deletes = {"since": lambda s: s.clear(T0),
                   "delete_hidden": lambda s: s.delete_hidden(lambda data: True),
                   "all": lambda s: s.clear()}
        for name, delete in deletes.items():
            with self.subTest(name):
                self.store = self.open(f"{name}.sqlite")
                self.store.db.execute("PRAGMA busy_timeout=50")
                self.store.db.execute("INSERT INTO events (bucket, start, duration, data) VALUES ('window', ?, 1, ?)",
                                      (T0, json.dumps({"app": "Safari", "title": marker})))
                self.store.db.commit()
                reader = sqlite3.connect(self.path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM events").fetchone()  # its snapshot holds the marker
                delete(self.store)
                wal = Path(f"{self.path}-wal")
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                truncate_owed()  # as the daemon does each minute
                on_disk = b"".join(f.read_bytes() for f in (self.path, wal) if f.exists())
                self.assertFalse(marker.encode() in on_disk, "left in the -wal or the main file")

    def test_with_the_daily_brief_off_the_users_time_and_hers_are_tallied_until_their_retention(self):
        with patch.dict(plugins.resolved, daily_brief=False):
            self.feed(T0, 10, CODE)
            self.store.her(T0, "sit")
            self.store.her(T0 + 10, "sit")
            self.store.clip(T0, "wave", 1.0)
            day = datetime.fromtimestamp(T0).date().isoformat()
            hours, clips = self.store.rollup(day, day)
            self.assertEqual(({key.split(":")[0] for _, _, key in hours}, clips), ({"active", "app", "her"}, {(day, "wave"): (1, 1.0)}))
            self.now = T0 + 31 * 86400
            self.store.her(self.now, "sit")
            self.assertEqual(self.store.db.execute("SELECT (SELECT COUNT(*) FROM rollup), (SELECT COUNT(*) FROM clips)").fetchone(), (0, 0))

    def test_a_store_of_the_version_before_keeps_its_statistics_and_loses_the_typed_text(self):
        self.feed(T0, 10, CODE)
        self.store.her(T0, "sit")
        self.store.her(T0 + 10, "sit")
        self.store.clip(T0, "wave", 1.0)
        self.store.close()
        kept = lambda db: [db.execute(f"SELECT * FROM {table} ORDER BY 1, 2, 3").fetchall() for table in ("rollup", "clips", "events")]  # noqa: E731
        diary = [f"my diary {i} " + "x" * (i * 40) for i in range(200)]
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (5,))
            db.execute("CREATE TABLE events_raw (id INTEGER PRIMARY KEY, ts REAL, kind TEXT, value TEXT)")
            db.execute("CREATE INDEX events_raw_ts ON events_raw (ts)")
            db.executemany("INSERT INTO events_raw (ts, kind, value) VALUES (?, 'text_input', ?)", [(T0 + i, text) for i, text in enumerate(diary)])
            db.commit()
            before = kept(db)
        self.assertTrue(all(before))
        self.assertIn(b"my diary", self.path.read_bytes())
        store = self.open("attention.sqlite")
        self.assertEqual(kept(store.db), before)
        for file in self.path.parent.glob(self.path.name + "*"):
            self.assertNotIn(b"my diary", file.read_bytes(), file.name)


MARK = re.compile("zq[a-z]+")
WORDS = ("zqopenepisode", "zqsecretapp", "zqsecretsite", "zqsecrettitle", "zqsecretpage", "zqsecretepisode", "zqsecretchat",
         "zqsecretday", "zqsecrettyped", "zqsecretlate")  # what a search asks for
INTEGRATION = "integration-token"
# What the app, her model and an outside agent read of what was observed; the blacklist page itself lists the entries.
LISTS_READS = ("/observation/sources", "/observation/briefs", "/task-understanding", "/episodes", "/brief/day",
               "/memory/export", "/memory/projects", "/memory/sessions")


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


class BlacklistChangeTest(unittest.TestCase):
    """The user excludes a window she has seen, has remembered and still sees: every word of it, which starts with
    zqsecret here, leaves by no exit while the entry stands, and what was stored before is read again once it goes."""

    def test_an_app_the_user_excludes(self):
        self.story("app_names", "zqsecretapp", {"app": "zqsecretapp", "title": "zqsecrettitle", "url_host": "zqsecretsite.test"})

    def test_a_site_the_user_excludes(self):
        self.story("domains", "zqsecretsite.test", {"app": "zqopenapp", "title": "zqsecretpage", "url_host": "zqsecretsite.test"})

    def test_a_title_the_user_excludes(self):
        self.story("titles", "zqsecrettitle", {"app": "zqopenapp", "title": "标题 zqsecrettitle", "url_host": None})

    def story(self, field, value, secret):
        world = self.world = Watched(self)
        self.addCleanup(world.close)
        ordinary = {"app": "zqopenapp", "title": "zqopentitle", "url_host": "zqopensite.test"}
        self.episodes = []
        for kind, window in (("open", ordinary), ("secret", secret)):
            self.observe(window, f"zq{kind}typed", f"zq{kind}shown")
            self.episode(f"zq{kind}episode", "", apps=[window["app"]], hosts=[window["url_host"]] if window["url_host"] else [],
                         titles=[window["title"]])
        if field != "domains":  # a coding session keeps its app and title, no site
            made = [self.session(ordinary, "zqopenwork"), self.session(secret, "zqsecretwork")]
            self.day("zqsecretday", made)
        else:
            self.day("zqopenday", [self.session(ordinary, "zqopenwork")])
        if field == "titles":  # what she remembers of a chat and an errand that only mention it
            self.episode("zqsecretchat", f"说起{value}")
            add_session(world.server.worklog, "zqsecreterrand", outcome=f"查了{value}")
        self.summarize()
        self.chat()
        before = self.read(world.prompts)
        stored = ["typed", "shown", "episode", *(["work", "day"] if field != "domains" else []),
                  *(["chat", "errand"] if field == "titles" else [])]
        self.assertLessEqual({f"zqsecret{word}" for word in stored} | {word for word in self.words(json.dumps(secret))
                                                                       if word.startswith("zqsecret")}, self.words(before))

        self.assertEqual(world.request("POST", "/blacklist", {"field": field, "value": value, "delete_existing": False})[0], 200)
        self.assertEqual(world.request("POST", "/blacklist/defaults")[0], 200)
        for late in (False, True):
            asked = len(world.prompts)
            if late:  # what was on its way from the window
                self.observe(secret, "zqsecretlate", "zqsecretlater")
                self.summarize()
            self.chat()
            hidden = self.read(world.prompts[asked:])
            self.assertEqual({place: found for place, text in hidden.items()
                              if (found := {word for word in self.words(text) if word.startswith("zqsecret")})}, {})
            self.assertEqual({word for word in self.words(before) if word.startswith("zqopen")}, self.words(hidden))
        self.assertEqual({place for place, text in self.kept().items() if "zqsecretlate" in text}, set())

        self.assertEqual(world.request("DELETE", "/blacklist", {"field": field, "value": value})[0], 200)
        self.chat()
        self.assertEqual(self.words(before) - self.words(self.read(world.prompts[-1:])), set())
        self.observe(secret, "zqsecretagain", "zqsecretnow")
        attention = world.server.attention
        for name, read in (("current window", [attention.focus(), attention.dwell()]),
                           ("timeline", world.request("GET", f"/integration/timeline?until={time.time() + 1}", token=INTEGRATION)[1]),
                           ("capture", world.server.capture.window_text())):
            self.assertIn("zqsecret", json.dumps(read, ensure_ascii=False, default=str), name)

    @staticmethod
    def words(places):
        return set(MARK.findall(places if isinstance(places, str) else "\n".join(places.values())))

    def post(self, path, body):
        status, answer = self.world.request("POST", path, body)
        self.assertIn(status, (200, 202), (path, answer))

    def observe(self, window, typed, shown):
        """Seven seconds of beats on window, then its typed text, its timeline records, its text."""
        world, ts = self.world, time.time()
        front = {"app": window["app"], "bundle_id": f"test.{window['app']}", "window_id": len(window["title"]) + 10,
                 "title": window["title"], "url_host": window["url_host"]}
        for _ in range(7):
            world.now += 1
            self.post("/user/coarse", {"ts": world.now, "idle_s": 0, "window": {"front": front}})
        record = {"app": window["app"], "window_title": window["title"], "url_host": window["url_host"]}
        self.post("/context/timeline", {"records": [{**record, "ts": ts, "kind": "window"},
                                                    {**record, "ts": ts + 0.5, "kind": "text_input", "text": f"写了 {typed}"}]})
        self.post("/context/text", {**front, "text": f"正文 {shown}", "source": "ax", "secure_input": False, "request_id": None})

    def episode(self, title, summary, **windows):
        now = time.time()
        self.episodes.append(add_episode(self.world.server.episodes, earlier(now, 600), now, title, summary,
                                         projects=[{"subject": "写东西"}], **windows))

    def session(self, window, title):
        """A coding session in window's app, labelled with its title."""
        log, now = self.world.server.worklog, time.time()
        ident = log.add_segment("agent_session", window["title"], earlier(now, 600), now, input_sha256=title,
                                requires=[], sources=[], agent=window["app"])
        log.complete_segment(ident, {"title": title, "status": "active", "next_steps": []})
        return ident

    def day(self, headline, sessions):
        self.world.server.worklog.put_day("day", datetime.now().date().isoformat(), {
            "headline": headline, "body": {"projects": [{"project": "写东西", "summary": headline}], "open_loops": []},
            "inject": headline, "partial": True, "sources": sessions, "requires": []})

    def chat(self):
        world = self.world
        status, body = world.request("POST", "/say", {"text": "看到什么", "source": "text"})
        self.assertEqual(status, 202, body)
        self.assertTrue(wait_for(lambda: not world.server._live_lines, HANG))

    def summarize(self):
        """The segment of now summarized by a model that repeats every word it reads."""
        def run(instructions, evidence, current):
            return {"title": "十分钟", "summary": " ".join(MARK.findall(json.dumps(evidence, ensure_ascii=False))), "threads": []}
        summarize(self.world.server.timeline, int(time.time() // SEGMENT_S) * SEGMENT_S, run)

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

    def read(self, prompts):
        """{exit: text} of every way out of what was observed: the reads, a turn's context and the model's prompts."""
        world, server = self.world, self.world.server
        attention, timeline, capture = server.attention, server.timeline, server.capture
        dump = lambda value: json.dumps(value, ensure_ascii=False, default=str)  # noqa: E731
        places = {f"GET {route}": dump(world.request("GET", route)[1]) for route in LISTS_READS}
        places["GET /attention/summary"] = dump(world.request("GET", "/attention/summary")[1])
        places["GET /integration/timeline"] = dump(world.request("GET", "/integration/timeline", token=INTEGRATION)[1])
        knowledge = world.controller.knowledge()
        remembered = ["episodes", "days"]
        for word in WORDS:
            found = [server.summaries.search(word), server.episodes.search(word, k=50),
                     {**knowledge.call("knowledge_search", {"query": word, "sources": remembered}), "query": None}]
            places[f"search {word}"] = dump(found)
        now, today = time.time(), datetime.now().date().isoformat()
        log = server.worklog
        places["remembered"] = dump([
            knowledge.call("knowledge_search", {"query": "", "sources": remembered}), world.controller.observations.tasks(),
            [knowledge.call("knowledge_read", {"source": "episodes", "id": str(i)}) for i in self.episodes],
            server.episodes.between(now - 86400, now + 1),
            log.inject(now, lambda row: True), log.sessions(), log.sessions_on(today), log.day(today)])
        places["turn context"] = server.context()
        places["model prompts"] = "\n".join(prompts)
        places["current window"] = dump([attention.focus(), attention.focus_snapshot(), attention.dwell(),
                                         [attention.front_window(app) for app in ("zqopenapp", "zqsecretapp")]])
        places["typed"] = dump(timeline.inputs(0))
        places["timeline"] = dump([timeline.now(), [timeline.records(s["segment"]) for s in timeline.segments()],
                                   server.summaries.latest(), server.summaries.between(0, now + 1)])
        places["capture"] = dump([capture.window_text(), capture.view()])
        return places
