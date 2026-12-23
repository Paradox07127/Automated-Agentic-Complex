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
from test_spatial import BODY  # noqa: E402
from test_user_play import CAPS, DANCE, STAGE_BOX, end_play, start_play  # noqa: E402
from support import serve_in_thread, wait_for, HANG, NO_SEMANTIC, local  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402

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

    def test_a_due_reminder_is_said_and_fulfilled(self):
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

    def test_a_shown_only_due_reminder_is_fulfilled_once_its_card_is_seen(self):
        for mode in ("muted", "voice_off", "hidden", "no_speech", "closing"):
            with self.subTest(mode=mode):
                self.server.muted = mode == "muted"
                self.server.character_voice_enabled = mode != "voice_off"
                self.server.avatar["visible"] = mode != "hidden"
                self.server.speech = None if mode == "no_speech" else test_server.FakeRelay()
                self.server.closing = mode == "closing"
                item = self.server.commitments.add("喝水", self.now)
                self.server._commitments_due()
                self.server._commitments_due()
                [due] = [a for a in self.feed("announce") if a["origin"] == item["id"]]
                self.assertEqual((due["kind"], due["headline"]), ("reminder_due", "日程提醒：喝水"))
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

    def events_after(self, seq):
        return [i for i in self.server.registry.intents_since(seq) if "event" in i]

    def test_a_silent_or_hidden_due_reminder_sends_no_text_line(self):
        for mode in ("quiet", "hidden"):
            with self.subTest(mode=mode):
                self.server.speech = None
                self.server.quiet_until = self.now + 3600 if mode == "quiet" else None
                self.server.avatar["visible"] = mode != "hidden"
                item = self.server.commitments.add("喝水", self.now)
                before = self.server.registry.intent_seq
                self.server._commitments_due()
                self.assertTrue([a for a in self.feed("announce") if a["origin"] == item["id"]])
                self.assertEqual(self.events_after(before), [])

    def test_snooze_from_triggered_announces_again_only_at_the_new_time(self):
        item = self.server.commitments.add("喝水", self.now)
        self.server.muted = True
        self.server._commitments_due()
        status, body = self.request("POST", f"/commitments/{item['id']}/snooze", {"minutes": 10})
        self.assertEqual(status, 200)
        snoozed = body["commitment"]
        self.assertEqual((snoozed["state"], snoozed["due_at"]), ("armed", self.now + 600))
        self.assertEqual(self.changes(), [{"action": "snoozed", "commitment": snoozed}])
        self.server.muted = False
        self.now += 599
        self.server._commitments_due()
        self.assertEqual(len(self.feed("announce")), 1)
        self.now += 1
        self.server._commitments_due()
        self.assertEqual([a["headline"] for a in self.feed("announce")], ["日程提醒：喝水", "日程提醒：喝水"])
        self.assertEqual(self.server.commitments.list()[0]["state"], "fulfilled")

    def test_a_due_reminder_and_a_decision_trace_on_one_store_lock_both_finish(self):
        """The reminder tick and a decision trace share the store's lock; neither may wait on the other's."""
        db = self.server.commitments.db
        store_lock = db._idle_lock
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

    def test_delayed_receipt_cannot_deliver_a_snoozed_reminder(self):
        self.server.muted = True
        item = self.server.commitments.add("喝水", self.now)
        self.server._commitments_due()
        ident = item["id"]
        path = f"/commitments/{ident}"
        first = self.feed("announce")[-1]["commitment_revisions"][ident]
        self.assertEqual(self.request("POST", path + "/snooze", {"minutes": 10})[0], 200)
        self.now += 600
        self.server.avatar["visible"] = False
        self.server._commitments_due()
        second = self.feed("announce")[-1]["commitment_revisions"][ident]
        count = len(self.changes())
        self.assertEqual(self.request("POST", path + "/seen", {"revision": first})[0], 409)
        [kept] = self.server.commitments.list()
        self.assertEqual((kept["state"], kept["seen_at"], len(self.changes())), ("triggered", None, count))
        status, body = self.request("POST", path + "/seen", {"revision": second})
        self.assertEqual((status, body["commitment"]["state"]), (200, "fulfilled"))

    def test_quiet_mode_delivers_due_reminder_as_silent_card(self):
        item = self.server.commitments.add("喝水", self.now + 600)
        self.assertEqual(self.request("PUT", "/observation/quiet", {"until": self.now + 1800})[0], 200)
        self.now += 600
        self.server._commitments_due()
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["headline"], due["origin"], due["speak"], due["silent"]),
                         ("reminder_due", "P0", "日程提醒：喝水", item["id"], False, True))
        self.assertEqual(self.server.speech.calls, [])
        [done] = self.server.commitments.list()
        self.assertEqual((done["state"], done["delivered_line"]), ("fulfilled", "silent_card"))
        self.assertEqual(self.changes(), [{"action": "fulfilled", "commitment": done}])
        self.assertEqual(self.request("PUT", "/observation/quiet", {"until": None}), (200, {"quiet_until": None}))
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
                self.server.inbox.announced(said)
                self.assertIn(mode, self.server.inbox.view()["recent"][0]["text"])
                [kept] = [c for c in self.server.commitments.list() if c["id"] == item["id"]]
                self.assertEqual(kept["state"], "missed" if mode == "missed" else "fulfilled")

    def test_a_stack_read_while_a_no_alert_reminder_is_being_delivered_shows_no_card(self):
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"notify_reminder": "silent"}), encoding="utf-8")
        self.server.privacy_config = str(config)
        self.server.commitments.add("喝水", self.now)
        self.assertEqual([c["state"] for c in self.server.commitments.due()], ["triggered"])
        self.server.stack_view.refresh()
        self.assertEqual(self.server.stack_view.view()["cards"], [])

    def test_daily_reminder_rearms_next_day(self):
        item = self.server.commitments.add("吃药", local(24, 8), repeat="daily")
        self.assertEqual((item["due_at"], item["repeat"]), (local(24, 8), "daily"))
        self.now = local(24, 8)
        self.server._commitments_due()
        self.assertEqual([a["kind"] for a in self.feed("announce")], ["reminder_due"])
        [again] = self.server.commitments.list()
        self.assertEqual((again["id"], again["state"], again["due_at"], again["revision"]),
                         (item["id"], "armed", local(25, 8), item["revision"] + 2))
        self.assertEqual(self.changes()[-1], {"action": "rescheduled", "commitment": again})

    def test_a_snoozed_daily_reminder_keeps_its_own_time_in_the_answer_until_it_goes_on(self):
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
        self.now += 900
        self.server._commitments_due()
        [again] = self.server.commitments.list()
        self.assertEqual((again["state"], again["due_at"], again["series_at"]), ("armed", item["due_at"] + 86400, None))
        self.assertEqual(self.changes()[-1], {"action": "rescheduled", "commitment": again})

    def test_every_settling_reply_fits_the_reminder_schema_with_its_series_time(self):
        from test_c6_fixtures import problems, schema
        store = self.server.commitments
        once, daily = store.add("交周报", self.now), store.add("吃药", self.now, repeat="daily")
        self.server.muted = True
        self.server._commitments_due()  # the one-off is triggered, the daily one re-armed by _rearm
        once, daily = store._get(once["id"]), store._get(daily["id"])
        replies = [self.request("POST", f"/commitments/{once['id']}/seen", {"revision": once["revision"]}),
                   self.request("POST", f"/commitments/{daily['id']}/complete", {}),
                   self.request("POST", f"/commitments/{daily['id']}/snooze", {"minutes": 15}),
                   self.request("POST", f"/commitments/{daily['id']}/complete", {}),
                   self.request("POST", f"/commitments/{daily['id']}/cancel")]
        for status, body in replies:
            self.assertEqual(status, 200, body)
            self.assertEqual(list(problems(schema("commitment.json"), body)), [])
            self.assertIn("series_at", body["commitment"])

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

    def decisions(self):
        """The gate.decided attrs the server records from now on."""
        decided = []
        self.server.gate.on_decision = lambda kind, attrs, key: decided.append(attrs) if kind == "gate.decided" else None
        return decided

    def test_a_reminder_due_during_her_dance_shows_its_card_unsaid_and_is_said_once_after_it(self):
        decided = self.decisions()
        item = self.server.commitments.add("喝水", self.now + 60)
        with mock.patch.object(self.server.spatial, "dancing", return_value=True):
            self.now += 60
            self.server._commitments_due()
            [due] = self.feed("announce")
            self.assertEqual((due["kind"], due["level"], due["speak"], due["gate"], due["origin"]),
                             ("reminder_due", "P0", False, "dancing", item["id"]))
            self.assertEqual(decided, [{"kind": "reminder_due", "level": "P0", "speak": False, "reason": "dancing"}])
            self.now += 900  # the dance runs on long past the reminder's time
            self.server._commitments_due()
            self.assertEqual(self.server.speech.calls, [])
            self.assertEqual([c["state"] for c in self.server.commitments.list()], ["triggered"])
        self.assertTrue(self.server._commitments_waiting())
        self.server._commitments_due()
        self.assertEqual([c[2] for c in self.server.speech.calls], ["日程提醒：喝水"])
        self.assertEqual(decided[1:], [{"kind": "reminder_due", "level": "P0", "speak": True, "reason": None}])
        self.assertEqual(len(self.feed("announce")), 1, "the card shown during the dance stands for it")
        [done] = self.server.commitments.list()
        self.assertEqual(done["state"], "fulfilled")
        self.assertEqual(self.changes(), [{"action": "fulfilled", "commitment": done}])
        self.server._commitments_due()
        self.assertEqual(len(self.server.speech.calls), 1)
        self.assertFalse(self.server._commitments_waiting())

    def test_a_reminder_due_after_her_dance_moved_to_the_stage_box_shows_its_card_unsaid_and_is_said_once_after_it(self):
        decided = self.decisions()
        sp = self.server.spatial
        item = self.server.commitments.add("喝水", self.now + 60)
        sp.set_capabilities("aster", CAPS)
        start_play(sp, DANCE)
        sp.body_report({**BODY, "rev": 1, "holder": "user", "blocks": ["user_plays"]})
        sp.set_capabilities("aster", STAGE_BOX)  # its display mode changed just after the dance began
        sp.body_report({**BODY, "rev": 2, "holder": "user", "blocks": ["user_plays"]})
        self.now += 60
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["speak"], due["gate"], due["origin"]), ("reminder_due", False, "dancing", item["id"]))
        self.assertEqual(decided, [{"kind": "reminder_due", "level": "P0", "speak": False, "reason": "dancing"}])
        self.assertEqual(self.server.speech.calls, [])
        end_play(sp, DANCE)
        self.server._commitments_due()
        self.server._commitments_due()
        self.assertEqual([c[2] for c in self.server.speech.calls], ["日程提醒：喝水"])
        self.assertEqual(decided[1:], [{"kind": "reminder_due", "level": "P0", "speak": True, "reason": None}])

    def test_another_urgent_announcement_during_her_dance_is_recorded_said_only_once_it_is_said(self):
        for dancing in (True, False):
            with self.subTest(dancing=dancing):
                decided, self.server.speech.calls = self.decisions(), []
                with mock.patch.object(self.server.spatial, "dancing", return_value=dancing):
                    self.server.announce({"ts": self.now, "level": "P0", "kind": "approval_needed", "headline": "需要你确认",
                                          "project": None, "session_id": None, "detail": None, "origin": None})
                    self.server._announce_due()
                self.assertEqual((len(self.server.speech.calls), decided),
                                 (0, [{"kind": "approval_needed", "level": "P0", "speak": False, "reason": "dancing"}])
                                 if dancing else (1, [{"kind": "approval_needed", "level": "P0", "speak": True, "reason": None}]))
                self.server._announce_due()
                self.assertEqual([c[2] for c in self.server.speech.calls], ["需要你确认"])
                self.assertEqual(decided[-1], {"kind": "approval_needed", "level": "P0", "speak": True, "reason": None})
                self.assertEqual(len(decided), 2 if dancing else 1)

    def test_a_reminder_completed_or_snoozed_during_her_dance_is_not_said_after_it_one_only_seen_is(self):
        items = {text: self.server.commitments.add(text, self.now) for text in ("喝水", "吃药", "开会")}
        with mock.patch.object(self.server.spatial, "dancing", return_value=True):
            self.server._commitments_due()
            [due] = self.feed("announce")
            revisions = due["commitment_revisions"]
            self.assertEqual(self.request("POST", f"/commitments/{items['喝水']['id']}/complete", {})[0], 200)
            self.assertEqual(self.request("POST", f"/commitments/{items['吃药']['id']}/snooze", {"minutes": 30})[0], 200)
            seen = items["开会"]["id"]
            self.assertEqual(self.request("POST", f"/commitments/{seen}/seen", {"revision": revisions[seen]})[0], 200)
        self.server._commitments_due()
        self.assertEqual([c[2] for c in self.server.speech.calls], ["日程提醒：开会"])

    def test_a_reminder_due_during_her_dance_while_quiet_hidden_or_muted_is_not_said_after_it(self):
        for mode in ("quiet", "hidden", "muted"):
            with self.subTest(mode=mode):
                self.server.quiet_until = self.now + 3600 if mode == "quiet" else None
                self.server.avatar["visible"] = mode != "hidden"
                self.server.muted = mode == "muted"
                item = self.server.commitments.add(mode, self.now)
                with mock.patch.object(self.server.spatial, "dancing", return_value=True):
                    self.server._commitments_due()
                self.assertTrue([a for a in self.feed("announce") if a["origin"] == item["id"]])
                self.server.quiet_until, self.server.avatar["visible"], self.server.muted = None, True, False
                self.server._commitments_due()
                self.assertEqual(self.server.speech.calls, [])

    def test_a_reminder_the_system_slept_through_during_her_dance_is_missed(self):
        due_at = self.now + 60
        item = self.server.commitments.add("喝水", due_at)
        with mock.patch.object(self.server.spatial, "dancing", return_value=True):
            self.now = due_at + 700  # asleep: no tick ran from before its time until now
            self.server._commitments_due()
        self.server._commitments_due()
        self.assertEqual([a["kind"] for a in self.feed("announce")], ["reminder_missed"])
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["missed"])
        self.assertEqual({c["id"] for c in self.server.commitments.list()}, {item["id"]})

    def test_a_due_reminder_is_voiced_to_a_user_away_from_the_keys(self):
        self.server.user_now.coarse({"ts": self.now, "idle_s": 600})
        self.server.commitments.add("喝水", self.now)
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["gate"]), ("reminder_due", "P0", None))

    def test_a_due_reminder_is_not_voiced_while_the_screen_is_locked_and_waits_for_its_card(self):
        self.server.user_now.coarse({"ts": self.now, "idle_s": 0, "edge": "lock"})
        item = self.server.commitments.add("喝水", self.now)
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["speak"], due["gate"]), ("reminder_due", "P0", False, "offstage"))
        self.assertEqual(self.server.speech.calls, [])
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["triggered"])
        self.assertEqual(self.changes(), [])
        self.now += 60
        self.server.user_now.coarse({"ts": self.now, "idle_s": 0, "edge": "unlock"})
        status, body = self.request("POST", f"/commitments/{item['id']}/seen", {"revision": 2})
        self.assertEqual((status, body["commitment"]["state"]), (200, "fulfilled"))

    def test_an_unlocked_due_reminder_is_voiced_past_the_usual_give_way_conditions(self):
        gate = self.server.gate
        gate.meeting_manual = gate.typing = gate.fullscreen = gate.focus = True
        self.server.commitments.add("喝水", self.now)
        self.server._commitments_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["speak"]), ("reminder_due", True))
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["fulfilled"])

    def test_a_cancelled_reminder_is_not_said_when_due(self):
        item = self.server.commitments.add("喝水", self.now + 600)
        self.assertEqual(self.request("POST", f"/commitments/{item['id']}/cancel")[0], 200)
        self.now += 601
        self.server._commitments_due()
        self.assertEqual([a["kind"] for a in self.feed("announce")], [])
        self.assertEqual([c["state"] for c in self.server.commitments.list()], ["cancelled"])


class SignalOfferServerTest(unittest.TestCase):
    """Exercise say and storage directly, without a listening HTTP transport."""
    feed = CommitmentServerTest.feed

    def setUp(self):
        from unittest.mock import patch
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = local(23, 10)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 0), HOOK, UI, tick_interval=3600)
        self.server.character_agent = test_server.KernelLines(self.server)
        self.server.mouth = test_server.FakeMouth([])
        self.addCleanup(self.server.server_close)
        self.server.clock = lambda: self.now
        self.server.speech = test_server.FakeRelay()
        db = open_store(Path(self.tmp.name) / 'agentd.sqlite')
        self.addCleanup(db.close)
        self.server.commitments = Commitments(db, clock=lambda: self.now)

    def test_task_offer_creates_reminder_only_after_click_and_logs_acceptance(self):
        from character.gate import Gate
        from character.signals import Signals
        from character.thoughts import Thoughts
        from character.proactive_log import ProactiveLog
        from personal.worklog import WorkLog
        worklog = WorkLog(self.server.commitments.db, lambda: self.server.character, clock=lambda: self.now)
        worklog.upsert_task(dict(title='修渲染', goal='修好画面', goal_authority='user_said', status='active',
                                 status_authority='inferred', progress='找到问题', next_step='检查材质',
                                 blockers=[], requires=[], project='Endfield', first_at=self.now - 90000,
                                 last_at=self.now - 90000))
        self.server.proactive_log = ProactiveLog(worklog.db)
        gate = Gate(enabled=True)
        thoughts = Thoughts(gate, self.server._proactive_publish, None, egress=EgressPolicy(),
                            log=self.server.proactive_log, clock=lambda: self.now)
        signals = Signals(gate, thoughts, self.server.registry, worklog=worklog, semantic=NO_SEMANTIC,
                          egress=EgressPolicy(), presence=lambda: 'present', clock=lambda: self.now)
        signals.tick(self.now)
        self.now += 300
        signals.tick(self.now)
        [thought] = self.feed('thought')
        self.assertFalse(hasattr(signals, 'commitments'))
        self.assertEqual(self.server.commitments.list(), [])
        self.assertEqual(self.feed('announce'), [])
        status, body = self.server.say(thought['reply'], reply_to={'kind': 'thought', 'id': thought['id']})
        self.assertEqual(status, 202)
        wait_for(lambda: not self.server._live_lines, timeout=HANG)
        [log] = worklog.db.execute('SELECT outcome FROM proactive_log WHERE id = ?', (thought['id'],)).fetchall()
        self.assertEqual(log[0], 'accepted')


if __name__ == "__main__":
    unittest.main()
