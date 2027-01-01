"""Every way the user clears data, in one scene each, with something of every kind stored (chat, memories,
observation, summaries, work cards, jobs, unread lines) and with work still running when the clear comes: what the
clear covers is found nowhere under the state directory (every table of every SQLite file, every file's bytes) nor in
what agentd answers or replays, what it does not cover stays where it was, the work that was running stores none of
what the clear covers when it ends, and the same clear a second time deletes and moves nothing.

Left out, each where its rule says why: the words of a reply a clear takes back (they stay in its chat bubble and in
her history window until the product decides otherwise), files a job wrote to a folder (none is written here) and what
a switched-off feature other than Screen Awareness leaves behind."""
from contextlib import closing
import http.client
import json
import mmap
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock
from types import SimpleNamespace

import support  # noqa: F401

from brain.egress import EgressPolicy  # noqa: E402
from brain.provider import Mouth  # noqa: E402
from character_agent.integration import CharacterAgentController  # noqa: E402
from character_agent.services.worklog import WorkLogService  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
from infra import paths  # noqa: E402
from infra.store import truncate_owed  # noqa: E402
from infra.store_copy import StoreCopy  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.summary import Summarizer
from observation.timeline import Timeline  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from support import HANG, add_episode, add_session, enable_plugins, serve_in_thread, wait_for  # noqa: E402
from test_character_agent_runtime import FakeSession  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
QUIET = 3600  # seconds: a conversation this quiet is read by her next memory extraction
# what the app reads; with the feed a reconnecting client is replayed and the window her next line is written with
READS = ("/memory", "/memory/projects", "/memory/sessions", "/memory/export", "/desktop/inbox", "/stack", "/episodes",
         "/trace/turns", "/conversations", "/agent/runs", "/memory/runs",
         "/work", "/attention/summary", "/task-understanding",
         "/observation/briefs", "/memory/sessions")
# times and durations in a read, which go on as it waits, and the count of privacy syncs each sync adds 1 to
CLOCK = re.compile(r'\b\d+\.\d+|\b\d{13}\b|"consent_epoch": \d+')
# The memory runs' record of what each run read: a clear of anything a run may have read blanks every record.
RUN_RECORDS = ("character-agent/runs.sqlite:character_runs", "GET /memory/runs", "GET /agent/runs")
# the time of the last clear, which each clear sets
CLEARED_AT = {("timeline.sqlite", "now", "floor"), ("activity.sqlite", "coding_floor", "at")}
# What the last conversation's deletion leaves: one empty conversation, under a new id.
FRESH_CONVERSATION = ("agentd.sqlite:conversations", "agentd.sqlite:conversation_settings", "agentd.backup.sqlite:conversations",
                      "agentd.backup.sqlite:conversation_settings", "GET /conversations")


class World:
    """agentd as main() assembles it over one state directory, with her character agent, whose model is a double that
    answers what replies holds and, while hold is set, waits for it or for a cancel."""

    def __init__(self, case):
        enable_plugins(case)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = root = Path(self.tmp.name)
        server = self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        server.character = "aster"
        self.db = db = support.give_stores(case, server, root)
        lists = server.stored_blacklist()
        server.inbox.keep(root / "inbox.json", "launch-1")
        server.load_receipts(db)
        server.attention = AttentionStore(paths.attention_db(root), lists)
        server.timeline = Timeline(paths.timeline_db(root), lists, server.summaries)
        server.capture = build_capture(server.feed, server.attention, root, True, db)
        server.egress = EgressPolicy()
        support.model_services(server, root, db)
        server.share_screen_text = server.share_typed_text = True
        server.mouth = Mouth(**support.dev_character())
        self.copies = StoreCopy(db, lambda *args: case.fail(args))
        self.replies, self.hold, self.entered = [], None, threading.Event()
        controller = self.controller = server.character_agent = CharacterAgentController(
            server, root, session_factory=lambda definitions: FakeSession(self.script))
        controller.engine.discovery = SimpleNamespace(scan=lambda **_: {"runtimes": [], "scanned_at": 0})
        controller.configure({"backend": "pi", "runtime_source": "bundled"})
        self.thread = serve_in_thread(server)
        # one for each thread: a connection of its own for each request uses up the machine's ports
        self.connections = threading.local()

    def script(self, session, prompt, options):
        hold = self.hold
        if hold is not None:
            session.interrupt_hook = hold.set  # a cancel ends the model's stream
            self.entered.set()
            hold.wait(HANG)
            if session.interrupted or session.closed:
                return
        text = self.replies.pop(0) if self.replies else "好。"
        yield {"type": "text_delta", "text": text}
        yield {"type": "result", "success": True, "text": text, "session_id": "sdk-test",
               "usage": {"input_tokens": 2, "output_tokens": 1}}

    def tick(self):
        """The daily copy of the user's store as the next tick leaves it."""
        truncate_owed()
        self.copies.tick()
        self.copies.thread.join(HANG)

    def close(self):
        server = self.server
        self.connections.conn.close()
        if self.hold is not None:
            self.hold.set()
        server.shutdown()
        server.server_close()
        self.thread.join(2)
        self.controller.close()
        self.controller.store.close()
        if self.controller.workspace is not None:
            self.controller.workspace.close()
        server.seen_stores["timeline"].close()
        server.tally.close()
        self.db.close()
        self.tmp.cleanup()

    def request(self, method, path, body=None, token=UI):
        conn = getattr(self.connections, "conn", None)
        if conn is None:
            conn = self.connections.conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=HANG)
        conn.request(method, path, body=None if body is None else json.dumps(body).encode(),
                     headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
        response = conn.getresponse()
        raw = response.read()
        try:
            return response.status, json.loads(raw or b"null")
        except ValueError:
            return response.status, raw.decode("utf-8", "replace")

    def conversation(self):
        return self.server.history.conversations.active

    def dump(self):
        """{place: text}: every table of every SQLite file under the state directory, every file's bytes, each read."""
        self.server.trace.flush()
        places = {}
        for path in sorted(self.root.rglob("*")):
            if path.is_file():
                name = path.relative_to(self.root).as_posix()
                data = read_all(path)
                places[f"bytes:{name}"] = data.decode("latin-1")
                if data[:16] == b"SQLite format 3\x00":
                    places.update(tables(path, name))
        for route in READS:
            places[f"GET {route}"] = CLOCK.sub("", json.dumps(self.request("GET", route)[1], ensure_ascii=False))
        places["feed"] = json.dumps(self.server.feed.since(0), ensure_ascii=False, default=str)
        places["diag"] = json.dumps(self.server.diag.since(0), ensure_ascii=False, default=str)
        places["mouth window"] = json.dumps(self.server.window(), ensure_ascii=False, default=str)
        return places


def read_all(path):
    """Every byte of path. A -shm file through a mapped view, as SQLite reads it: on Windows SQLite holds exclusive
    byte-range locks in it while the server writes, which fail a read() of those bytes but not a mapping. Other files
    by read(): SQLite cannot truncate a WAL file someone has mapped."""
    if not path.name.endswith("-shm"):
        return path.read_bytes()
    with path.open("rb") as file:
        if not os.fstat(file.fileno()).st_size:
            return b""
        with mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as view:
            return view[:]


def tables(path, name):
    places = {}
    with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
        for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
            columns = [f'"{column}"' for _, column, *_ in db.execute(f'PRAGMA table_info("{table}")')
                       if (name, table, column) not in CLEARED_AT]
            rows = db.execute(f'SELECT {", ".join(columns) or "NULL"} FROM "{table}"').fetchall()
            places[f"{name}:{table}"] = "\n".join(
                "\t".join(v.decode("latin-1") if isinstance(v, bytes) else str(v) for v in row) for row in rows)
    return places


def kept(place):
    """Whether a place is compared as kept: file bytes move as the WAL is copied back, and RUN_RECORDS is blanked."""
    return not place.startswith("bytes:") and place not in RUN_RECORDS


def where(places, token, everywhere=True):
    """The places holding token; not everywhere: the stored ones, as kept compares them, leaving out the reads, which
    show what is left (the page read before a deleted one, say)."""
    return sorted(place for place, text in places.items() if token in text
                  and (everywhere or kept(place) and not place.startswith(("GET ", "feed", "diag", "mouth window"))))


class Item(SimpleNamespace):
    """One thing stored under one marker: its kind and what a clear selects it by."""


class Run:
    """One scene on a fresh World: what is stored in it; a late step leaves work running that ends after the clear."""

    def __init__(self, world):
        self.world, self.items, self.late, self.last_line = world, [], [], None

    def store(self):
        """Something of every kind, with one that a clear of a part covers and one that it keeps."""
        self.chat("zqsaida", "zqreplya")
        self.fact("zqfacta")
        self.fact("zqfactb")
        for n, (app, age, requires) in zip("abc", (("Notes", 5400, ["window_text"]), ("Notes", 1800, ["background_screenshots"]),
                                                   ("Xcode", 60, ["typed_text"]))):
            self.observe(f"zqtitle{n}", f"zqtyped{n}", f"zqrecord{n}", app, age)
            self.episode(f"zqepisode{n}", app, age, requires)
            self.work(f"zqwork{n}", requires)
        self.new_conversation()
        self.chat("zqsaidb", "zqreplyb")
        self.job("zqjob")
        self.unread("zqunread")

    def add(self, kind, mark, **attrs):
        self.items.append(Item(kind=kind, marker=mark, **attrs))

    def chat(self, said, reply):
        world = self.world
        world.replies.append(f"回{reply}")
        status, body = world.request("POST", "/say", {"text": f"记一下{said}", "source": "text"})
        assert status == 202, (status, body)
        assert wait_for(lambda: not world.server._live_lines, HANG)
        self.last_line = body["line_id"]
        for mark in (said, reply):
            self.add("chat", mark, conversation=world.conversation())

    def new_conversation(self):
        status, body = self.world.request("POST", "/conversations", {"title": "新话题"})
        assert status in (200, 201), (status, body)

    def fact(self, mark):
        status, body = self.world.request("POST", "/memory/facts", {"text": f"喜欢{mark}"})
        assert status in (200, 201), (status, body)
        self.add("fact", mark, fact_id=body["fact_id"])

    def observe(self, title, typed, record, app, age):
        """A window, what was typed in it and its timeline record, as the shell sends them."""
        world, ts = self.world, time.time() - age
        beat = {"ts": ts, "idle_s": 0, "window": {"front": {"app": app, "window_id": 7, "title": f"窗口{title}"}}}
        record_body = {"records": [{"ts": ts, "kind": "window", "app": app, "window_title": f"标题{record}"},
                                   {"ts": ts, "kind": "text_input", "app": app, "text": f"输入{typed}"}]}
        for path, body, token in (("/user/coarse", beat, UI), ("/context/timeline", record_body, UI)):
            status, answer = world.request("POST", path, body, token)
            assert status == 200, (path, status, answer)
        for sub, mark in (("title", title), ("typed", typed), ("record", record)):
            self.add("observed", mark, sub=sub, app=app, ts=ts)

    def episode(self, mark, app, age, requires):
        end = time.time() - age
        ident = add_episode(self.world.server.episodes, end - 600, end, f"在做{mark}", apps=[app],
                            projects=[{"subject": "写代码"}], requires=requires)
        self.add("episode", mark, episode_id=ident, app=app, end=end, requires=set(requires))

    def work(self, mark, requires, generation=None):
        add_session(self.world.server.worklog, f"会话{mark}", requires, generation=generation)
        if generation is None:
            self.add("work", mark, requires=set(requires))

    def job(self, mark):
        self.world.controller.jobs.store.submit(f"查{mark}", {"user_request": f"查一下{mark}"},
                                                conversation_id=self.world.conversation(), source_turn_id=self.last_line)
        self.add("job", mark)

    def unread(self, mark):
        self.world.server.proactive_log.shown("t1", "thought", "error", None, f"想到{mark}", None, None, time.time())
        self.world.server.inbox.add_unread({"kind": "thought", "id": "t1", "text": f"想到{mark}"})
        self.add("unread", mark)

    def late_work(self, mark, requires):
        """A session record her work memory is still writing: it was asked for before the clear."""
        generation = self.world.server.worklog.generation
        self.late.append(lambda: self.work(mark, requires, generation))
        self.add("work", mark, requires=set(requires), late=True)

    def late_chat(self, said, reply):
        """A line whose reply the model is still writing."""
        world = self.world
        world.hold, world.replies = threading.Event(), [f"回{reply}"]
        world.entered.clear()
        status, body = world.request("POST", "/say", {"text": f"记一下{said}", "source": "text"})
        assert status == 202, (status, body)
        assert world.entered.wait(HANG)
        conversation = world.conversation()

        def end():
            world.hold.set()
            assert wait_for(lambda: not world.server._live_lines, HANG)
            world.hold = None
        self.late.append(end)
        for mark in (said, reply):
            self.add("chat", mark, conversation=conversation, late=True)

    def late_extract(self, mark):
        """Her memory extraction reading a chat line that went quiet, its model still answering."""
        world = self.world
        pipeline, quote = world.controller.memory_pipeline, f"记住{mark}"
        world.server.history.record(turn_id=mark, source="text", character_id="aster", persona_revision="v1",
                                    user_text=quote, reply="好", state="completed", started_at=time.time() - 660)
        world.replies = [json.dumps({"title": "偏好", "summary": quote, "no_new_knowledge": False, "projects": [
            {"subject": quote, "goal": quote, "evidence": [f"history:{mark}"]}]}, ensure_ascii=False)]
        world.hold = threading.Event()
        world.entered.clear()
        pipeline.clock = lambda: time.time() + QUIET

        def extract():
            try:
                pipeline.run_once()
            except ValueError:
                pass  # a run the clear ended; its journal records it
        extraction = threading.Thread(target=extract, daemon=True)
        extraction.start()
        assert wait_for(lambda: world.entered.is_set() or not extraction.is_alive(), HANG) and world.entered.is_set()
        conversation = world.conversation()

        def end():
            world.hold.set()
            extraction.join(HANG)
            world.hold = None
        self.late.append(end)
        self.add("extract", mark, conversation=conversation, late=True)

    def awareness_off(self):
        """agentd after a start with Screen Awareness off: what the feature stored stays, and nothing uses it."""
        server = self.world.server
        server.idle_timeline, server.timeline = server.timeline, None
        server.her_tally, server.attention = server.attention, None
        self.world.controller.observations = None

    def clear(self, kind, pick, target):
        """(status, body) of the clear's request; target: the id of the conversation, fact or summary it deletes."""
        world = self.world
        if kind == "facts":
            return world.request("DELETE", "/memory?scope=facts")
        if kind == "attention":
            return world.request("DELETE", "/attention")
        if kind == "range":
            return world.request("DELETE", f"/observation?range={pick}")
        if kind == "blacklist":
            return world.request("POST", "/blacklist", {"field": "app_names", "value": pick, "delete_existing": True})
        if kind == "revoke":
            world.server.consent.revoke([pick]); world.server.sync_privacy()
            return 200, {}
        if kind == "conversation":
            found = world.server.history.conversations.get(target)
            self.revision = found["revision"] if found else self.revision
            return world.request("DELETE", f"/conversations/{target}", {"expected_version": self.revision})
        if kind == "episode":
            return world.request("DELETE", f"/episodes/{target}")
        with world.server.memory.lock:
            version = world.db.execute("SELECT MAX(version) FROM facts WHERE fact_id=?", (target,)).fetchone()[0] or 1
        return world.request("DELETE", f"/memory/facts/{target}?expected_version={version}")

    def target(self, kind, pick):
        """The id a clear of one conversation, fact or summary names: the active conversation, else the item stored
        under pick; None for the other clears."""
        if kind == "conversation":
            return self.world.conversation()
        if kind not in ("fact", "episode"):
            return None
        item = next(item for item in self.items if item.marker == pick)
        return item.episode_id if kind == "episode" else item.fact_id


def covered(clear, item, status, target):
    """True: the clear takes item; False: it keeps it where it was; None: this property does not say (why: the
    comment). target: the id a clear of one conversation, fact or summary named."""
    kind, pick = clear
    if status != 200:
        return False
    if item.kind == "extract":
        # the line it reads goes with these, and no memory drawn from that line is stored after them
        return kind == "conversation" and item.conversation == target or None
    if item.kind == "chat" and kind != "conversation":
        return None  # a reply that read what a memory or observation clear takes is taken back: its words stay
    if item.kind == "job" and kind != "conversation":
        return None  # a job such a reply dispatched is stopped and blanked with it
    if item.kind == "unread":  # a thought may quote whatever she saw
        return kind in ("attention", "range", "blacklist", "revoke")
    if kind == "conversation":
        return item.kind == "chat" and item.conversation == target
    if kind == "facts":
        return item.kind == "fact"
    if kind == "fact":
        return item.kind == "fact" and item.fact_id == target
    if kind == "episode":
        return item.kind == "episode" and item.episode_id == target
    if kind == "attention":
        return item.kind in ("observed", "episode")
    if kind == "range":
        cutoff = time.time() - 3600  # range=1h
        return item.kind == "observed" and item.ts >= cutoff or item.kind == "episode" and item.end > cutoff
    if kind == "blacklist":
        return item.kind in ("observed", "episode") and item.app == pick
    if item.kind in ("work", "episode"):  # revoke
        return pick in item.requires
    if item.kind == "observed":
        # the title of a window that was only in front is no window text
        return {"window_text": "record", "typed_text": "typed"}.get(pick) == item.sub or None
    return False


def nothing_more(kind, status, body):
    """Whether the second of two identical clears answered that it deleted nothing."""
    if kind in ("fact", "episode"):
        return status == 404
    if kind == "conversation":  # a repeated delete is answered as the first one, from its record
        return status in (200, 404)
    if status != 200:
        return False
    if kind == "blacklist":
        return body["added"] is False and not any(body["deleted"].values())
    if kind == "revoke":
        return True
    return not any(value for value in body.values() if isinstance(value, int))


# scene: (the clear, what it picks, the Run step right before it: work still running, or Screen Awareness off)
SCENES = {
    "facts while memories are drawn from the chat": ("facts", None, "late_extract"),
    "facts while she answers": ("facts", None, "late_chat"),
    "attention while memories are drawn from the chat": ("attention", None, "late_extract"),
    "the last hour while memories are drawn from the chat": ("range", "1h", "late_extract"),
    "a program put on the blacklist": ("blacklist", "Xcode", None),
    "window text no longer allowed": ("revoke", "window_text", "late_work"),
    "background screenshots no longer allowed": ("revoke", "background_screenshots", "late_work"),
    "typed text no longer allowed": ("revoke", "typed_text", "late_work"),
    "a conversation": ("conversation", None, None),
    "a conversation while she answers in it": ("conversation", None, "late_chat"),
    "a conversation while memories are drawn from it": ("conversation", None, "late_extract"),
    "one fact": ("fact", "zqfactb", None),
    "one summary": ("episode", "zqepisodeb", None),
    "facts with Screen Awareness off": ("facts", None, "awareness_off"),
    "attention with Screen Awareness off": ("attention", None, "awareness_off"),
    "the last hour with Screen Awareness off": ("range", "1h", "awareness_off"),
    "a program put on the blacklist with Screen Awareness off": ("blacklist", "Xcode", "awareness_off"),
    "window text no longer allowed with Screen Awareness off": ("revoke", "window_text", "awareness_off"),
}
LATE = {"late_chat": ("zqlatesaid", "zqlatereply"), "late_extract": ("zqlateread",),
        "late_work": ("zqlatework", ["window_text", "background_screenshots", "typed_text"]), "awareness_off": ()}


class ClearProperties(unittest.TestCase):
    def setUp(self):
        # The day's report (from 09:00 local), the ten-minute summary and a user whose beats stop coming go by the wall clock and would write rows between two clears.
        for service, tick in ((WorkLogService, lambda service, now: None), (Summarizer, lambda service: None), (UserNow, lambda service, now: None)):
            scheduled = mock.patch.object(service, "tick", tick)
            scheduled.start()
            self.addCleanup(scheduled.stop)

    def check(self, run, clear, late):
        """The failures of the clear, each a line."""
        world = run.world
        run.store()
        if late:
            getattr(run, late)(*LATE[late])
        target = run.target(*clear)
        world.tick()
        before = world.dump()
        status, body = run.clear(*clear, target)
        for end in run.late:
            end()
        world.tick()
        after = world.dump()
        again = run.clear(*clear, target)
        world.tick()
        twice = world.dump()
        failures = [] if status in (200, 409) else [f"the clear answered {status} {body}"]
        # A refused clear (a conversation still answering) asked again once that work ended is a new clear.
        repeated = status == 200
        if repeated and not nothing_more(clear[0], *again):
            failures.append(f"the second clear answered {again}")
        for item in run.items:
            scope = covered(clear, item, status, target)
            if scope and where(after, item.marker):
                failures.append(f"{item.kind} {item.marker} is left in {where(after, item.marker)}")
            elif scope is False and not getattr(item, "late", False) \
                    and where(before, item.marker, False) != where(after, item.marker, False):
                failures.append(f"{item.kind} {item.marker}, which the clear does not cover, moved from "
                                f"{where(before, item.marker, False)} to {where(after, item.marker, False)}")
        fresh = FRESH_CONVERSATION if clear[0] == "conversation" else ()
        moved = [place for place in set(after) | set(twice)
                 if kept(place) and place not in fresh and after.get(place) != twice.get(place)
                 and not place.startswith(("GET /trace", "activity.sqlite:trace_events", "feed", "diag"))]
        if repeated and moved:
            failures.append(f"the second clear changed {sorted(moved)}")
        return failures

    def test_a_clear_leaves_what_it_covers_nowhere_the_rest_where_it_was_and_twice_is_once(self):
        for scene, (kind, pick, late) in SCENES.items():
            with self.subTest(scene):
                world = World(self)
                try:
                    self.assertEqual(self.check(Run(world), (kind, pick), late), [])
                finally:
                    world.close()
