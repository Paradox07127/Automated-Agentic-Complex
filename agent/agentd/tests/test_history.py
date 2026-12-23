from contextlib import closing, contextmanager
import itertools
from pathlib import Path
import random
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401  (builds the dev library's package files)

from personal.history import COLUMNS, MODEL_REPLY, PAGE_MAX, SELECT, STATES, History, _body  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from infra.store import FTS, open_store  # noqa: E402

NAMES = {"aster": "示例甲", "voice_a_alt": "别人"}
SEEDS = range(40)
STEPS = 30
WORDS = ("", "天气怎么样", "我的银行卡密码", "明天九点开会", "好的", "部署 done")


class FailedWrite(sqlite3.OperationalError):
    """The fault a run injects: what SQLite raises when the disk is full."""


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


def tables(db, indexes=True):
    """Every table's rows as stored; indexes: the search indexes' own tables too."""
    names = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
             if indexes or not any(row[0].startswith(index + "_") for index in FTS)]
    return {name: sorted(map(repr, db.execute(f'SELECT * FROM "{name}"'))) for name in names}


class HistoryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)  # after the stores a test opens and closes by addCleanup
        make_private_dir(self.tmp.name)  # as agentd makes its state directory
        self.path = Path(self.tmp.name) / "agentd.db"
        self.db = open_store(self.path)
        self.now = 1000.0
        self.history = History(self.db, clock=lambda: self.now, character_id="aster")

    def tearDown(self):
        self.db.close()

    def add(self, user_text, reply, state="completed", character_id="aster", source="text"):
        self.now += 1
        return self.history.record(turn_id=f"t-{user_text}", source=source, character_id=character_id,
                                   persona_revision="abc", user_text=user_text, reply=reply, state=state,
                                   started_at=self.now - 0.5)

    def test_store_file_is_private_and_wal(self):
        support.assert_private(self, self.path)
        self.assertEqual(self.db.execute("PRAGMA journal_mode").fetchone()[0], "wal")

    def test_window_excludes_other_characters_topics(self):
        self.add("一", "壹", character_id="voice_a_alt")
        self.add("二", "贰", character_id="stranger")
        self.add("三", "叁")
        replies = [turn[1]["content"] for turn in self.history.window("aster", 8, NAMES)]
        self.assertEqual(replies, ["叁"])

    def test_clear_and_export(self):
        self.add("一", "壹")
        self.add("二", "贰")
        self.assertEqual([r["user_text"] for r in history_rows(self.history)], ["一", "二"])
        self.assertEqual(self.history.clear(), 2)
        self.assertEqual(history_rows(self.history), [])
        self.assertEqual(self.history.window("aster", 8, NAMES), [])

    def test_clear_deletes_the_conversations_settled_jobs_and_leaves_running_ones_to_their_worker(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory
        jobs = JobStore(Memory(self.db))
        done = jobs.submit("对话里做完的工作", {}, conversation_id=self.history.conversations.active)["job_id"]
        self.assertEqual(jobs.claim()["job_id"], done)
        jobs.settle(done, "succeeded", {})
        running = jobs.submit("对话里还在做的工作", {}, conversation_id=self.history.conversations.active)["job_id"]
        loose = jobs.submit("不属于对话的工作", {})["job_id"]
        self.assertEqual(jobs.claim()["job_id"], running)  # its lease
        self.history.clear()
        left = {table: {r[0] for r in self.db.execute(f"SELECT job_id FROM {table}")}
                for table in ("personal_jobs", "personal_job_events", "personal_job_leases", "personal_job_runs")}
        self.assertEqual(left, {"personal_jobs": {running, loose}, "personal_job_events": {running, loose},
                                "personal_job_leases": {running}, "personal_job_runs": {running, loose}})

    def test_clear_keeps_the_task_of_a_tasks_page_job_still_open_and_deletes_a_conversations_ended_one(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory
        from sessions.tasks import TaskLedger
        jobs, tasks = JobStore(Memory(self.db)), TaskLedger(self.db)
        task_of = {}
        for name, conversation, state in (("talked", self.history.conversations.active, "needs_review"),
                                          ("review", None, "needs_review"), ("checked", None, "succeeded"),
                                          ("asking", None, "waiting_user")):
            job = jobs.submit(name, {}, conversation_id=conversation)
            self.assertEqual(jobs.claim()["job_id"], job["job_id"])
            task_of[name] = "character-" + job["run_id"]
            tasks.create(task_of[name], "character", self.tmp.name, name, "workspace_write")
            jobs.settle(job["job_id"], state, {})
        self.history.clear()
        self.assertEqual({name for name, task_id in task_of.items() if tasks.get(task_id)}, {"review", "checked", "asking"})

    def test_window_leaves_out_a_turn_with_nothing_heard(self):
        self.add("天气", "")
        self.add("部署", "部署好了")
        self.history.interrupt("t-部署", " ")
        self.add("测试", "都过了")
        self.assertEqual([user["content"] for user, _ in self.history.window("aster", 8, {})], ["测试"])

    def resumed(self):
        self.now += 1
        return self.history.record(turn_id="t-resume", source="text", character_id="aster", persona_revision="abc",
                                   user_text="提醒我月底前续费", reply="好的", state="completed",
                                   started_at=self.now - 0.5, resume_run_id="character-1")

    def test_a_resumed_row_shows_no_user_text_to_the_ui_with_the_same_keys(self):
        self.add("你好", "你好呀")
        self.resumed()
        rows, _ = self.history.page()
        self.assertEqual([(r["user_text"], r["reply"]) for r in rows], [("", "好的"), ("你好", "你好呀")])
        self.assertEqual(set(rows[0]), set(rows[1]))
        turns = self.history.conversations.turns(self.history.conversations.active)["turns"]
        self.assertEqual([(r["user_text"], r["reply"]) for r in turns], [("你好", "你好呀"), ("", "好的")])
        self.assertEqual(set(turns[0]), set(turns[1]))

    def test_a_resumed_row_is_interrupted_and_retracted_by_its_own_turn_id(self):
        self.resumed()
        self.assertEqual(self.history.interrupt("t-resume", "听到的半句"), 1)
        self.assertEqual([(r["state"], r["reply"], r["raw_reply"]) for r in history_rows(self.history)],
                         [("interrupted", "好的", "听到的半句")])
        # The character agent's own reads of a row (SELECT) take what was heard as her reply.
        [read] = self.history.db.execute(SELECT + " WHERE turn_id = 't-resume'").fetchall()
        self.assertEqual(dict(zip(COLUMNS, read))["reply"], "听到的半句")
        self.assertEqual(self.history.retract("t-resume", blank=True), 1)
        self.assertEqual([(r["state"], r["user_text"], r["reply"]) for r in history_rows(self.history)],
                         [("cancelled", "", "")])

    def test_a_row_begun_failed_and_finished_stores_what_one_record_at_the_end_does(self):
        def stored(history):
            rows = [{k: v for k, v in r.items() if k not in ("event_id", "conversation_id")} for r in history_rows(history)]
            return (rows, history.db.execute("SELECT rowid, body FROM history_fts").fetchall(),
                    [(c["title"], c["turn_count"], c["preview"]) for c in history.conversations.list()])

        ended = History(open_store(Path(self.tmp.name) / "ended.db"), clock=lambda: self.now, character_id="aster")
        self.addCleanup(ended.db.close)
        turn = dict(turn_id="t-1", source="text", character_id="aster", user_text="明天几点开会")
        for state in ("completed", "interrupted", "cancelled", "failed"):
            with self.subTest(state=state):
                self.history.clear()
                ended.clear()
                self.now += 1
                event_id = self.history.record(**turn, persona_revision="old", reply="", state="failed",
                                               started_at=self.now - 2, unfinished=True)
                self.history.progress(event_id, "九点", "[intent:explain]九点")
                ended.record(**turn, persona_revision="abc", reply="九点，在三楼。", state=state, started_at=self.now - 2,
                             raw_reply="[intent:explain]九点，在三楼。")
                self.history.finish(event_id, persona_revision="abc", reply="九点，在三楼。", state=state,
                                    raw_reply="[intent:explain]九点，在三楼。")
                self.assertEqual(stored(self.history), stored(ended))

    def begin(self, user_text="二", reply="贰"):
        """A turn's row begun as agentd begins it, with the reply written so far; its event_id."""
        self.now += 1
        event_id = self.history.record(turn_id="t-live", source="text", character_id="aster", persona_revision="abc",
                                       user_text=user_text, reply="", state="failed", started_at=self.now,
                                       unfinished=True)
        self.history.progress(event_id, reply, reply)
        return event_id

    @staticmethod
    def listed(history):
        """What lists the turns: /history as shown and as stored, the active conversation's turns and its entry."""
        conversations = history.conversations
        return (history.page()[0], history.page(stored=True)[0], conversations.turns(conversations.active)["turns"],
                [(c["turn_count"], c["preview"], c["updated_at"]) for c in conversations.list()])

    def test_a_turn_still_running_here_is_in_no_list_until_it_ends(self):
        self.add("一", "壹")
        before = self.listed(self.history)
        event_id = self.begin()
        self.assertEqual(self.listed(self.history), before)
        self.assertIsNone(self.history.conversations.turn(self.history.conversations.active, "t-live"))
        self.history.finish(event_id, persona_revision="abc", reply="贰叁", state="completed")
        self.assertEqual([(r["user_text"], r["reply"], r["state"]) for r in history_rows(self.history)],
                         [("一", "壹", "completed"), ("二", "贰叁", "completed")])

    def test_a_turn_still_running_does_not_title_its_conversation_until_it_ends(self):
        event_id = self.begin("明天几点开会")
        self.assertEqual([(c["title"], c["turn_count"]) for c in self.history.conversations.list()], [("新对话", 0)])
        self.history.finish(event_id, persona_revision="abc", reply="九点", state="completed")
        self.assertEqual([(c["title"], c["turn_count"]) for c in self.history.conversations.list()],
                         [("明天几点开会", 1)])

    def test_a_running_turn_taken_back_stays_taken_back_when_it_ends(self):
        for blank in (True, False):
            with self.subTest(blank=blank):
                self.history.clear()
                kept = self.history.record(turn_id="t-kept", source="text", character_id="aster", persona_revision="abc",
                                           user_text="天气怎么样", reply="", state="failed", started_at=self.now,
                                           unfinished=True)
                event_id = self.begin("我的门禁密码", "菠萝")
                self.history.retract("t-live", blank=blank)
                self.history.finish(event_id, persona_revision="abc", reply="菠萝 pineapple", state="completed",
                                    raw_reply="菠萝 pineapple")
                self.history.finish(kept, persona_revision="abc", reply="今天晴", state="completed")
                words = ("", "", None) if blank else ("我的门禁密码", "菠萝 pineapple", "菠萝 pineapple")
                self.assertEqual([(r["turn_id"], r["state"], r["user_text"], r["reply"], r["raw_reply"])
                                  for r in history_rows(self.history)],
                                 [("t-kept", "completed", "天气怎么样", "今天晴", None), ("t-live", "cancelled", *words)])
                self.assertEqual(self.history.search("pineapple 菠萝 门禁", skip_recent=0), [])
                self.assertEqual([turn[1]["content"] for turn in self.history.window("aster", 8, NAMES)], ["今天晴"])
                self.assertEqual([c["title"] for c in self.history.conversations.list()],
                                 ["天气怎么样" if blank else "我的门禁密码"])

    def test_a_clear_that_fails_keeps_a_running_turn_out_of_the_lists(self):
        self.add("一", "壹")
        event_id = self.begin()
        before = self.listed(self.history)
        with mock.patch.object(self.history.conversations, "clear", side_effect=sqlite3.OperationalError("stuck")):
            with self.assertRaises(sqlite3.OperationalError):
                self.history.clear()
        self.db.commit()
        self.assertEqual(self.history.unfinished, {event_id})
        self.assertEqual(self.listed(self.history), before)

    def test_a_turn_its_process_never_ended_is_listed_failed_with_what_it_wrote(self):
        self.begin()
        reopened = History(open_store(self.path), character_id="aster")  # as main() opens it after a restart
        self.addCleanup(reopened.db.close)
        conversations = reopened.conversations
        self.assertEqual([(r["turn_id"], r["user_text"], r["reply"], r["state"]) for r in reopened.page()[0]],
                         [("t-live", "二", "贰", "failed")])
        self.assertEqual([(r["user_text"], r["reply"], r["state"])
                          for r in conversations.turns(conversations.active)["turns"]], [("二", "贰", "failed")])

    def test_a_reply_written_after_its_row_was_retracted_does_not_bring_words_back(self):
        event_id = self.history.record(turn_id="t-1", source="text", character_id="aster", persona_revision="abc",
                                       user_text="我的门禁密码", reply="", state="failed", started_at=self.now)
        self.history.retract("t-1", blank=True)
        self.history.progress(event_id, "记下了", "记下了")
        self.assertEqual([(r["state"], r["user_text"], r["reply"], r["raw_reply"]) for r in history_rows(self.history)],
                         [("cancelled", "", "", None)])

    @contextmanager
    def faulty(self, k, where):
        """The k-th statement on the store fails before or after it ran, or every commit fails as sqlite3 fails one:
        rolled back, then raised. Yields the list of transactions committed meanwhile."""
        committed, real_exit = [], type(self.db).__exit__

        def exit(db, kind, *rest):
            if kind is None and db is self.db and where == "commit":
                db.rollback()
                raise FailedWrite("database or disk is full")
            result = real_exit(db, kind, *rest)
            if kind is None and db is self.db:
                committed.append(True)
            return result
        count = itertools.count(1)

        def failing(real):
            def call(*args, **kwargs):
                n = next(count)
                if n == k and where == "before":
                    raise FailedWrite("database or disk is full")
                result = real(*args, **kwargs)
                if n == k and where == "after":
                    raise FailedWrite("database or disk is full")
                return result
            return call
        with mock.patch.object(type(self.db), "__exit__", exit), \
                mock.patch.multiple(self.db, execute=failing(self.db.execute), executemany=failing(self.db.executemany)):
            yield committed

    def shared_rows(self, owner):
        """What other components keep per run t-0..t-4: character tasks with their events, memory-agent prompts and
        replies, a done and a queued job whose runs are in conversation owner, and a delivery to it."""
        with self.db:
            for run_id in (f"t-{n}" for n in range(5)):
                self.db.execute("INSERT INTO tasks (task_id, target, cwd, title, mode, state, created_at, updated_at)"
                                " VALUES (?, 'character', '', '', 'chat', 'done', 0, 0)", ("character-" + run_id,))
                self.db.execute("INSERT INTO task_events (task_id, seq, kind, at) VALUES (?, 1, 'done', 0)",
                                ("character-" + run_id,))
                self.db.execute("INSERT INTO memory_agent_runs (run_id, backend, model, character_id, started_at, state,"
                                " prompt_version, input_sha256) VALUES (?, '', '', 'aster', 0, 'done', 'conversation-v2', '')",
                                (run_id,))
                self.db.execute("INSERT INTO memory_agent_events (run_id, seq, at, event, metadata)"
                                " VALUES (?, 1, 0, 'reply', '{}')", (run_id,))
            self.db.executemany("INSERT INTO personal_jobs (job_id, title, state, run_id, previous_run_id, result,"
                                " created_at, updated_at, conversation_id) VALUES (?, '', ?, ?, ?, ?, 0, 0, ?)",
                                [("j-done", "done", "t-0", "t-1", '{"task_id": "character-t-0"}', owner),
                                 ("j-queued", "queued", "t-2", None, None, None)])
            self.db.executemany("INSERT INTO personal_job_runs (job_id, run_id, generation, conversation_id, created_at)"
                                " VALUES (?, ?, 0, ?, 0)", [("j-done", "t-0", owner), ("j-done", "t-1", owner),
                                                            ("j-queued", "t-2", owner)])
            self.db.execute("INSERT INTO personal_deliveries (delivery_id, canonical_task_id, run_id, conversation_id,"
                            " character_id, generation, state, outcome, verification_source, title, payload, produced_at)"
                            " VALUES ('d-0', 'character-t-3', 't-3', ?, 'aster', 0, 'delivered', 'done', 'agent', '', '{}', 0)",
                            (owner,))

    def hidden(self):
        """The stored rows the lists leave out as still running."""
        return self.history.unfinished & {row[0] for row in self.db.execute("SELECT event_id FROM history_turns")}

    def call(self, rng, begun):
        """One call agentd makes on the store, chosen by rng: (its name and arguments, the call). begun: the event_ids
        of rows begun and not yet finished."""
        history, conversations = self.history, self.history.conversations
        ids = sorted(row[0] for row in self.db.execute("SELECT id FROM conversations"))
        kind = rng.choice(("say", "say", "begin", "progress", "finish", "retract", "interrupt", "clear", "create",
                           "update", "delete"))
        if kind in ("progress", "finish") and not begun:
            kind = "begin"
        self.now += 1
        if kind in ("say", "begin"):
            args = dict(turn_id=f"t-{rng.randrange(5)}", source=rng.choice(("text", "voice", "proactive")),
                        character_id=rng.choice(tuple(NAMES)), persona_revision="abc", user_text=rng.choice(WORDS),
                        reply="" if kind == "begin" else rng.choice(WORDS), started_at=self.now,
                        state="failed" if kind == "begin" else rng.choice(STATES),
                        conversation_id=rng.choice((None, *ids)), unfinished=kind == "begin")
            return (kind, args), lambda: history.record(**args)
        if kind == "progress":
            args = (rng.choice(sorted(begun)), rng.choice(WORDS), rng.choice(WORDS))
            return (kind, args), lambda: history.progress(*args)
        if kind == "finish":
            event_id = rng.choice(sorted(begun))
            begun.discard(event_id)  # agentd ends a turn's row once, whether or not that is stored
            args = dict(persona_revision="abc", reply=rng.choice(WORDS), state=rng.choice(STATES))
            return (kind, event_id, args), lambda: history.finish(event_id, **args)
        if kind == "retract":
            args = (f"t-{rng.randrange(5)}", rng.random() < 0.5)
            return (kind, args), lambda: history.retract(*args)
        if kind == "interrupt":
            args = (f"t-{rng.randrange(5)}", rng.choice(WORDS), rng.random() < 0.5)
            return (kind, args), lambda: history.interrupt(*args)
        if kind == "clear":
            return (kind,), history.clear
        if kind == "create":
            title = rng.choice(("新对话", "工作", " "))
            return (kind, title), lambda: conversations.create(title)
        ident = rng.choice(ids)
        # the version the page showed, or one it showed before another change
        version = conversations.get(ident)["revision"] - (rng.random() < 0.2)
        if kind == "delete":
            return (kind, ident, version), lambda: conversations.begin_delete(ident, {"expected_version": version})
        change = rng.choice(({"title": "改名"}, {"pinned": True}, {"archived": True}, {"archived": False}, None))
        body = {"expected_version": version, **(change or {})}
        return (kind, ident, body), lambda: conversations.update(ident, body, activate=change is None)

    def assert_whole(self, db, message):
        """The store reads, and every row is whole: each turn is in one conversation that is there, and the search
        index holds exactly the heard turns' words, as her model reads them."""
        self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok", message)
        turns = db.execute(f"SELECT id, event_id, user_text, {MODEL_REPLY}, state FROM history_turns").fetchall()
        linked = db.execute("SELECT event_id, conversation_id FROM conversation_turns").fetchall()
        self.assertEqual(sorted(event_id for _, event_id, *_ in turns), sorted(event_id for event_id, _ in linked), message)
        self.assertLessEqual({ident for _, ident in linked}, {row[0] for row in db.execute("SELECT id FROM conversations")},
                             message)
        self.assertEqual(dict(db.execute("SELECT rowid, body FROM history_fts")),
                         {row_id: _body(user_text, reply) for row_id, _, user_text, reply, state in turns
                          if state in ("completed", "interrupted")}, message)

    def test_a_call_that_fails_at_any_statement_stores_none_of_it_and_the_store_reopens(self):
        """40 seeds x 30 calls; 7 in 10 fail at the statement the seed picks, before or after it ran, or at the commit."""
        self.db.execute("PRAGMA synchronous=OFF")  # whole or not at all needs no commit on the disk
        self.enterContext(mock.patch("personal.history.uuid.uuid4", lambda: uuid.UUID(int=next(uuids))))
        for seed in SEEDS:
            uuids = itertools.count(1)  # ids from the seed alone, so a reported seed replays
            with self.db:  # each seed starts from an empty store
                for name in tables(self.db, indexes=False):
                    self.db.execute(f'DELETE FROM "{name}"')
            self.history = History(self.db, clock=lambda: self.now, character_id="aster")
            self.shared_rows(self.history.conversations.active)
            rng, begun, log = random.Random(seed), set(), []
            for _ in range(STEPS):
                name, call = self.call(rng, begun)
                span = 40 if name[0] in ("clear", "delete") else 8  # those two run the most statements
                fault = (rng.randint(1, span), rng.choice(("before", "after", "commit"))) if rng.random() < 0.7 else None
                log.append((*name, fault))
                message = f"seed {seed}: {log}"
                before = (tables(self.db), self.hidden())
                try:
                    with self.faulty(*(fault or (0, None))) as committed:
                        result = call()
                except (sqlite3.Error, ValueError):
                    self.assertFalse(self.db.in_transaction, message)
                    self.db.commit()  # another component's commit on the shared connection
                    hidden = before[1] - {name[1]} if name[0] == "finish" else before[1]  # listed failed from then on
                    if not committed:  # else it was stored whole and reading it back failed
                        self.assertEqual((tables(self.db), self.hidden()), (before[0], hidden), message)
                else:
                    if name[0] == "begin":
                        begun.add(result)
                self.assert_whole(self.db, message)
            stored = tables(self.db, indexes=False)  # opening sets the search indexes' options again in their own tables
            with closing(open_store(self.path)) as reopened:  # as main() opens it after a restart
                self.assertEqual(tables(reopened, indexes=False), stored, message)
                History(reopened, character_id="aster").page()

    def test_store_overwrites_what_it_deletes(self):
        self.assertEqual(self.db.execute("PRAGMA secure_delete").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
