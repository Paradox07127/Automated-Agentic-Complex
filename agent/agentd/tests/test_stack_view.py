"""The desktop stack's cards (daemon.stack_view, api.stack): no approval or reminder is lost, and nothing cleared stays in
the stack or the feed."""
import io
import json
from pathlib import Path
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


def produced(ident="delivery-1", title="周报", run_id="run-1", at=990.0):
    return {"canonical_task_id": "job:j1", "title": title, "state": "running",
            "delivery": {"delivery_id": ident, "revision": 1, "generation": 1, "state": "produced", "run_id": run_id,
                         "produced_at": at, "summary": "写好了"}}


def asked(ident, kind="approval", run_id="run-1", text="忘记记忆"):
    return {"request_id": ident * 32, "run_id": run_id, "kind": kind, "state": "pending", "revision": 1, "created_at": 990.0,
            "expires_at": 0, "data": {"questions": [{"id": "decision", "question": "是否允许？", "options": []}],
                                      "preview": {"source": "agentd", "title": text, "kind": "other", "raw_input": {}}}}


def reminder(**extra):
    return {"id": "c1", "revision": 2, "text": "交周报", "at": 990.0, "state": "due", "handled_at": None, "seen_at": None, **extra}


class Sources:
    def __init__(self):
        self.rows = {"approvals": [], "questions": [], "tasks": [], "reminders": []}

    def __getattr__(self, name):
        def read():
            value = self.rows[name]
            if isinstance(value, Exception):
                raise value
            return value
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
                self.assertEqual(notify(server), {"modes": dict.fromkeys(NOTIFY_KEYS, mode), "system": True, "hidden": False})

    def test_a_card_leaves_at_its_end_and_one_without_an_end_wakes_nothing(self):
        class CountedFeed(Feed):
            waits = 0

            def wait(self, seq, timeout):
                self.waits += 1
                super().wait(seq, timeout)
        self.feed = CountedFeed()
        self.view = StackView(self.feed, self.sources, lambda: self.settings, self.inbox)
        self.sources.rows["approvals"] = [approval()]
        with patch("daemon.stack_view.BRIEF_LIFE", 1.5):
            self.follow()
            self.feed.publish("announce", announce(1))
            support.until(self, lambda: "announce-1" in self.cards())
            ends = time.time() + 1.5
        support.until(self, lambda: "announce-1" not in self.cards())
        self.assertLess(time.time() - ends, 0.2)
        time.sleep(0.1)
        waits = self.feed.waits
        time.sleep(1.2)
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

    def test_a_revoked_delivery_leaves_the_stack_its_notification_and_the_feed(self):
        self.settings["system"] = True
        rows = self.sources.rows["tasks"] = [produced("on-stack"), produced("in-note")]
        self.view.refresh()
        self.view.presented("d-in-note", True)
        self.assertEqual((list(self.cards()), self.view.view()["notes"]), (["d-on-stack"], ["d-in-note"]))
        self.follow()
        for row in rows:  # as DeliveryService.revoke leaves the row and tells the feed
            row.update(title="", redacted=True)
            row["delivery"] = {**row["delivery"], "redacted": True, "revision": 2}
            self.feed.publish("delivery", {k: row["delivery"][k] for k in ("delivery_id", "revision", "state", "redacted")})
        support.until(self, lambda: "周报" not in self.shown(), message="the revoked title is still in the view or the feed")
        self.assertEqual((self.cards(), self.view.view()["notes"]), ({}, []))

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
        self.sources.rows["tasks"] = [produced("noted", "被清的通知", "run-a"), produced("live", "被清的交付", "run-a"),
                                      produced("noted-b", "留下的通知", "run-b"), produced("live-b", "留下的交付", "run-b")]
        self.sources.rows["questions"] = [asked("a", run_id="run-a", text="被清的批准"), asked("b", run_id="run-b", text="留下的批准")]
        self.sources.rows["reminders"] = [reminder()]
        self.view.refresh()
        self.assertTrue(self.view.presented("d-noted", True) and self.view.presented("d-noted-b", True))
        self.view.forget_runs({"run-a"})
        self.assertEqual(list(self.cards()), ["b" * 32, "d-live-b", "rem-c1"])
        self.assertEqual(self.view.view()["notes"], ["d-noted-b"])  # the shell withdraws a notification once it leaves notes
        self.assertNotIn("被清的", self.shown())

    def test_a_finished_task_follows_the_done_row_and_a_failed_one_the_error_row_and_an_old_one_is_no_news(self):
        self.settings["system"] = True
        old, done, failed = produced("0", at=900.0), produced("1"), produced("2")
        old["state"], done["state"], failed["state"] = "succeeded", "succeeded", "failed"
        self.sources.rows["tasks"] = [old, done, failed, {**produced("3", at=900.0), "state": "failed"}]
        self.view.refresh()
        for modes, shown in (({"done": "sound", "error": "silent"}, {"d-1": "sound", "d-2": "silent"}),
                             ({"done": "silent", "error": "sound"}, {"d-1": "silent", "d-2": "sound"})):
            self.settings["modes"].update(modes)
            self.assertEqual({k: c["presentation"]["mode"] for k, c in self.cards().items()}, shown)
        self.assertEqual({k: c["presentation"].get("note") for k, c in self.cards().items()}, {f"d-{n}": {
            "kind": kind, "text": "周报", "session_id": None, "trace_id": None, "task_id": "job:j1"}
            for n, kind in ((1, "done"), (2, "error"))})
        self.assertTrue(self.view.presented("d-2", True))
        self.view.refresh()
        self.assertNotIn("d-2", self.cards())
        self.assertEqual(self.sources.rows["tasks"][2]["delivery"]["state"], "produced")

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
        self.sources.rows["reminders"] = [reminder(state="done", revision=3, seen_at=1000.0)]
        self.view.refresh()
        self.assertEqual(self.cards()["rem-c1"]["timed_revisions"], {"c1": 2})
        self.sources.rows["reminders"] = [reminder(state="done", revision=3, seen_at=1000.0, handled_at=1001.0)]
        self.view.refresh()
        self.assertEqual(self.cards(), {})
        self.sources.rows["reminders"] = [reminder(state="done", revision=3, seen_at=1000.0)]
        self.view.refresh()  # as after a restart: no second alert
        self.assertEqual(self.cards(), {})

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
            self.assertEqual(list(problems(load(SCHEMAS / schema), reply)), [])
        return reply

    def test_the_stack_from_the_broker_and_the_feed_fits_its_schema_and_folds_by_id(self):
        self.server.broker.open("claude", "s1", tool_name="Bash", tool_summary="npm test", display="fix-login")
        self.server.stack_view.refresh()
        self.server.stack_view.announce(announce(7, state="terminal", session_id="s1"))
        view = self.request("GET", "/stack", schema="stack.json")
        self.assertEqual([c["kind"] for c in view["cards"]], ["approval", "notice"])
        ident = view["cards"][0]["id"]
        self.assertEqual(self.request("POST", f"/stack/cards/{ident}/collapse", {}, "ok.json"), {"ok": True})
        self.assertTrue(self.request("GET", "/stack")["cards"][0]["collapsed"])


if __name__ == "__main__":
    unittest.main()
