"""The daily copy of agentd.sqlite: what is deleted leaves it too, and it takes the place of a damaged file at the start."""
import contextlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import Gate  # noqa: E402
from character.proactive_log import ProactiveLog  # noqa: E402
from character_agent.services.jobs import JobStore  # noqa: E402
from character_agent.services.taken_back import revoke_deliveries  # noqa: E402
from daemon.start_storage import settle_copy  # noqa: E402
from infra import paths, store_copy  # noqa: E402
from infra.fault import cause_of  # noqa: E402
from infra.store import FORGETS, USER_DATA, open_store, sound, truncate_owed  # noqa: E402
from infra.store_copy import StoreCopy, restore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.summary import SUMMARY_KEEP_S, Summaries  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.history import History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from personal.quotes import quoted  # noqa: E402
from personal.timed import Timed  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.own import LINES_KEPT, OwnSession, SessionManager  # noqa: E402
from support import add_episode, add_session, clock_tick, old_delivery, old_task  # noqa: E402

AGENTD = Path(__file__).resolve().parents[1]
WORD = "zqdeletedword"
# Tables of the user's data that hold no words of theirs: ids, times, states and counts.
WORDLESS = {"fact_uses", "fact_sightings", "fact_marks", "character_state", "character_state_log", "ritual_log", "desk_log",
            "personal_job_events", "personal_job_leases", "personal_job_runs", "personal_delivery_events", "agent_memory_processed",
            "memory_tombstones", "conversation_turns", "session_management", "task_events",
            "idempotency_receipts"}  # its entries go with their row of timed
OTHER_FILES = {"trace_events", "observation_frames", "observation_analyses", "commitments", "schedules", "schedule_runs", "task_cards"}


def damage(path, page=3):
    """Overwrites one page, as a bad block does."""
    with path.open("r+b") as file:
        file.seek((page - 1) * 4096)
        file.write(b"x" * 4096)


class StoreCopyCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.path, self.copy, self.recorded = paths.agentd_db(self.state), paths.daily_copy(self.state), []
        self.causes = []

    def open(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        copies = StoreCopy(db, lambda code, message, error=None, **_: self.recorded.append(code) or self.causes.append(cause_of(error)))
        self.addCleanup(copies.close, 5)
        return db, copies

    def tick(self, copies):
        """As the daemon does each minute, waiting for the copy."""
        truncate_owed()
        copies.tick()
        if copies.thread is not None:
            copies.thread.join(20)
        clock_tick()  # the next tick is after the copy's time, which can be ahead of time.time() on Windows

    def holding(self, word=WORD):
        return sorted(path.name for path in self.state.rglob("*") if path.is_file() and word.encode() in path.read_bytes())

    def facts(self, path):
        with contextlib.closing(sqlite3.connect(path)) as db:
            return [text for text, in db.execute("SELECT text FROM facts WHERE state = 'active' ORDER BY id")]


class DeletionTest(StoreCopyCase):
    def world(self):
        db, copies = self.open()
        memory = Memory(db)
        history = History(db, character_id="aster")
        lists = Blacklist(self.state / "blacklist.json")
        manager = SessionManager(ApprovalBroker(), lambda _: None, self.state, "http://127.0.0.1:1", "hook", store=db)
        self.addCleanup(manager.close, 0)
        now = time.time()
        return SimpleNamespace(db=db, copies=copies, memory=memory, history=history, jobs=JobStore(memory), timed=Timed(db),
                               episodes=Episodes(db), summaries=Summaries(db, lists, lambda _: True), log=ProactiveLog(db),
                               worklog=WorkLog(db, lambda: "aster", blacklist=lists), sessions=manager, now=now)

    def test_a_deleted_word_is_in_no_file_after_the_next_tick(self):
        def said(w, word=WORD, **more):
            w.history.record(turn_id="t1", source="text", character_id="aster", persona_revision="v", user_text=f"记一下{word}",
                             reply=f"好，{word}", state="completed", started_at=w.now, **more)

        def day(w, sources=(), at=None):
            w.worklog.clock = lambda: at or w.now
            return w.worklog.put_day("day", "2026-12-20", {"headline": WORD, "body": {}, "inject": WORD, "partial": False,
                                                           "sources": list(sources), "requires": ["window_text"]})

        def job(w):
            return w.jobs.submit(WORD, {"user_request": WORD, "instruction": WORD}, conversation_id=w.history.conversations.active)["job_id"]

        def added(w):
            ident = w.jobs.submit("查", {"user_request": "查", "instruction": "查"})["job_id"]
            w.jobs.add(ident, w.jobs.get(ident)["run_id"], WORD, WORD, said_in="t9")

        def own(w, lines=1):
            session = OwnSession("claude", str(self.state), WORD, "read_only")
            w.sessions.sessions[session.session_id] = session
            w.sessions.save(session)
            for n in range(lines):
                w.sessions.add_line(session, "user", WORD if n == 0 else "ok")
            return session

        def summary(w, segment):
            w.summaries.add(segment, WORD, 1, 0, set(), lambda: True)

        def conversation(w):
            return w.history.conversations.get(w.history.conversations.active)

        def delete_topic(w, _=None):
            w.history.conversations.delete(w.history.conversations.active, {"expected_version": conversation(w)["revision"]})

        shown = lambda w, at: w.log.shown("line-1", "thought", "stuck", None, WORD, None, WORD, at)  # noqa: E731
        renamed = lambda w: w.history.conversations.update(  # noqa: E731
            w.history.conversations.active, {"title": WORD, "expected_version": conversation(w)["revision"]})
        fact = lambda w: w.memory.add(f"喜欢{WORD}", "asserted_by_user")  # noqa: E731
        minute = int(time.time()) // 600 * 600
        cases = {
            "a message taken back": (said, lambda w, _: w.history.retract("t1")),
            "a message quoted by another": (lambda w: said(w, "别的", quote={"text": WORD}), lambda w, _: w.history.retract("t1")),
            "one conversation": (said, delete_topic),
            "a conversation's title": (renamed, lambda w, _: w.history.conversations.update(
                w.history.conversations.active, {"title": "别的", "expected_version": conversation(w)["revision"]})),
            "one memory": (fact, lambda w, ident: w.memory.delete(ident)),
            "all memories": (fact, lambda w, _: w.memory.clear()),
            "memories since": (fact, lambda w, _: w.memory.delete_since(0, ("asserted_by_user",))),
            "the words a memory was taken from": (
                lambda w: (said(w, "别的"), w.memory.add("喜欢茶", "asserted_by_user", evidence=["role_run:t1", quoted(WORD, w.now)])),
                delete_topic),
            "what was seen": (lambda w: add_episode(w.episodes, w.now - 60, w.now, WORD, WORD, [{"subject": WORD}]),
                              lambda w, ident: w.episodes.delete([ident])),
            "all that was seen": (lambda w: add_episode(w.episodes, w.now - 60, w.now, WORD), lambda w, _: w.episodes.clear()),
            "a permission taken back": (lambda w: add_episode(w.episodes, w.now - 60, w.now, WORD, projects=[{"subject": WORD}], requires=["typed_text"]),
                                        lambda w, _: w.episodes.delete_permissions({"typed_text"})),
            "the summaries since": (lambda w: summary(w, minute), lambda w, _: w.summaries.clear(w.now - 900)),
            "a summary past its time": (lambda w: summary(w, minute), lambda w, _: w.summaries.expire(w.now + SUMMARY_KEEP_S + 600)),
            "a work record": (lambda w: add_session(w.worklog, WORD, ["window_text"]), lambda w, _: w.worklog.delete_permissions({"window_text"})),
            "a report": (lambda w: day(w, ["tl-1"]), lambda w, _: w.worklog.forget_days("tl-1".__eq__)),
            "a report put away": (day, lambda w, _: w.worklog.dismiss_day("2026-12-20")),
            "a report past its time": (day, lambda w, _: w.worklog.expire_days(w.now + 1)),
            "a reminder": (lambda w: w.timed.add(WORD, at=w.now + 600), lambda w, item: w.timed.delete(item["id"])),
            "the words of a reminder": (lambda w: w.timed.add(WORD, at=w.now + 600), lambda w, item: w.timed.update(item["id"], {"text": "别的"})),
            "a job of a conversation": (job, lambda w, ident: (w.jobs.settle(ident, "succeeded", {"reply": WORD}, from_states=("queued",)), delete_topic(w))),
            "words added to a job": (added, lambda w, _: self.commit(w.db, lambda: w.jobs.take_back({"t9"}))),
            "a report of an earlier version": (lambda w: old_delivery(w.db, "r1", "job:1", WORD, WORD), lambda w, _: revoke_deliveries(w.memory, ["r1"])),
            "a task of an earlier version": (lambda w: old_task(w.db, "k1", WORD), lambda w, _: self.commit(w.db, lambda: w.jobs._rename("task", ["k1"], ""))),
            "her own line": (lambda w: shown(w, w.now), lambda w, _: w.log.forget_texts("thought")),
            "her own line past its time": (lambda w: shown(w, w.now), lambda w, _: w.log.prune(w.now + 31 * 86400)),
            "a coding session": (own, lambda w, s: w.sessions.manage(s.session_id, {"expected_version": s.revision}, delete=True)),
            "the first lines of a long coding session": (
                lambda w: own(w, LINES_KEPT), lambda w, s: (self.commit(w.db, lambda: w.db.execute("UPDATE own_sessions SET title = 'x'")),
                                                            setattr(s, "title", "x"), [w.sessions.add_line(s, "agent", "ok") for _ in range(100)])),
        }
        for name, (write, delete) in cases.items():
            with self.subTest(name):
                self.setUp()
                w = self.world()
                w.memory.add("还在", "asserted_by_user")
                made = write(w)
                self.tick(w.copies)
                self.assertIn(self.copy.name, self.holding(), "the copy never held it")
                delete(w, made)
                self.assertFalse(self.copy.exists() and WORD.encode() in self.copy.read_bytes())  # a kill before the tick leaves none
                self.tick(w.copies)
                self.assertEqual((self.holding(), sound(self.copy)), ([], True))
                if name != "all memories" and name != "memories since":
                    self.assertIn("还在", self.facts(self.copy))

    def commit(self, db, change):
        with db.lock, db:
            change()

    def test_every_table_with_the_users_words_takes_the_copy_with_a_deleted_row(self):
        self.assertEqual({table for event, table, _ in FORGETS if event == "DELETE"} | WORDLESS | OTHER_FILES, USER_DATA)

    def test_a_damaged_file_set_aside_goes_with_the_next_deletion_and_with_a_clear_of_an_empty_store(self):
        for name, delete in (("a memory", lambda w: w.memory.delete(w.memory.add("别的", "asserted_by_user"))),
                             ("all memories", lambda w: w.memory.clear())):
            with self.subTest(name):
                self.setUp()
                w = self.world()
                for end in ("", "-wal"):
                    (self.state / f"agentd.sqlite{end}.unreadable").write_text(WORD, encoding="utf-8")
                delete(w)
                self.assertEqual(self.holding(), [])

    def test_a_turn_of_a_chat_leaves_the_copy(self):
        w = self.world()
        w.history.conversations.update(w.history.conversations.active, {
            "title": "话题", "expected_version": w.history.conversations.get(w.history.conversations.active)["revision"]})
        self.tick(w.copies)
        before = self.copy.stat().st_ino
        event = w.history.record(turn_id="t1", source="text", character_id="aster", persona_revision="v", user_text="早", reply="", state="failed",
                                 started_at=w.now, unfinished=True)
        w.history.progress(event, "早上", "早上[smile]")
        w.history.finish(event, persona_revision="v", reply="", state="cancelled")
        w.memory.set_setting("agent_memory_history_cursor", "1")
        self.tick(w.copies)
        self.assertEqual(self.copy.stat().st_ino, before)

    def test_a_job_that_goes_its_way_leaves_the_copy(self):
        w = self.world()
        ident = w.jobs.submit("查", {"user_request": "查", "instruction": "查"})["job_id"]
        self.tick(w.copies)
        run = w.jobs.claim()["run_id"]
        _, word = w.jobs.add(ident, run, "再查", "再查", said_in="t1")
        w.jobs.mark_read(run, word, True)
        w.jobs.settle(ident, "succeeded", {"reply": "查到了"})
        w.jobs.told(ident, run)
        w.jobs.resume(ident, text="接着查", config={"model": "x"})
        self.assertTrue(self.copy.exists())

    def test_a_session_that_goes_its_way_leaves_the_copy(self):
        w = self.world()
        save = lambda pinned, revision: (w.db.execute("INSERT OR REPLACE INTO session_management VALUES ('s', ?, 0, ?)", (pinned, revision)), w.db.commit())  # noqa: E731
        for pinned in (0, 1):
            save(pinned, 1)
            self.tick(w.copies)
            save(pinned, 1)
            self.assertTrue(self.copy.exists(), pinned)

    def test_what_the_user_set_after_the_copy_is_in_the_next_one(self):
        gate = lambda w: Gate(db=w.db)  # noqa: E731
        for name, wish in (("pause", lambda w: w.memory.set_paused(True)), ("withhold", lambda w: w.log.withhold()),
                           ("forgotten", lambda w: w.memory.set_setting("observations_forgotten_at", "5")),
                           ("do not disturb", lambda w: w.memory.set_setting("quiet_until", "5.0")),
                           ("a memory corrected", lambda w: w.memory.correct(w.memory.ids("facts", None)[0], "喜欢咖啡")),
                           ("what may be seen", lambda w: w.memory.set_setting("observation_permission_signature", '{"granted":[]}')),
                           ("a change of character", lambda w: w.memory.character_came("birch")),
                           ("a memory not to bring up", lambda w: w.memory.set_quiet(w.memory.ids("facts", None)[0], True)),
                           ("a reminder paused", lambda w: w.timed.update(w.item, {"state": "off"})),
                           ("a reminder at another time", lambda w: w.timed.update(w.item, {"clock": "10:00"})),
                           ("a chat archived", lambda w: w.history.conversations.update(w.chat, {
                               "archived": True, "expected_version": w.history.conversations.get(w.chat)["revision"]})),
                           ("a session pinned", lambda w: (w.db.execute("INSERT OR REPLACE INTO session_management VALUES ('s', 1, 0, 2)"), w.db.commit())),
                           ("a session renamed", lambda w: (w.db.execute("REPLACE INTO own_sessions (session_id, target, cwd, title, state, started_at,"
                                                                         " updated_at) VALUES ('s', 'claude', '/', '新名', 'done', 1, 1)"), w.db.commit())),
                           ("quiet hours ended early", lambda w: w.memory.set_setting("quiet_hours_skipped", "5.0")),
                           ("quiet hours", lambda w: gate(w).set_quiet(True, [[60, 120]])),
                           ("a kind muted", lambda w: gate(w).set_muted(["break"])),
                           ("less of a kind", lambda w: gate(w).feedback("thought", "less"))):
            with self.subTest(name):
                self.setUp()
                w = self.world()
                w.log.shown("line-1", "thought", "stuck", None, "话", None, None, w.now)
                w.memory.add("喜欢茶", "asserted_by_user")
                w.memory.character_came("aster")
                w.item = w.timed.add("喝水", clock="09:00")["id"]
                w.chat = w.history.conversations.active
                w.db.execute("INSERT INTO own_sessions (session_id, target, cwd, title, state, started_at, updated_at)"
                             " VALUES ('s', 'claude', '/', '旧名', 'done', 1, 1)")
                w.db.commit()
                self.tick(w.copies)
                wish(w)
                self.assertFalse(self.copy.exists())
                self.tick(w.copies)
                before = self.copy.stat().st_ino
                if name not in ("a kind muted", "a reminder paused", "a memory corrected", "a session pinned", "a chat archived"):  # written anew each time
                    wish(w)
                    self.assertEqual(self.copy.stat().st_ino, before)

    def test_work_that_ran_on_its_one_event_takes_the_copy_in_which_it_waits(self):
        w = self.world()
        once = w.timed.add("写总结", event={"kind": "approval_waiting", "minutes": 1}, does="work", instruction="写")
        self.tick(w.copies)
        w.timed.happened("approval_waiting", minutes=2)
        self.assertTrue(self.copy.exists())
        with w.db:
            w.timed.ran(w.timed.get(once["id"]), "job", False)
        self.assertFalse(self.copy.exists())

    def test_only_a_deletion_by_the_user_takes_the_copy_of_a_store_that_was_damaged_since(self):
        def lines(w):
            session = OwnSession("claude", str(self.state), "查", "read_only")
            w.sessions.sessions[session.session_id] = session
            w.sessions.save(session)
            for _ in range(LINES_KEPT + 100):
                w.sessions.add_line(session, "agent", "ok")

        month = 31 * 86400
        for name, act, stays in (("her next line", lambda w: w.log.shown("line-2", "thought", "stuck", None, "话", None, None, w.now), True),
                                 ("the prune of a start", lambda w: w.log.prune(w.now), True),
                                 ("old summaries", lambda w: w.summaries.expire(w.now), True),
                                 ("old reports", lambda w: w.worklog.expire_days(w.now), True),
                                 ("a long coding session", lines, True),
                                 ("a setting", lambda w: Gate(db=w.db).set_muted(["break"]), True),
                                 ("the user's deletion", lambda w: w.timed.delete(w.item), False)):
            with self.subTest(name):
                self.setUp()
                w = self.world()
                w.log.shown("line-1", "thought", "stuck", None, "旧话", None, None, w.now - month)
                w.summaries.add(int(w.now - month) // 600 * 600, "旧", 1, 0, set(), lambda: True)
                w.worklog.clock = lambda: w.now - month
                w.worklog.put_day("day", "2026-11-20", {"headline": "旧", "body": {}, "inject": "旧", "partial": False, "sources": [], "requires": []})
                w.item = w.timed.add("喝水", at=w.now + 600)["id"]
                self.tick(w.copies)
                made = self.copy.stat().st_mtime
                w.db.truncate_wal()
                damage(self.path, w.db.execute("SELECT rootpage FROM sqlite_master WHERE name = 'episodes'").fetchone()[0])
                act(w)
                self.assertEqual(self.copy.exists(), stays)
                if stays:
                    self.tick(w.copies)
                    w.db.close()
                    self.assertEqual(restore(self.state, settle_copy), made)

    def test_a_restore_cut_off_while_it_changes_the_copy_is_taken_up_by_the_next_start(self):
        db, copies = self.open()
        Memory(db).add("喜欢茶", "asserted_by_user")
        self.tick(copies)
        db.close()
        damage(self.path)
        kill = (f"import sys, os, sqlite3\ndb = sqlite3.connect({str(self.copy)!r}, isolation_level=None)\n"
                "db.execute('PRAGMA cache_size=1')\ndb.execute('BEGIN')\n"
                "db.execute(\"UPDATE facts SET text = 'half'\")\n"
                "db.executemany('INSERT INTO memory_settings VALUES (?, ?)', ((f'k{n}', 'x' * 4000) for n in range(200)))\nos._exit(9)")
        self.assertEqual(subprocess.run([sys.executable, "-I", "-c", kill], timeout=60).returncode, 9)
        self.assertTrue(Path(f"{self.copy}-journal").exists())
        self.assertIsNotNone(restore(self.state, settle_copy))
        self.assertEqual(self.facts(self.path), ["喜欢茶"])

    def test_a_deletion_while_the_copy_is_made_leaves_none_of_it(self):
        db, copies = self.open()
        memory = Memory(db)
        ident = memory.add(WORD, "asserted_by_user")
        memory.delete(memory.add("别的", "asserted_by_user"))  # what this one took is gone: the next deletion looks for no file
        check = store_copy.sound

        def late(path):
            memory.delete(ident)  # the copy was read and not yet put in place
            return check(path)
        with mock.patch.object(store_copy, "sound", late):
            self.tick(copies)
        self.assertEqual(list(self.state.glob("*backup*")), [])
        self.tick(copies)
        self.assertEqual((self.holding(), sound(self.copy)), ([], True))

    def test_an_end_after_the_deletion_or_in_the_middle_of_a_copy_leaves_no_old_copy(self):
        db, copies = self.open()
        Memory(db).add(WORD, "asserted_by_user")
        self.tick(copies)
        db.close()
        kill = (f"import sys, os; sys.path.insert(0, {str(AGENTD)!r})\n"
                "from pathlib import Path\nfrom infra.store import open_store\nfrom personal.memory import Memory\n"
                f"memory = Memory(open_store(Path({str(self.path)!r})))\nmemory.clear()\n"
                f"Path({str(self.copy) + '.new'!r}).write_text({WORD!r}, encoding='utf-8')\nos._exit(9)")
        self.assertEqual(subprocess.run([sys.executable, "-I", "-c", kill], timeout=60).returncode, 9)
        self.assertFalse(self.copy.exists())
        self.assertIsNone(restore(self.state, settle_copy))
        self.open()
        self.assertEqual(self.holding(), [])


class CopyTest(StoreCopyCase):
    def test_a_copy_is_made_once_a_day_and_is_private(self):
        db, copies = self.open()
        Memory(db).add("一", "asserted_by_user")
        self.tick(copies)
        first = self.copy.stat()
        if sys.platform != "win32":
            self.assertEqual(first.st_mode & 0o777, 0o600)
        Memory(db).add("二", "asserted_by_user")
        self.tick(copies)
        self.assertEqual(self.facts(self.copy), ["一"])
        os.utime(self.copy, (time.time() - store_copy.EVERY,) * 2)
        self.tick(copies)
        self.assertEqual((self.facts(self.copy), sorted(p.name for p in self.state.glob("*backup*"))), (["一", "二"], [self.copy.name]))

    def test_a_chat_that_goes_on_does_not_begin_the_copy_again(self):
        db, copies = self.open()
        memory, steps = Memory(db), []

        def write(*_):
            steps.append(memory.add("说着", "asserted_by_user"))
            if len(steps) > 1000:
                raise store_copy.Stopped
        with mock.patch.object(store_copy, "PAGES", 4), mock.patch.object(copies, "_go_on", write):
            self.tick(copies)
        self.assertEqual((sound(self.copy), len(self.facts(self.copy)) >= len(steps) - 1 > 5), (True, True))

    def test_a_damaged_store_never_takes_the_place_of_a_good_copy(self):
        db, copies = self.open()
        Memory(db).add("好的", "asserted_by_user")
        self.tick(copies)
        os.utime(self.copy, (time.time() - store_copy.EVERY,) * 2)
        db.truncate_wal()
        damage(self.path)
        db.execute("PRAGMA shrink_memory")  # on Windows the open connection still has the page as it was
        with self.assertLogs("infra.store_copy", "WARNING"):
            self.tick(copies)
        self.assertEqual((self.facts(self.copy), self.recorded, list(self.state.glob("*.new*"))), (["好的"], ["store_copy_failed"], []))
        self.tick(copies)
        self.assertEqual(self.recorded, ["store_copy_failed"])  # tried again an hour later

    def test_a_full_disk_keeps_the_copy_there_is(self):
        db, copies = self.open()
        self.tick(copies)
        os.utime(self.copy, (time.time() - store_copy.EVERY,) * 2)
        before = self.copy.stat()
        with mock.patch.object(store_copy.shutil, "disk_usage", return_value=SimpleNamespace(free=store_copy.ROOM)), \
                self.assertLogs("infra.store_copy", "WARNING"):
            self.tick(copies)
        self.assertEqual((self.copy.stat().st_mtime, self.recorded), (before.st_mtime, ["store_copy_failed"]))
        self.assertEqual(self.causes, ["disk_full"])

    def test_no_copy_is_made_while_one_with_deleted_words_cannot_go(self):
        db, copies = self.open()
        memory = Memory(db)
        aside, kept = self.state / "agentd.sqlite.unreadable", self.unlinkable("agentd.sqlite.unreadable")
        aside.write_text(WORD, encoding="utf-8")
        with kept, self.assertLogs("infra.store", "WARNING"):
            memory.delete(memory.add("别的", "asserted_by_user"))
            for _ in range(2):
                self.tick(copies)
                self.assertFalse(self.copy.exists())
        self.tick(copies)
        self.assertEqual((aside.exists(), self.copy.exists()), (False, True))

    def test_a_copy_that_could_not_go_with_a_deleted_word_is_never_put_back_after_a_restart(self):
        for name, held in (("let go by the restart", ()), ("still held at the restart", (self.copy.name,))):
            with self.subTest(name):
                self.setUp()
                db, copies = self.open()
                memory = Memory(db)
                ident = memory.add(WORD, "asserted_by_user")
                self.tick(copies)
                with self.unlinkable(self.copy.name), self.assertLogs("infra.store", "WARNING"):
                    memory.delete(ident)
                db.close()
                self.path.unlink()  # lost before the next tick
                with self.unlinkable(*held):
                    self.assertIsNone(restore(self.state, settle_copy))
                self.assertFalse(store_copy.usable(self.copy))
                _, copies = self.open()
                self.tick(copies)
                self.assertEqual((self.holding(), sound(self.copy)), ([], True))
                self.assertEqual(sorted(p.name for p in self.state.glob("*backup*")), [self.copy.name])

    def unlinkable(self, *names):
        """These files are open in another program, as Windows has it."""
        real = Path.unlink

        def unlink(path, missing_ok=False):
            if path.name in names and path.exists():
                raise PermissionError(13, "in use", str(path))
            real(path, missing_ok=missing_ok)
        return mock.patch.object(Path, "unlink", unlink)

    def test_what_is_left_of_an_unfinished_copy_and_cannot_go_ends_neither_a_start_nor_the_copy(self):
        db, copies = self.open()
        left = self.state / f"{self.copy.name}.new-shm"
        left.write_bytes(b"")
        ended = []
        with self.unlinkable(left.name), mock.patch("threading.excepthook", lambda args: ended.append(args.exc_type)):
            self.assertIsNone(restore(self.state, settle_copy))
            self.tick(copies)
        self.assertEqual((ended, sound(self.copy)), ([], True))


class RestoreTest(StoreCopyCase):
    def test_the_copy_takes_the_place_of_a_damaged_or_lost_file_wherever_a_start_was_cut_off(self):
        def cut(suffixes):
            damage(self.path)
            Path(f"{self.path}-wal").write_bytes(log)  # pages written after the copy, which SQLite would read into the copy
            for suffix in suffixes:
                store_copy.move_aside(Path(f"{self.path}{suffix}"))

        for name, spoil in (("a page", lambda: cut(())), ("empty", lambda: self.path.write_bytes(b"")), ("cut after the file", lambda: cut(("",))),
                            ("cut after its log", lambda: cut(("", "-wal")))):
            with self.subTest(name):
                self.setUp()
                db, copies = self.open()
                Memory(db).add("副本里有", "asserted_by_user")
                self.tick(copies)
                db.truncate_wal()
                Memory(db).add("之后才说", "asserted_by_user")
                log = Path(f"{self.path}-wal").read_bytes()
                db.close()
                made = self.copy.stat().st_mtime
                spoil()
                self.assertEqual(restore(self.state, settle_copy), made)
                self.assertEqual((self.facts(self.path), self.copy.exists(), Path(f"{self.path}-wal").exists()), (["副本里有"], False, False))
                with contextlib.closing(sqlite3.connect(self.path)) as db:  # until the user is told, also by a later start
                    self.assertEqual(db.execute("SELECT value FROM memory_settings WHERE key = 'restored_from'").fetchone(), (repr(made),))
                self.assertIsNone(restore(self.state, settle_copy))

    def test_a_start_cut_off_while_it_settles_the_copy_keeps_the_time_the_copy_was_made(self):
        db, copies = self.open()
        self.tick(copies)
        db.close()
        damage(self.path)
        os.utime(self.copy, (1000, 1000))

        def end(db):
            raise KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            restore(self.state, end)
        self.assertEqual(restore(self.state, settle_copy), 1000)

    def test_a_copy_that_is_damaged_or_of_a_newer_version_is_not_used(self):
        for name, spoil in (("damaged", lambda: damage(self.copy)), ("newer", lambda: self.newer())):
            with self.subTest(name):
                self.setUp()
                db, copies = self.open()
                self.tick(copies)
                db.close()
                damage(self.path)
                spoil()
                before = self.path.read_bytes()
                self.assertIsNone(restore(self.state, settle_copy))
                self.assertEqual(self.path.read_bytes(), before)

    def newer(self):
        with contextlib.closing(sqlite3.connect(self.copy)) as db:
            db.execute("PRAGMA user_version = 99")

    def test_work_that_may_have_been_done_since_the_copy_does_not_start_again(self):
        db, copies = self.open()
        memory = Memory(db)
        jobs = JobStore(memory)
        ident = jobs.submit("发邮件", {"instruction": "发", "user_request": "发"})["job_id"]
        jobs.add(ident, jobs.claim()["run_id"], "也抄送我", "也抄送我", said_in="t1")
        jobs.submit("发邮件", {"instruction": "发"})
        now = time.time()
        timed = Timed(db, clock=lambda: now - 100)
        timed.add("写周报", at=now - 50, does="work", instruction="写")
        timed.add("喝水", at=now - 50)
        later = timed.add("晚点写", at=now + 600, does="work", instruction="写")
        self.tick(copies)
        db.close()
        damage(self.path)
        restore(self.state, settle_copy)
        db, _ = self.open()
        self.assertEqual([job["state"] for job in JobStore(Memory(db)).list()], ["running"] * 2)  # recover() ends it by the run records
        self.assertFalse(JobStore(Memory(db)).get(ident, private=True)["payload"]["added"][0]["unread"])
        tell, missed, work = Timed(db).due()
        self.assertEqual(([item["text"] for item in tell + missed], work), (["喝水"], []))
        self.assertEqual(Timed(db).get(later["id"])["state"], "on")

    @unittest.skipIf(sys.platform == "win32", "Windows itself refuses the replace")
    def test_no_file_is_moved_while_this_process_has_it_open(self):
        moved = []

        def closed(*names):
            open_files = {(s.st_dev, s.st_ino) for s in self.descriptors()}
            for name in names:
                if Path(name).exists():
                    at = os.stat(name)
                    self.assertNotIn((at.st_dev, at.st_ino), open_files, name)
            moved.append(Path(names[0]).name)
        real = os.replace

        def replace(source, target):
            closed(source, target)
            return real(source, target)
        db, copies = self.open()
        with mock.patch("os.replace", replace):
            self.tick(copies)
            db.close()
            damage(self.path)
            restore(self.state, settle_copy)
        self.assertEqual((moved[:2], moved[-1]), ([self.copy.name + ".new", self.path.name], self.copy.name))
        self.assertEqual(self.recorded, [])

    def descriptors(self):
        for name in os.listdir("/dev/fd"):
            with contextlib.suppress(OSError):
                yield os.fstat(int(name))


if __name__ == "__main__":
    unittest.main()
