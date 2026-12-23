"""The desktop stack's cards (daemon.stack_view, api.stack): no approval or reminder is lost, and nothing cleared stays in
the stack, its history or the feed."""
import datetime
import io
import json
from pathlib import Path
import sqlite3
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from api.stack import NOTIFY_KEYS, notify  # noqa: E402
from character.feed import Feed  # noqa: E402
from character.gate import Gate  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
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

    def __getattr__(self, name):
        def read():
            value = self.rows[name]
            if isinstance(value, Exception):
                raise value
            return value
        return read

    def present(self, row, delivery):
        return {**delivery, "revision": delivery["revision"] + 1, "state": "presented", "presented_at": 1000.0}

    def seen(self, commitment_id, revision):
        pass


class StackViewTest(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.events = []
        self.inbox = Inbox(lambda event, data: None)
        self.sources = Sources()
        self.settings = {"modes": dict(MODES), "system": False, "hidden": False}
        self.view = StackView(lambda event, data: self.events.append((event, data)), self.sources, lambda: self.settings,
                              self.inbox, clock=lambda: self.now)

    def cards(self):
        return {c["id"]: c for c in self.view.view()["cards"]}

    def test_a_card_is_silent_under_do_not_disturb_and_sounds_again_after_it(self):
        gate = Gate()
        server = types.SimpleNamespace(gate=gate, privacy_config=None, avatar={"visible": True})
        view = StackView(lambda *_: None, self.sources, lambda: notify(server), self.inbox, clock=lambda: self.now)
        self.sources.rows["approvals"] = [approval()]
        saved = {**dict.fromkeys(NOTIFY_KEYS.values(), "sound"), "system_notifications": True}
        with patch("api.stack.saved_settings", return_value=saved):
            for gate.dnd, mode in ((True, "card"), (False, "sound")):
                view.refresh()
                self.assertEqual([c["presentation"]["mode"] for c in view.view()["cards"]], [mode])
                self.assertEqual(notify(server), {"modes": dict.fromkeys(NOTIFY_KEYS, mode), "system": True, "hidden": False})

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

    def test_a_revoked_delivery_leaves_the_stack_its_history_and_the_feed_with_nothing_of_its_payload(self):
        feed, stopped = Feed(), threading.Event()
        self.settings["system"] = True
        view = StackView(feed.publish, self.sources, lambda: self.settings, Inbox(feed.publish), clock=lambda: self.now)
        rows = self.sources.rows["tasks"] = [produced("on-stack"), produced("in-history"), produced("in-note")]
        view.refresh()
        view.collapse("d-in-history")
        view.presented("d-in-note", True)
        self.assertEqual(([c["id"] for c in view.view()["cards"]], [h["card"]["id"] for h in view.view()["history"]],
                          view.view()["notes"]), (["d-on-stack"], ["d-in-history"], ["d-in-note"]))
        thread = threading.Thread(target=view.follow, args=(feed, stopped), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(feed.publish, "wake", {})  # follow() sees stopped only once its wait on the feed ends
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

    def test_a_question_no_longer_listed_takes_its_preview_off_its_card_and_every_stack_event_the_feed_replays(self):
        feed = Feed()
        view = StackView(feed.publish, self.sources, lambda: self.settings, Inbox(feed.publish), clock=lambda: self.now)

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
        self.now = 1020.0
        view.sweep(feed)
        history = json.dumps(view.view()["history"], ensure_ascii=False)
        self.assertEqual(("忘记记忆" in history, "我住在杭州" in history), (True, False))

    def test_a_cleared_runs_delivery_sent_to_a_system_notification_is_withdrawn_and_anothers_stays(self):
        feed = Feed()
        self.settings["system"] = True
        view = StackView(feed.publish, self.sources, lambda: self.settings, Inbox(feed.publish), clock=lambda: self.now)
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

    def test_forgetting_runs_takes_their_cards_off_the_stack_and_the_replay_and_leaves_the_others(self):
        feed = Feed()
        view = StackView(feed.publish, self.sources, lambda: self.settings, Inbox(feed.publish), clock=lambda: self.now)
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
        self.assertTrue(all(text in json.dumps(feed.since(0), ensure_ascii=False) for text in ("被清的交付", "被清的问题")))

        view.forget_runs({"run-a"}, feed)
        after = feed.since(0)
        shown = json.dumps([view.view(), after], ensure_ascii=False)
        self.assertEqual([text for text in ("被清的交付", "被清的历史", "被清的当前", "被清的问题") if text in shown], [])
        latest = {c["id"] for c in after[-1]["data"]["cards"]}
        self.assertTrue({"d-kept", "b" * 32, "rem-c1"} <= latest and any(x.startswith("announce-") for x in latest))
        self.assertTrue(all(text in json.dumps(after, ensure_ascii=False) for text in ("留下的交付", "留下的问题", "公告")))

    def test_a_finished_task_follows_the_done_row_and_a_failed_one_the_error_row_and_an_old_one_stays_quiet(self):
        old, done, failed = produced("delivery-0"), produced(), produced("delivery-2")
        old["state"], done["state"], failed["state"] = "succeeded", "succeeded", "failed"
        self.sources.rows["tasks"] = [old]
        self.view.refresh()
        self.sources.rows["tasks"] += [done, failed]
        for modes, shown in (({"done": "sound", "error": "silent"}, ("card", "sound", "card")),
                             ({"done": "silent", "error": "sound"}, ("card", "card", "sound"))):
            self.settings["modes"].update(modes)
            self.view.refresh()
            cards = self.cards()
            self.assertEqual(tuple(cards[c]["presentation"]["mode"] for c in ("r-delivery-0", "r-delivery-1", "d-delivery-2")), shown)

    def test_a_desktop_approval_card_says_when_its_content_preview_was_cut(self):
        self.sources.rows["approvals"] = [
            approval("cut", content_preview="+" * 10, content_preview_truncated=True, content_preview_length=5000),
            approval("whole", content_preview="+a", content_preview_truncated=False, content_preview_length=2)]
        self.view.refresh()
        cut, whole = self.cards()["cut"]["item"], self.cards()["whole"]["item"]
        self.assertEqual((cut["content_preview"], cut["content_truncated"], cut["content_len"]), ("+" * 10, True, 5000))
        self.assertEqual((whole["content_preview"], "content_truncated" in whole, "content_len" in whole), ("+a", False, False))

    def test_a_card_leaves_at_its_end_and_one_without_an_end_wakes_nothing(self):
        stopped = threading.Event()

        class CountedFeed(Feed):
            waits = 0

            def wait(self, seq, timeout):
                self.waits += 1
                super().wait(seq, timeout)
        feed = CountedFeed()
        view = StackView(feed.publish, self.sources, lambda: self.settings, Inbox(feed.publish))
        thread = threading.Thread(target=view.follow, args=(feed, stopped), daemon=True)
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(feed.publish, "wake", {})
        self.addCleanup(stopped.set)
        ends = time.time() + 1.0
        self.sources.rows["approvals"] = [approval()]
        self.sources.rows["questions"] = [{"request_id": "q" * 32, "kind": "question", "state": "pending", "revision": 1,
                                           "created_at": 990.0, "expires_at": ends, "data": {}}]
        with patch("daemon.stack_view.BRIEF_LIFE", 1.5):
            thread.start()
            feed.publish("announce", announce(1))
            support.until(self, lambda: "announce-1" in {c["id"] for c in view.view()["cards"]})
        card = lambda ident: next((c for c in view.view()["cards"] if c["id"] == ident), None)  # noqa: E731
        support.until(self, lambda: card("q" * 32).get("receipt") is not None)
        self.assertLess(time.time() - ends, 0.2)
        support.until(self, lambda: card("announce-1") is None)
        self.assertLess(time.time() - ends, 0.7)
        with view._lock:
            view._entries = {ident: e for ident, e in view._entries.items() if ident == "a1"}
            view._changed()
        time.sleep(0.1)
        waits = feed.waits
        time.sleep(1.2)
        self.assertEqual(feed.waits, waits, "an approval alone waits for an event or the 30 s read")

    def test_a_due_reminder_placed_while_its_store_cannot_be_read_still_shows_and_the_follow_goes_on(self):
        feed, stopped = Feed(), threading.Event()
        view = StackView(feed.publish, self.sources, lambda: self.settings, Inbox(feed.publish), clock=lambda: self.now)
        self.sources.rows["commitments"] = sqlite3.OperationalError("database is locked")
        thread = threading.Thread(target=view.follow, args=(feed, stopped), daemon=True)
        thread.start()
        self.addCleanup(thread.join, support.HANG)
        self.addCleanup(feed.publish, "wake", {})
        self.addCleanup(stopped.set)
        with self.assertLogs("daemon.stack_view", "WARNING") as logged:
            feed.publish("announce", announce(5, kind="reminder_due", origin="c1", commitment_revisions={"c1": 2}))
            support.until(self, lambda: "announce-5" in {c["id"] for c in view.view()["cards"]})
        self.assertTrue(any("announcement 5" in line for line in logged.output), logged.output)
        self.assertFalse({c["id"]: c for c in view.view()["cards"]}["announce-5"]["repeats"])
        feed.publish("announce", announce(6))
        support.until(self, lambda: "announce-6" in {c["id"] for c in view.view()["cards"]})

    def test_a_finished_session_takes_its_progress_off_the_tray_and_the_desk_and_nothing_from_before_a_reset_comes_back(self):
        def shown():
            return [c["id"] for c in self.view.view()["cards"]], [x["id"] for x in self.inbox.view()["recent"]]
        self.view.announce(announce(1, session_id="s1"))
        self.view.announce(announce(2, session_id="s2"))
        self.view.announce(announce(3, session_id="s1", state="terminal"))
        self.assertEqual(shown(), (["announce-2", "announce-3"], ["announce-3", "announce-2"]))
        self.view.clear(5)
        self.view.announce(announce(4))
        self.assertEqual(shown(), ([], []))

    def test_a_missed_reminder_is_a_reminder_card_that_waits_to_be_shown(self):
        self.sources.rows["commitments"] = [{"id": "c1", "text": "开会", "state": "armed", "revision": 1}]
        self.view.announce(announce(1, kind="reminder_missed", level="P1", state="terminal", origin="c9"))
        self.now += 3600  # she was still loading, or a fullscreen app was in front
        self.view.refresh()
        self.assertEqual(self.cards()["announce-1"]["variant"], "reminder")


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


if __name__ == "__main__":
    unittest.main()
