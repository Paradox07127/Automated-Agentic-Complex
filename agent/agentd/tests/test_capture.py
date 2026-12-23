import base64
import http.client
import json
from pathlib import Path
import random
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from observation.capture import (IMAGE_TTL, OCR_TTL, WINDOW_TEXT_MAX, Budget, CaptureManager)
from character.feed import Feed  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.main import build_capture  # noqa: E402
from support import serve_in_thread  # noqa: E402
from support import until  # noqa: E402
from test_server import KernelLines, Script, ScriptedMouth  # noqa: E402

T0 = 1792300000.0
CODE = {"window_id": 2, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "server.py"}
KEYCHAIN = {"window_id": 9, "app": "Keychain Access", "bundle_id": "com.apple.keychainaccess", "title": "login"}
LONG = "def main():\n" * 40


def text(window, body, source="ax", **extra):
    return {**window, "text": body, "source": source, "secure_input": False, "request_id": None, **extra}


def pages(window, parts, request_id=None, source="ax", snapshot="s1"):
    return [text(window, part, source=source, request_id=request_id if i == 0 else None, snapshot_id=snapshot,
                 snapshot_page=i, snapshot_pages=len(parts)) for i, part in enumerate(parts)]


class CountingRules:
    name = "rules"

    def __init__(self, need_image=False):
        self.calls, self.need_image = [], need_image

    def answer(self, state, questions, valid):
        self.calls.append(state)
        return [{"id": "need_image", "value": self.need_image, "prob": 0.9}]


class FakeVision:
    def __init__(self):
        self.images, self.users = [], []

    def describe(self, png, user):
        self.images.append(png)
        self.users.append(user)
        return "用户在看代码"


class GatedVision:
    """Each png's description waits until the test opens its gate; a description of None raises."""

    def __init__(self, texts):
        self.texts, self.gates = texts, {png: threading.Event() for png in texts}

    def describe(self, png, user):
        self.gates[png].wait(5)
        if self.texts[png] is None:
            raise RuntimeError("vision down")
        return self.texts[png]


def settle(predicate, seconds=1.0):
    deadline = time.monotonic() + seconds
    while not predicate() and time.monotonic() < deadline:
        time.sleep(0.01)


class BudgetTest(unittest.TestCase):
    def setUp(self):
        self.now = T0
        self.budget = Budget(clock=lambda: self.now)

    def test_daily_cap_holds_even_for_look(self):
        self.budget.times.extend(T0 + hour * 3600 + 30 * i for hour in range(10) for i in range(20))
        self.now = T0 + 10 * 3600
        self.assertEqual(self.budget.check(), "daily_cap")
        self.assertEqual(self.budget.check(look=True), "daily_cap")
        self.now = T0 + 86400 + 1
        self.assertIsNone(self.budget.check())


class BudgetStoreTest(unittest.TestCase):
    """In the shared store a reservation ends sent or released once, and a restart keeps the day."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0

    def budget(self, **limits):
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        return Budget(clock=lambda: self.now, db=db, **limits)

    def test_sent_and_released_are_settled_once(self):
        budget = self.budget()
        budget.reserve("a", False)
        budget.reserve("b", False)
        self.assertEqual(budget.today(), {"used": 0, "reserved": 2, "released": 0, "limit": 200})
        budget.sent("a")
        budget.release("b")
        settled = {"used": 1, "reserved": 0, "released": 1, "limit": 200}
        self.assertEqual(budget.today(), settled)
        for again in (budget.sent, budget.release):
            again("a")
            again("b")
        self.assertEqual(budget.today(), settled)

    def test_restart_keeps_the_day(self):
        budget = self.budget(per_day=3)
        for request_id in ("a", "b", "c", "d"):
            budget.reserve(request_id, True)
            self.now += 1
        budget.sent("a")
        budget.sent("b")
        budget.release("c")
        budget.sent("d")
        self.assertEqual((budget.check(), budget.check(look=True)), ("daily_cap", "daily_cap"))
        before = budget.today()
        restarted = self.budget(per_day=3)
        self.assertEqual((restarted.check(), restarted.check(look=True)), ("daily_cap", "daily_cap"))
        self.assertEqual(restarted.today(), before)
        self.assertEqual(before, {"used": 3, "reserved": 0, "released": 1, "limit": 3})

    def test_reported_use_counts_the_same_rolling_day_the_cap_refuses_by(self):
        midnight = time.mktime(time.localtime(T0 + 86400)[:3] + (0, 0, 0, 0, 0, -1))
        self.now = midnight - 3600
        for budget in (self.budget(per_day=2), Budget(clock=lambda: self.now, per_day=2)):
            with self.subTest(store=budget.db is not None):
                for request_id in ("a", "b"):
                    budget.reserve(request_id, True)
                    budget.sent(request_id)
                    self.now += 60
                self.now = midnight + 300
                self.assertEqual(budget.check(look=True), "daily_cap")
                self.assertEqual(budget.today()["used"], 2)
                self.now = midnight - 3600

    def test_reservation_left_in_flight_by_an_exited_process_is_released_on_load(self):
        budget = self.budget(per_day=2)
        budget.reserve("old", True)
        self.now += IMAGE_TTL / 2
        budget.reserve("young", True)
        self.now += IMAGE_TTL / 2 + 1
        self.assertEqual(budget.check(look=True), "daily_cap")
        restarted = self.budget(per_day=2)
        # Request ids live only in the process that made them, so even the young one can never settle now.
        self.assertEqual(restarted.today(), {"used": 0, "reserved": 0, "released": 2, "limit": 2})
        self.assertIsNone(restarted.check(look=True))


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.feed = Feed()
        self.focus = dict(CODE)
        self.rules = CountingRules()
        self.log = Path(self.tmp.name) / "capture.jsonl"

    def manager(self, vision=None, share_text=None):
        return CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: self.focus,
                              self.log, clock=lambda: self.now, rules=self.rules, vision=vision, share_text=share_text)

    def requests(self):
        return [i["data"] for i in self.feed.since(0) if i["event"] == "request"]

    def log_lines(self):
        return [json.loads(l) for l in self.log.read_text(encoding="utf-8").splitlines()] if self.log.exists() else []

    def test_local_rules_readable_text_and_one_image_per_unreadable_document(self):
        m = CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / 'blacklist.json')), lambda:self.focus,
                           self.log, clock=lambda:self.now, vision=FakeVision())
        m.text(text(CODE, 'x'*2000))
        self.assertEqual(self.requests(), [])
        m.text(text(CODE, 'x'*100))
        ocr = self.requests()[-1]
        self.assertEqual(ocr['mode'], 'ocr')
        m.text(text(CODE, '', source='ocr', request_id=ocr['request_id']))
        self.assertEqual(len([r for r in self.requests() if r['mode']=='image']), 1)
        self.now += 31
        m.text(text(CODE, 'y'*100))
        ocr = self.requests()[-1]
        m.text(text(CODE, '', source='ocr', request_id=ocr['request_id']))
        self.assertEqual(len([r for r in self.requests() if r['mode']=='image']), 1)
        self.assertEqual(m.look()[0], 202)
        self.assertEqual(m.look()[0], 202)
        self.now += 31
        self.focus = {**CODE, 'title':'another.py'}
        m.text(text(self.focus, 'z'*100))
        ocr = self.requests()[-1]
        m.text(text(self.focus, '', source='ocr', request_id=ocr['request_id']))
        self.assertEqual(len([r for r in self.requests() if r['mode']=='image' and r['reason']=='judge']), 2)

    def test_ocr_after_three_seconds_is_dropped_before_storage_or_judgment(self):
        m = CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / 'blacklist.json')), lambda:self.focus,
                           self.log, clock=lambda:self.now, share_text=True, vision=FakeVision())
        m.text(text(CODE, 'x'*100))
        ocr = self.requests()[-1]
        self.now += OCR_TTL + 0.01
        result = m.text(text(CODE, 'late OCR text', source='ocr', request_id=ocr['request_id']))
        self.assertFalse(result['accepted'])
        self.assertEqual(m.window_text()['text'], 'x'*100)
        self.assertEqual(m.result(ocr['request_id']), 'expired')
        self.assertFalse(any(r['mode']=='image' for r in self.requests()))

    def test_ocr_failure_report_settles_the_request_and_frees_the_held_decision(self):
        m = CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / 'blacklist.json')), lambda:self.focus,
                           self.log, clock=lambda:self.now, vision=FakeVision())
        m.text(text(CODE, 'a'*100))
        ocr = self.requests()[-1]
        self.assertEqual(m.failure(ocr['request_id'], 9, 'capture_failed'), (404, {'error': 'unknown_request'}))
        self.assertEqual(m.failure(ocr['request_id'], 2, 'capture_failed'),
                         (200, {'request_id': ocr['request_id'], 'status': 'failed'}))
        self.assertEqual(m.result(ocr['request_id']), 'failed')
        m.tick()
        self.assertEqual(len([r for r in self.requests() if r['mode']=='image']), 1)

    def test_deleted_ocr_request_does_not_trigger_timeout_screenshot(self):
        m = CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / 'blacklist.json')), lambda:self.focus,
                           self.log, clock=lambda:self.now, vision=FakeVision())
        m.text(text(CODE, 'a'*100))
        self.assertEqual(m.forget_since(T0), 1)
        self.now += OCR_TTL + 0.01
        m.tick()
        self.assertFalse(any(r['mode']=='image' for r in self.requests()))

    def test_ocr_matches_request_window_document_and_ax_revision(self):
        for changed in ('window','document','revision'):
            with self.subTest(changed=changed):
                self.feed = Feed()
                m = CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / 'blacklist.json')), lambda:self.focus,
                                   self.log, clock=lambda:self.now, share_text=True)
                m.text(text(CODE, 'a'*100))
                ocr = self.requests()[-1]
                current = {**CODE, 'title':'new.py'} if changed=='document' else CODE
                if changed != 'window': m.text(text(current, 'b'*100))
                body = text(current, 'wrong OCR', source='ocr', request_id=ocr['request_id'])
                if changed=='window': body['window_id']=9
                self.assertFalse(m.text(body)['accepted'])
                self.assertNotEqual(m.window_text()['text'], 'wrong OCR')

    def test_deny_rule_added_while_a_sync_reads_the_old_rules_still_drops_results(self):
        m = self.manager(FakeVision())
        status, request = m.look()
        request_id = request["request_id"]
        self.assertEqual(m.image(request_id, 2, b"png")[0], 202)
        settle(lambda: m.result(request_id) == "ready")
        self.assertEqual(m.observation(request_id)["text"], "用户在看代码")
        bl, real, fired = m.blacklist, m.blacklist._load, []

        def load():
            rules = real()
            if not fired:  # another thread's POST /blacklist lands after this read returned
                fired.append(True)
                bl.add("bundle_ids", CODE["bundle_id"])
            return rules
        bl._load = load
        m.observation(request_id)
        self.assertIsNone(m.observation(request_id)["text"])

    def test_control_panel_cannot_be_captured(self):
        m = self.manager(FakeVision())
        panel = {"window_id": 7, "app": "Endfield", "bundle_id": "local.agenticcomplex.companion", "title": "状态监控"}
        self.focus = panel
        self.assertEqual(m.text(text(panel, LONG)), {"accepted": False, "reason": "blacklisted"})
        self.assertEqual(m.look(), (409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}))
        self.assertFalse(self.requests())

    def test_unchanged_text_is_not_judged_again(self):
        m = self.manager()
        m.text(text(CODE, LONG))
        m.text(text(CODE, LONG))
        self.assertEqual(len(self.rules.calls), 1)
        m.text(text(CODE, LONG + "x"))
        self.assertEqual(len(self.rules.calls), 2)

    def test_async_capture_burst_keeps_one_worker_and_latest_text(self):
        m=self.manager(FakeVision());queued=[];m.spawn=queued.append
        for i in range(30):m.text(text(CODE,LONG+str(i)))
        self.assertEqual(len(queued),1)
        self.assertEqual(self.rules.calls,[])
        queued.pop()()
        self.assertEqual(len(self.rules.calls),1)
        self.assertEqual(self.rules.calls[0]["text_chars"],len((LONG+"29").strip()))

    def test_async_capture_focus_change_discards_old_image_escalation(self):
        m=self.manager(FakeVision());queued=[];m.spawn=queued.append
        self.rules.need_image=True
        m.text(text(CODE,LONG))
        self.focus=dict(KEYCHAIN)
        queued.pop()()
        self.assertEqual(self.rules.calls,[])
        self.assertEqual(self.requests(),[])

    def test_blacklisted_or_secure_text_is_dropped(self):
        m = self.manager(FakeVision())
        self.rules.need_image = True
        self.assertEqual(m.text(text(KEYCHAIN, "")), {"accepted": False, "reason": "blacklisted"})
        self.assertEqual(m.text(text(CODE, "", secure_input=True)), {"accepted": False, "reason": "secure_input"})
        self.assertEqual((self.rules.calls, self.requests()), ([], []))
        self.assertEqual(m.look(), (409, {"error": "blocked", "reason": "secure_input", "status": "declined"}))
        self.focus = {"app": "<hidden>"}
        self.assertEqual(m.look(), (409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}))

    def test_blacklisted_url_host_drops_text_and_image(self):
        m = self.manager(FakeVision())
        chrome = {"window_id": 4, "app": "Google Chrome", "bundle_id": "com.google.Chrome", "title": "账户"}
        self.assertEqual(m.text(text(chrome, LONG, url_host="mybank.icbc.com.cn")),
                         {"accepted": False, "reason": "blacklisted"})
        self.assertEqual(self.rules.calls, [])
        self.focus = dict(CODE)
        _, body = m.look()
        self.assertEqual(m.image(body["request_id"], 2, b"png", url_host="mybank.icbc.com.cn"),
                         (409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}))
        self.assertEqual(m.observation(body["request_id"])["reason"], "blacklisted")
        # Control: an ordinary host goes through.
        self.assertEqual(m.text(text(chrome, LONG, url_host="github.com")), {"accepted": True})
        _, body = m.look()
        self.assertEqual(m.image(body["request_id"], 2, b"png", url_host="github.com"),
                         (202, {"accepted": True, "request_id": body["request_id"], "status": "pending"}))

    def test_incognito_window_is_dropped_and_never_requested(self):
        m = self.manager(FakeVision())
        self.rules.need_image = True
        self.assertEqual(m.text(text(CODE, "x", incognito=True)), {"accepted": False, "reason": "incognito"})
        self.assertEqual((self.rules.calls, self.requests()), ([], []))
        self.assertEqual(m.look(), (409, {"error": "blocked", "reason": "incognito", "status": "declined"}))
        m.text(text(CODE, LONG))
        self.now += 3600
        _, body = m.look()
        m.text(text(CODE, "x", incognito=True))
        self.assertEqual(m.image(body["request_id"], 2, b"png"),
                         (409, {"error": "blocked", "reason": "incognito", "status": "declined"}))
        before = len(self.requests())
        self.now += 3600
        m.tick()
        self.assertEqual(len(self.requests()), before)

    def test_secure_input_heartbeat_blocks_everything_until_cleared(self):
        m = self.manager(FakeVision())
        self.rules.need_image = True
        m.text(text(CODE, LONG))
        [pending] = self.requests()
        m.secure_input(True)
        self.assertEqual(m.text(text(CODE, "x")), {"accepted": False, "reason": "secure_input"})
        self.assertEqual(m.look(), (409, {"error": "blocked", "reason": "secure_input", "status": "declined"}))
        # Secure input turning on cancelled the open request.
        self.assertEqual(m.image(pending["request_id"], 2, b"png"), (404, {"error": "unknown_request"}))
        self.now += 3600
        m.tick()
        self.assertEqual(len(self.requests()), 1)
        m.secure_input(False)
        self.assertEqual(m.text(text(CODE, "x")), {"accepted": True})
        self.assertEqual(m.look()[0], 202)

    def test_window_turning_blacklisted_blocks_a_pending_image(self):
        m = self.manager(FakeVision())
        _, body = m.look()
        m.text(text({**CODE, "bundle_id": "com.apple.keychainaccess"}, "x"))
        self.assertEqual(m.image(body["request_id"], 2, b"png"),
                         (409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}))

    def test_without_vision_no_image_is_ever_requested(self):
        m = self.manager()
        self.rules.need_image = True
        m.text(text(CODE, LONG))
        self.assertEqual(self.requests(), [])
        self.assertEqual(m.look(), (409, {"error": "vision_off", "status": "unavailable"}))
        self.assertEqual(m.image("nope", 2, b"png"), (404, {"error": "unknown_request"}))

    def test_judged_image_within_budget_reaches_vision(self):
        vision = FakeVision()
        m = self.manager(vision)
        self.rules.need_image = True
        m.text(text(CODE, LONG))
        [request] = self.requests()
        self.assertEqual((request["mode"], request["reason"]), ("image", "judge"))
        m.text(text(CODE, LONG + "x"))
        self.assertEqual(len(self.requests()), 1)
        self.assertEqual(m.image(request["request_id"], 3, b"png"), (404, {"error": "unknown_request"}))
        self.assertEqual(m.image(request["request_id"], 2, b"png"),
                         (202, {"accepted": True, "request_id": request["request_id"], "status": "pending"}))
        self.assertEqual(m.image(request["request_id"], 2, b"png"), (404, {"error": "unknown_request"}))
        deadline = time.monotonic() + 5
        while m.view() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual((vision.images, vision.users, m.view()["text"]), ([b"png"], [False], "用户在看代码"))
        reasons = [(l["event"], l.get("reason")) for l in self.log_lines()]
        self.assertEqual(reasons, [("request", "judge"), ("upload", "judge")])
        self.assertNotIn(LONG.strip(), self.log.read_text(encoding="utf-8"))

    def test_a_judged_image_needs_background_screenshots_and_a_look_needs_attached_ones(self):
        self.rules.need_image = True
        kinds = ("window_text", "screenshots", "background_screenshots")
        for on, judged, looked in (("screenshots", 0, 202), ("background_screenshots", 1, 409)):
            with self.subTest(on):
                self.feed = Feed()
                m = self.manager(FakeVision())
                m.consent = lambda on=on: ({k: k == on for k in kinds}, 0)
                m.text(text(CODE, LONG))
                self.assertEqual(len(self.requests()), judged)
                self.now += 60
                self.assertEqual(m.refresh("image")["state"], "pending" if judged else "resource_limited")
                self.now += 60
                self.assertEqual(m.look()[0], looked)

    NOTES = {"window_id": 77, "app": "Notes", "bundle_id": "com.apple.Notes", "title": "清单"}

    def test_look_window_answered_with_another_windows_text_keeps_no_text(self):
        m = self.manager(share_text=True)
        _, body = m.look(window_id=77)
        m.text(text({**self.NOTES, "window_id": 78}, LONG, request_id=body["request_id"]))
        self.assertIsNone(m.observation(body["request_id"])["text"])

    def test_paged_text_is_one_observation_of_the_whole_snapshot(self):
        m = self.manager(share_text=True)
        _, body = m.look(window_id=77)
        results = [m.text(page, one_shot=True) for page in pages(self.NOTES, ["a" * 300, "b" * 50], body["request_id"])]
        self.assertEqual(results, [{"accepted": True}] * 2)
        self.assertEqual(m.observation(body["request_id"])["text"], "a" * 300 + "b" * 50)
        # Awareness: the whole text is kept, and its length, not the last page's, decides on an OCR.
        self.feed = Feed()
        m = self.manager(share_text=True)
        for page in pages(CODE, ["a" * 300, "b" * 50]):
            self.assertEqual(m.text(page), {"accepted": True})
        self.assertEqual(m.window_text()["text"], "a" * 300 + "b" * 50)
        self.assertEqual(self.requests(), [])
        # An OCR answer in pages settles its request with every page.
        self.now += 3600
        m.text(text(CODE, "x" * 100))
        [ocr] = self.requests()
        for page in pages(CODE, ["c" * 150, "d" * 100], ocr["request_id"], source="ocr"):
            self.assertEqual(m.text(page), {"accepted": True})
        self.assertEqual(m.result(ocr["request_id"]), "ready")
        self.assertEqual(m.window_text()["text"], "c" * 150 + "d" * 100)

    def test_pages_from_before_a_policy_change_or_a_refused_first_page_are_not_joined(self):
        m = self.manager(share_text=True)
        first, last = pages(CODE, ["A" * 300, "B" * 50])
        self.assertEqual(m.text(first), {"accepted": True})
        m.secure_input(True)  # a password field came and went between the pages
        m.secure_input(False)
        self.assertEqual(m.text(last), {"accepted": False, "reason": "stale_page"})
        self.assertIsNone(m.window_text())
        first, last = pages(CODE, ["S" * 300, "B" * 50], snapshot="s2")
        m.secure_input(True)
        self.assertEqual(m.text(first), {"accepted": False, "reason": "secure_input"})
        m.secure_input(False)
        self.assertEqual(m.text(last), {"accepted": False, "reason": "stale_page"})
        self.assertIsNone(m.window_text())
        for page in pages(CODE, ["C" * 300, "D" * 50], snapshot="s3"):  # control: the next whole snapshot is kept
            self.assertEqual(m.text(page), {"accepted": True})
        self.assertEqual(m.window_text()["text"], "C" * 300 + "D" * 50)

    def test_text_answering_a_cancelled_look_window_is_not_kept_by_screen_awareness(self):
        m = self.manager(share_text=True)
        _, body = m.look(window_id=77)
        self.assertTrue(m.cancel(body["request_id"], "turn_stopped"))
        self.assertEqual(m.text(text(self.NOTES, LONG, request_id=body["request_id"])),
                         {"accepted": False, "reason": "unknown_request"})
        self.assertNotIn("text", m.windows.get(77, {}))
        _, body = m.look(window_id=77)
        first, last = pages(self.NOTES, ["a" * 300, "b" * 50], body["request_id"])
        self.assertEqual(m.text(first), {"accepted": True})
        m.cancel(body["request_id"], "turn_stopped")
        self.assertEqual(m.text(last), {"accepted": False, "reason": "unknown_request"})
        self.assertNotIn("text", m.windows.get(77, {}))
        self.assertEqual(m.text(text(self.NOTES, LONG)), {"accepted": True})  # control: text nobody asked for
        self.assertEqual(m.windows[77]["text"], LONG)

    def test_a_new_document_shows_no_text_of_the_old_one_while_its_pages_arrive(self):
        m = self.manager(share_text=True)
        m.text(text(CODE, "OLD DOC TEXT " * 30))
        self.focus = {**CODE, "title": "secret-plan.md"}
        first, last = pages(self.focus, ["N" * 300, "M" * 50], snapshot="s9")
        self.assertEqual(m.text(first), {"accepted": True})
        self.assertIsNone(m.window_text())
        self.assertEqual(m.text(last), {"accepted": True})
        self.assertEqual({k: v for k, v in m.window_text().items() if k != "text_hash"},
                         {"app": "Code", "title": "secret-plan.md", "text": "N" * 300 + "M" * 50})

    def test_hiding_one_document_drops_only_that_documents_requests(self):
        m = self.manager(FakeVision(), share_text=True)
        safari = {"window_id": 5, "app": "Safari", "bundle_id": "com.apple.Safari"}
        asked = {}
        for title in ("X-doc", "Y-doc"):
            self.focus = {**safari, "title": title}
            m.text(text(self.focus, LONG))
            _, body = m.look(window_id=5)
            m.text(text(self.focus, title * 60, request_id=body["request_id"]))
            asked[title] = (body["request_id"], m.look()[1]["request_id"])
        self.assertEqual(m.forget_hidden(lambda meta: meta.get("title") == "X-doc"), 2)
        self.assertEqual([m.observation(r) for r in asked["X-doc"]], [None, None])
        self.assertEqual(m.observation(asked["Y-doc"][0])["text"], "Y-doc" * 60)
        self.assertEqual(m.result(asked["Y-doc"][1]), "pending")
        logged = {l["request_id"] for l in self.log_lines()}
        self.assertNotIn(asked["X-doc"][1], logged)
        self.assertIn(asked["Y-doc"][1], logged)

    def test_hiding_a_site_drops_a_request_whose_upload_named_it(self):
        m = self.manager(FakeVision())
        _, body = m.look()
        m.image(body["request_id"], 2, b"png", url_host="docs.example.com")
        settle(lambda: m.result(body["request_id"]) != "pending")
        self.assertEqual(m.forget_hidden(lambda meta: meta.get("url_host") == "other.example.com"), 0)  # control
        self.assertEqual(m.forget_hidden(lambda meta: meta.get("url_host") == "docs.example.com"), 1)
        self.assertIsNone(m.observation(body["request_id"]))

    def test_an_image_being_stored_when_the_span_is_deleted_is_not_stored(self):
        m = self.manager(FakeVision())
        stored = []

        def on_image(window_id, request_id, image, meta, *, consent, budget, capture_valid):
            if deleting:
                m.forget_since(T0)  # DELETE /observation while the frame is on its way into the store
            stored.append(capture_valid())
            return "frame" if stored[-1] else None
        m.on_image = on_image
        for deleting in (False, True):
            self.now += 60
            _, body = m.look()
            m.image(body["request_id"], 2, b"png")
        self.assertEqual(stored, [True, False])

    def test_a_description_of_an_image_uploaded_before_the_span_was_deleted_is_not_kept(self):
        vision = GatedVision({b"png": "用户在看代码"})
        m = self.manager(vision)
        _, body = m.look()
        self.now += 2
        m.image(body["request_id"], 2, b"png")
        self.assertEqual(m.forget_since(T0 + 1), 0)  # asked for before the cutoff: the request stays
        vision.gates[b"png"].set()
        settle(lambda: m.view() is not None, 0.3)
        self.assertEqual((m.view(), m.observation(body["request_id"])["text"]), (None, None))
        self.assertEqual(m.result(body["request_id"]), "cancelled")

    def test_nothing_begun_before_a_cancel_delete_password_field_or_hidden_document_is_kept_after_it(self):
        """Any interleaving of pages, cancels, deletions, password fields, hidden or switched documents and uploads: no
        page of a snapshot begun before one of those is accepted after it, window_text() is a whole snapshot of the
        document it names, and no upload under way across a deletion or a password field is stored."""
        ops = ("page", "page", "page", "start", "cancel", "secure", "delete", "hide", "switch", "upload")
        SEEDS, STEPS = range(25), 40
        for seed in SEEDS:
            rng, steps, self.now, self.feed = random.Random(seed), [], T0, Feed()
            Path(self.tmp.name, "blacklist.json").unlink(missing_ok=True)
            m = self.manager(FakeVision(), share_text=True)
            safari, docs = {"window_id": 5, "app": "Safari", "bundle_id": "com.apple.Safari"}, iter(range(1000))
            self.focus, snap, whole = {**safari, "title": f"doc{next(docs)}"}, None, {}  # whole: text -> its title

            def revoke(kind):
                if kind == "secure":
                    m.secure_input(True)
                    m.secure_input(False)
                else:
                    m.forget_since(T0)
                whole.clear()
                if snap:
                    snap["revoked"] = True

            def on_image(window_id, request_id, image, meta, *, consent, budget, capture_valid):
                if revoking:
                    revoke(revoking)
                stored.append((revoking, capture_valid()))
                return "frame" if capture_valid() else None
            m.on_image = on_image

            def start(count, request=None):
                return {"id": f"s{self.now}", "title": self.focus["title"], "sent": 0, "revoked": False,
                        "request": request, "parts": [f"<{self.now}:{i}>" + "x" * 120 for i in range(count)]}

            def send(snap):
                page = pages(self.focus, snap["parts"], snap["request"], snapshot=snap["id"])[snap["sent"]]
                snap["sent"] += 1
                accepted = m.text(page)["accepted"]
                self.assertFalse(accepted and snap["revoked"], f"seed {seed}: {steps}")
                if accepted and snap["sent"] == len(snap["parts"]):
                    whole["".join(snap["parts"])] = snap["title"]
            for _ in range(STEPS):
                op = rng.choice(ops)
                steps.append(op)
                self.now += 1
                if op == "start" or op == "page" and (snap is None or snap["sent"] == len(snap["parts"])):
                    _, asked = m.look(window_id=5) if rng.random() < 0.5 else (None, {})
                    snap = start(rng.randint(1, 3), asked.get("request_id"))
                if op in ("start", "page"):
                    if snap["sent"] < len(snap["parts"]):
                        send(snap)
                elif op == "cancel" and snap and snap["request"]:
                    m.cancel(snap["request"], "turn_stopped")
                    snap["revoked"] = True
                elif op in ("secure", "delete"):
                    if op == "secure" and rng.random() < 0.5:  # a snapshot begins while the password field is up
                        m.secure_input(True)
                        snap = start(2)
                        snap["revoked"] = True
                        send(snap)
                    revoke(op)
                elif op in ("hide", "switch"):
                    if op == "hide":
                        hides = lambda meta, title=self.focus["title"]: meta.get("title") == title  # noqa: E731
                        Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")).add(
                            "title_patterns", f"^{self.focus['title']}$")
                        m.forget_hidden(hides)
                        if snap:
                            snap["revoked"] = True
                    self.focus, snap = {**safari, "title": f"doc{next(docs)}"}, None
                elif op == "upload":
                    _, body = m.look()
                    revoking, stored = rng.choice((None, "secure", "delete")), []
                    if "request_id" in body:
                        m.image(body["request_id"], 5, b"png")
                        self.assertEqual(stored, [(revoking, revoking is None)], f"seed {seed}: {steps}")
                shown = m.window_text()
                self.assertTrue(shown is None or whole.get(shown["text"]) == shown["title"], f"seed {seed}: {steps}")

    def test_readable_refuses_what_capture_refuses_for_privacy_whatever_the_screenshot_and_text_settings(self):
        m = self.manager()  # no screenshots, no window text
        self.assertIsNone(m.readable(CODE["window_id"]))
        self.assertIsNone(m.readable(77), "a window capture knows nothing of")
        m.text(text(CODE, "x", incognito=True))
        self.assertEqual(m.readable(CODE["window_id"]), "incognito")
        m.text(text(KEYCHAIN, "x"))
        self.assertEqual(m.readable(KEYCHAIN["window_id"]), "blacklisted")
        m.secure_input(True)
        self.assertEqual(m.readable(77), "secure_input")

    def test_forget_since_drops_later_requests_view_and_window_text(self):
        notes = {"window_id": 4, "app": "Notes", "bundle_id": "com.apple.Notes", "title": "n"}
        m = self.manager(FakeVision(), share_text=True)
        m.text(text(notes, LONG))
        m.text(text(CODE, "x" * 10))
        [early] = list(m.observations)
        self.now += 1000
        m.text(text(CODE, LONG))
        _, late = m.look()
        m.image(late["request_id"], 2, b"png")
        settle(lambda: m.view() is not None)
        self.assertIsNotNone(m.view())
        self.assertEqual(m.forget_since(T0 + 500), 1)
        self.assertEqual((m.observation(late["request_id"]), m.view(), m.window_text()), (None, None, None))
        self.assertIsNotNone(m.observation(early))

    def test_forget_since_drops_requests_made_before_and_answered_after_cutoff(self):
        m = self.manager(FakeVision(), share_text=True)
        _, window = m.look(window_id=77)
        _, image = m.look()
        self.now += 2
        m.text(text(self.NOTES, LONG, request_id=window["request_id"]))
        m.image(image["request_id"], 2, b"png")
        settle(lambda: m.observation(image["request_id"])["text"] is not None)
        self.assertEqual(m.observation(window["request_id"])["text"], LONG)
        self.assertEqual(m.forget_since(T0 + 1), 2)
        self.assertEqual((m.observation(window["request_id"]), m.observation(image["request_id"])), (None, None))

    def test_window_turning_secure_blocks_a_pending_image(self):
        m = self.manager(FakeVision())
        _, body = m.look()
        m.text(text(CODE, "", secure_input=True))
        self.assertEqual(m.image(body["request_id"], 2, b"png"),
                         (409, {"error": "blocked", "reason": "secure_input", "status": "declined"}))

    def test_view_is_dropped_when_secure_input_turns_on_or_the_focus_moves(self):
        m = self.manager(FakeVision())
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        settle(lambda: m.view() is not None)
        self.assertEqual(m.view()["window_id"], 2)
        m.secure_input(True)
        self.assertIsNone(m.view())
        m.secure_input(False)
        self.assertIsNone(m.view())  # dropped, not hidden: it does not come back
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        settle(lambda: m.view() is not None)
        self.assertIsNotNone(m.view())  # control: a new look is shown
        self.focus = {"app": "<hidden>"}
        self.assertIsNone(m.view())
        self.focus = dict(CODE)
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        settle(lambda: m.view() is not None)
        self.focus = dict(KEYCHAIN)
        self.assertIsNone(m.view())
        self.focus = dict(CODE)
        m.text(text({**CODE, "bundle_id": "com.apple.keychainaccess"}, "x"))
        self.assertIsNone(m.view())

    def test_only_an_uploaded_image_is_charged_in_the_store(self):
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        m = CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: self.focus,
                           self.log, clock=lambda: self.now, rules=self.rules, vision=FakeVision(), budget_db=db)
        _, sent = m.look()
        self.assertEqual(m.budget.today(), {"used": 0, "reserved": 1, "released": 0, "limit": 200})
        m.image(sent["request_id"], 2, b"png")
        settle(lambda: m.result(sent["request_id"]) != "pending")
        _, failed = m.look()
        m.failure(failed["request_id"], 2, "capture_failed")
        _, cancelled = m.look()
        m.cancel(cancelled["request_id"], "stopped")
        _, withdrawn = m.look()
        m.secure_input(True)
        m.secure_input(False)
        _, expired = m.look()
        self.now += IMAGE_TTL + 1
        m.tick()
        self.assertEqual(m.failure(sent["request_id"], 2, "capture_failed"), (404, {"error": "unknown_request"}))
        self.assertEqual(m.budget.today(), {"used": 1, "reserved": 0, "released": 4, "limit": 200})

    def test_description_finished_after_a_policy_change_is_dropped(self):
        vision = GatedVision({b"png": "用户在看代码"})
        m = self.manager(vision)
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        m.secure_input(True)
        vision.gates[b"png"].set()
        m.secure_input(False)
        settle(lambda: m.view() is not None, 0.3)
        self.assertIsNone(m.view())
        self.assertEqual(m.observation(body["request_id"])["status"], "cancelled")

    def test_a_window_blacklisted_while_vision_runs_is_not_read(self):
        vision = GatedVision({b"png": "用户在看代码"})
        m = self.manager(vision)
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        # POST /blacklist without delete_existing: another instance writes the file, the manager is not told
        Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")).add("bundle_ids", CODE["bundle_id"])
        vision.gates[b"png"].set()
        settle(lambda: m.result(body["request_id"]) != "pending")
        self.assertIsNone(m.observation(body["request_id"])["text"])


HOOK, UI = "hook-token", "ui-token"


class HiddenCaptureTickTest(unittest.TestCase):
    def test_hidden_the_tick_settles_no_capture_decision_until_she_is_shown(self):
        from support import enable_plugins
        enable_plugins(self, "screen_awareness")
        with patch("socketserver.TCPServer.server_bind"), patch("socketserver.TCPServer.server_activate"):
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=0.01)
        self.addCleanup(server.server_close)
        self.addCleanup(server._stopped.set)
        ticks = []
        server.set_avatar(False, "user")
        server.capture = SimpleNamespace(share_text=True, vision=None, tick=lambda: ticks.append(1))
        server._stopped.wait(0.3)
        self.assertEqual(ticks, [])
        server.set_avatar(True, "user")
        until(self, lambda: ticks)


class RecordedMouth(ScriptedMouth):
    """Plays fake's chunks and records each stream in fake's bodies, after the capture requests before it."""

    def __init__(self, fake):
        super().__init__(Script(fake.chunks))
        self.fake = fake

    def stream(self, text, context):
        self.fake.bodies.append(("mouth", {}, {"stream": True, "context": context, "text": text}))
        yield from super().stream(text, context)


SECRET_TEXT, SECRET_TITLE = "SECRET-WINDOW-TEXT", "SECRET-TITLE"


def png(width=100, height=80, tail=b"SECRET-PIXELS"):
    return (b"\x89PNG\r\n\x1a\n" + (13).to_bytes(4, "big") + b"IHDR" + width.to_bytes(4, "big")
            + height.to_bytes(4, "big") + b"\x08\x02\x00\x00\x00" + tail)


def jpeg(width=100, height=80, marker=0xC0, tail=b"SECRET-PIXELS"):
    app0 = b"\xff\xe0" + (16).to_bytes(2, "big") + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    frame = (bytes([0xFF, marker]) + (17).to_bytes(2, "big") + b"\x08" + height.to_bytes(2, "big")
             + width.to_bytes(2, "big") + b"\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01")
    return b"\xff\xd8" + app0 + frame + tail


class CaptureServerTest(unittest.TestCase):
    """With both share flags off no model request carries window text, titles or image bytes;
    the same steps with the flags on are the control that shows the probe can see them."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        answer = {"need_image": {"value": True, "prob": 0.9}}
        # Model requests in the order they were made: (path, headers, body).
        self.fake = SimpleNamespace(text=json.dumps(answer), chunks=["[intent:explain]好。"], bodies=[])

    def start(self, share):
        from support import enable_plugins
        enable_plugins(self, "screen_awareness", "screen_reading")
        attention = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                   Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")))
        self.addCleanup(attention.close)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, mouth=RecordedMouth(self.fake), attention=attention)
        self.server.character_agent = KernelLines(self.server)
        fake = self.fake
        def reply(**options):
            fake.bodies.append(("/v1/messages", {}, options))
            return fake.text
        class FixtureSemantics:
            # Records each request in fake.bodies, so they show what capture let out.
            def run(self, purpose, instructions, evidence, *, valid=lambda:True, image=None, validate_output=None):
                if image is not None:
                    return {'value':{'description':reply(max_tokens=200, messages=[{"role": "user", "content": [
                        {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                                     "data": base64.b64encode(image).decode()}},
                        {"type": "text", "text": "describe the window"}]}]).strip()[:300]}}
                state = {**evidence['state'], **(evidence.get('private') or {})}
                data = json.loads(reply(max_tokens=1024, messages=[{"role": "user", "content": json.dumps(
                    {"state": state, "questions": evidence['questions']}, ensure_ascii=False)}]))
                return {'value':{'answers':[{"id": q["id"], **data[q["id"]]} for q in evidence['questions']]}}
        self.server.capture = build_capture(self.server.feed, attention, self.tmp.name, share)
        if share:  # as main gives capture the character agent's vision
            from character_agent.services.semantic import SemanticVision
            self.server.capture.vision = SemanticVision(FixtureSemantics())
        serve_in_thread(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, path, body):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        conn.request("POST", path, json.dumps(body).encode(),
                     {"Authorization": f"Bearer {UI}", "Content-Type": "application/json"})
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def start_with_persistent_budget(self):
        self.start(share=True)
        self.focus_code()
        manager = self.server.capture
        db = open_store(Path(self.tmp.name) / "budget.sqlite")
        self.addCleanup(db.close)
        manager.budget = Budget(manager.clock, db=db)
        return manager, db

    def test_look_does_not_publish_an_image_request_when_budget_cannot_write(self):
        manager, db = self.start_with_persistent_budget()

        def images():
            return [item["data"] for item in self.server.feed.since(0) if item["event"] == "request"
                    and item["data"]["mode"] == "image"]

        before = images()
        db.execute("PRAGMA query_only = ON")
        with self.assertRaises(sqlite3.OperationalError):
            self.server.look()
        self.assertEqual(images(), before)
        self.assertEqual(manager.budget.today()["reserved"], 0)
        db.execute("PRAGMA query_only = OFF")
        status, request = self.server.look()
        self.assertEqual(status, 202)
        self.assertEqual([item["request_id"] for item in images()[len(before):]], [request["request_id"]])
        self.assertTrue(manager.cancel(request["request_id"], "test_finished"))

    def test_look_registers_and_commits_the_budget_before_publishing(self):
        manager, _ = self.start_with_persistent_budget()
        path = Path(self.tmp.name, "budget.sqlite").resolve()
        reader = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, check_same_thread=False)
        self.addCleanup(reader.close)
        visible = []
        original_publish = self.server.feed.publish

        def publish(event, body):
            if event == "request" and body["mode"] == "image":
                ident = body["request_id"]
                state = reader.execute("SELECT state FROM capture_budget WHERE request_id=?", (ident,)).fetchone()
                visible.append((ident, state, manager.result(ident)))
            return original_publish(event, body)

        with patch.object(self.server.feed, "publish", side_effect=publish):
            status, request = self.server.look()
        self.assertEqual(status, 202)
        ident = request["request_id"]
        self.assertEqual(visible, [(ident, ("reserved",), "pending")])
        self.assertEqual(manager.budget.today()["reserved"], 1)
        manager.cancel(ident, "test_finished")
        self.assertEqual(manager.budget.today()["reserved"], 0)

    def test_budget_reservation_rolls_back_a_failed_commit(self):
        db = open_store(Path(self.tmp.name) / "budget.sqlite")
        self.addCleanup(db.close)
        budget = Budget(db=db)

        def deny_commit(action, operation, _arg, _db, _trigger):
            if action == sqlite3.SQLITE_TRANSACTION and operation == "COMMIT":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(deny_commit)
        try:
            with self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"):
                budget.reserve("failed-commit")
        finally:
            db.set_authorizer(None)
        self.assertFalse(db.in_transaction)
        self.assertEqual(budget.today()["reserved"], 0)
        budget.reserve("retry")
        self.assertEqual(budget.today()["reserved"], 1)

    def test_observation_detail_ui_only_and_policy_revocation(self):
        self.start(share=True)
        self.focus_code()
        self.server.capture.vision = FakeVision()
        status, request = self.server.look()
        self.assertEqual(status, 202)
        request_id = request["request_id"]
        self.assertEqual(self.post("/context/image", {"request_id": request_id, "window_id": 2,
            "png_base64": base64.b64encode(png()).decode()})[0], 202)
        until(self, lambda: self.server.capture.result(request_id) == "ready", timeout=10)
        self.server._assembled = (time.time(), [{"type": "view", "observation_id": request_id}])

        def get(token):
            conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            conn.request("GET", "/diag/observations/" + request_id, headers={"Authorization": "Bearer " + token})
            response = conn.getresponse(); body = json.load(response); code = response.status; conn.close()
            return code, body
        self.assertEqual(get(HOOK)[0], 401)
        code, detail = get(UI)
        self.assertEqual(code, 200)
        self.assertEqual(detail["description"], "用户在看代码")
        self.assertTrue(detail["current"])
        self.assertTrue(detail["used_in_last_turn"])
        self.assertNotIn("SECRET-PIXELS", json.dumps(detail))
        self.server.capture.vision = None  # revoked capability removes the description on the next request
        self.assertIsNone(get(UI)[1]["description"])

    def focus_code(self):
        now = time.time()
        for i in range(9):
            self.post("/context/attention", {"ts": now - 8 + i, "front": CODE, "mouse": None, "idle_s": 0.0})

    def stream_bodies(self):
        return [i for i, (_, _, body) in enumerate(self.fake.bodies) if body.get("stream")]

    def test_voice_look_waits_for_the_view_then_answers(self):
        self.start(share=True)
        self.focus_code()
        status, body = self.post("/say", {"text": "你看看这个", "source": "voice", "look": True})
        self.assertEqual((status, body.get("command")), (202, "look"))
        until(self, lambda: any(i["event"] == "request" for i in self.server.feed.since(0)), timeout=10)
        [request] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "request"]
        time.sleep(0.3)
        self.assertEqual(self.stream_bodies(), [])  # no answer before the image is in
        self.assertEqual(self.post("/context/image", {"request_id": request["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()})[0], 202)
        until(self, self.stream_bodies, timeout=10)
        [index] = self.stream_bodies()
        self.assertIn("The user's window, just looked at", json.dumps(self.fake.bodies[index][2], ensure_ascii=False))
        self.assertEqual(self.fake.bodies[index - 1][2]["messages"][0]["content"][0]["type"], "image")

    def test_voice_look_stopped_before_the_view_calls_no_model(self):
        self.start(share=True)
        self.focus_code()
        self.assertEqual(self.post("/say", {"text": "看一下", "source": "voice", "look": True})[0], 202)
        until(self, lambda: any(i["event"] == "request" for i in self.server.feed.since(0)), timeout=10)
        self.assertEqual(self.post("/say", {"text": "停下", "source": "voice"}), (200, {"command": "stop"}))
        until(self, lambda: any(i["event"] == "line" and i["data"]["final"] for i in self.server.feed.since(0)), timeout=10)
        [line] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertTrue(line["cancelled"])
        time.sleep(0.3)
        self.assertEqual(self.stream_bodies(), [])
        # Control: the lock is free, so the next line streams.
        self.assertEqual(self.post("/say", {"text": "你好"})[0], 202)
        until(self, self.stream_bodies, timeout=10)

    def requests(self):
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "request"]

    def test_hiding_her_withdraws_the_open_image_and_ocr_requests(self):
        manager, _ = self.start_with_persistent_budget()
        self.assertEqual(self.post("/context/text", text(CODE, "x" * 10)), (202, {"accepted": True}))
        [ocr] = [r for r in self.requests() if r["mode"] == "ocr"]
        _, refused = self.server.look()
        _, uploaded = self.server.look()
        self.assertEqual(manager.budget.today()["reserved"], 2)
        self.server.set_avatar(False, "user")
        self.assertEqual([manager.result(r["request_id"]) for r in (ocr, refused, uploaded)], ["cancelled"] * 3)
        self.assertEqual(manager.budget.today()["reserved"], 0)
        self.assertEqual(self.post("/context/image", {"request_id": refused["request_id"], "window_id": 2, "url_host": None,
                                                      "error": "permission_denied"}),
                         (404, {"error": "unknown_request"}))
        self.assertEqual(self.post("/context/image", {"request_id": uploaded["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()}),
                         (200, {"paused": True}))
        self.assertEqual(manager.result(uploaded["request_id"]), "cancelled")
        self.assertEqual(manager.budget.today()["used"], 0)
        self.assertIsNone(manager.view())

    def focus_on(self, window, start):
        for i in range(9):
            self.post("/context/attention", {"ts": start + i, "front": window, "mouse": None, "idle_s": 0.0})

    def test_newer_window_look_gets_only_its_own_description(self):
        self.start(share=True)
        first, second = png(tail=b"A"), png(tail=b"B")
        vision = self.server.capture.vision = GatedVision({first: "DESCRIBED-WINDOW-A", second: "DESCRIBED-WINDOW-B"})
        safari = {"window_id": 1, "app": "Safari", "bundle_id": "com.apple.Safari", "title": "新闻"}
        now = time.time()
        self.focus_on(safari, now - 8)
        self.assertEqual(self.post("/say", {"text": "看一下", "source": "voice", "look": True})[0], 202)
        until(self, lambda: len(self.requests()) == 1, timeout=10)
        self.focus_on(CODE, now + 1)
        self.assertEqual(self.post("/say", {"text": "看一下", "source": "voice", "look": True})[0], 202)
        until(self, lambda: len(self.requests()) == 2, timeout=10)
        a, b = self.requests()
        self.assertEqual((a["window_id"], b["window_id"]), (1, 2))
        for request, window_id, image in ((b, 2, second), (a, 1, first)):
            self.assertEqual(self.post("/context/image", {"request_id": request["request_id"], "window_id": window_id,
                                                          "png_base64": base64.b64encode(image).decode()})[0], 202)
        vision.gates[second].set()
        vision.gates[first].set()
        until(self, self.stream_bodies, timeout=10)
        [index] = self.stream_bodies()
        sent = json.dumps(self.fake.bodies[index][2], ensure_ascii=False)
        self.assertIn("The user's window, just looked at: DESCRIBED-WINDOW-B", sent)
        self.assertNotIn("DESCRIBED-WINDOW-A", sent)

    def test_say_with_look_waits_for_the_view_then_answers(self):
        self.start(share=True)
        self.focus_code()
        status, body = self.post("/say", {"text": "这个报错是什么意思", "look": True})
        self.assertEqual((status, body.get("command")), (202, "look"))
        until(self, lambda: len(self.requests()) == 1, timeout=10)
        [request] = self.requests()
        time.sleep(0.3)
        self.assertEqual(self.stream_bodies(), [])  # no answer before the image is in
        self.assertEqual(self.post("/context/image", {"request_id": request["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()})[0], 202)
        until(self, self.stream_bodies, timeout=10)
        [index] = self.stream_bodies()
        self.assertIn("The user's window, just looked at", json.dumps(self.fake.bodies[index][2], ensure_ascii=False))

    def test_say_without_look_asks_for_no_image(self):
        self.start(share=True)
        self.focus_code()
        status, body = self.post("/say", {"text": "这个报错是什么意思"})
        self.assertEqual(status, 202)
        self.assertNotIn("command", body)
        until(self, self.stream_bodies, timeout=10)
        self.assertEqual(self.requests(), [])

    def test_image_and_text_validation(self):
        self.start(share=True)
        self.assertEqual(self.post("/context/text", {**text(CODE, "x"), "source": "screen"})[0], 400)
        self.assertEqual(self.post("/context/text", {**text(CODE, "x"), "window_id": True})[0], 400)
        self.assertEqual(self.post("/context/text", {**text(CODE, "x"), "incognito": "yes"})[0], 400)
        for host in (5, "https://github.com/x"):
            self.assertEqual(self.post("/context/text", text(CODE, "x", url_host=host))[0], 400)
            self.assertEqual(self.post("/context/image", {"request_id": "r", "window_id": 2, "url_host": host,
                                                          "png_base64": base64.b64encode(png()).decode()})[0], 400)
        self.assertEqual(self.post("/context/text", text(CODE, "x", url_host="icbc.com.cn")),
                         (202, {"accepted": False, "reason": "blacklisted"}))
        self.assertEqual(self.post("/context/text", text(CODE, "x", incognito=True)),
                         (202, {"accepted": False, "reason": "incognito"}))
        self.assertEqual(self.post("/context/text", text(CODE, "字" * 20000))[0], 202)
        self.assertEqual(self.post("/context/text", text(CODE, "x" * (WINDOW_TEXT_MAX+1)))[0], 400)
        for ratio in (-0.1, 1.5, "0.5", True, None):
            self.assertEqual(self.post("/context/text", text(CODE, "x", text_area_ratio=ratio, window_area=1000))[0], 400)
        for area in (0, -1, "1000", True, None):
            self.assertEqual(self.post("/context/text", text(CODE, "x", text_area_ratio=0.5, window_area=area))[0], 400)
        self.assertEqual(self.post("/context/text", text(CODE, "x", text_area_ratio=0.5))[0], 400)
        self.assertEqual(self.post("/context/text", text(CODE, "x", window_area=1000))[0], 400)
        for ratio in (0, 0.5, 1):
            self.assertEqual(self.post("/context/text", text(CODE, "x", text_area_ratio=ratio, window_area=1000))[0], 202)
        image = lambda data: {"request_id": "r", "window_id": 2, "png_base64": base64.b64encode(data).decode()}
        self.assertEqual(self.post("/context/image", image(b"GIF89a" + b"0" * 30)), (400, {"error": "invalid_payload"}))
        self.assertEqual(self.post("/context/image", {**image(png()), "png_base64": "%%%"})[0], 400)
        self.assertEqual(self.post("/context/image", image(png(width=16385))), (413, {"error": "too_large"}))
        self.assertEqual(self.post("/context/image", image(png(width=1280))), (404, {"error": "unknown_request"}))
        beat = {"ts": time.time(), "front": CODE, "mouse": None, "idle_s": 0.0}
        self.assertEqual(self.post("/context/attention", {**beat, "secure_input": True})[0], 200)
        self.assertEqual(self.post("/context/text", text(CODE, "x")), (202, {"accepted": False, "reason": "secure_input"}))
        self.assertEqual(self.post("/context/attention", {**beat, "secure_input": False})[0], 200)
        self.assertEqual(self.post("/context/text", text(CODE, "x")), (202, {"accepted": True}))
        self.server.capture = None
        self.assertEqual(self.post("/context/text", text(CODE, "x")), (503, {"error": "no_attention"}))

    def test_a_jpeg_answers_an_image_request_and_is_checked_like_a_png(self):
        self.start(share=True)
        self.focus_code()
        self.server.capture.vision = vision = FakeVision()
        status, request = self.server.look()
        self.assertEqual(status, 202)
        encode = lambda data: base64.b64encode(data).decode()
        image = lambda **fields: {"request_id": request["request_id"], "window_id": 2, **fields}
        invalid = (400, {"error": "invalid_payload"})
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(jpeg()), png_base64=encode(png()))), invalid)
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(png()))), invalid)
        self.assertEqual(self.post("/context/image", image(png_base64=encode(jpeg()))), invalid)
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(b"\xff\xd8\xff\xda" + b"0" * 30))), invalid)
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(jpeg()[:-30]))), invalid)
        self.assertEqual(self.post("/context/image", image(jpeg_base64=5)),
                         (400, {"error": "invalid_payload", "path": "jpeg_base64"}))
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(jpeg(width=16385)))), (413, {"error": "too_large"}))
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(jpeg(9000, 8000, marker=0xC2)))),
                         (413, {"error": "too_large"}))
        self.assertEqual(self.post("/context/image", image(jpeg_base64=encode(jpeg(1280, 720, marker=0xC2)))),
                         (202, {"accepted": True, "request_id": request["request_id"], "status": "pending"}))
        until(self, lambda: self.server.capture.result(request["request_id"]) == "ready", timeout=10)
        self.assertEqual(vision.images, [jpeg(1280, 720, marker=0xC2)])


if __name__ == "__main__":
    unittest.main()
