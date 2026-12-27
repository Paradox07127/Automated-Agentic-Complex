import datetime
import json
import threading
import time
import types

import support
from support import HANG, until, user, user_beat

from brain.egress import EgressPolicy
from character.thoughts import STAY, Trigger
from character_agent.services.observation import task_id
from daemon.start_behavior import start_thoughts
import test_server
from test_thoughts import FakeSemantic
import test_turn

CODE = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2, "title": "SECRET-TITLE"}
SAFARI = {"app": "Safari", "bundle_id": "com.apple.Safari", "pid": 10, "window_id": 1, "title": "新闻"}
WECHAT = {"app": "WeChat", "bundle_id": "com.tencent.xinWeChat", "pid": 12, "window_id": 3, "title": "聊天"}


def beat(ts, front, **extra):
    return {"ts": ts, "front": front, "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False,
            "secure_input": False, **extra}


HIDDEN_NAMES = ("vault-ledger", "bank transfer", "payroll-sync", "payroll plan")


class ProactiveServerTest(test_server.ObservedCase):
    """Her own lines as agentd builds them, up to the model, which FakeSemantic plays."""

    def setUp(self):
        super().setUp()
        self.server.mouth = support.FakeMouth(["好久", "没动了。"])
        self.server.gate.enabled, self.server.egress = True, EgressPolicy()
        self.server.share_agent_sessions = self.server.share_screen_text = True
        self.start()

    def start(self):
        self.model = self.server.character_agent.semantic = FakeSemantic()
        start_thoughts(self.server)
        self.server.thoughts.spawn = lambda job: job()

    def post(self, body):
        return self.request("POST", "/user/coarse", user_beat(body))

    def stay(self, seconds, front=CODE, **extra):
        """seconds of the user in one window."""
        for _ in range(seconds):
            self.now += 1
            self.assertEqual(self.post(beat(self.now, front, **extra))[0], 200)

    def lines(self):
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]

    def sent(self):
        return json.dumps(self.model.calls, ensure_ascii=False)

    def log(self, name, session="A", **extra):
        return test_server.ServerTest.log(self, name, session=session, **extra)

    def test_a_result_an_approval_and_a_welcome_with_a_finished_session_give_one_line_each(self):
        task = {"key": "k", "title": "修复渲染编译", "progress": "检查声明"}
        self.server.character_agent.observations = types.SimpleNamespace(
            tasks=lambda: [{**task, "id": task_id(state), "state": state} for state in ("result", "blocked")])
        for before, after in (("waiting", "result"), ("doing", "blocked")):
            for _ in range(2):
                self.server.thoughts.followed([{**task, "key": after, "state": before}], [{**task, "key": after, "state": after}])
        self.log("UserPromptSubmit", session="C", cwd="/w/garden-notes", prompt="tidy")
        self.log("Stop", session="C", cwd="/w/garden-notes")
        self.now = time.time()
        self.server.thoughts.back(1200.0)
        self.assertEqual([call["evidence"]["reason"].count("garden-notes") for call in self.model.calls], [0, 0, 1])
        self.assertEqual([line["reason"] for line in self.lines()], [{"code": "thought"}] * 3)
        rows = self.server.proactive_log.db.execute("SELECT trigger FROM proactive_log ORDER BY rowid").fetchall()
        self.assertEqual(rows, [("result",), ("stuck",), ("back",)])

    def test_a_long_stay_asks_the_model_once_and_never_while_she_speaks_only_when_asked(self):
        self.server.gate.enabled = False
        self.stay(STAY + 5)
        self.assertEqual(self.model.calls, [])
        self.server.gate.enabled = True
        self.stay(STAY + 5, SAFARI)
        self.assertEqual(["same window" in call["evidence"]["reason"] for call in self.model.calls].count(True), 1)

    def test_no_model_for_a_window_the_user_excluded(self):
        self.stay(STAY + 5, WECHAT)
        self.assertEqual(self.model.calls, [])

    def test_what_is_sent_carries_no_raw_sensing_value(self):
        self.stay(STAY + 2, **test_server.RAW_SENSING)
        self.assertTrue(self.model.calls)
        for raw in test_server.RAW_SENSING_VALUES:
            self.assertNotIn(raw, self.sent())

    def test_in_front_of_a_password_field_no_model_is_asked_and_she_says_nothing_until_it_is_gone(self):
        self.stay(STAY + 2, idle_s=10.0, secure_input=True)
        self.server.thoughts.back(1200.0)
        self.assertEqual((self.model.calls, self.lines()), ([], []))
        self.assertEqual(self.server.thoughts.waiting()["back"], ["screen_readable"])
        self.post(beat(self.now, CODE, idle_s=10.0))
        self.server.thoughts.tick()
        self.assertEqual(len(self.lines()), 1, "the welcome held meanwhile")

    def test_without_coding_session_sharing_a_session_gives_no_line(self):
        self.server.share_agent_sessions = False
        self.log("UserPromptSubmit", prompt="tidy")
        self.log("StopFailure", error="rate_limit")
        self.assertEqual((self.model.calls, self.lines()), ([], []))

    def test_without_screen_awareness_a_session_that_stopped_is_told(self):
        self.server.attention = None
        self.start()
        self.log("UserPromptSubmit", prompt="tidy")
        self.log("StopFailure", error="rate_limit")
        self.assertEqual((self.model.calls, len(self.lines())), ([], 1))

    def test_a_session_that_stops_while_she_answers_shows_at_once(self):
        self.server.speech, answered = support.FakeRelay(), threading.Event()
        self.addCleanup(answered.set)

        class Asks(support.FakeMouth):
            def stream(self, text, context):
                answered.wait(HANG)
                yield from super().stream(text, context)

        self.server.mouth = Asks(["删好了。"])
        self.assertEqual(self.request("POST", "/say", {"text": "整理一下", "source": "text"})[0], 202)
        self.assertTrue(test_turn.wait_for(self.server._occupied))
        self.log("UserPromptSubmit", session="C", prompt="tidy")
        self.log("StopFailure", session="C", error="rate_limit")
        told = [line for line in self.lines() if line["reason"] == {"code": "thought"}]
        self.assertEqual([line["speak"] for line in told], [False])
        self.assertIn("请求被限流", told[0]["text_delta"])
        answered.set()
        self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines))

    def test_what_she_reported_goes_with_its_conversation_and_with_the_history(self):
        topics, log = self.server.history.conversations, self.server.proactive_log
        self.server.character_agent.end_waiting = lambda ident: None

        def report(ident, words):
            self.assertTrue(self.server.claim_line(ident, words, reason={"code": "work_report", "work_id": "job:" + ident, "kind": "succeeded"},
                                                   plain=words, scripted=("work_report", words)))
            until(self, lambda: not self.server._live_lines)
            return topics.active
        gone = report("one", "SECRET-ONE is done")
        self.stay(STAY + 2)
        thoughts = [text for text, _ in log.recent(9)][:-1]
        self.assertTrue(thoughts)
        topics.create()
        report("two", "SECRET-TWO is done")
        self.assertEqual(self.request("DELETE", f"/conversations/{gone}", {"expected_version": topics.get(gone)["revision"]})[0], 200)
        self.assertEqual(log.recent(9), [], "a line of hers may tell of the chat that went")
        words = lambda: [text for text, in log.db.execute("SELECT text FROM proactive_log WHERE text != '' ORDER BY shown_at DESC")]  # noqa: E731
        self.assertEqual(words(), ["SECRET-TWO is done", *thoughts])
        self.server.clear_history()
        self.assertEqual(words(), thoughts, "the user keeps her words")

    def test_a_report_that_outlives_a_clear_of_the_history_leaves_no_words(self):
        self.server.character_agent.end_waiting = self.server.cancel_turn = lambda reason: None  # the line finishes after the clear
        asked = []

        def recheck():
            asked.append(len(asked))
            if len(asked) == 2:  # its words are about to show
                self.server.clear_history()
            return True
        self.assertTrue(self.server.claim_line("one", "SECRET is done", recheck=recheck, plain="SECRET is done", scripted=("work_report", "SECRET is done")))
        until(self, lambda: not self.server._live_lines)
        self.assertEqual(len(asked), 2)
        self.assertEqual(self.server.proactive_log.recent(9), [])

    def test_a_line_made_with_a_memory_the_user_deletes_is_never_said_and_is_written_again_without_it(self):
        memory, run = self.server.memory, self.model.run
        self.server.character_agent.forget_facts = lambda ids: None
        self.server.character_agent.knowledge = lambda: types.SimpleNamespace(
            known=lambda: "\n".join(fact["text"] for fact in memory.visible(self.server.character)))

        def delete():
            [fact] = memory.visible(self.server.character)
            if case == "gone with what was seen":
                memory.delete(fact["fact_id"], expected_version=fact["version"])
                self.server._memories_changed([fact["fact_id"]])
            else:
                self.assertEqual(self.request("DELETE", f"/memory/facts/{fact['fact_id']}?expected_version={fact['version']}")[0], 200)

        for case, spoken, again in (("kept for a better moment", "SECRET-CHECKUP is next week.", "The build is quiet."),
                                    ("gone with what was seen", "Is the SECRET-CHECKUP far away?", "Tests pass, nice."),
                                    ("being written", "Sleep early before the SECRET-CHECKUP!", "One more session to watch.")):
            with self.subTest(case):
                memory.add("SECRET-CHECKUP on Wednesday", source="user")
                self.model.replies = [json.dumps({"thought": words, "offer": None, "reply": None}) for words in (spoken, again)]
                said = len(self.lines())

                def answers(*args, **kwargs):
                    value = run(*args, **kwargs)
                    self.model.run = run
                    if case == "being written":
                        delete()
                    else:
                        self.server.gate.user = lambda: user(user_speaking=True)  # as the answer comes
                    return value
                self.model.run, self.server.gate.user = answers, user
                self.server.thoughts.tell(Trigger("started", case, "A session started working."))
                self.assertIn("SECRET-CHECKUP", self.model.calls[-1]["instructions"])
                self.assertEqual(self.lines()[said:], [])
                if case != "being written":
                    delete()
                self.server.gate.user = user
                self.now += 1
                self.server.thoughts.tick()
                self.assertEqual([line["text_delta"] for line in self.lines()[said:]], [again])
                self.assertNotIn("SECRET-CHECKUP", self.model.calls[-1]["instructions"])

    def test_what_she_said_goes_to_no_model_once_a_memory_is_gone_or_what_was_seen_is_excluded_or_deleted(self):
        memory, log = self.server.memory, self.server.proactive_log
        self.server.character_agent.forget_facts = lambda ids: None

        def fact():
            [row] = memory.visible(self.server.character)
            return self.request("DELETE", f"/memory/facts/{row['fact_id']}?expected_version={row['version']}")
        memory.add("SECRET-CHECKUP on Wednesday", source="user")
        exclude = {"field": "titles", "value": "SECRET", "delete_existing": False}
        for case, forget in (("memory", fact), ("exclusion", lambda: self.request("POST", "/blacklist", exclude)),
                             ("seen", lambda: self.request("DELETE", "/attention"))):
            with self.subTest(case):
                self.now += 1
                log.shown(case, "thought", "started", None, f"SECRET by {case}", None, None, self.now)
                self.now += 1
                self.assertEqual(forget()[0], 200)
                self.start()  # also after a restart
                self.server.thoughts.tell(Trigger("started", case, "A session started working."))
                self.assertEqual(len(self.model.calls), 1)
                self.assertNotIn(f"SECRET by {case}", self.sent())
                stored, = log.db.execute("SELECT text FROM proactive_log WHERE id = ?", (case,)).fetchone()
                self.assertEqual(stored, "" if case == "seen" else f"SECRET by {case}")

    def test_what_she_said_goes_from_the_users_page_with_what_was_seen_and_the_line_still_counts(self):
        log, exclude = self.server.proactive_log, {"field": "titles", "value": "SECRET", "delete_existing": True}
        for case, left, forget in (("range", "earlier", lambda: self.request("DELETE", "/observation?range=15m")),
                                   ("exclusion", "", lambda: self.request("POST", "/blacklist", exclude))):
            with self.subTest(case):
                log.db.execute("DELETE FROM proactive_log")
                now = self.server.clock()
                for ident, at in (("earlier", now - 3600), ("now", now - 60)):
                    log.shown(ident, "thought", "started", None, ident, "SECRET offer", "SECRET reply", at)
                self.assertEqual(forget()[0], 200)
                self.assertEqual(log.db.execute("SELECT text FROM proactive_log ORDER BY shown_at").fetchall(), [(left,), ("",)])
                self.assertEqual(log.count(["started"], 0), 2)
                self.assertNotIn("SECRET", str(log.db.execute("SELECT offer, reply FROM proactive_log WHERE id = 'now'").fetchall()))

    def test_a_welcome_that_waits_names_no_window_the_user_has_excluded_since(self):
        self.server.gate.enabled = False
        repo = {**CODE, "title": "SECRET-TITLE.py - SECRET-REPO"}
        self.stay(5, repo)
        self.now += 1
        self.post(beat(self.now, repo, locked=True))
        self.server.activity()
        self.assertIn("SECRET", json.dumps(self.server.activity()["before_away"]))
        self.now += 1200
        self.stay(1, SAFARI)
        self.server.gate.enabled, self.server.gate.focus = True, True
        self.server.thoughts.back(1200.0)
        self.assertEqual(self.request("POST", "/blacklist", {"field": "titles", "value": "SECRET", "delete_existing": False})[0], 200)
        self.server.gate.focus = False
        self.server.thoughts.tick()
        self.assertEqual(len(self.model.calls), 1)
        self.assertNotIn("SECRET", self.sent())

    def test_a_line_that_waits_is_written_again_after_a_conversation_or_the_history_is_deleted(self):
        topics = self.server.history.conversations
        self.server.character_agent.end_waiting = lambda ident: None

        def one():
            gone = topics.active
            topics.create()
            self.assertEqual(self.request("DELETE", f"/conversations/{gone}", {"expected_version": topics.get(gone)["revision"]})[0], 200)
        for case, delete, again in (("one conversation", one, "The build is quiet."), ("the history", self.server.clear_history, "One more session to watch.")):
            with self.subTest(case):
                self.chat(case, "SECRET plan", "That SECRET is safe with me.")
                self.model.replies = [json.dumps({"thought": words, "offer": None, "reply": None})
                                      for words in (f"You told me a SECRET in {case}.", again)]
                said, run = len(self.lines()), self.model.run

                def answers(*args, **kwargs):
                    value = run(*args, **kwargs)
                    self.model.run, self.server.gate.user = run, lambda: user(user_speaking=True)  # as the answer comes
                    return value
                self.model.run = answers
                self.server.thoughts.tell(Trigger("started", case, "A session started working."))
                self.assertEqual(self.lines()[said:], [])
                self.assertIn("SECRET", json.dumps(self.model.calls[-1]["evidence"]))
                delete()
                self.server.gate.user = user
                self.now += 1
                self.server.thoughts.tick()
                self.assertEqual([line["text_delta"] for line in self.lines()[said:]], [again])
                self.assertNotIn("SECRET", json.dumps(self.model.calls[-1]["evidence"]))

    def chat(self, ident, user_text, reply, at=None):
        """A turn of the chat that ended."""
        self.server.history.record(turn_id=ident, source="text", character_id=self.server.character, persona_revision="1", user_text=user_text,
                                   reply=reply, state="completed", started_at=self.now if at is None else at)

    def test_a_line_worded_as_a_turn_of_the_chat_goes_is_written_again_without_it(self):
        fact, run = self.server.memory.add("SECRET-CHECKUP on Wednesday", source="user"), self.model.run
        self.chat("gone", "SECRET-CHECKUP on Wednesday", "Noted.")
        self.chat("kept", "Is the build done?", "Nearly.")
        self.server.memory.record_uses([(fact, 1)], "gone", "mentioned")
        retract = self.server.history.retract

        def worded(turn_id, blank=False):  # its words come between the deletion of the memory and that of the turn
            self.model.run = answers
            self.server.thoughts.tell(Trigger("started", "s", "A session started working."))
            self.server.history.retract = retract
            return retract(turn_id, blank)

        def answers(*args, **kwargs):
            value = run(*args, **kwargs)
            self.model.run, self.server.gate.user = run, lambda: user(user_speaking=True)
            return value
        self.server.history.retract, self.server.character_agent.cancel = worded, lambda *args, **kwargs: set()
        self.server._memories_changed([fact])
        self.assertIn("SECRET", json.dumps(self.model.calls[-1]["evidence"]))
        self.server.gate.user = user
        self.now += 1
        self.server.thoughts.tick()
        self.assertEqual((len(self.model.calls), len(self.lines())), (2, 1))
        sent = json.dumps(self.model.calls[-1]["evidence"])
        self.assertIn("Is the build done?", sent)
        self.assertNotIn("SECRET", sent)

    def test_her_own_line_knows_the_last_two_turns_of_the_chat_with_what_must_not_leave_masked(self):
        for n, (said, reply) in enumerate((("old words", "old answer"), ("mail alice@example.com about it", "sent"), ("and the tests?", "all green"))):
            self.chat(f"c{n}", said, reply)
        self.server.thoughts.tell(Trigger("started", "s", "A session started working."))
        sent = self.model.calls[-1]["evidence"]["observed"]
        for words in ("about it", "sent", "and the tests?", "all green"):
            self.assertIn(words, sent)
        for words in ("old words", "old answer", "alice@example.com"):
            self.assertNotIn(words, sent)
        for side in (0, 1):  # a number that the cut to 1500 characters would halve is hidden whole
            words = ["go on", "all right"]
            words[side] = "x" * 1484 + " 4111 1111 1111 1111"
            self.chat(f"cut{side}", *words)
            self.server.thoughts.tell(Trigger("started", f"s{side}", "Another session started working."))
            self.assertIn("x" * 1484 + " [已", self.model.calls[-1]["evidence"]["observed"])

    def test_an_old_error_line_in_a_terminal_is_no_reason_to_offer_help(self):
        support.open_timeline(self, self.state / "timeline.sqlite", self.server.attention.blacklist, self.server, clock=self.server.clock)
        self.server.share_typed_text = True
        terminal = {"app": "Terminal", "bundle_id": "com.apple.Terminal", "pid": 5, "window_id": 6, "title": "zsh"}
        self.stay(1, terminal)
        for command in ("ls", "git status", "make test"):
            row = support.typed(self.now, "foo.c:3: error: missing ;\n$ " + command, app="Terminal", bundle_id="com.apple.Terminal", window_id=6)
            self.assertEqual(self.request("POST", "/context/timeline", {"records": [row]}, support.UI)[0], 200)
            self.stay(1, terminal)
        self.assertNotIn("stuck", self.server.context())
        self.stay(130, terminal)
        self.assertNotIn("stuck", [reason for reason, in self.server.proactive_log.db.execute("SELECT trigger FROM proactive_log")])

    def test_do_not_disturb_silences_her_until_it_is_off(self):
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True}), (200, {"quiet": True, "quiet_until": None}))
        for _ in range(2):  # it pauses observation: she sees no beat
            self.assertTrue(self.post(beat(self.now, CODE))[1]["paused"])
        self.server.thoughts.back(1200.0)
        self.assertEqual((self.model.calls, self.lines()), ([], []))
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False}), (200, {"quiet": False, "quiet_until": None}))
        self.server.thoughts.tick()
        self.assertEqual(len(self.lines()), 1)

    def test_her_own_words_are_said_while_the_user_types_too(self):
        self.server.speech = support.FakeRelay()
        for typing in (True, False):
            self.server.gate.user = lambda typing=typing: user(typing=typing)
            thought = {"id": f"t-{typing}", "text": "快好了。", "reason": "started", "session_id": None, "offer": None, "reply": None,
                       "at": datetime.datetime.now().astimezone().isoformat()}
            self.server._proactive_publish("thought", thought)
            self.assertTrue(self.server.claim_line(f"own-{typing}", "（主动搭话）"))
            self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines))
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertEqual({line["line_id"]: ("".join(part["text_delta"] for part in lines if part["line_id"] == line["line_id"]), line["speak"])
                          for line in lines},
                         {"t-True": ("快好了。", True), "own-True": ("好久没动了。", True),
                          "t-False": ("快好了。", True), "own-False": ("好久没动了。", True)})

    def test_two_claims_at_once_start_one_line(self):
        self.server.mouth = support.FakeMouth(["好久", "没动了。"], delay=0.05)
        busy = self.server.busy
        self.server.busy = lambda: (busy(), time.sleep(0.05))[0]  # both claims look before either starts
        barrier, claimed = threading.Barrier(2), []

        def claim(line_id):
            barrier.wait()
            claimed.append((line_id, self.server.claim_line(line_id, "（主动搭话）")))

        threads = [threading.Thread(target=claim, args=(f"p{i}",)) for i in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
        self.assertEqual(sorted(ok for _, ok in claimed), [False, True])
        [winner] = [line_id for line_id, ok in claimed if ok]
        self.assertTrue(test_turn.wait_for(lambda: not self.server._live_lines, HANG))
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertEqual({line["line_id"] for line in lines}, {winner})
        self.assertFalse(any(line["cancelled"] for line in lines))
        # Idle again: the next claim starts its line.
        self.assertTrue(self.server.claim_line("p2", "（主动搭话）"))

    def away(self):
        """coding_sessions() while the user was away."""
        self.server.gate.enabled = False  # nothing is told of them yet
        test_server.AttentionServerTest.coding_sessions(self)
        self.now = time.time()
        self.server.gate.enabled = True
        self.start()

    def test_a_welcome_names_no_coding_session_the_blacklist_hides(self):
        self.away()
        self.server.thoughts.back(1200.0)
        [call] = self.model.calls
        self.assertIn('While away: "garden-notes" finished.', call["evidence"]["reason"])
        for name in HIDDEN_NAMES:
            self.assertNotIn(name, self.sent())

    def test_a_welcome_names_no_coding_session_without_sharing_or_with_unreadable_rules(self):
        unreadable = lambda: self.server.attention.blacklist.path.write_text("{", encoding="utf-8")  # noqa: E731
        for case, hide in (("sharing off", lambda: setattr(self.server, "share_agent_sessions", False)),
                           ("unreadable blacklist", unreadable)):
            with self.subTest(case):
                self.away()
                hide()
                self.server.sync_privacy()
                self.server.proactive_log.db.execute("DELETE FROM proactive_log")
                self.server.thoughts.back(1200.0)
                self.assertEqual(len(self.model.calls), 1)
                for name in (*HIDDEN_NAMES, "garden", "While away"):
                    self.assertNotIn(name, self.sent())

    def test_without_screen_awareness_she_welcomes_the_user_back_and_reads_no_window(self):
        self.server.gate.enabled = False
        self.stay(5)
        self.server.gate.enabled, self.server.attention = True, None
        self.start()
        self.server.capture = types.SimpleNamespace(share_text=True, vision=None, window_text=lambda: self.fail("read"), view=lambda: self.fail("read"))
        self.server.thoughts.back(300.0)
        self.assertEqual(self.lines(), [])
        for _ in range(2):
            self.server.thoughts.back(900.0)
        self.assertEqual((len(self.model.calls), len(self.lines())), (1, 1))
        for seen in ("SECRET-TITLE", "Code", "VSCode"):
            self.assertNotIn(seen, self.sent())
