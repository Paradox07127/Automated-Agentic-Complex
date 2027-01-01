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
import support  # noqa: E402

from personal.history import MODEL_REPLY, PAGE_MAX, History, terms  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from infra.store import FTS, open_store  # noqa: E402

NAMES = {"aster": "示例甲", "voice_a_alt": "别人"}
STATES = ("completed", "cancelled", "interrupted", "failed")
SEEDS = range(40)
STEPS = 30
WORDS = ("", "天气怎么样", "我的银行卡密码", "明天九点开会", "好的", "部署 done")


class FailedWrite(sqlite3.OperationalError):
    """The fault a run injects: what SQLite raises when the disk is full."""


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX)[0][::-1]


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

    def add(self, user_text, reply, character_id="aster"):
        self.now += 1
        return self.history.record(turn_id=f"t-{user_text}", source="text", character_id=character_id,
                                   persona_revision="abc", user_text=user_text, reply=reply, state="completed",
                                   started_at=self.now - 0.5)

    def test_store_file_is_private(self):
        support.assert_private(self, self.path)

    def test_search_finds_a_two_character_word_of_her_own_turns_not_its_single_characters(self):
        self.add("帮我部署一下服务", "好的")
        self.add("部门开会了", "署名写谁")
        self.add("部署好了吗", "好了", character_id="voice_a_alt")
        hits = self.history.search("部署", "aster", 5)
        self.assertEqual([hit["user_text"] for hit in hits], ["帮我部署一下服务"])

    def test_find_lists_the_turns_with_every_word_and_their_topics_newest_first(self):
        first = self.history.conversations.active
        self.add("帮我部署一下服务", "好的")
        second = self.history.conversations.create()["id"]
        self.history.record(turn_id="t-late", source="text", character_id="aster", persona_revision="abc", user_text="服务呢",
                            reply="部署好了", state="completed", started_at=self.now, conversation_id=second)
        self.add("部署", "好了", character_id="voice_a_alt")
        self.add("服务很慢", "嗯")
        self.assertEqual([(t["turn_id"], t["conversation_id"]) for t in self.history.find("部署 服务", "aster")],
                         [("t-late", second), ("t-帮我部署一下服务", first)])
        self.assertEqual(self.history.find("!?", "aster"), [])
        self.add("记录数据库", "已保存")
        self.add("记录数据", "据库房说还没到")
        self.assertEqual([t["user_text"] for t in self.history.find("数据库", "aster")], ["记录数据库"])
        self.add("买了 food 给猫", "好的")
        self.add("买了 food 给狗", "好的")
        self.assertEqual([t["user_text"] for t in self.history.find("猫 food", "aster")], ["买了 food 给猫"])

    def test_a_reused_turn_id_does_not_target_another_topic_or_mix_its_words_into_a_reply(self):
        self.add("其他话题", "收到")
        self.history.conversations.create()
        for ident, text, before in [("t-其他话题", "这边的问题", None), ("answer", "补充", "t-其他话题")]:
            self.history.record(turn_id=ident, source="text", character_id="aster", persona_revision="abc", user_text=text,
                                reply="好", state="completed", started_at=self.now, took_up=before)
        self.assertEqual(self.history.window("aster", 1, NAMES)[0][1][0]["content"], "这边的问题\n补充")
        self.assertEqual(self.history.conversations.owners_of_turns(["t-其他话题"]), {})

    def test_a_message_answered_with_the_next_one_is_found_until_it_is_taken_back(self):
        first = self.begin("t-first", "我会弹羽管键琴")
        self.history.finish(first, persona_revision="abc", reply="", state="cancelled")
        second = self.history.record(turn_id="t-second", source="text", character_id="aster", persona_revision="abc", user_text="练什么",
                                     reply="", state="failed", started_at=self.now, unfinished=True, took_up="t-first")
        self.history.finish(second, persona_revision="abc", reply="练音阶", state="completed")
        found = lambda: ([t["turn_id"] for t in self.history.find("羽管键琴", "aster")],  # noqa: E731
                         [t["turn_id"] for t in self.history.search("羽管键琴", "aster", 5)])
        self.assertEqual(found(), (["t-second"], ["t-second"]))
        self.assertEqual(self.history.newest(["t-second"])["t-second"]["user_text"], "我会弹羽管键琴\n练什么")
        self.history.retract("t-first")
        self.assertEqual(found(), ([], []))
        self.assertEqual([t["turn_id"] for t in self.history.find("音阶", "aster")], ["t-second"])

    def test_a_page_holds_the_last_finished_turns_of_its_own_conversation(self):
        first = self.history.conversations.active
        second = self.history.conversations.create()["id"]
        for n in range(6):
            self.history.record(turn_id=f"t{n}", source="text", character_id="aster", persona_revision="abc", user_text="q",
                                reply="a", state="completed", started_at=self.now, conversation_id=(first, second)[n % 2])
        self.begin("t-live", "q")  # in second, the active one
        page = self.history.conversations.turns
        ids = lambda *args, **more: [t["turn_id"] for t in page(*args, **more)["turns"]]  # noqa: E731
        self.assertEqual(ids(first, limit=2), ["t2", "t4"])
        self.assertEqual(ids(first, before=page(first, limit=2)["before"]), ["t0"])
        self.assertEqual((ids(second), page(second)["before"]), (["t1", "t3", "t5"], None))
        self.assertRaisesRegex(ValueError, "unknown_conversation", page, "0" * 32)

    def test_find_leaves_out_the_words_of_events_and_resumed_turns_that_the_user_did_not_type(self):
        def turn(ident, source, words, reply, **more):
            self.history.record(turn_id=ident, source=source, character_id="aster", persona_revision="abc", user_text=words,
                                reply=reply, state="completed", started_at=self.now, **more)
        turn("t-typed", "text", "管理员去爬山", "好的")
        turn("t-resumed", "text", "管理员去爬山", "接着办", resume_run_id="run-1")
        turn("t-tap", "tap", "<event>管理员 touched your head</event>", "别摸头")
        turn("t-bot", "pilot", "海象住在哪里", "北边。")
        self.assertEqual([(t["turn_id"], t["user_text"]) for t in self.history.find("海象", "aster")], [("t-bot", "海象住在哪里")])
        self.assertEqual(self.history.search("海象", "aster", 5), [])
        self.assertEqual([t["turn_id"] for t in self.history.find("管理员", "aster")], ["t-typed"])
        self.assertEqual([(t["turn_id"], t["user_text"]) for q in ("摸头", "接着") for t in self.history.find(q, "aster")],
                         [("t-tap", ""), ("t-resumed", "")])

    def begin(self, turn_id, user_text):
        """A turn's row begun as agentd begins it; its event_id."""
        self.now += 1
        return self.history.record(turn_id=turn_id, source="text", character_id="aster", persona_revision="abc",
                                   user_text=user_text, reply="", state="failed", started_at=self.now, unfinished=True)

    def test_archiving_the_active_topic_and_taking_that_back_leaves_the_list_and_the_active_topic_as_before(self):
        topics = self.history.conversations
        self.add("你好", "在。")
        work = topics.active
        shown = lambda: [{k: v for k, v in row.items() if k != "revision"} for row in topics.list()]
        put = lambda ident, on: topics.update(ident, {"expected_version": topics.get(ident)["revision"], "archived": on})
        before = shown()
        put(work, True)
        self.assertNotEqual(topics.active, work)
        put(work, False)
        self.assertEqual((shown(), topics.active), (before, work))
        # The user went on to another topic: that one stays open, and the empty one goes.
        other = topics.create()["id"]
        topics.update(work, {"expected_version": topics.get(work)["revision"]}, activate=True)
        put(work, True)
        topics.update(other, {"expected_version": topics.get(other)["revision"]}, activate=True)
        put(work, False)
        self.assertEqual((topics.active, {row["id"] for row in topics.list()}), (other, {work, other}))
        topics.update(work, {"expected_version": topics.get(work)["revision"]}, activate=True)
        # A topic used since, or one the user opened, stays.
        put(work, True)
        used = topics.active
        self.add("新话题", "好。")
        put(work, False)
        self.assertEqual(topics.active, used)
        own = topics.create()["id"]
        put(work, True)
        put(work, False)
        self.assertEqual(topics.active, own)

    def test_a_running_turn_taken_back_stays_taken_back_when_it_ends(self):
        kept, event_id = self.begin("t-kept", "天气怎么样"), self.begin("t-live", "我的门禁密码")
        self.history.progress(event_id, "菠萝", "菠萝")
        self.history.retract("t-live")
        self.history.finish(event_id, persona_revision="abc", reply="菠萝 pineapple", state="completed", raw_reply="菠萝 pineapple")
        self.history.finish(kept, persona_revision="abc", reply="今天晴", state="completed")
        self.assertEqual([(r["turn_id"], r["state"], r["user_text"], r["reply"], r["raw_reply"]) for r in history_rows(self.history)],
                         [("t-kept", "completed", "天气怎么样", "今天晴", None), ("t-live", "cancelled", "", "", None)])
        self.assertEqual(self.history.search("pineapple 菠萝 门禁", "aster", 5), [])
        self.assertEqual([turn[1]["content"] for _, turn in self.history.window("aster", 8, NAMES)], ["今天晴"])
        self.assertEqual([c["title"] for c in self.history.conversations.list()], ["天气怎么样"])

    def test_a_new_session_gets_the_last_eight_of_the_users_turns_whatever_their_length(self):
        window = lambda: [turn_id for turn_id, _ in self.history.window("aster", 8, NAMES)]  # noqa: E731
        def turn(turn_id, source, said, reply="好"):
            self.history.record(turn_id=turn_id, source=source, character_id="aster", persona_revision="abc", user_text=said,
                                reply=reply, state="completed", started_at=1.0)
        turn("t-doctor", "text", "我明天十点要去医院复查")
        for n in range(8):
            turn(f"t-tap-{n}", "tap", "<event>touched your head</event>")
            turn(f"t-gift-{n}", "gift", "<event>a gift</event>")
            turn(f"t-idle-{n}", "proactive", "<event>quiet</event>")
        self.assertEqual(window()[0], "t-doctor")
        self.assertEqual(len(window()), 17)
        for n in range(8): turn(f"t-{n}", "voice", "聊点别的")
        self.assertEqual(window(), [f"t-{n}" for n in range(8)])
        turn("t-long", "text", "讲个故事", "长" * 9000)
        for n in range(3): turn(f"t-idle-long-{n}", "proactive", "", "长" * 3000)
        self.assertEqual(window(), [*(f"t-{n}" for n in range(1, 8)), "t-long", "t-idle-long-1", "t-idle-long-2"])

    def test_a_reply_that_failed_half_way_is_told_later_once_it_is_over(self):
        self.add("你好", "在。")
        half, empty = self.begin("t-half", "怎么换灯泡"), self.begin("t-empty", "然后呢")
        self.history.progress(half, "先关掉电源。", "先关掉电源。")
        told = lambda: [turn[0]["content"] for _, turn in self.history.window("aster", 8, NAMES)]  # noqa: E731
        self.assertEqual(told(), ["你好"])
        self.history.finish(half, persona_revision="abc", reply="先关掉电源。", state="failed", raw_reply="先关掉电源。")
        self.history.finish(empty, persona_revision="abc", reply="", state="failed")
        self.assertEqual(told(), ["你好", "怎么换灯泡"])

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
        """What other components keep per run t-0..t-4: character tasks with their events, a done and a queued job whose runs are in conversation owner, and a delivery to it."""
        with self.db:
            for run_id in (f"t-{n}" for n in range(5)):
                self.db.execute("INSERT INTO tasks (task_id, target, cwd, title, mode, state, created_at, updated_at)"
                                " VALUES (?, 'character', '', '', 'chat', 'done', 0, 0)", ("character-" + run_id,))
                self.db.execute("INSERT INTO task_events (task_id, seq, kind, at) VALUES (?, 1, 'done', 0)",
                                ("character-" + run_id,))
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
        kind = rng.choice(("say", "say", "begin", "progress", "finish", "retract", "interrupt", "create",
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
            turn_id = f"t-{rng.randrange(5)}"
            return (kind, turn_id), lambda: history.retract(turn_id)
        if kind == "interrupt":
            args = (f"t-{rng.randrange(5)}", rng.choice(WORDS), rng.random() < 0.5)
            return (kind, args), lambda: history.interrupt(*args)
        if kind == "create":
            title = rng.choice(("新对话", "工作", " "))
            return (kind, title), lambda: conversations.create(title)
        ident = rng.choice(ids)
        # the version the page showed, or one it showed before another change
        version = conversations.get(ident)["revision"] - (rng.random() < 0.2)
        if kind == "delete":
            return (kind, ident, version), lambda: conversations.delete(ident, {"expected_version": version})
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
                         {row_id: " ".join(terms(f"{user_text} {reply}"))
                          for row_id, _, user_text, reply, state in turns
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
                span = 40 if name[0] == "delete" else 8  # it runs the most statements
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
