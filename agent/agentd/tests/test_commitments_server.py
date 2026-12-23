import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.commitments import Commitments  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
import test_server  # noqa: E402
from support import serve_in_thread, local, user  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


class CommitmentServerTest(unittest.TestCase):
    """MC: 「提醒我…」 is kept, confirmed, said when due and once when a restart missed it."""
    request = test_server.SayTest.request

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = local(23, 10)
        self.server = self.start()

    def start(self, tick_interval=3600):
        """A server with its commitments on a db of its own; the long tick leaves _commitments_due to the test."""
        server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=tick_interval)
        server.character_agent = test_server.KernelLines(server)
        server.mouth = test_server.FakeMouth([])
        server.clock = lambda: self.now
        server.speech = test_server.FakeRelay()
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        server.commitments = Commitments(db, clock=lambda: self.now)
        thread = serve_in_thread(server)

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.addCleanup(stop)
        return server

    def feed(self, event, server=None):
        return [i["data"] for i in (server or self.server).feed.since(0) if i["event"] == event]

    def changes(self):
        """The commitment items of the feed, without their feed seq."""
        return [{k: v for k, v in data.items() if k != "seq"} for data in self.feed("commitment")]

    def test_a_due_reminder_is_said_past_the_usual_give_way_conditions_and_fulfilled(self):
        gate = self.server.gate
        gate.focus = True
        gate.user = lambda: user(typing=True, fullscreen=True, stage="offstage", presence="away")
        item = self.server.commitments.add("喝水", self.now + 600)
        self.server._commitments_due()
        self.assertEqual(self.feed("announce"), [])
        self.now += 600
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["headline"], due["speak"]),
                         ("reminder_due", "P0", "日程提醒：喝水", True))
        [done] = self.server.commitments.list()
        self.assertEqual((done["id"], done["state"]), (item["id"], "fulfilled"))
        self.assertEqual(self.changes(), [{"action": "fulfilled", "commitment": done}])

    def test_in_a_call_or_over_a_fullscreen_video_a_due_reminder_is_a_card_that_rings_and_no_voice(self):
        for doing, full in (("meeting", False), ("sharing", False), ("watching", True), ("gaming", True)):
            with self.subTest(doing=doing):
                self.server.gate.user = lambda doing=doing, full=full: user(doing, fullscreen=full)
                item = self.server.commitments.add(doing, self.now)
                self.server._commitments_due()
                due = self.feed("announce")[-1]
                self.assertEqual((due["origin"], due["speak"]), (item["id"], False))
                self.server.stack_view.announce(due)
                self.assertEqual(self.server.stack_view.view()["cards"][-1]["presentation"]["mode"], "sound")
                self.assertEqual([c["state"] for c in self.server.commitments.list() if c["id"] == item["id"]], ["fulfilled"])
        self.assertEqual(self.server.speech.calls, [])

    def test_a_task_done_and_a_task_failed_are_told_alike(self):
        self.server.character_agent = None  # the headline alone
        for doing, full, dnd, on, said in (("idle", False, False, True, True), ("idle", False, False, False, True),
                                           ("meeting", False, False, True, False), ("watching", True, False, True, False),
                                           ("idle", False, True, True, False)):
            self.server.gate.user = lambda doing=doing, full=full: user(doing, fullscreen=full)
            self.server.gate.enabled, self.server.gate.dnd = on, dnd
            for kind in ("dispatch_done", "dispatch_failed"):
                with self.subTest(kind, doing=doing, dnd=dnd, on=on):
                    before = len(self.server.speech.calls)
                    self.server.announce({"ts": self.now, "level": "P1", "kind": kind, "headline": "x", "project": None,
                                          "session_id": None, "detail": None, "origin": None})
                    self.assertEqual(len(self.server.speech.calls) - before, int(said))
                    self.server.stack_view.announce(self.feed("announce")[-1])
                    card = self.server.stack_view.view()["cards"][-1]
                    self.assertEqual(card["kind"], "notice" if kind == "dispatch_done" else "error")
                    if doing != "idle" or dnd:  # by default a card of a finished task does not ring
                        self.assertEqual(card["presentation"]["mode"], "card" if dnd else "sound")

    def test_a_result_that_ends_while_the_user_speaks_is_said_after(self):
        self.server.character_agent = None
        self.server.gate.user = lambda: user(user_speaking=True)
        self.server.announce({"ts": self.now, "level": "P1", "kind": "dispatch_failed", "headline": "出错了", "project": None,
                              "session_id": None, "detail": None, "origin": None})
        self.now += 20
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.gate.user = user
        self.server._cut("barge_in")  # the talk key again
        self.server._announce_due()
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], ["出错了"])

    def test_a_result_that_waits_when_she_is_muted_is_not_said_once_she_is_unmuted(self):
        self.server.character_agent = None
        self.server.gate.user = lambda: user(user_speaking=True)
        self.server.announce({"ts": self.now, "level": "P1", "kind": "dispatch_failed", "headline": "出错了", "project": None,
                              "session_id": None, "detail": None, "origin": None})
        self.server.muted = True
        self.server._announce_due()
        self.server.gate.user, self.server.muted = user, False
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])

    def test_reminders_due_while_the_user_speaks_and_a_result_are_said_once_after_her_answer(self):
        speech = self.server.speech
        self.server.gate.user = lambda: user(user_speaking=True)
        for text in ("吃药", "喝水"):
            self.server.commitments.add(text, self.now)
            self.server._commitments_due()
            self.now += 20
        self.server.announce({"ts": self.now, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": None,
                              "session_id": None, "detail": None, "origin": None})
        self.server._commitments_due()
        self.assertEqual(speech.calls, [])
        self.server.gate.user = user
        self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)
        speech.busy = lambda: True
        self.now += 20
        self.server._commitments_due()
        speech.busy = lambda: False
        for _ in range(3):
            self.server._commitments_due()
            self.server._announce_due()
        self.assertEqual([c[2] for c in speech.calls if c[0] == "speak" and c[1].startswith("announce-")],
                         ["日程提醒：吃药；喝水", "出错了"])
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["fulfilled"] * 2)

    def test_a_reminder_is_said_in_the_language_of_her_voice_unless_the_user_picked_one(self):
        agent = self.server.character_agent
        self.server.ui_language = agent.reply_language.pinned = "en"
        agent.reply_language.voice = lambda: "zh"
        for setting, said in (("auto", ("日程提醒：tea", "zh")), ("en", ("Reminder: tea", "en"))):
            with self.subTest(setting=setting):
                agent.settings.snapshot = lambda setting=setting: {"reply_language": setting}
                with mock.patch.object(self.server.speech, "add_clause", wraps=self.server.speech.add_clause) as clause:
                    self.server.commitments.add("tea", self.now)
                    self.server._commitments_due()
                [call] = clause.call_args_list
                self.assertEqual((call.args[1], call.kwargs["text_language"]), said)

    def test_a_shown_only_due_reminder_is_fulfilled_once_its_card_is_seen(self):
        for mode in ("muted", "voice_off", "hidden", "no_speech", "closing", "locked"):
            with self.subTest(mode=mode):
                self.server.muted = mode == "muted"
                self.server.character_voice_enabled = mode != "voice_off"
                self.server.avatar["visible"] = mode != "hidden"
                self.server.speech = None if mode == "no_speech" else test_server.FakeRelay()
                self.server.closing = mode == "closing"
                if mode == "locked":
                    self.server.user_now.coarse({"ts": self.now, "idle_s": 0, "edge": "lock"})
                item = self.server.commitments.add("喝水", self.now)
                self.server._commitments_due()
                self.server._commitments_due()
                [due] = [a for a in self.feed("announce") if a["origin"] == item["id"]]
                self.assertEqual((due["kind"], due["headline"]), ("reminder_due", "日程提醒：喝水"))
                self.assertEqual(self.server.speech.calls if self.server.speech else [], [])
                [kept] = [c for c in self.server.commitments.list() if c["id"] == item["id"]]
                self.assertEqual(kept["state"], "triggered")
                own = lambda: [c for c in self.changes() if c["commitment"]["id"] == item["id"]]  # noqa: E731
                self.assertEqual(own(), [])
                status, body = self.request("POST", f"/commitments/{item['id']}/seen", {"revision": 2})
                done = body["commitment"]
                self.assertEqual((status, done["state"], done["seen_at"]), (200, "fulfilled", self.now))
                self.assertEqual([c["action"] for c in own()], ["seen", "fulfilled"])
                self.assertEqual(own()[-1], {"action": "fulfilled", "commitment": done})
                self.server.recover_commitments()
                self.assertEqual([a for a in self.feed("announce") if a["kind"] == "reminder_missed"], [])

    def test_a_due_reminder_and_a_decision_trace_on_one_store_lock_both_finish(self):
        """The reminder tick and a decision trace share the store's lock; neither may wait on the other's."""
        db = self.server.commitments.db
        store_lock = db.lock
        self.server.commitments = Commitments(db, lock=store_lock, clock=lambda: self.now)
        self.server.trace = TraceStore(db, self.server.registry.epoch, lock=store_lock)
        self.server.commitments.add("喝水", self.now)
        announcing, tracing, blocked = threading.Event(), threading.Event(), []
        emit = self.server.trace.emit

        def admit(kind, level):
            announcing.set()
            tracing.wait(5)
            return True, None

        def traced(*args, **kwargs):
            tracing.set()
            # Holding _decision_lock: a store lock the tick keeps across its announcement never frees.
            if not store_lock.acquire(timeout=2):
                blocked.append("store lock held by the reminder tick")
                return None
            store_lock.release()
            return emit(*args, **kwargs)

        self.server.gate.admit, self.server.trace.emit = admit, traced
        tick = threading.Thread(target=self.server._commitments_due, daemon=True)
        decision = threading.Thread(target=lambda: (announcing.wait(5),
                                                    self.server._decision("gate.decided", {}, "k")), daemon=True)
        tick.start()
        decision.start()
        tick.join(10)
        decision.join(10)
        self.assertFalse(tick.is_alive() or decision.is_alive())
        self.assertEqual(blocked, [])
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["fulfilled"])

    def test_a_reminder_the_user_changes_while_it_is_announced_keeps_the_change(self):
        item = self.server.commitments.add("喝水", self.now)
        admit = self.server.gate.admit

        def cancel_meanwhile(kind, level):
            self.server.commitments.cancel(item["id"])
            return admit(kind, level)

        self.server.gate.admit = cancel_meanwhile
        self.server._commitments_due()
        [kept] = self.server.commitments.list()
        self.assertEqual(kept["state"], "cancelled")
        self.assertEqual(self.changes(), [])

    def test_quiet_mode_delivers_due_reminder_as_silent_card(self):
        item = self.server.commitments.add("喝水", self.now + 600)
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True, "until": self.now + 1800})[0], 200)
        self.now += 600
        self.server._commitments_due()
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["headline"], due["origin"], due["speak"], due["gate"]),
                         ("reminder_due", "P0", "日程提醒：喝水", item["id"], False, "dnd"))
        self.server.stack_view.announce(due)
        self.assertEqual(self.server.stack_view.view()["cards"][0]["presentation"]["mode"], "card")
        self.assertEqual(self.server.speech.calls, [])
        [done] = self.server.commitments.list()
        self.assertEqual(done["state"], "fulfilled")
        self.assertEqual(self.changes(), [{"action": "fulfilled", "commitment": done}])
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False}), (200, {"quiet": False, "quiet_until": None}))
        self.server._commitments_due()
        self.assertEqual(len(self.feed("announce")), 1)

    def test_a_reminder_set_to_no_alert_is_only_in_the_recent_messages(self):
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"notify_reminder": "silent"}), encoding="utf-8")
        self.server.privacy_config = str(config)
        for mode in ("voiced", "muted", "missed"):
            with self.subTest(mode=mode):
                self.server.muted = mode == "muted"
                before = self.server.feed.seq
                item = self.server.commitments.add(mode, self.now - (700 if mode == "missed" else 0))
                if mode == "missed":
                    self.server.recover_commitments()
                else:
                    self.server._commitments_due()
                [said] = [i["data"] for i in self.server.feed.since(before) if i["event"] == "announce"]
                self.assertFalse(said["speak"])
                self.assertEqual(self.server.speech.calls, [])
                self.server.stack_view.announce(said)
                self.server.stack_view.refresh()
                self.assertEqual(self.server.stack_view.view()["cards"], [])
                self.assertIn(mode, self.server.inbox.view()["recent"][0]["text"])
                [kept] = [c for c in self.server.commitments.list() if c["id"] == item["id"]]
                self.assertEqual(kept["state"], "missed" if mode == "missed" else "fulfilled")

    def test_a_snoozed_daily_reminder_is_said_only_at_the_new_time_and_keeps_its_own_time(self):
        item = self.server.commitments.add("吃药", self.now, repeat="daily")
        self.server.muted = True
        self.server._commitments_due()
        status, body = self.request("POST", f"/commitments/{item['id']}/snooze", {"minutes": 15})
        self.assertEqual(status, 200)
        snoozed = body["commitment"]
        # series_at: the series' next own time, tomorrow at the hour the user set.
        self.assertEqual((snoozed["due_at"], snoozed["series_at"]), (self.now + 900, item["due_at"] + 86400))
        status, body = self.request("GET", "/commitments")
        self.assertEqual((status, body["commitments"]), (200, [snoozed]))
        self.server.muted = False
        self.now += 899
        self.server._commitments_due()
        self.assertEqual(len(self.feed("announce")), 1)
        self.now += 1
        self.server._commitments_due()
        self.assertEqual([a["headline"] for a in self.feed("announce")], ["日程提醒：吃药", "日程提醒：吃药"])
        [again] = self.server.commitments.list()
        self.assertEqual((again["state"], again["due_at"], again["series_at"]), ("armed", item["due_at"] + 86400, None))
        self.assertEqual(self.changes()[-1], {"action": "rescheduled", "commitment": again})

    def test_a_reminder_a_restart_missed_is_said_once(self):
        due_at = self.now - 700
        late = self.server.commitments.add("喝水", due_at)
        soon = self.server.commitments.add("开会", self.now + 600)
        self.server.recover_commitments()
        [missed] = self.feed("announce")
        self.assertEqual((missed["kind"], missed["level"], missed["headline"], missed["origin"]),
                         ("reminder_missed", "P1", f"未触发的提醒：喝水（原定时间：{time.strftime('%H:%M', time.localtime(due_at))}）",
                          late["id"]))
        self.assertEqual({c["id"]: c["state"] for c in self.server.commitments.list()},
                         {late["id"]: "missed", soon["id"]: "armed"})
        self.server.recover_commitments()
        self.assertEqual(len(self.feed("announce")), 1)

    def test_a_reminder_the_system_slept_through_is_missed_on_wake_as_after_a_restart(self):
        due_at = self.now + 600
        once = self.server.commitments.add("喝水", due_at)
        daily = self.server.commitments.add("吃药", due_at + 60, repeat="daily")
        soon = self.server.commitments.add("开会", due_at + 400)
        self.server._commitments_due()
        self.now = due_at + 700  # asleep: the wall clock jumped and no tick ran meanwhile
        self.server._commitments_due()
        at = lambda t: time.strftime('%H:%M', time.localtime(t))  # noqa: E731
        self.assertEqual([(a["kind"], a["level"], a["headline"], a["origin"]) for a in self.feed("announce")],
                         [("reminder_missed", "P1", f"未触发的提醒：喝水（原定时间：{at(due_at)}）", once["id"]),
                          ("reminder_missed", "P1", f"未触发的提醒：吃药（原定时间：{at(due_at + 60)}）", daily["id"]),
                          ("reminder_due", "P0", "日程提醒：开会", soon["id"])])
        states = {c["id"]: (c["state"], c["due_at"]) for c in self.server.commitments.list()}
        self.assertEqual(states, {once["id"]: ("missed", due_at), daily["id"]: ("armed", local(24, 10, 11)),
                                  soon["id"]: ("fulfilled", due_at + 400)})

    def test_a_reminder_due_during_her_dance_shows_its_card_unsaid_and_is_said_once_after_it(self):
        item = self.server.commitments.add("喝水", self.now + 60)
        with mock.patch.object(self.server.spatial, "dancing", return_value=True):
            self.now += 60
            self.server._commitments_due()
            [due] = self.feed("announce")
            self.assertEqual((due["kind"], due["level"], due["speak"], due["gate"], due["origin"]),
                             ("reminder_due", "P0", False, "dancing", item["id"]))
            self.now += 900  # the dance runs on long past the reminder's time
            self.server._commitments_due()
            self.assertEqual(self.server.speech.calls, [])
            self.assertEqual([c["state"] for c in self.server.commitments.list()], ["triggered"])
        self.assertTrue(self.server._commitments_waiting())
        self.server._commitments_due()
        self.assertEqual([c[2] for c in self.server.speech.calls], ["日程提醒：喝水"])
        self.assertEqual(len(self.feed("announce")), 1, "the card shown during the dance stands for it")
        [done] = self.server.commitments.list()
        self.assertEqual(done["state"], "fulfilled")
        self.assertEqual(self.changes(), [{"action": "fulfilled", "commitment": done}])
        self.server._commitments_due()
        self.assertEqual(len(self.server.speech.calls), 1)
        self.assertFalse(self.server._commitments_waiting())

    def test_a_reminder_of_a_dance_waits_for_the_user_who_speaks_as_it_falls_due_or_as_the_dance_ends(self):
        for speaks_at_due in (True, False):
            with self.subTest(speaks_at_due=speaks_at_due):
                self.server.speech = test_server.FakeRelay()
                speaks = lambda: user(user_speaking=True)  # noqa: E731
                item = self.server.commitments.add("喝水", self.now)
                self.server.gate.user = speaks if speaks_at_due else user
                with mock.patch.object(self.server.spatial, "dancing", return_value=True):
                    self.server._commitments_due()
                self.server.gate.user = speaks
                self.server._commitments_due()
                self.assertEqual(self.server.speech.calls, [])
                self.server.gate.user = user
                self.server._commitments_due()
                self.assertEqual([c[2] for c in self.server.speech.calls], ["日程提醒：喝水"])
                self.assertEqual([c["state"] for c in self.server.commitments.list() if c["id"] == item["id"]], ["fulfilled"])

    def test_a_cancelled_reminder_is_not_said_when_due(self):
        item = self.server.commitments.add("喝水", self.now + 600)
        self.assertEqual(self.request("POST", f"/commitments/{item['id']}/cancel")[0], 200)
        self.now += 601
        self.server._commitments_due()
        self.assertEqual([a["kind"] for a in self.feed("announce")], [])
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["cancelled"])


if __name__ == "__main__":
    unittest.main()
