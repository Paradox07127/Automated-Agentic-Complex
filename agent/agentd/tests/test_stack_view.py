"""The desktop stack's cards (daemon.stack_view, api.stack): approvals, questions, deliveries and reminders read from
agentd's records, announcements placed by kind and setting, how each shows, what the shell reports of its system
notifications, and the routes' bodies against their schemas."""
import io
import json
from pathlib import Path
import sqlite3
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from character.feed import Feed  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.stack_view import StackView, Unavailable  # noqa: E402
from infra.schema import problems  # noqa: E402
import support  # noqa: E402

SCHEMAS = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "schemas"
MODES = {"done": "card", "waiting": "sound", "error": "sound", "brief": "card", "reminder": "card"}


def approval(ident="a1", generation=1, seconds_left=40.0, **extra):
    return {"request_id": ident, "generation": generation, "source": "claude", "display_session": "fix-login",
            "session_id": "s1", "tool_name": "Bash", "tool_summary": "npm test", "kind": "tool", "status": "pending",
            "summary_truncated": False, "dangerous": False, "options": ["allow", "deny"], "session_scope": None,
            "window_s": 55.0, "seconds_left": seconds_left, "dispatch": None, **extra}


def announce(seq, **extra):
    return {"seq": seq, "level": "P2", "kind": "session_done", "headline": f"第 {seq} 条", "speak": False,
            "state": "progress", **extra}


def produced(ident="delivery-1", revision=1):
    return {"canonical_task_id": "job:j1", "title": "周报", "state": "running",
            "delivery": {"delivery_id": ident, "revision": revision, "generation": 1, "state": "produced",
                         "produced_at": 990.0, "summary": "写好了"}}


class Sources:
    def __init__(self):
        self.rows = {"approvals": [], "coding": [], "questions": [], "tasks": [], "commitments": []}
        self.seen_calls, self.presented = [], []

    def __getattr__(self, name):
        def read():
            value = self.rows[name]
            if isinstance(value, Exception):
                raise value
            return value
        return read

    def present(self, row, delivery):
        self.presented.append(delivery["delivery_id"])
        return {**delivery, "revision": delivery["revision"] + 1, "state": "presented", "presented_at": 1000.0}

    def seen(self, commitment_id, revision):
        self.seen_calls.append((commitment_id, revision))


class StackViewTest(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.events = []
        self.sources = Sources()
        self.settings = {"modes": dict(MODES), "system": False, "hidden": False}
        self.view = StackView(lambda event, data: self.events.append((event, data)), self.sources, lambda: self.settings,
                              clock=lambda: self.now)

    def cards(self):
        return {c["id"]: c for c in self.view.view()["cards"]}

    def test_an_approval_sounds_by_its_setting_and_lingers_as_elsewhere_once_agentd_drops_it(self):
        self.sources.rows["approvals"] = [approval()]
        self.view.refresh()
        card = self.cards()["a1"]
        self.assertEqual((card["kind"], card["session"], card["item"]["title"], card["item"]["source"]),
                         ("approval", "terminal", "Bash: npm test", "Claude Code · fix-login"))
        self.assertEqual(card["at"], 1000_000 - 15_000)
        self.assertEqual(card["presentation"], {"mode": "sound", "system_note": False})
        self.assertEqual(self.view.view()["pending_count"], 1)
        self.assertEqual(self.events[-1][0], "stack")
        self.sources.rows["approvals"] = []
        self.now = 1001.0
        self.view.refresh()
        self.assertEqual(self.cards()["a1"]["outcome"], {"kind": "elsewhere", "at": 1001_000, "text": "已在别处处理"})
        self.assertEqual(self.view.view()["pending_count"], 0)
        self.now = 1009.0
        self.view.sweep()
        self.assertEqual(self.cards(), {})
        self.assertEqual(self.view.view()["history"][0]["title"], "Bash: npm test")

    def test_an_approval_past_its_deadline_reads_expired_and_a_failed_read_keeps_the_cards(self):
        self.sources.rows["approvals"] = [approval(seconds_left=2.0)]
        self.view.refresh()
        self.sources.rows["approvals"] = Unavailable("down")
        self.view.refresh()
        self.assertNotIn("outcome", self.cards()["a1"])
        self.sources.rows["approvals"] = []
        self.now = 1003.0
        self.view.refresh()
        self.assertEqual(self.cards()["a1"]["outcome"], {"kind": "expired", "at": 1003_000})

    def test_announcements_follow_their_kind_setting_and_a_terminal_takes_back_its_slot(self):
        self.settings["modes"]["brief"] = "silent"
        self.view.announce(announce(1, session_id="s1", kind="brief"))
        self.assertEqual(self.cards(), {})
        self.settings["modes"]["brief"] = "card"
        self.view.announce(announce(2, session_id="s1"))
        self.view.announce(announce(2, session_id="s1", headline="again"))
        self.assertEqual(self.cards()["announce-2"]["variant"], "brief")
        self.view.announce(announce(3, session_id="s1", state="terminal", origin="t9", detail="3 项通过"))
        cards = self.cards()
        self.assertEqual(list(cards), ["announce-3"])
        self.assertEqual({k: cards["announce-3"][k] for k in ("variant", "task_id", "body", "presentation")},
                         {"variant": "done", "task_id": "task:t9", "body": "3 项通过",
                          "presentation": {"mode": "card", "system_note": False}})
        self.view.announce(announce(4, level="P1", detail="超时"))
        self.assertEqual({k: self.cards()["announce-4"][k] for k in ("kind", "reason", "presentation")},
                         {"kind": "error", "reason": "超时", "presentation": {"mode": "sound", "system_note": False}})
        self.now = 1021.0
        self.view.sweep()
        self.assertEqual(list(self.cards()), ["announce-4"])

    def test_a_slot_without_a_terminal_keeps_only_the_briefs_still_shown(self):
        for seq in range(1, 101):  # integration cards: their slot is their kind, and no terminal comes for it
            self.view.announce(announce(seq, kind="brief"))
            self.now += 60.0
            self.view.sweep()
        self.assertEqual(len(self.view._progress["brief"]), 1)
        self.view.announce(announce(101, kind="brief"))
        self.view.announce(announce(102, kind="brief", state="terminal"))
        self.assertNotIn("announce-101", self.cards())  # control: a terminal still takes back the one shown

    def test_what_is_remembered_of_cards_gone_from_every_source_is_let_go(self):
        self.settings["system"] = True
        self.view.view(watched=True)
        for i in range(50):
            self.sources.rows["tasks"] = [produced(f"delivery-{i}")]
            self.sources.rows["commitments"] = [{"id": f"c{i}", "revision": 1, "text": "交周报", "due_at": 990.0,
                                                 "state": "triggered", "handled_at": None, "repeat": None}]
            self.view.refresh()
            self.view.presented(f"d-delivery-{i}", True)
            self.view.presented(f"rem-c{i}", True)
            self.view.announce(announce(2 * i + 1, level="P1"))
            self.view.presented(f"announce-{2 * i + 1}", False)
            self.view.collapse(f"announce-{2 * i + 1}")
            self.view.announce(announce(2 * i + 2, level="P1"))
            self.view.presented(f"announce-{2 * i + 2}", True)
        self.view.refresh()
        self.assertEqual({name: len(getattr(self.view, name)) for name in ("_retired", "_away", "_unposted", "_presented")},
                         {"_retired": 1, "_away": 2, "_unposted": 0, "_presented": 2})
        self.assertNotIn("d-delivery-49", self.cards())  # control: what a source still lists stays away
        self.assertNotIn("rem-c49", self.cards())

    def test_while_hidden_only_what_may_go_to_a_system_notification_gets_a_card_and_a_quiet_reminder_never_sounds(self):
        self.settings.update(hidden=True, system=True)
        self.settings["modes"]["reminder"] = "sound"
        self.view.announce(announce(1, kind="brief"))
        self.view.announce(announce(2, kind="reminder_due", origin="c1", silent=True, commitment_revisions={"c1": 2}))
        self.assertEqual(list(self.cards()), ["announce-2"])
        self.assertEqual(self.cards()["announce-2"]["presentation"],
                         {"mode": "card", "system_note": True,
                          "note": {"kind": "reminder", "text": "第 2 条", "session_id": None, "trace_id": None, "commitment_id": "c1"}})
        self.assertTrue(self.view.presented("announce-2", True))
        self.assertEqual(self.cards(), {})
        self.assertEqual(self.sources.seen_calls, [("c1", 2)])
        self.assertEqual(self.view.view()["notes"], ["announce-2"])

    def test_a_notification_the_system_did_not_show_keeps_its_card_and_a_shown_delivery_does_not_come_back(self):
        self.settings["system"] = True
        self.sources.rows["tasks"] = [produced()]
        self.view.refresh()
        self.assertTrue(self.cards()["d-delivery-1"]["presentation"]["system_note"])
        self.assertTrue(self.view.presented("d-delivery-1", False))
        self.assertEqual(self.cards()["d-delivery-1"]["presentation"], {"mode": "card", "system_note": False})
        self.sources.rows["tasks"] = [produced("delivery-2")]
        self.view.refresh()
        self.view.presented("d-delivery-2", True)
        self.view.refresh()
        self.assertNotIn("d-delivery-2", self.cards())
        self.assertFalse(self.view.presented("d-delivery-2", True))
        # A silent reminder the shell sends away leaves with nothing posted and is not seen.
        self.settings["modes"]["reminder"] = "silent"
        self.sources.rows["commitments"] = [{"id": "c1", "revision": 2, "text": "交周报", "due_at": 990.0, "state": "triggered",
                                             "handled_at": None, "repeat": None}]
        self.view.refresh()
        self.assertEqual(self.cards()["rem-c1"]["presentation"]["mode"], "silent")
        self.assertTrue(self.view.presented("rem-c1", True))
        self.view.refresh()
        self.assertNotIn("rem-c1", self.cards())
        self.assertEqual((self.sources.seen_calls, self.view.view()["notes"]), ([], ["d-delivery-2"]))

    def test_a_read_page_marks_its_deliveries_presented_once(self):
        self.sources.rows["tasks"] = [produced()]
        self.view.refresh()
        self.assertEqual(self.sources.presented, [])
        self.view.view(watched=True)
        self.view.refresh()
        self.assertEqual(self.sources.presented, ["delivery-1"])
        self.assertEqual(self.cards()["d-delivery-1"]["delivery"]["state"], "presented")

    def test_a_revoked_delivery_leaves_the_stack_its_history_and_the_feed_with_nothing_of_its_payload(self):
        feed, stopped = Feed(), threading.Event()
        self.settings["system"] = True
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)
        rows = self.sources.rows["tasks"] = [produced("on-stack"), produced("in-history"), produced("in-note")]
        view.refresh()
        view.collapse("d-in-history")
        view.presented("d-in-note", True)
        self.assertEqual(([c["id"] for c in view.view()["cards"]], [h["card"]["id"] for h in view.view()["history"]],
                          view.view()["notes"]), (["d-on-stack"], ["d-in-history"], ["d-in-note"]))
        thread = threading.Thread(target=view.follow, args=(feed, stopped), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(stopped.set)
        for row in rows:  # as DeliveryService.revoke leaves the row and tells the feed
            row.update(title="", redacted=True)
            row["delivery"] = {**row["delivery"], "summary": "", "redacted": True, "revision": 2}
            feed.publish("delivery", {k: row["delivery"][k] for k in ("delivery_id", "revision", "state", "redacted")})
        support.until(self, lambda: not view.view()["cards"])
        support.until(self, lambda: "写好了" not in json.dumps([view.view(), feed.since(0)], ensure_ascii=False),
                      message="the revoked summary is still in the view or the feed")
        self.assertEqual((view.view()["history"], view.view()["notes"]), ([], []))
        self.assertEqual([i["data"]["cards"] for i in feed.since(0) if i["event"] == "stack"][-1], [])

    def test_a_delivery_a_read_finds_hidden_leaves_the_stack_its_history_and_the_feed_and_the_others_stay(self):
        feed, stopped = Feed(), threading.Event()
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)
        rows = self.sources.rows["tasks"] = [produced("on-stack"), produced("in-history"), produced("kept")]
        rows[2]["delivery"]["summary"] = "另一份"
        view.refresh()
        view.collapse("d-in-history")
        thread = threading.Thread(target=view.follow, args=(feed, stopped), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(stopped.set)
        for row in rows[:2]:  # their run's words were taken back: no delivery event, the row still holds its text
            row["redacted"] = True
        feed.publish("task", {})
        support.until(self, lambda: "写好了" not in json.dumps([view.view(), feed.since(0)], ensure_ascii=False),
                      message="a hidden delivery's summary is still in the view or the feed")
        self.assertEqual(([c["id"] for c in view.view()["cards"]], view.view()["history"]), (["d-kept"], []))

    def test_history_clear_takes_its_runs_delivery_cards_out_of_the_stack_its_history_and_the_feed(self):
        feed = Feed()
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)
        rows = self.sources.rows["tasks"] = [produced("on-stack"), produced("in-history"), produced("kept")]
        for row, run in zip(rows, ("run-a", "run-b", "run-c")):
            row["delivery"]["run_id"] = run
        rows[2]["delivery"]["summary"] = "另一份"
        view.refresh()
        view.collapse("d-in-history")
        epoch = feed.stream_epoch
        view.forget_runs({"run-a", "run-b"}, feed)
        self.assertEqual(feed.stream_epoch, epoch, "an open /feed stream must read on past the clear")
        self.sources.rows["tasks"] = [rows[2]]  # the cleared runs' rows are gone
        view.refresh()
        self.assertNotIn("写好了", json.dumps([view.view(), feed.since(0)], ensure_ascii=False))
        self.assertEqual(([c["id"] for c in view.view()["cards"]], view.view()["history"]), (["d-kept"], []))

    def test_a_decided_approval_keeps_its_preview_out_of_history(self):
        self.sources.rows["questions"] = [{"request_id": "q" * 32, "kind": "approval", "state": "pending", "revision": 1,
                                          "created_at": 990.0, "expires_at": 0,
                                          "data": {"questions": [{"id": "decision", "question": "忘记记忆",
                                                                  "options": [{"label": "允许"}, {"label": "拒绝"}]}],
                                                   "preview_text": '{"内容": "我住在杭州"}'}}]
        self.view.refresh()
        self.assertIn("我住在杭州", self.cards()["q" * 32]["item"]["preview_text"])
        self.sources.rows["questions"] = []  # allowed: the fact it names is deleted
        self.view.refresh()
        self.now = 1010.0
        self.view.sweep()
        [entry] = self.view.view()["history"]
        self.assertEqual((entry["title"], entry["card"]["item"]["title"]), ("忘记记忆", "忘记记忆"))
        self.assertNotIn("我住在杭州", json.dumps(self.view.view(), ensure_ascii=False))

    def test_a_question_no_longer_listed_takes_its_preview_off_its_card_and_every_stack_event_the_feed_replays(self):
        feed = Feed()
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)

        def question(ident, preview, expires_at=0):
            return {"request_id": ident * 32, "kind": "approval", "state": "pending", "revision": 1, "created_at": 990.0,
                    "expires_at": expires_at, "data": {"questions": [{"id": "decision", "question": "忘记记忆",
                                                                    "options": [{"label": "允许"}, {"label": "拒绝"}]}],
                                                       "preview_text": preview}}
        listed = [question("a", "我住在杭州"), question("b", "我养了猫", expires_at=1005.0), question("c", "另一条预览")]
        self.sources.rows["questions"] = listed
        view.refresh(feed)
        self.assertIn("我住在杭州", json.dumps(feed.since(0), ensure_ascii=False))
        self.sources.rows["questions"] = listed[1:]  # answered: the fact it names is deleted
        view.refresh(feed)
        self.now = 1006.0  # the second one lapses
        view.sweep(feed)
        shown = json.dumps([view.view(), feed.since(0)], ensure_ascii=False)
        self.assertEqual(("我住在杭州" in shown, "我养了猫" in shown), (False, False))
        self.assertEqual(view.view()["cards"][-1]["item"]["preview_text"], "另一条预览")
        self.assertEqual([c["item"].get("preview_text") for c in feed.since(0)[-1]["data"]["cards"]],
                         [None, None, "另一条预览"])

    def test_a_cleared_runs_delivery_sent_to_a_system_notification_is_withdrawn_and_anothers_stays(self):
        feed = Feed()
        self.settings["system"] = True
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)
        rows = self.sources.rows["tasks"] = [produced("cleared"), produced("kept")]
        rows[0]["delivery"]["run_id"], rows[1]["delivery"]["run_id"] = "run-a", "run-b"
        rows[1]["delivery"]["summary"] = "另一份"
        view.refresh(feed)
        self.assertTrue(view.presented("d-cleared", True) and view.presented("d-kept", True))
        self.assertEqual((view.view()["cards"], view.view()["notes"]), ([], ["d-cleared", "d-kept"]))
        view.forget_runs({"run-a"}, feed)
        self.assertEqual(view.view()["notes"], ["d-kept"])  # the shell withdraws a notification once it leaves notes
        replay = json.dumps(feed.since(0), ensure_ascii=False)
        self.assertEqual(("写好了" in replay, "另一份" in replay), (False, True))

    def test_forgetting_runs_takes_their_cards_off_the_replay_wherever_they_are_and_leaves_every_other_event(self):
        feed = Feed()
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)
        tasks = self.sources.rows["tasks"]

        def delivered(ident, run, summary="写好了", collapse=True):
            row = produced(ident)
            row["delivery"].update(run_id=run, summary=summary)
            tasks.append(row)
            view.refresh(feed)
            if collapse:
                view.collapse(f"d-{ident}")

        def asked(ident, run, text):
            return {"request_id": ident * 32, "run_id": run, "kind": "question", "state": "pending", "revision": 1,
                    "created_at": 990.0, "expires_at": 0,
                    "data": {"questions": [{"id": "q", "question": text, "options": [{"label": "好"}]}]}}
        delivered("old", "run-a", "被清的交付")
        for n in range(21):  # pushes it out of the history the stack keeps; only the replay still holds it
            delivered(f"other{n}", f"run-{n}")
        delivered("hist", "run-a", "被清的历史")
        delivered("live", "run-a", "被清的当前", collapse=False)
        delivered("kept", "run-b", "留下的交付", collapse=False)
        self.sources.rows["questions"] = [asked("a", "run-a", "被清的问题"), asked("b", "run-b", "留下的问题")]
        self.sources.rows["commitments"] = [{"id": "c1", "revision": 2, "text": "交周报", "due_at": 990.0,
                                             "state": "triggered", "handled_at": None, "repeat": None}]
        view.announce(feed.publish("announce", {"level": "P2", "kind": "session_done", "headline": "公告", "speak": False,
                                                "state": "progress"})["data"])
        view.refresh(feed)
        before = feed.since(0)
        self.assertTrue(all(text in json.dumps(before, ensure_ascii=False) for text in ("被清的交付", "被清的问题")))

        def of_run_a(item):
            if item["event"] != "stack":
                return False
            cards = (*item["data"]["cards"], *(h["card"] for h in item["data"]["history"]))
            return any("run-a" in ((c.get("delivery") or {}).get("run_id"),
                                                                  c.get("item", {}).get("run_id")) for c in cards)
        view.forget_runs({"run-a"}, feed)
        after, kept = feed.since(0), [item for item in before if not of_run_a(item)]
        shown = json.dumps([view.view(), after], ensure_ascii=False)
        self.assertEqual([text for text in ("被清的交付", "被清的历史", "被清的当前", "被清的问题") if text in shown], [])
        self.assertEqual(after[:len(kept)], kept)
        self.assertEqual([item["event"] for item in after[len(kept):]], ["stack"])
        latest = {c["id"] for c in after[-1]["data"]["cards"]}
        self.assertTrue({"d-kept", "b" * 32, "rem-c1"} <= latest and any(x.startswith("announce-") for x in latest))
        self.assertTrue(all(text in json.dumps(after, ensure_ascii=False) for text in ("留下的交付", "留下的问题", "公告")))

    def test_a_desktop_approval_card_says_when_its_content_preview_was_cut(self):
        self.sources.rows["approvals"] = [
            approval("cut", content_preview="+" * 10, content_preview_truncated=True, content_preview_length=5000),
            approval("whole", content_preview="+a", content_preview_truncated=False, content_preview_length=2)]
        self.view.refresh()
        cut, whole = self.cards()["cut"]["item"], self.cards()["whole"]["item"]
        self.assertEqual((cut["content_preview"], cut["content_truncated"], cut["content_len"]), ("+" * 10, True, 5000))
        self.assertEqual((whole["content_preview"], "content_truncated" in whole, "content_len" in whole), ("+a", False, False))
    def test_a_reminder_card_says_whether_a_reminder_it_stands_for_repeats(self):
        daily = {"id": "c1", "revision": 2, "text": "喝水", "due_at": 990.0, "state": "triggered", "handled_at": None,
                 "repeat": "daily"}
        once = {**daily, "id": "c2", "text": "交周报", "repeat": None}
        self.sources.rows["commitments"] = [daily, once]
        self.view.refresh()
        self.assertEqual((self.cards()["rem-c1"]["repeats"], self.cards()["rem-c2"]["repeats"]), (True, False))
        self.view.announce(announce(5, kind="reminder_due", origin="c2", commitment_revisions={"c2": 2}))
        self.assertFalse(self.cards()["announce-5"]["repeats"])
        # the due tick has re-armed the daily one by the time its card is placed
        self.sources.rows["commitments"] = [{**daily, "state": "armed", "revision": 3}, once]
        self.view.announce(announce(6, kind="reminder_due", origin="c2", commitment_revisions={"c2": 2, "c1": 2}))
        self.assertTrue(self.cards()["announce-6"]["repeats"])
        self.sources.rows["commitments"] = []
        self.view.announce(announce(7, kind="reminder_due", origin="c1", commitment_revisions={"c1": 2}))
        self.assertFalse(self.cards()["announce-7"]["repeats"])

    def test_a_due_reminder_placed_while_its_store_cannot_be_read_still_shows_and_the_follow_goes_on(self):
        feed, stopped = Feed(), threading.Event()
        view = StackView(feed.publish, self.sources, lambda: self.settings, clock=lambda: self.now)
        self.sources.rows["commitments"] = sqlite3.OperationalError("database is locked")
        thread = threading.Thread(target=view.follow, args=(feed, stopped), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(stopped.set)
        with self.assertLogs("daemon.stack_view", "WARNING") as logged:
            feed.publish("announce", announce(5, kind="reminder_due", origin="c1", commitment_revisions={"c1": 2}))
            support.until(self, lambda: "announce-5" in {c["id"] for c in view.view()["cards"]})
        self.assertTrue(any("announcement 5" in line for line in logged.output), logged.output)
        self.assertFalse({c["id"]: c for c in view.view()["cards"]}["announce-5"]["repeats"])
        self.assertTrue(thread.is_alive())
        feed.publish("announce", announce(6))
        support.until(self, lambda: "announce-6" in {c["id"] for c in view.view()["cards"]})

    def test_a_due_announcement_replaces_the_listed_reminder_it_covers_and_leaves_once_handled(self):
        commitment = {"id": "c1", "revision": 2, "text": "交周报", "due_at": 990.0, "state": "triggered", "handled_at": None,
                      "repeat": None}
        self.sources.rows["commitments"] = [commitment]
        self.view.refresh()
        self.assertEqual(self.cards()["rem-c1"]["commitment_revisions"], {"c1": 2})
        self.view.announce(announce(5, kind="reminder_due", origin="c1", commitment_revisions={"c1": 2}))
        self.assertEqual(list(self.cards()), ["announce-5"])
        self.view.refresh()
        self.assertEqual(list(self.cards()), ["announce-5"])
        self.sources.rows["commitments"] = [{**commitment, "state": "fulfilled", "handled_at": 1000.0}]
        self.view.refresh()
        self.assertEqual(self.cards(), {})

    def test_a_missed_reminder_is_a_reminder_card_that_waits_to_be_shown(self):
        self.sources.rows["commitments"] = [{"id": "c1", "text": "开会", "state": "armed", "revision": 1}]
        self.view.announce(announce(1, kind="reminder_missed", level="P1", state="terminal", origin="c9"))
        self.now += 3600  # she was still loading, or a fullscreen app was in front
        self.view.refresh()
        self.assertEqual(self.cards()["announce-1"]["variant"], "reminder")

    def test_collapse_folds_a_waiting_card_and_sends_a_notice_to_history(self):
        self.sources.rows["approvals"] = [approval()]
        self.view.refresh()
        self.view.announce(announce(1))
        self.assertTrue(self.view.collapse("a1"))
        self.assertTrue(self.view.collapse("announce-1"))
        self.assertFalse(self.view.collapse("gone"))
        self.assertEqual(self.cards()["a1"]["collapsed"], True)
        self.assertEqual([h["card"]["id"] for h in self.view.view()["history"]], ["announce-1"])
        self.sources.rows["approvals"] = [approval()]
        self.view.refresh()
        self.assertEqual(self.cards()["a1"]["collapsed"], True)

    def test_a_question_past_its_deadline_lapses_on_a_sweep(self):
        self.sources.rows["questions"] = [{"request_id": "q" * 32, "kind": "approval", "state": "pending", "revision": 3,
                                          "created_at": 990.0, "expires_at": 1005.0,
                                          "data": {"questions": [{"id": "x", "question": "允许写入？",
                                                                  "options": [{"label": "允许"}, {"label": "拒绝"}]}],
                                                   "dangerous": True}}]
        self.view.refresh()
        card = self.cards()["q" * 32]
        self.assertEqual((card["item"]["seconds_left"], card["item"]["dangerous"], card["item"]["options"]), (5.0, True, ["允许", "拒绝"]))
        self.now = 1006.0
        self.view.sweep()
        self.assertEqual((self.cards()["q" * 32]["receipt"], self.cards()["q" * 32]["outcome"]["kind"]), ("已过期", "expired"))


class RoutesTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48811), "hook-token", support.UI, events_token="events-token")
        self.server.server_port = 48811
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server._stopped.set)

    def request(self, method, path, body=None, schema=None, status=200, token=support.UI):
        payload = b"" if body is None else json.dumps(body).encode()
        raw = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48811\r\nAuthorization: Bearer {token}\r\n"
               f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n").encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        reply = json.loads(response)
        self.assertEqual(int(headers.split()[1]), status, reply)
        if schema is not None:
            self.assertEqual(list(problems(json.loads((SCHEMAS / schema).read_text(encoding="utf-8")), reply)), [])
        return reply

    def test_the_stack_from_the_broker_and_the_feed_fits_its_schema_and_folds_by_id(self):
        self.server.broker.open("claude", "s1", tool_name="Bash", tool_summary="npm test", display="fix-login")
        self.server.stack_view.refresh()
        self.server.stack_view.announce(announce(7, state="terminal", session_id="s1"))
        view = self.request("GET", "/stack", schema="stack.json")
        self.assertEqual([c["kind"] for c in view["cards"]], ["approval", "notice"])
        self.assertEqual(view["pending_count"], 1)
        ident = view["cards"][0]["id"]
        self.assertEqual(self.request("POST", f"/stack/cards/{ident}/collapse", {}, "ok.json"), {"ok": True})
        self.assertTrue(self.request("GET", "/stack")["cards"][0]["collapsed"])
        self.assertEqual(self.request("POST", "/stack/cards/gone/collapse", {}, status=404), {"error": "unknown_card"})
        self.assertEqual(self.request("POST", "/stack/cards/announce-7/presented", {"posted": True}, "ok.json"), {"ok": True})
        self.assertEqual([c["kind"] for c in self.request("GET", "/stack")["cards"]], ["approval"])

    def test_only_a_page_s_read_marks_deliveries_presented(self):
        sources = self.server.stack_view._sources = Sources()
        sources.rows["tasks"] = [produced()]
        self.server.stack_view.refresh()
        self.request("GET", "/stack", schema="stack.json")
        self.server.stack_view.refresh()
        self.assertEqual(sources.presented, [])
        view = self.request("GET", "/stack?watched=1", schema="stack.json")
        self.assertEqual((sources.presented, view["cards"][0]["delivery"]["state"]), (["delivery-1"], "presented"))


if __name__ == "__main__":
    unittest.main()
