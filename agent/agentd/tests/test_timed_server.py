import contextlib
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.timed import Timed  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.line import Line  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.desktop_presence import snapshot  # noqa: E402
from voice.providers.base import AudioChunk  # noqa: E402
import support
from support import give_stores, serve_in_thread, local, user  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


def clock(at):
    return time.strftime("%H:%M", time.localtime(at))


class AnnouncementTests(unittest.TestCase):
    def test_a_session_failure_waits_between_reply_clauses(self):
        spoken = []

        class Voice:
            provider, kind = "gsv_cpp", "local"

            def synthesize_clause(self, request):
                spoken.append(request.text)
                yield AudioChunk(bytes(960), 48000)

        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=3600)
        give_stores(self, server)
        self.addCleanup(server.server_close)
        relay = server.speech = support.speech_relay(None, 1, engine=lambda _: Voice())
        self.addCleanup(relay.close)
        for queued in (False, True):
            with self.subTest(queued=queued):
                spoken.clear()
                with server._mouth_turn(Line(server)):
                    _, reply = server._begin_utterance("reply", server.turn_generation, None, "immediate")
                    relay.add_clause(reply, "我看看。")
                    support.until(self, lambda: not relay.busy())
                    server.gate.user = lambda: user(user_speaking=queued)
                    server.announce({"ts": time.time(), "level": "P1", "kind": "session_failed", "headline": "出错了。"})
                    server.gate.user = user
                    server._announce_due()
                    self.assertIsNotNone(relay.add_clause(reply, "整理好了。"))
                    relay.end_utterance(reply)
                support.until(self, lambda: not relay.busy())
                server._announce_due()
                support.until(self, lambda: not relay.busy())
                self.assertEqual(spoken, ["我看看。", "整理好了。", "出错了。"])


class TimedServerTest(unittest.TestCase):
    """「提醒我…」 is kept, confirmed, said when due and once when a restart missed it."""
    request = support.request

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = local(23, 10)
        self.server = self.start()

    def start(self):
        """A server with its timed list on a db of its own; the long tick leaves _timed_due to the test."""
        server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=3600)
        give_stores(self, server)
        server.character_agent = support.KernelLines(server)
        server.mouth = support.FakeMouth([])
        server.clock = lambda: self.now
        server.speech = support.FakeRelay()
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        server.timed = Timed(db, clock=lambda: self.now)
        thread = serve_in_thread(server)

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.addCleanup(stop)
        return server

    def feed(self, event):
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == event]

    def due(self, text, late=0, **time_):
        """A reminder whose time came late seconds ago and that no tick has seen."""
        item = self.server.timed.add(text, **time_ or {"at": self.now + 1})
        self.now = item["at"] + late
        return item

    def test_a_due_reminder_is_said_past_the_usual_give_way_conditions_and_fulfilled(self):
        gate = self.server.gate
        gate.focus = True
        gate.user = lambda: user(typing=True, fullscreen=True, stage="offstage", presence="away")
        item = self.server.timed.add("喝水", at=self.now + 600)
        self.server._timed_due()
        self.assertEqual(self.feed("announce"), [])
        self.now += 600
        self.server._timed_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["headline"], due["speak"]),
                         ("reminder_due", "P0", "日程提醒：喝水", True))
        [done] = self.server.timed.list()
        self.assertEqual((done["id"], done["state"]), (item["id"], "done"))

    def test_in_a_call_or_over_a_fullscreen_video_a_due_reminder_is_a_card_that_rings_and_no_voice(self):
        for doing, full in (("meeting", False), ("sharing", False), ("watching", True), ("gaming", True)):
            with self.subTest(doing=doing):
                self.server.gate.user = lambda doing=doing, full=full: user(doing, fullscreen=full)
                item = self.due(doing)
                self.server._timed_due()
                due = self.feed("announce")[-1]
                self.assertEqual((due["origin"], due["speak"]), (item["id"], False))
                self.server.stack_view.announce(due)
                self.assertEqual(self.server.stack_view.view()["cards"][-1]["presentation"]["mode"], "sound")
                self.assertEqual([c["state"] for c in self.server.timed.list() if c["id"] == item["id"]], ["done"])
        self.assertEqual(self.server.speech.calls, [])

    def test_work_cut_off_and_a_session_that_failed_are_told_alike(self):
        self.server.character_agent = None  # the headline alone
        for doing, full, dnd, on, said in (("idle", False, False, True, True), ("idle", False, False, False, True),
                                           ("meeting", False, False, True, False), ("watching", True, False, True, False),
                                           ("idle", False, True, True, False)):
            self.server.gate.user = lambda doing=doing, full=full: user(doing, fullscreen=full)
            self.server.gate.enabled, self.server.gate.dnd = on, dnd
            for kind in ("task_interrupted", "session_failed"):
                with self.subTest(kind, doing=doing, dnd=dnd, on=on):
                    before = len(self.server.speech.calls)
                    self.server.announce({"ts": self.now, "level": "P1", "kind": kind, "headline": "x", "project": None,
                                          "session_id": None, "detail": None, "origin": None})
                    self.assertEqual(len(self.server.speech.calls) - before, int(said))
                    self.server.stack_view.announce(self.feed("announce")[-1])
                    card = self.server.stack_view.view()["cards"][-1]
                    self.assertEqual(card["kind"], "error")
                    if doing != "idle" or dnd:
                        self.assertEqual(card["presentation"]["mode"], "card" if dnd else "sound")

    def test_a_result_that_ends_while_the_user_speaks_is_said_after(self):
        self.server.character_agent = None
        self.server.gate.user = lambda: user(user_speaking=True)
        self.server.announce({"ts": self.now, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": None,
                              "session_id": None, "detail": None, "origin": None})
        self.now += 20
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])
        self.server.gate.user = user
        self.server._cut("barge_in")  # the talk key again
        self.server._announce_due()
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], ["出错了"])

    def test_the_end_of_a_round_or_a_break_that_waits_is_said_only_while_what_followed_it_runs(self):
        server, last = self.server, "第 2 轮专注了 25 分钟。2 轮都做完了，好好休息一下。"
        server.character_agent = None
        skip, stop, again = server.focus_skip_break, server.focus_stop, lambda: server.focus_start(25)
        # the minutes since the start at which the timer beats while she must wait, what the user does then, what she says after
        for minutes, does, said in (((25, 28), None, ["第 1 轮专注了 25 分钟。休息 2 分钟，还有 1 轮。"]),
                                    ((25, 30, 31), None, ["休息结束，第 2 轮开始，一共 2 轮。"]),
                                    ((25, 30, 55, 90), None, [last]),
                                    ((25, 26), skip, []),
                                    ((25, 26), stop, ["专注结束了，2 轮做完了 1 轮。"]),
                                    ((25, 30, 55, 56), again, [])):
            with self.subTest(minutes=minutes, said=said):
                server.focus.stop()
                server.speech.calls.clear()
                server.gate.user = lambda: user(user_speaking=True)
                server.focus_start(25, rounds=2, break_minutes=5)
                start = self.now
                for minute in minutes:
                    self.now = start + minute * 60
                    server._focus_due()
                    server._announce_due()
                if does is not None:
                    does()
                self.assertEqual(server.speech.calls, [])
                server.gate.user = user
                for _ in range(4):
                    server._announce_due()
                self.assertEqual([c[2] for c in server.speech.calls if c[0] == "speak"], said)

    def test_a_missed_reminder_that_the_user_settles_before_it_can_be_said_is_not_said(self):
        self.server.gate.user = lambda: user(user_speaking=True)
        settled, open_ = self.due("吃药", late=7200), self.due("喝水", late=7200)
        self.server._timed_due()
        self.assertEqual([a["kind"] for a in self.feed("announce")], ["reminder_missed"])
        self.server.timed.complete(settled["id"])
        self.server.gate.user = user
        for _ in range(3):
            self.server._announce_due()
        [said] = [c[2] for c in self.server.speech.calls if c[0] == "speak"]
        self.assertEqual(said, f"未触发的提醒：喝水（原定时间：{clock(open_['at'])}）")

    def test_a_result_that_waits_when_she_is_muted_is_not_said_once_she_is_unmuted(self):
        self.server.character_agent = None
        self.server.gate.user = lambda: user(user_speaking=True)
        self.server.announce({"ts": self.now, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": None,
                              "session_id": None, "detail": None, "origin": None})
        self.server.muted = True
        self.server._announce_due()
        self.server.gate.user, self.server.muted = user, False
        self.server._announce_due()
        self.assertEqual(self.server.speech.calls, [])

    def test_reminders_due_while_the_user_speaks_and_a_result_are_said_once_after_her_answer(self):
        speech = self.server.speech
        self.server.gate.user = lambda: user(user_speaking=True)
        later = [self.server.timed.add("体检", at=self.now + 86400),
                 self.server.timed.add("日报", does="work", instruction="总结", clock="23:00")]
        for text in ("吃药", "喝水"):
            self.due(text)
            self.server._timed_due()
            self.now += 20
        self.server.announce({"ts": self.now, "level": "P1", "kind": "session_failed", "headline": "出错了", "project": None,
                              "session_id": None, "detail": None, "origin": None})
        self.server._timed_due()
        self.assertEqual(speech.calls, [])
        self.server.gate.user = user
        self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)
        speech.busy = lambda: True
        self.now += 20
        self.server._timed_due()
        speech.busy = lambda: False
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines))
        for _ in range(3):
            self.server._timed_due()
            self.server._announce_due()
        self.assertEqual([c[2] for c in speech.calls if c[0] == "speak" and c[1].startswith("announce-")],
                         ["日程提醒：吃药；喝水", "出错了"])
        self.assertEqual([c["state"] for c in self.server.timed.list() if c not in later], ["done"] * 2)

    def test_a_reminder_is_said_in_the_language_the_user_writes_in_unless_the_user_picked_one(self):
        agent = self.server.character_agent
        agent.reply_language.pinned = "en"
        for setting, said in (("auto", ("Reminder: tea", "en")), ("zh-Hans", ("日程提醒：tea", "zh"))):
            with self.subTest(setting=setting):
                agent.settings.snapshot = lambda setting=setting: {"reply_language": setting}
                with mock.patch.object(self.server.speech, "add_clause", wraps=self.server.speech.add_clause) as clause:
                    self.due("tea")
                    self.server._timed_due()
                [call] = clause.call_args_list
                self.assertEqual((call.args[1], call.kwargs["text_language"]), said)

    def test_a_shown_only_due_reminder_is_fulfilled_once_its_card_is_seen(self):
        for mode in ("muted", "voice_off", "hidden", "no_speech", "closing", "locked"):
            with self.subTest(mode=mode):
                self.server.muted = mode == "muted"
                self.server.character_voice_enabled = mode != "voice_off"
                self.server.avatar["visible"] = mode != "hidden"
                self.server.speech = None if mode == "no_speech" else support.FakeRelay()
                self.server.closing = mode == "closing"
                if mode == "locked":
                    self.server.user_now.coarse({"ts": self.now, "idle_s": 0, "edge": "lock"})
                item = self.due("喝水")
                self.server._timed_due()
                self.server._timed_due()
                [due] = [a for a in self.feed("announce") if a["origin"] == item["id"]]
                self.assertEqual((due["kind"], due["headline"]), ("reminder_due", "日程提醒：喝水"))
                self.assertEqual(self.server.speech.calls if self.server.speech else [], [])
                [kept] = [c for c in self.server.timed.list() if c["id"] == item["id"]]
                self.assertEqual(kept["state"], "due")
                status, body = self.request("POST", f"/timed/{item['id']}/seen", {"revision": 2})
                done = body["entry"]
                self.assertEqual((status, done["state"], done["seen_at"]), (200, "done", self.now))
                self.server._timed_due()
                self.assertEqual([a for a in self.feed("announce") if a["kind"] == "reminder_missed"], [])

    def test_a_card_seen_while_a_missed_reminder_is_told_is_still_announced(self):
        missed = self.due("tea", late=7200)
        due = self.due("water")
        announce = self.server.announce

        def seen(event):
            if event["kind"] == "reminder_missed":
                self.request("POST", f"/timed/{due['id']}/seen", {"revision": 2})
            return announce(event)

        with mock.patch.object(self.server, "announce", seen):
            self.server._timed_due()
        self.assertEqual([a["origin"] for a in self.feed("announce")], [missed["id"], due["id"]])

    def test_a_due_reminder_and_a_decision_trace_on_one_store_lock_both_finish(self):
        """A decision trace that needs the store's lock may not wait on the reminder tick, nor the tick on it."""
        db = self.server.timed.db
        store_lock = db.lock
        self.server.timed = Timed(db, clock=lambda: self.now)
        self.due("喝水")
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
        tick = threading.Thread(target=self.server._timed_due, daemon=True)
        decision = threading.Thread(target=lambda: (announcing.wait(5),
                                                    self.server._decision("gate.decided", {}, "k")), daemon=True)
        tick.start()
        decision.start()
        tick.join(10)
        decision.join(10)
        self.assertFalse(tick.is_alive() or decision.is_alive())
        self.assertEqual(blocked, [])
        self.assertEqual([c["state"] for c in self.server.timed.list()], ["done"])

    def test_a_reminder_the_user_changes_while_it_is_announced_keeps_the_change(self):
        item = self.due("喝水")
        admit = self.server.gate.admit

        def cancel_meanwhile(kind, level):
            self.server.timed.update(item["id"], {"state": "off"})
            return admit(kind, level)

        self.server.gate.admit = cancel_meanwhile
        self.server._timed_due()
        [kept] = self.server.timed.list()
        self.assertEqual((kept["state"], kept["revision"]), ("off", 3))

    def test_quiet_mode_delivers_due_reminder_as_silent_card(self):
        item = self.server.timed.add("喝水", at=self.now + 600)
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True, "until": self.now + 1800})[0], 200)
        self.now += 600
        self.server._timed_due()
        self.server._timed_due()
        [due] = self.feed("announce")
        self.assertEqual((due["kind"], due["level"], due["headline"], due["origin"], due["speak"], due["gate"]),
                         ("reminder_due", "P0", "日程提醒：喝水", item["id"], False, "dnd"))
        self.server.stack_view.announce(due)
        self.assertEqual(self.server.stack_view.view()["cards"][0]["presentation"]["mode"], "card")
        self.assertEqual(self.server.speech.calls, [])
        [done] = self.server.timed.list()
        self.assertEqual(done["state"], "done")
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False}), (200, {"quiet": False, "quiet_until": None}))
        self.server._timed_due()
        self.assertEqual(len(self.feed("announce")), 1)

    def test_a_reminder_set_to_no_alert_is_only_in_the_recent_messages(self):
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"notify_reminder": "silent"}), encoding="utf-8")
        for mode in ("voiced", "muted", "missed"):
            with self.subTest(mode=mode):
                self.server.privacy_config = str(config)
                self.server.muted = mode == "muted"
                before = self.server.feed.seq
                item = self.due(mode, late=700 if mode == "missed" else 0)
                self.assertEqual(snapshot(self.server, self.now)["pending"]["reminders"], [])
                self.server._timed_due()
                [said] = [i["data"] for i in self.server.feed.since(before) if i["event"] == "announce"]
                self.assertFalse(said["speak"])
                self.assertEqual(self.server.speech.calls, [])
                if mode == "voiced":
                    self.server.privacy_config = None  # sound back on by the time the desktop reads its feed
                self.server.stack_view.announce(said)
                self.server.stack_view.refresh()
                self.assertEqual(self.server.stack_view.view()["cards"], [])
                latest = self.server.inbox.view()["recent"][0]
                self.assertTrue(latest["unread"])
                self.assertIn(mode, latest["text"])
                [kept] = [c for c in self.server.timed.list() if c["id"] == item["id"]]
                self.assertEqual(kept["state"], "missed" if mode == "missed" else "done")

    def test_no_alert_while_reminders_wait_for_the_user_to_finish_speaking(self):
        server = self.server
        server.gate.user = lambda: user(user_speaking=True)
        self.due("late", late=700)
        item = self.due("now")
        server._timed_due()
        for note in self.feed("announce"):
            server.stack_view.announce(note)
        config = Path(self.tmp.name) / "config.json"
        config.write_text(json.dumps({"notify_reminder": "silent"}), encoding="utf-8")
        server.privacy_config = str(config)
        server.gate.user = user
        server._timed_due()
        server._announce_due()
        server.stack_view.refresh()
        self.assertEqual(server.speech.calls, [])
        self.assertEqual(server.stack_view.view()["cards"], [])
        self.assertEqual(len([x for x in server.inbox.view()["recent"] if x["unread"]]), 2)
        kept = server.timed.get(item["id"])
        self.assertEqual((kept["state"], kept["seen_at"]), ("done", None))

    def test_a_snoozed_daily_reminder_is_said_only_at_the_new_time_and_keeps_its_own_time(self):
        item = self.due("吃药", clock="09:00")
        self.server.muted = True
        self.server._timed_due()
        revision = self.feed("announce")[-1]["timed_revisions"][item["id"]]
        status, body = self.request("POST", f"/timed/{item['id']}/snooze", {"minutes": 15, "revision": revision})
        self.assertEqual(status, 200)
        snoozed = body["entry"]
        self.assertEqual((snoozed["at"], snoozed["snoozed"]), (self.now + 900, True))
        self.assertEqual(self.request("GET", "/timed"), (200, {"timed": [snoozed]}))
        self.server.muted = False
        self.now += 899
        self.server._timed_due()
        self.assertEqual(len(self.feed("announce")), 1)
        self.now += 1
        self.server._timed_due()
        self.assertEqual([a["headline"] for a in self.feed("announce")], ["日程提醒：吃药", "日程提醒：吃药"])
        [again] = self.server.timed.list()
        self.assertEqual((again["state"], again["at"], again["snoozed"]), ("on", item["at"] + 86400, False))
        self.assertEqual(self.request("POST", f"/timed/{item['id']}/complete", {"revision": revision})[0], 409)
        self.assertEqual(self.server.timed.get(item["id"]), again)

    def test_an_old_card_cannot_undo_a_snooze_or_change_a_rescheduled_reminder(self):
        item = self.due("浇花")
        self.server._timed_due()
        path = f"/timed/{item['id']}"
        card = {"revision": self.feed("announce")[-1]["timed_revisions"][item["id"]]}
        self.assertEqual(self.request("POST", path + "/seen", card)[0], 200)
        status, body = self.request("POST", path + "/snooze", {**card, "minutes": 15})
        self.assertEqual(status, 200)
        self.assertEqual(self.request("POST", path + "/complete", card), (409, {"error": "timed_changed"}))
        self.assertEqual(self.server.timed.get(item["id"]), body["entry"])
        self.now += 900
        self.server._timed_due()
        card = {"revision": self.feed("announce")[-1]["timed_revisions"][item["id"]]}
        status, moved = self.request("PUT", path, {"at": self.now + 3600})
        self.assertEqual(status, 200)
        self.assertEqual(self.request("POST", path + "/snooze", {**card, "minutes": 15})[0], 409)
        self.assertEqual(self.request("POST", path + "/complete", card)[0], 409)
        self.assertEqual(self.server.timed.get(item["id"]), moved["entry"])

    def test_new_words_for_a_reminder_already_told_keep_its_card_and_its_actions(self):
        for clock in (False, True):
            with self.subTest(repeats=clock):
                item = self.due("浇花", **{"clock": "08:00"} if clock else {})
                self.server._timed_due()
                told = self.feed("announce")[-1]
                self.server.stack_view.announce(told)
                path, card = f"/timed/{item['id']}", {"revision": told["timed_revisions"][item["id"]]}
                self.assertEqual(self.request("PUT", path, {"does": "tell", "text": "浇花和换水", **({"clock": "08:00"} if clock else {})})[0], 200)
                self.server.stack_view.refresh()
                [shown] = [c for c in self.server.stack_view.view()["cards"] if item["id"] in c.get("timed_revisions", {})]
                self.assertEqual(shown["timed_revisions"], {item["id"]: card["revision"]})
                status, body = self.request("POST", path + "/complete", card)
                self.assertEqual((status, body["entry"]["text"]), (200, "浇花和换水"))

    def test_a_reminder_shown_to_nobody_before_agentd_ended_is_told_at_the_next_start(self):
        self.server.muted = True
        item = self.due("喝水")
        self.server._timed_due()
        self.now += 700
        self.server.timed = Timed(self.server.timed.db, clock=lambda: self.now)
        for _ in range(2):
            self.server._timed_due()
        self.assertEqual([(a["kind"], a["origin"]) for a in self.feed("announce")],
                         [("reminder_due", item["id"]), ("reminder_missed", item["id"])])
        self.assertEqual(self.feed("announce")[-1]["headline"], f"未触发的提醒：喝水（原定时间：{clock(item['at'])}）")
        self.assertEqual(self.server.timed.get(item["id"])["state"], "missed")

    def test_reminders_missed_while_closed_are_said_in_one_sentence_and_settled_one_by_one(self):
        items = [self.server.timed.add(f"事项{n}", at=self.now + 60 * n) for n in range(1, 10)]
        items.append(self.server.timed.add("吃药", clock="10:30"))
        told = [f"{item['text']}（原定时间：{clock(item['at'])}）" for item in items]
        self.now += 7200
        self.server.timed = Timed(self.server.timed.db, clock=lambda: self.now)
        self.server._timed_due()
        for _ in items:
            self.server._announce_due()
        [missed] = self.feed("announce")
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], ["未触发的提醒：" + "；".join(told)])
        self.server.stack_view.announce(missed)
        revisions = missed["timed_revisions"]
        self.assertEqual(list(revisions), [item["id"] for item in items])
        put_off, done = items[0]["id"], items[1]["id"]
        self.assertEqual(self.request("POST", f"/timed/{put_off}/snooze", {"minutes": 15, "revision": revisions[put_off]})[0], 200)
        self.assertEqual(self.request("POST", f"/timed/{done}/complete", {"revision": revisions[done]})[0], 200)
        self.server.stack_view.refresh()
        [card] = self.server.stack_view.view()["cards"]
        self.assertEqual((card["title"], list(card["timed_revisions"])), ("\n".join(told[2:]), [item["id"] for item in items[2:]]))
        self.assertEqual([self.server.timed.get(item["id"])["state"] for item in items], ["on", "done"] + ["missed"] * 7 + ["on"])

    def test_a_reminder_over_ten_minutes_late_while_closed_is_missed_on_restart(self):
        due_at = self.now + 600
        once = self.server.timed.add("喝水", at=due_at)
        daily = self.server.timed.add("吃药", clock="10:11")
        soon = self.server.timed.add("开会", at=due_at + 400)
        self.server._timed_due()
        self.now = due_at + 700
        self.server.timed = Timed(self.server.timed.db, clock=lambda: self.now)
        self.server._timed_due()
        self.assertEqual([(a["kind"], a["level"], a["headline"], a["origin"]) for a in self.feed("announce")],
                         [("reminder_missed", "P1",
                           f"未触发的提醒：喝水（原定时间：{clock(due_at)}）；吃药（原定时间：{clock(due_at + 60)}）", once["id"]),
                          ("reminder_due", "P0", "日程提醒：开会", soon["id"])])
        states = {c["id"]: (c["state"], c["at"]) for c in self.server.timed.list()}
        self.assertEqual(states, {once["id"]: ("missed", due_at), daily["id"]: ("on", local(24, 10, 11)),
                                  soon["id"]: ("done", due_at + 400)})

    def test_a_reminder_due_during_her_dance_stays_due_until_it_is_shown_and_is_not_said_after_it(self):
        server, speaks = self.server, lambda: user(user_speaking=True)
        for name, now, dnd, gate in (("alone", user, False, "dancing"), ("the user speaks", speaks, False, "dancing"),
                                     ("do not disturb", user, True, "dnd")):
            with self.subTest(name):
                shown, item = len(self.feed("announce")), self.due("喝水")
                server.gate.user, server.gate.dnd = now, dnd
                with mock.patch.object(server.spatial, "dancing", return_value=True):
                    server._timed_due()
                    server._timed_due()
                server.gate.user, server.gate.dnd = user, False
                server._timed_due()
                [due] = self.feed("announce")[shown:]
                self.assertEqual((due["kind"], due["level"], due["origin"], due["speak"], due["gate"]),
                                 ("reminder_due", "P0", item["id"], False, gate))
                self.assertEqual((server.speech.calls, server.timed.get(item["id"])["state"]), ([], "due"))
                server.timed = Timed(server.timed.db, clock=lambda: self.now)  # agentd ended before anything showed it
                server._timed_due()
                self.assertEqual(self.feed("announce")[-1]["origin"], item["id"])
                self.assertEqual([c[2] for c in server.speech.calls], ["日程提醒：喝水"])
                server.speech = support.FakeRelay()

    def test_a_reminder_due_at_the_card_table_is_said_once_she_has_left(self):
        server = self.server
        once, daily = self.due("喝水"), self.server.timed.add("吃药", clock=time.strftime("%H:%M", time.localtime(self.now + 60)))
        self.now = daily["at"]
        with mock.patch.object(server.spatial, "at_table", return_value=True):
            server._timed_due()
            server._timed_due()
        self.assertEqual((server.speech.calls, [a["gate"] for a in self.feed("announce")]), ([], ["card_table"]))
        self.assertEqual({c["id"] for c in server.timed.reminders()} & {once["id"], daily["id"]}, {once["id"], daily["id"]})
        server._timed_due()
        self.assertEqual([c[2] for c in server.speech.calls], ["日程提醒：喝水；吃药"])
        self.assertEqual(server.timed.get(once["id"])["state"], "done")

    def test_a_reminder_she_begins_to_say_as_a_dance_begins_is_cut(self):
        server, done, say = self.server, [], self.server._voice_announcement
        hush = threading.Thread(target=server.hush)
        def voice(*args):
            hush.start()
            hush.join(.2)
            done.append("said")
            return say(*args)
        self.due("喝水")
        with mock.patch.object(server, "_voice_announcement", voice), \
                mock.patch.object(server, "_cancel_speech", side_effect=lambda *a, **k: done.append("cut")):
            server._timed_due()
            hush.join()
        self.assertEqual((done[0], done[-1]), ("said", "cut"))

    def test_the_notification_of_a_reminder_due_during_her_dance_settles_it(self):
        self.server.privacy_config = support.saved_config(self.tmp.name, system_notifications=True)[1]
        item = self.due("喝水")
        with mock.patch.object(self.server.spatial, "dancing", return_value=True):
            self.server._timed_due()
        self.server.stack_view.announce(self.feed("announce")[-1])
        for posted, state in ((False, "due"), (True, "done")):
            card = f"announce-{self.feed('announce')[-1]['seq']}"
            self.server.stack_view._unposted.clear()
            self.assertTrue(self.server.stack_view.presented(card, posted))
            self.assertEqual(self.server.timed.get(item["id"])["state"], state)

    def test_a_reminder_that_waits_to_be_said_as_a_dance_begins_is_not_said_after_it(self):
        server, busy = self.server, mock.patch.object(support.FakeRelay, "busy", return_value=True)
        for name, during, now in (("she answers", busy, user), ("the user speaks", contextlib.nullcontext(), lambda: user(user_speaking=True))):
            with self.subTest(name):
                server.speech, item = support.FakeRelay(), self.due("喝水")
                server.gate.user = now
                with during:
                    server._timed_due()
                    self.assertTrue(server._later)
                    with mock.patch.object(server.spatial, "dancing", return_value=True):
                        server._timed_due()
                server.gate.user = user
                server._timed_due()
                self.assertEqual((server.speech.calls, server.timed.get(item["id"])["state"]), ([], "due"))

    def test_a_reminder_due_during_her_answer_shows_its_card_unsaid_and_is_said_once_after_it(self):
        server = self.server
        for doing, gate, during in (("a sentence", "busy", mock.patch.object(support.FakeRelay, "busy", return_value=True)),
                                    ("between two sentences", "busy", mock.patch.object(server, "_live_lines", {Line(server)}))):
            with self.subTest(doing):
                server.speech = support.FakeRelay()
                shown = len(self.feed("announce"))
                item = server.timed.add("喝水", at=self.now + 60)
                with during:
                    self.now += 60
                    server._timed_due()
                    [due] = self.feed("announce")[shown:]
                    self.assertEqual((due["kind"], due["level"], due["speak"], due["gate"], due["origin"]),
                                     ("reminder_due", "P0", False, gate, item["id"]))
                    self.now += 900  # it runs on long past the reminder's time
                    server._timed_due()
                    self.assertEqual(server.speech.calls, [])
                    self.assertEqual(server.timed.get(item["id"])["state"], "due")
                self.assertTrue(server._timed_waiting())
                server._timed_due()
                self.assertEqual([c[2] for c in server.speech.calls], ["日程提醒：喝水"])
                self.assertEqual(len(self.feed("announce")), shown + 1, "the card shown meanwhile stands for it")
                self.assertEqual(server.timed.get(item["id"])["state"], "done")
                server._timed_due()
                self.assertEqual(len(server.speech.calls), 1)
                self.assertFalse(server._timed_waiting())

    def test_a_cancelled_reminder_is_not_said_when_due(self):
        item = self.server.timed.add("喝水", at=self.now + 600)
        self.assertEqual(self.request("DELETE", f"/timed/{item['id']}"), (200, {"deleted": True}))
        self.now += 601
        self.server._timed_due()
        self.assertEqual([a["kind"] for a in self.feed("announce")], [])
        self.assertEqual(self.server.timed.list(), [])
