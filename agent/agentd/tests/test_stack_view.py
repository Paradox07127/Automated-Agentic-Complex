"""The desktop stack's cards (daemon.stack_view, api.stack): no approval or reminder is lost, and nothing cleared stays in
the stack or the feed."""
import json
from pathlib import Path
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.stack import NOTIFY_KEYS, notify  # noqa: E402
from character.feed import Feed  # noqa: E402
from character.gate import Gate  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
from daemon.stack_view import StackView, Unavailable  # noqa: E402
from infra.schema import load, problems  # noqa: E402
import support  # noqa: E402

SCHEMAS = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "schemas"
MODES = {"done": "card", "waiting": "sound", "error": "sound", "brief": "card", "reminder": "card"}


def approval(ident="a1", generation=1, seconds_left=40.0, **extra):
    return {"request_id": ident, "generation": generation, "source": "claude", "display_session": "fix-login",
            "session_id": "s1", "tool_name": "Bash", "tool_summary": "npm test", "kind": "tool", "status": "pending",
            "summary_truncated": False, "dangerous": False, "options": ["allow", "deny"], "session_scope": None,
            "title": None, "work": None, "seconds_left": seconds_left, "created_at": 985.0, "dispatch": None, **extra}


def announce(seq, **extra):
    return {"seq": seq, "level": "P2", "kind": "session_done", "headline": f"第 {seq} 条", "speak": False,
            "state": "progress", **extra}


def ended(run_id, title="周报", state="done", at=990.0):
    return {"id": "j1", "kind": "job", "title": title, "state": state, "run_id": run_id, "ended_at": at, "withdrawn": False}


def asked(ident, kind="approval", run_id="run-1", text="忘记记忆"):
    return {"request_id": ident * 32, "run_id": run_id, "kind": kind, "state": "pending", "revision": 1, "created_at": 990.0,
            "expires_at": 0, "data": {"questions": [{"id": "decision", "question": "是否允许？", "options": []}],
                                      "preview": {"source": "agentd", "title": text, "kind": "other", "raw_input": {}}}}


def reminder(**extra):
    return {"id": "c1", "revision": 2, "text": "交周报", "at": 990.0, "state": "due", "does": "tell",
            "last_run_at": 990.0, "handled_at": None, "seen_at": None, **extra}


class Sources:
    def __init__(self):
        self.rows = {"approvals": [], "questions": [], "work": [], "reminders": []}

    def __getattr__(self, name):
        def read(since=None):
            value = self.rows[name]
            if isinstance(value, Exception):
                raise value
            return value if since is None else [row for row in value if row["ended_at"] >= since]
        return read

    def seen(self, timed_id, revision):
        pass


class StackViewTest(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.feed = Feed()
        self.inbox = Inbox(lambda event, data: None)
        self.sources = Sources()
        self.settings = {"modes": dict(MODES), "system": False, "hidden": False}
        self.view = StackView(self.feed, self.sources, lambda: self.settings,
                              self.inbox, clock=lambda: self.now)

    def cards(self):
        return {c["id"]: c for c in self.view.view()["cards"]}

    def shown(self):
        """What the view and a replay of the feed still say."""
        return json.dumps([self.view.view(), self.feed.since(0)], ensure_ascii=False)

    def follow(self):
        stopped = threading.Event()
        thread = threading.Thread(target=self.view.follow, args=(stopped,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(self.feed.publish, "wake", {})  # follow() sees stopped only once its wait on the feed ends
        self.addCleanup(stopped.set)

    def test_a_card_is_silent_under_do_not_disturb_and_sounds_again_after_it(self):
        gate = Gate()
        server = types.SimpleNamespace(gate=gate, privacy_config=None, avatar={"visible": True})
        view = StackView(Feed(), self.sources, lambda: notify(server), self.inbox, clock=lambda: self.now)
        self.sources.rows["approvals"] = [approval()]
        saved = {**dict.fromkeys(NOTIFY_KEYS.values(), "sound"), "system_notifications": True}
        with patch("api.stack.saved_settings", return_value=saved):
            for gate.dnd, mode in ((True, "card"), (False, "sound")):
                view.refresh()
                self.assertEqual([c["presentation"]["mode"] for c in view.view()["cards"]], [mode])
                self.assertEqual(notify(server), {"modes": {**dict.fromkeys(NOTIFY_KEYS, mode), "own": "card"}, "system": True, "hidden": False})

    def test_at_the_card_table_only_what_asks_the_user_shows_and_the_rest_comes_after_it_for_its_time_left(self):
        self.sources.rows.update(approvals=[approval()], reminders=[reminder()])
        self.view.refresh()
        self.view.announce(announce(1))
        self.view.hold(True)
        self.view.announce(announce(2, kind="session_failed", level="P1"))
        self.now += 5
        self.view.announce(announce(3))
        self.now += 600
        self.view.sweep()
        self.assertEqual(list(self.cards()), ["a1"])
        self.view.hold(False)
        self.assertEqual(set(self.cards()), {"a1", "rem-c1-2", "announce-1", "announce-2", "announce-3"})
        self.now += 31
        self.view.sweep()
        self.assertEqual(set(self.cards()), {"a1", "rem-c1-2", "announce-2"})

    def test_work_that_ends_during_a_long_game_shows_after_it_for_its_time_left(self):
        self.sources.rows["work"] = [ended("before")]
        self.view.refresh()
        self.view.hold(True)
        self.now += 100
        self.sources.rows["work"] = [ended("during", at=self.now), ended("before")]
        self.view.refresh()
        self.now += 100
        self.view.refresh()
        self.assertEqual(list(self.cards()), [])
        self.view.hold(False)
        self.now += 19
        self.view.refresh()
        self.assertEqual(set(self.cards()), {"d-before", "d-during"})
        self.now += 2
        self.view.refresh()
        self.assertEqual(set(self.cards()), {"d-during"})
        self.now += 10
        self.view.refresh()
        self.assertEqual(list(self.cards()), [])

    def test_a_new_game_before_the_last_table_has_closed_goes_on_with_the_same_hold(self):
        self.view.announce(announce(1))
        self.view.hold(True)
        self.now += 5
        self.view.announce(announce(2, kind="session_failed", level="P1"))
        self.now += 100
        self.view.hold(True)
        self.now += 100
        self.view.hold(False)
        self.view.hold(False)
        self.assertEqual({c["id"]: c["presentation"]["mode"] for c in self.view.view()["cards"]}, {"announce-1": "card", "announce-2": "sound"})
        self.now += 29
        self.view.sweep()
        self.assertEqual(set(self.cards()), {"announce-1", "announce-2"})
        self.now += 2
        self.view.sweep()
        self.assertEqual(set(self.cards()), {"announce-2"})

    def test_after_the_card_table_a_card_that_was_up_makes_no_second_sound_and_a_new_one_sounds_as_the_settings_now_say(self):
        def modes():
            return {c["id"]: c["presentation"]["mode"] for c in self.view.view()["cards"]}
        self.settings["modes"]["reminder"] = "sound"
        self.sources.rows["reminders"] = [reminder()]
        self.view.refresh()
        self.view.announce(announce(1, kind="session_failed", level="P1"))
        self.assertEqual(modes(), {"rem-c1-2": "sound", "announce-1": "sound"})
        self.view.hold(True)
        self.now += 5
        self.view.announce(announce(2, kind="session_failed", level="P1"))
        self.view.hold(False)
        self.assertEqual(modes(), {"rem-c1-2": "card", "announce-1": "card", "announce-2": "sound"})
        self.now += 5
        self.view.hold(True)
        self.now += 5
        self.view.announce(announce(3, kind="session_failed", level="P1"))
        self.settings["modes"]["error"] = "card"
        self.view.hold(False)
        self.assertEqual(set(modes().values()), {"card"})
        self.view.hold(True)
        self.now += 5
        self.view.announce(announce(4, kind="session_failed", level="P1"))
        self.settings["modes"]["error"] = "silent"
        self.view.hold(False)
        self.assertNotIn("announce-4", modes())
        self.settings["modes"]["done"] = "silent"
        self.view.hold(True)
        self.view.announce(announce(6, kind="focus_back", level="P0"))
        self.view.hold(False)
        self.assertEqual(modes()["announce-6"], "sound", "the end of a break goes by the setting of reminders")
        self.settings.update(modes={**self.settings["modes"], "error": "card"}, system=True)
        self.view.hold(True)
        self.view.announce(announce(5, kind="session_failed", level="P1"))
        self.settings["system"] = False
        self.view.hold(False)
        self.assertFalse(next(c for c in self.view.view()["cards"] if c["id"] == "announce-5")["presentation"]["system_note"])

    def test_an_approval_of_her_own_sounds_as_the_users_setting_says_while_she_dances_or_plays_cards_and_cannot_hand_it_over(self):
        gate = Gate()
        server = types.SimpleNamespace(gate=gate, privacy_config=None, avatar={"visible": True})
        view = StackView(Feed(), self.sources, lambda: notify(server), self.inbox, clock=lambda: self.now)
        self.sources.rows["approvals"] = [approval(work={"run_id": "run-1"})]
        self.sources.rows["questions"] = [asked("a")]
        for dances, saved, gate.dnd, mode in ((False, "sound", False, "card"), (True, "sound", False, "sound"),
                                              (True, "sound", True, "card"), (True, "card", False, "card"), (True, "silent", False, "card")):
            with self.subTest(dances=dances, saved=saved, dnd=gate.dnd):
                for name in ("dancing", "at_table"):
                    setattr(gate, name, lambda: dances)
                    with patch("api.stack.saved_settings", return_value={**dict.fromkeys(NOTIFY_KEYS.values(), saved), "system_notifications": False}):
                        view.refresh()
                        self.assertEqual([c["presentation"]["mode"] for c in view.view()["cards"]], [mode, mode])
                    setattr(gate, name, lambda: False)

    def test_a_card_leaves_at_its_end_and_one_without_an_end_wakes_nothing(self):
        class CountedFeed(Feed):
            waits = 0

            def wait(self, seq, timeout):
                self.waits += 1
                super().wait(seq, timeout)
        self.feed = CountedFeed()
        self.view = StackView(self.feed, self.sources, lambda: self.settings, self.inbox)
        self.sources.rows["approvals"] = [approval()]
        with patch("daemon.stack_view.BRIEF_LIFE", 0.4):
            self.follow()
            self.feed.publish("announce", announce(1))
            support.until(self, lambda: "announce-1" in self.cards())
            ends = time.time() + 0.4
        support.until(self, lambda: "announce-1" not in self.cards())
        self.assertLess(time.time() - ends, 0.2)
        time.sleep(0.1)
        waits = self.feed.waits
        time.sleep(0.6)
        self.assertEqual((list(self.cards()), self.feed.waits), (["a1"], waits), "an approval alone waits for an event or the 30 s read")

    def test_an_approval_stays_through_a_failed_read_and_goes_once_it_is_no_longer_listed(self):
        self.sources.rows["approvals"] = [approval()]
        self.view.refresh()
        self.sources.rows["approvals"] = Unavailable("down")
        self.view.refresh()
        self.assertEqual(list(self.cards()), ["a1"])
        self.sources.rows["approvals"] = []
        self.view.refresh()
        self.assertEqual(self.cards(), {})

    def test_ended_work_that_is_withdrawn_or_goes_on_leaves_the_stack_and_the_feed(self):
        rows = self.sources.rows["work"] = [ended("run-1"), ended("run-2")]
        self.view.refresh()
        self.assertEqual(list(self.cards()), ["d-run-1", "d-run-2"])
        self.follow()
        rows[0].update(title="", withdrawn=True)
        del rows[1]
        self.feed.publish("work", {"id": "j1", "state": "running", "run_id": "run-3", "conversation_id": None})
        support.until(self, lambda: "周报" not in self.shown(), message="the withdrawn title is still in the view or the feed")
        self.assertEqual(self.cards(), {})

    def test_an_answered_approval_leaves_nothing_of_what_it_asked_in_the_feed(self):
        self.sources.rows["questions"] = [asked("a", text="我住在杭州"), asked("b", text="另一条预览")]
        self.view.refresh()
        self.assertIn("我住在杭州", self.shown())
        del self.sources.rows["questions"][0]  # answered: the fact it names is deleted
        self.view.refresh()
        self.assertEqual(("我住在杭州" in self.shown(), "另一条预览" in self.shown()), (False, True))

    def test_a_question_of_hers_is_a_card_until_it_is_answered(self):
        self.sources.rows["questions"] = [asked("a", kind="question")]
        self.view.refresh()
        self.assertEqual([(c["kind"], c["request"]["kind"]) for c in self.cards().values()], [("question", "question")])
        self.sources.rows["questions"] = []
        self.view.refresh()
        self.assertEqual(self.cards(), {})

    def test_forgetting_runs_takes_their_cards_and_notifications_off_the_stack_and_the_replay_and_leaves_the_others(self):
        self.settings["system"] = True
        self.sources.rows["work"] = [ended("noted", "被清的通知"), ended("live", "被清的交付"),
                                     ended("noted-b", "留下的通知"), ended("live-b", "留下的交付")]
        self.sources.rows["questions"] = [asked("a", run_id="live", text="被清的批准"), asked("b", run_id="live-b", text="留下的批准")]
        self.sources.rows["reminders"] = [reminder()]
        self.view.refresh()
        self.assertTrue(self.view.presented("d-noted", True) and self.view.presented("d-noted-b", True))
        self.view.forget_runs({"noted", "live"})
        self.assertEqual([card["kind"] for card in self.cards().values()], ["question", "delivery", "notice"])
        self.assertEqual(self.view.view()["notes"], ["d-noted-b"])  # the shell withdraws a notification once it leaves notes
        self.assertNotIn("被清的", self.shown())

    def test_a_finished_task_follows_the_done_row_and_a_failed_one_the_error_row_and_an_old_one_is_no_news(self):
        self.settings["system"] = True
        self.sources.rows["work"] = [ended("0", at=900.0), ended("1"), ended("2", state="failed"), ended("3", state="failed", at=900.0)]
        self.view.refresh()
        for modes, shown in (({"done": "sound", "error": "silent"}, {"d-1": "sound", "d-2": "silent"}),
                             ({"done": "silent", "error": "sound"}, {"d-1": "silent", "d-2": "sound"})):
            self.settings["modes"].update(modes)
            self.assertEqual({k: c["presentation"]["mode"] for k, c in self.cards().items()}, shown)
        self.assertEqual({k: c["presentation"].get("note") for k, c in self.cards().items()}, {f"d-{n}": {
            "kind": kind, "text": "周报", "session_id": None, "task_id": "job:j1"}
            for n, kind in ((1, "done"), (2, "error"))})
        self.assertTrue(self.view.presented("d-2", True))
        self.view.refresh()
        self.assertNotIn("d-2", self.cards())

    def test_a_delivery_notification_hides_the_password_in_a_stored_title(self):
        self.settings.update(system=True, hidden=True)
        self.sources.rows["work"] = [ended("run-1", "改路由器，密码：hunter22secret")]
        self.view.refresh()
        card = self.cards()["d-run-1"]
        self.assertIn("hunter22secret", card["title"])
        self.assertNotIn("hunter22secret", card["presentation"]["note"]["text"])

    def test_an_interrupted_chat_card_and_notification_open_the_same_task(self):
        self.settings["system"] = True
        self.view.announce(announce(1, kind="task_interrupted", level="P1", state="terminal", origin="chat-1", session_id=None))
        card = self.cards()["announce-1"]
        self.assertEqual((card["task_id"], card["presentation"]["note"].get("task_id")), ("task:chat-1", "task:chat-1"))

    def test_the_card_of_a_finished_focus_session_offers_no_page_to_open(self):
        for seq, (kind, extra, task) in enumerate((("focus_done", {}, ""), ("focus_round", {}, ""), ("focus_back", {}, ""), ("dailies_done", {}, ""),
                                                   ("task_done", {"state": "terminal", "origin": "chat-1"}, "task:chat-1")), 1):
            self.view.announce(announce(seq, kind=kind, **{"origin": None, **extra}))
            self.assertEqual(self.cards()[f"announce-{seq}"].get("task_id"), task, kind)

    def test_a_reminders_notification_hides_a_password_that_its_card_shows(self):
        self.settings["system"] = True
        self.sources.rows["reminders"] = [reminder(text="改路由器，密码：hunter22secret")]
        self.view.refresh()
        self.view.announce(announce(1, kind="reminder_due", level="P1", headline="日程提醒：改路由器，密码：hunter22secret", timed_revisions={"c9": 2}))
        cards = self.view.view()["cards"]
        self.assertEqual(len(cards), 2)
        for card in cards:
            self.assertIn("hunter22secret", card["title"])
            self.assertNotIn("hunter22secret", card["presentation"]["note"]["text"])

    def test_a_reminder_seen_on_its_card_stays_until_the_user_settles_it(self):
        self.sources.rows["reminders"] = [reminder()]
        self.view.refresh()
        [ident] = self.cards()
        self.sources.rows["reminders"] = [reminder(state="done", revision=3, seen_at=1000.0)]
        self.view.refresh()
        self.assertEqual(self.cards()[ident]["timed_revisions"], {"c1": 2})
        self.sources.rows["reminders"] = [reminder(state="done", revision=3, seen_at=1000.0, handled_at=1001.0)]
        self.view.refresh()
        self.assertEqual(self.cards(), {})
        self.sources.rows["reminders"] = [reminder(state="done", revision=3, seen_at=1000.0)]
        self.view.refresh()  # as after a restart: no second alert
        self.assertEqual(self.cards(), {})
        self.settings["system"] = True
        self.sources.rows["reminders"] = [reminder(revision=4)]
        self.view.refresh()
        self.assertFalse(self.view.presented(ident, True))
        [current] = self.cards().values()
        self.assertEqual(current["timed_revisions"], {"c1": 4})

    def test_a_merged_card_keeps_only_the_reminders_still_due_on_it(self):
        self.settings["system"] = True
        self.view.announce(announce(1, kind="reminder_due", headline="交周报；浇花", timed_revisions={"c1": 2, "c2": 2}))
        self.sources.rows["reminders"] = [reminder(revision=4), reminder(id="c2", text="浇花")]
        self.view.refresh()
        cards = list(self.cards().values())
        self.assertEqual([(c["title"], c["timed_revisions"]) for c in cards], [("浇花", {"c2": 2}), ("交周报", {"c1": 4})])
        self.assertEqual(cards[0]["presentation"]["note"]["text"], "浇花")

    def test_a_finished_session_takes_its_progress_off_the_tray_and_the_desk(self):
        self.view.announce(announce(1, session_id="s1"))
        self.view.announce(announce(2, session_id="s2"))
        self.view.announce(announce(3, session_id="s1", state="terminal"))
        self.assertEqual([c["id"] for c in self.view.view()["cards"]], ["announce-2", "announce-3"])
        self.assertEqual([x["id"] for x in self.inbox.view()["recent"]], ["announce-3", "announce-2"])

    def test_silencing_the_usage_alerts_leaves_the_notes_of_outside_programs(self):
        self.settings["modes"]["brief"] = "silent"
        for seq, kind in enumerate(("usage_near_cap", "integration_notice", "integration_say"), 1):
            self.view.announce(announce(seq, kind=kind))
        self.assertEqual({k: c["presentation"]["mode"] for k, c in self.cards().items()},
                         {"announce-2": "card", "announce-3": "card"})

    def test_a_missed_reminder_is_a_reminder_card_that_waits_to_be_shown(self):
        self.sources.rows["reminders"] = [reminder(state="on"), reminder(id="c9", state="missed")]
        self.view.announce(announce(1, kind="reminder_missed", level="P1", state="terminal", timed_revisions={"c9": 2}))
        self.now += 3600  # she was still loading, or a fullscreen app was in front
        self.view.refresh()
        self.assertEqual(self.cards()["announce-1"]["variant"], "reminder")
        self.sources.rows["reminders"][1]["handled_at"] = self.now  # put off or closed, here or on the page
        self.view.refresh()
        self.assertEqual(self.cards(), {})


class RoutesTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48811), "hook-token", support.UI, events_token="events-token")
        self.server.server_port = 48811
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server._stopped.set)

    def request(self, method, path, body=None, schema=None, status=200, token=support.UI):
        code, reply = support.fetch(self.server, method, path, body, token)
        self.assertEqual(code, status, reply)
        if schema is not None:
            self.assertEqual(list(problems(load(SCHEMAS / schema), reply)), [])
        return reply

    def test_the_stack_from_the_broker_and_the_feed_fits_its_schema_and_folds_by_id(self):
        self.server.broker.open("claude", "s1", tool_name="Bash", tool_summary="npm test", display="fix-login")
        self.server.stack_view.refresh()
        self.server.stack_view.announce(announce(7, state="terminal", session_id="s1"))
        view = self.request("GET", "/stack", schema="stack.json")
        self.assertEqual([c["kind"] for c in view["cards"]], ["approval", "notice"])
        ident = view["cards"][0]["id"]
        self.assertEqual(self.request("POST", f"/stack/cards/{ident}/collapse", {}), {"ok": True})
        self.assertTrue(self.request("GET", "/stack")["cards"][0]["collapsed"])
