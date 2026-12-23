"""Every way the user clears data, after random but repeatable sequences of what is stored (chat, memories,
observation, summaries, work cards, jobs, unread lines) and with work still running when the clear comes: what the
clear covers is found nowhere under the state directory (every table of every SQLite file, every file's bytes) nor in
what agentd answers or replays, what it does not cover stays where it was, the work that was running stores none of
what the clear covers when it ends, and the same clear a second time deletes and moves nothing.

Left out, each where its rule says why: the words of a reply a clear takes back (they stay in its chat bubble and in
her history window until the product decides otherwise), files a job wrote to a folder (none is written here) and what
a feature switched off leaves behind (every plug-in is on here)."""
from contextlib import closing
import http.client
import json
import mmap
import os
from pathlib import Path
import random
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
from character.character_state import CharacterState  # noqa: E402
from character.proactive_log import ProactiveLog  # noqa: E402
from character_agent.integration import CharacterAgentController  # noqa: E402
from character_agent.services.observation_briefs import ObservationBriefs  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
from infra import paths  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.history import History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from support import HANG, add_episode, deny_blacklist, enable_plugins, serve_in_thread, wait_for  # noqa: E402
from test_character_agent_runtime import FakeSession  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
SEEDS = range(60)
APPS = ("Xcode", "Notes")
PERMISSIONS = ("window_text", "page_text", "typed_text")
RANGES = {"15m": 900, "1h": 3600}  # DELETE /observation?range=
AGES = (60, 1800, 5400)  # seconds before now an observation or summary is from: inside 15m, inside 1h, before both
QUIET = 3600  # seconds: a conversation this quiet is read by her next memory extraction
# what the app reads; with the feed a reconnecting client is replayed and the window her next line is written with
READS = ("/history", "/memory", "/memory/tasks", "/memory/export", "/desktop/inbox", "/stack", "/episodes",
         "/trace/events", "/trace/turns", "/conversations", "/agent/runs", "/memory/runs", "/agent/goals", "/agent/jobs",
         "/agent/tasks", "/agent/deliveries", "/attention/summary", "/task-understanding", "/observation/state",
         "/observation/briefs", "/day/segments", "/tasks", "/memory/sessions")
# times and durations in a read, which go on as it waits, and the count of privacy syncs each sync adds 1 to
CLOCK = re.compile(r'\b\d+\.\d+|\b\d{13}\b|"consent_epoch": \d+')
# The memory runs' record of what each run read: a clear of anything a run may have read blanks every record.
RUN_RECORDS = ("agentd.sqlite:memory_agent_runs", "GET /memory/runs")
# What a reset or a cleared chat starts again with: one empty conversation, under a new id.
FRESH_CONVERSATION = ("agentd.sqlite:conversations", "agentd.sqlite:conversation_settings", "GET /conversations")


def marker(rng):
    """A token no tokenizer splits and no other text contains."""
    return "zq" + "".join(rng.choice("bcdfghjkmnpqrstvwxz") for _ in range(10))


class World:
    """agentd as main() assembles it over one state directory, with her character agent, whose model is a double that
    answers what replies holds and, while hold is set, waits for it or for a cancel."""

    def __init__(self, case):
        enable_plugins(case)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = root = Path(self.tmp.name)
        lock = threading.RLock()
        self.db = db = open_store(paths.agentd_db(root))
        server = self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        server.character, server.state_dir = "aster", root
        server.inbox.keep(root / "inbox.json", "launch-1")
        server.history = History(db, lock=lock, character_id="aster")
        server.proactive_log = ProactiveLog(db, lock=lock)
        lists = Blacklist(deny_blacklist(paths.blacklist(root)))
        server.episodes = Episodes(db, lock=lock, blacklist=lists)
        server.worklog = WorkLog(db, lambda: server.character, lock=lock, blacklist=lists)
        server.memory = Memory(db, lock=lock)
        server.trace = TraceStore(db, lock=lock, producer_epoch=server.registry.epoch)
        server.load_receipts(db, lock=lock)
        server.state = CharacterState(db, lambda cid: None)
        server.state.use("aster")
        server.attention = AttentionStore(paths.attention_db(root), lists)
        server.timeline = Timeline(paths.timeline_db(root), server.attention.blacklist)
        server.capture = build_capture(server.feed, server.attention, root, True, budget_db=db, budget_lock=lock)
        server.egress = EgressPolicy()
        support.model_services(server, root, db, lock)
        server.share_page_text = server.share_typed_text = True
        server.mouth = Mouth(**support.dev_character())
        self.replies, self.hold, self.entered = [], None, threading.Event()
        controller = self.controller = server.character_agent = CharacterAgentController(
            server, root, session_factory=lambda definitions: FakeSession(self.script))
        controller.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {"runtimes": [], "scanned_at": 0})
        controller.configure({"backend": "pi", "runtime_source": "bundled"})
        self.thread = serve_in_thread(server)
        # one for each thread: a connection of its own for each of 4500 requests uses up the machine's ports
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
        yield {"type": "result", "success": True, "final_text": text, "session_id": "sdk-test",
               "usage": {"input_tokens": 2, "output_tokens": 1}}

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
        server.timeline.close()
        server.attention.close()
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
        places["mouth window"] = json.dumps(self.server.mouth.history, ensure_ascii=False, default=str)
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
            rows = db.execute(f'SELECT * FROM "{table}"').fetchall()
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
    """One plan carried out on a fresh World: its steps store items; late steps leave work running that ends after
    the clear."""

    def __init__(self, world):
        self.world, self.items, self.late, self.last_line = world, [], [], None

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

    def observe(self, title, page, typed, record, app, age):
        """A window, its page, what was typed in it and its timeline record, as the shell and the browser send them."""
        world, ts = self.world, time.time() - age
        beat = {"ts": ts, "idle_s": 0, "front": {"app": app, "window_id": 7, "title": f"窗口{title}"}}
        page_body = {"type": "page", "ts": ts, "url_host": "example.com", "title": "Docs", "text": f"正文{page}",
                     "browser_session": "s", "tab_id": 1}
        typed_body = {"events": [{"ts": ts, "kind": "value", "app": app, "value": f"输入{typed}"}]}
        record_body = {"records": [{"ts": ts, "kind": "window", "app": app, "window_title": f"标题{record}"}]}
        for path, body, token in (("/context/attention", beat, UI), ("/context/browser", page_body, HOOK),
                                  ("/context/events", typed_body, UI), ("/context/timeline", record_body, UI)):
            status, answer = world.request("POST", path, body, token)
            assert status == 200, (path, status, answer)
        for sub, mark in (("title", title), ("page", page), ("typed", typed), ("record", record)):
            self.add("observed", mark, sub=sub, app=app, ts=ts)

    def episode(self, mark, app, age, requires):
        end = time.time() - age
        ident = add_episode(self.world.server.episodes, end - 600, end, f"在做{mark}", apps=[app],
                            projects=[{"subject": "写代码"}], requires=requires)
        self.add("episode", mark, episode_id=ident, app=app, end=end, requires=set(requires))

    def work(self, mark, requires, generation=None):
        now = time.time()
        self.world.server.worklog.upsert_task(
            {"project": None, "title": f"任务{mark}", "goal": "g", "goal_authority": "inferred", "status": "active",
             "status_authority": "inferred", "progress": "p", "next_step": None, "blockers": [], "first_at": now,
             "last_at": now, "requires": list(requires)}, generation=generation)
        if generation is None:
            self.add("work", mark, requires=set(requires))

    def job(self, mark):
        self.world.controller.jobs.store.submit(f"查{mark}", {"user_request": f"查一下{mark}"},
                                                conversation_id=self.world.conversation(), source_turn_id=self.last_line)
        self.add("job", mark)

    def unread(self, mark):
        self.world.server.inbox.add_unread({"kind": "thought", "id": mark, "text": f"想到{mark}"})
        self.add("unread", mark)

    def late_work(self, mark, requires):
        """A work card her work memory is still writing: it was asked for before the clear."""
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
        world.replies = [json.dumps({"title": "偏好", "summary": "s", "projects": [], "no_new_knowledge": False,
                                     "memories": [{"scope": "shared", "kind": "preference", "text": quote, "evidence": [
                                         {"source_id": f"history:{mark}", "quote": quote}]}]}, ensure_ascii=False)]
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

    def clear(self, kind, pick, target):
        """(status, body) of the clear's request; target: the id of the conversation, fact or summary it deletes."""
        world = self.world
        if kind == "reset":
            return world.request("POST", "/reset", {"confirm": "delete all local data"})
        if kind in ("history", "facts", "all"):
            return world.request("DELETE", f"/memory?scope={kind}")
        if kind == "attention":
            return world.request("DELETE", "/attention")
        if kind == "range":
            return world.request("DELETE", f"/observation?range={pick}")
        if kind == "blacklist":
            return world.request("POST", "/blacklist", {"field": "app_names", "value": pick, "delete_existing": True})
        if kind == "revoke":
            return world.request("POST", "/context/privacy/sync", {"revoke": [pick]})
        if kind == "conversation":
            found = world.server.history.conversations.get(target)
            self.revision = found["revision"] if found else self.revision
            return world.request("DELETE", f"/conversations/{target}", {"expected_version": self.revision})
        if kind == "episode":
            return world.request("DELETE", f"/episodes/{target}")
        status, body = world.request("GET", f"/memory/facts/{target}/cascade")
        cascade = ",".join(body["fact_ids"]) if status == 200 else ""
        with world.server.memory.lock:
            version = world.db.execute("SELECT MAX(version) FROM facts WHERE fact_id=?", (target,)).fetchone()[0] or 1
        return world.request("DELETE", f"/memory/facts/{target}?expected_version={version}&cascade={cascade}")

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
    if kind == "reset":
        return True
    if item.kind == "extract":
        # the line it reads goes with these, and no memory drawn from that line is stored after them
        return kind in ("history", "all") or (kind == "conversation" and item.conversation == target) or None
    if item.kind == "chat" and kind not in ("history", "all", "conversation"):
        return None  # a reply that read what a memory or observation clear takes is taken back: its words stay
    if item.kind == "job" and kind not in ("history", "all", "conversation"):
        return None  # a job such a reply dispatched is stopped and blanked with it
    if kind == "history":
        return item.kind in ("chat", "unread")  # a queued job stays for its worker to settle
    if kind == "all":
        return item.kind in ("chat", "fact", "unread")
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
        cutoff = time.time() - RANGES[pick]
        return item.kind == "observed" and item.ts >= cutoff or item.kind == "episode" and item.end > cutoff
    if kind == "blacklist":  # the page came from a browser, which the entry does not name
        return item.kind in ("observed", "episode") and item.app == pick and getattr(item, "sub", None) != "page"
    if item.kind in ("work", "episode"):  # revoke
        return pick in item.requires
    if item.kind == "observed":
        # a window's title and its timeline record are no window text; its frames, which are, are not marked here
        return {"page_text": "page", "typed_text": "typed"}.get(pick) == item.sub or None
    return False


def nothing_more(kind, status, body):
    """Whether the second of two identical clears answered that it deleted nothing."""
    if kind in ("fact", "episode"):
        return status == 404
    if kind == "conversation":  # a repeated delete is answered as the first one, from its record
        return status in (200, 404)
    if status != 200:
        return False
    if kind == "reset":
        # the empty conversation the first reset started goes with the second
        return not any(n for table, n in body["deleted"].items() if table not in ("conversations", "conversation_settings"))
    if kind == "blacklist":
        return body["added"] is False and not any(body["deleted"].values())
    if kind == "revoke":
        return True
    return not any(value for value in body.values() if isinstance(value, int))


def plan(rng):
    """Steps (name, args), the last one the clear."""
    mark = lambda: marker(rng)  # noqa: E731
    makers = {
        "chat": lambda: {"said": mark(), "reply": mark()},
        "new_conversation": lambda: {},
        "fact": lambda: {"mark": mark()},
        "observe": lambda: {"title": mark(), "page": mark(), "typed": mark(), "record": mark(), "app": rng.choice(APPS),
                            "age": rng.choice(AGES)},
        "episode": lambda: {"mark": mark(), "app": rng.choice(APPS), "age": rng.choice(AGES),
                            "requires": rng.sample(PERMISSIONS, rng.randint(0, 2))},
        "work": lambda: {"mark": mark(), "requires": rng.sample(PERMISSIONS, rng.randint(0, 2))},
        "job": lambda: {"mark": mark()},
        "unread": lambda: {"mark": mark()},
    }
    steps = [(name, makers[name]()) for name in (rng.choice(list(makers)) for _ in range(rng.randint(2, 6)))]
    if rng.random() < 0.5:
        steps.append(("late_work", {"mark": mark(), "requires": rng.sample(PERMISSIONS, rng.randint(0, 2))}))
    late = rng.random()
    if late < 0.3:
        steps.append(("late_chat", {"said": mark(), "reply": mark()}))
    elif late < 0.6:
        steps.append(("late_extract", {"mark": mark()}))
    clears = [("reset", None), ("history", None), ("facts", None), ("all", None), ("attention", None),
              ("range", rng.choice(list(RANGES))), ("blacklist", rng.choice(APPS)), ("revoke", rng.choice(PERMISSIONS)),
              ("conversation", None)]
    for name in ("fact", "episode"):
        marks = [args["mark"] for step, args in steps if step == name]
        clears += [(name, rng.choice(marks))] if marks else []
    kind, pick = rng.choice(clears)
    return steps + [("clear", {"kind": kind, "pick": pick})]


class ClearProperties(unittest.TestCase):
    def setUp(self):
        # The scheduled brief starts by the wall clock (09:00 local) and would write rows between two clears.
        scheduled = mock.patch.object(ObservationBriefs, "tick", lambda briefs: None)
        scheduled.start()
        self.addCleanup(scheduled.stop)

    def carry_out(self, steps):
        """The failures of steps on a fresh World, each a line."""
        world = World(self)
        try:
            return self.check(world, steps)
        finally:
            world.close()

    def check(self, world, steps):
        run = Run(world)
        for name, args in steps[:-1]:
            getattr(run, name)(**args)
        clear = (steps[-1][1]["kind"], steps[-1][1]["pick"])
        target = run.target(*clear)
        before = world.dump()
        status, body = run.clear(*clear, target)
        for end in run.late:
            end()
        after = world.dump()
        again = run.clear(*clear, target)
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
        fresh = FRESH_CONVERSATION if clear[0] in ("reset", "history", "all", "conversation") else ()
        moved = [place for place in set(after) | set(twice)
                 if kept(place) and place not in fresh and after.get(place) != twice.get(place)
                 and not place.startswith(("GET /trace", "agentd.sqlite:trace_events", "feed", "diag"))]
        if repeated and moved:
            failures.append(f"the second clear changed {sorted(moved)}")
        return failures

    def shrunk(self, steps):
        """The shortest steps found by leaving out one step at a time that still fail; the clear and what it names
        stay."""
        needed = {steps[-1][1]["pick"]} - {None}
        index = 0
        while index < len(steps) - 1:
            name, args = steps[index]
            if args.get("mark") not in needed:
                shorter = steps[:index] + steps[index + 1:]
                if self.carry_out(shorter):
                    steps = shorter
                    continue
            index += 1
        return steps

    def test_a_clear_leaves_what_it_covers_nowhere_the_rest_where_it_was_and_twice_is_once(self):
        for seed in SEEDS:
            steps = plan(random.Random(seed))
            failures = self.carry_out(steps)
            if failures:
                steps = self.shrunk(steps)
                self.fail(f"seed {seed}, shortest steps found:\n" + "\n".join(f"  {name} {args}" for name, args in steps)
                          + "\n" + "\n".join(self.carry_out(steps)))


if __name__ == "__main__":
    unittest.main()
