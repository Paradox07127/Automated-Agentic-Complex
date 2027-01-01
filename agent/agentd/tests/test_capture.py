import base64
import json
from pathlib import Path
import random
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.activity import assemble, snapshot  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import (HOOK, UI, KernelLines, Script, ScriptedMouth, budget_store, enable_plugins, give_stores, open_timeline, request,  # noqa: E402
                     serve_in_thread, until)
from observation.capture import PICTURE_REPEAT, Budget, CaptureManager
from character.feed import Feed  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402

T0 = 1792300000.0
CODE = {"window_id": 2, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "server.py"}
KEYCHAIN = {"window_id": 9, "app": "Keychain Access", "bundle_id": "com.apple.keychainaccess", "title": "login"}
LONG = "def main():\n" * 40


def text(window, body, source="ax", **extra):
    return {**window, "text": body, "source": source, "secure_input": False, "request_id": None, **extra}




class FakeVision:
    def __init__(self, meanwhile=lambda: None):
        self.images, self.meanwhile = [], meanwhile

    def describe(self, png, valid):
        self.images.append(png)
        self.meanwhile()
        return "用户在看代码"


class BudgetStoreTest(unittest.TestCase):
    """In the shared store a reservation ends sent or released once, and a restart keeps the day."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0

    def budget(self):
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        return Budget(db, lambda: self.now)

    @patch("observation.capture.PER_DAY", 3)
    def test_restart_keeps_the_day(self):
        budget = self.budget()
        for request_id in ("a", "b", "c", "d"):
            budget.reserve(request_id, True)
            self.now += 1
        budget.sent("a")
        budget.sent("b")
        budget.release("c")
        budget.sent("d")
        self.assertEqual((budget.check(), budget.check(look=True)), ("daily_cap", "daily_cap"))
        before = budget.today()
        restarted = self.budget()
        self.assertEqual((restarted.check(), restarted.check(look=True)), ("daily_cap", "daily_cap"))
        self.assertEqual(restarted.today(), before)
        self.assertEqual(before, {"used": 3, "reserved": 0, "released": 1, "limit": 3})


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.feed = Feed()
        self.focus = dict(CODE)

    def manager(self, vision=None):
        return CaptureManager(self.feed, Blacklist(Path(self.tmp.name) / "blacklist.json"), lambda: self.focus,
                              budget_store(self), clock=lambda: self.now, vision=vision, share_text=True)

    def requests(self):
        return [i["data"] for i in self.feed.since(0) if i["event"] == "request"]

    def test_local_rules_readable_text_and_one_image_per_unreadable_document(self):
        m = self.manager(FakeVision())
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

    def test_a_window_that_shows_little_text_for_its_size_gets_a_picture_once_it_has_the_focus(self):
        for name, extra, asked in (("text", {}, 0), ("canvas", {"text_area_ratio": 0.2, "window_area": 800 * 600}, 1),
                                   ("palette", {"text_area_ratio": 0.2, "window_area": 200 * 600}, 0)):
            with self.subTest(name):
                self.feed, self.focus = Feed(), dict(KEYCHAIN)
                m = self.manager(FakeVision())
                m.text(text(CODE, LONG, **extra))
                m.tick()
                self.assertEqual(self.requests(), [])
                self.focus = dict(CODE)
                m.tick()
                self.assertEqual([r["mode"] for r in self.requests()], ["image"] * asked)

    def test_long_ocr_does_not_hide_low_text_coverage(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, "Tools", text_area_ratio=0.1, window_area=1200 * 800))
        [ocr] = self.requests()
        m.text(text(CODE, "sidebar " * 40, "ocr", request_id=ocr["request_id"]))
        self.assertEqual([r["mode"] for r in self.requests()], ["ocr", "image"])

    def test_empty_ocr_keeps_the_dialog_and_its_record(self):
        m = self.manager(FakeVision())
        dialog = "There are unsaved changes."
        m.text(text(CODE, dialog))
        m.recorded(2, dialog, 17)
        [ocr] = self.requests()
        m.text(text(CODE, "", "ocr", request_id=ocr["request_id"]))
        self.assertEqual(self.requests()[-1]["mode"], "image")
        self.assertEqual((m.window_text()["text"], m.window_text()["record"]), (dialog, 17))

    def test_a_window_whose_ocr_fails_gets_its_picture_at_the_next_tick(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, "x" * 100))
        [ocr] = self.requests()
        m.tick()
        self.assertEqual(len(self.requests()), 1)
        m.failure(ocr["request_id"], 2, "capture_failed")
        m.tick()
        self.assertEqual([r["mode"] for r in self.requests()], ["ocr", "image"])

    def test_a_window_privacy_hides_gives_no_text_and_no_image(self):
        for reason, change in (("blacklisted", {"bundle_id": KEYCHAIN["bundle_id"]}),
                               ("blacklisted", {"url_host": "mybank.icbc.com.cn"}),
                               ("secure_input", {"secure_input": True}), ("incognito", {"incognito": True})):
            with self.subTest(change):
                self.feed, refused = Feed(), (409, {"error": "blocked", "reason": reason, "status": "declined"})
                m = self.manager(FakeVision())
                _, body = m.look()
                self.assertEqual(m.text({**text(CODE, ""), **change}), {"accepted": False, "reason": reason})
                self.assertEqual(m.image(body["request_id"], 2, b"png"), refused)
                self.now += 3600
                if "url_host" not in change:
                    self.assertEqual(m.look(), refused)
                m.tick()
                self.assertEqual(len(self.requests()), 1)

    def test_a_look_at_a_hidden_window_or_an_image_of_a_blacklisted_host_is_refused(self):
        m = self.manager(FakeVision())
        refused = (409, {"error": "blocked", "reason": "blacklisted", "status": "declined"})
        for host, answered in (("mybank.icbc.com.cn", 409), ("github.com", 202)):
            _, body = m.look()
            self.assertEqual(m.image(body["request_id"], 2, b"png", url_host=host)[0], answered)
        self.focus = {"app": "<hidden>"}
        self.assertEqual(m.look(), refused)

    def test_secure_input_heartbeat_blocks_everything_until_cleared(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, ""))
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

    def test_without_vision_no_image_is_ever_requested(self):
        m = self.manager()
        m.text(text(CODE, ""))
        self.assertEqual(self.requests(), [])
        self.assertEqual(m.look(), (409, {"error": "vision_off", "status": "unavailable"}))
        self.assertEqual(m.image("nope", 2, b"png"), (404, {"error": "unknown_request"}))

    def test_a_judged_image_needs_background_screenshots_and_a_look_needs_attached_ones(self):
        kinds = ("window_text", "screenshots", "background_screenshots")
        for on, judged, looked in (("screenshots", 0, 202), ("background_screenshots", 1, 409)):
            with self.subTest(on):
                self.feed = Feed()
                m = self.manager(FakeVision())
                m.consent = lambda on=on: ({k: k == on for k in kinds}, 0)
                m.text(text(CODE, ""))
                self.assertEqual(len(self.requests()), judged)
                self.now += 60
                self.assertEqual(m.look()[0], looked)

    NOTES = {"window_id": 77, "app": "Notes", "bundle_id": "com.apple.Notes", "title": "清单"}

    def test_named_text_retries_as_an_image_without_a_focus(self):
        self.focus = None
        m = self.manager(FakeVision())
        for error in ("ax_empty", "ax_unavailable"):
            with self.subTest(error):
                _, asked = m.look(77, named=self.NOTES, one_shot=True)
                m.failure(asked["request_id"], 77, error)
                retry = m.image_after_text(asked["request_id"], paused=False)
                self.assertIsNotNone(retry)
                self.assertEqual(m.observation(retry)["app"], "Notes")
                m.image(retry, 77, b"png")
                self.assertEqual(m.picture(retry), (b"png", None))
                self.assertNotIn(retry, [r["request_id"] for r in m.observations_snapshot()])

    def test_one_shot_results_belong_only_to_the_waiting_line(self):
        for mode in ("text", "image"):
            for late in (False, True):
                with self.subTest(mode=mode, late=late):
                    vision = FakeVision()
                    m = self.manager(vision)
                    _, asked = m.look(2, mode, named=CODE, one_shot=True)
                    ident = asked["request_id"]
                    if mode == "text":
                        if late:
                            m.leave(ident)
                        m.text(text(CODE, "BUILD FAILED", request_id=ident))
                    else:
                        m.image(ident, 2, b"png")
                        if late:
                            vision.meanwhile = lambda: m.leave(ident)
                        m.describe(ident, lambda: True)
                    if not late:
                        self.assertTrue(m.observation(ident)["text"])
                        self.assertEqual(m.observations_snapshot(), [])
                        m.leave(ident)
                    self.now += 80
                    self.assertIsNone(m.observation(ident)["text"])
                    self.assertEqual(m.observations_snapshot(), [])

    def test_withdraw_forgets_general_reads_but_keeps_the_named_answer(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, "Tools"))
        [ocr] = self.requests()
        m.text(text(CODE, LONG, "ocr", request_id=ocr["request_id"]))
        _, look = m.look()
        m.image(look["request_id"], 2, b"png")
        self.assertTrue(m.describe(look["request_id"], lambda: True))
        _, named = m.look(77, named=self.NOTES)
        m.withdraw("quiet")
        m.text(text(self.NOTES, "my list", request_id=named["request_id"]))
        self.assertEqual(m.observation(named["request_id"])["text"], "my list")
        self.assertEqual((m.window_text(), m.view(), m.observation(look["request_id"])["text"]), (None, None, None))
        m.text(text(CODE, "Tools"))
        self.assertEqual(m.window_text()["text"], "Tools")

    def test_a_previous_documents_look_cannot_report_a_failure(self):
        m = self.manager()
        _, asked = m.look(2, named=CODE)
        m.text(text(CODE, "BUILD FAILED" + LONG, request_id=asked["request_id"]))
        m.leave(asked["request_id"])
        for title, failed in (("server.py", True), ("notes.py", False)):
            self.focus = {**CODE, "title": title, "since": self.now}
            scene = snapshot({"focus": self.focus}, self.now, None, m.window_text(), m, None)
            self.assertEqual(assemble(scene, {"doing": "coding", "why": "window"})["failed"], failed)

    def test_switching_documents_invalidates_text_and_view(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, LONG))
        _, asked = m.look()
        m.image(asked["request_id"], 2, b"png")
        self.assertTrue(m.describe(asked["request_id"], lambda: True))
        self.focus = {**CODE, "title": "⠹ (3) " + CODE["title"] + " 12% 1:02"}
        self.assertIsNotNone(m.view())
        self.assertEqual(m.window_text()["text"], LONG)
        self.focus = {**CODE, "title": "notes.py"}
        self.assertEqual((m.view(), m.window_text()), (None, None))
        self.focus = CODE
        self.assertEqual((m.window_text(), m.view()), (None, None))

    def test_documents_named_by_their_year_are_two_and_a_long_title_is_one(self):
        m = self.manager(FakeVision())
        for title, focus, kept in (("Report 2025.pdf", "Report 2026.pdf", False), ("Report 2025.pdf", "Report 2025.pdf", True),
                                   ("a b" * 100, ("a b" * 100)[:256], True)):
            with self.subTest(title[:20], focus=focus[:20]):
                self.focus = {**CODE, "title": title[:256]}
                m.text(text({**CODE, "title": title}, LONG))
                self.focus = {**CODE, "title": focus}
                self.assertEqual(m.window_text() is not None, kept)

    def test_a_look_and_its_description_are_gone_after_a_password_field_or_a_deletion(self):
        for name, change in (("secure", lambda m: (m.secure_input(True), m.secure_input(False))),
                             ("deleted", lambda m: m.forget_since(T0 + 1)), ("view", lambda m: m.forget_view()),
                             ("hidden", lambda m: m.withdraw("paused"))):
            for described in (False, True):
                with self.subTest(name, described=described):
                    self.now, vision = T0, FakeVision()
                    m = self.manager(vision)
                    _, body = m.look()
                    self.now += 2
                    m.image(body["request_id"], 2, b"png")
                    if described:
                        vision.meanwhile = lambda: change(m)
                    else:
                        change(m)
                    self.assertEqual((m.describe(body["request_id"], lambda: True), m.picture(body["request_id"]), m.view()), (None,) * 3)
                    self.assertEqual(vision.images, [b"png"] * described)
                    self.assertIsNone((m.observation(body["request_id"]) or {"text": None})["text"])

    def test_nothing_begun_before_a_cancel_delete_password_field_or_hidden_document_is_kept_after_it(self):
        """Any interleaving of texts, cancels, deletions, password fields, hidden or switched documents and uploads: no
        text asked for before one of those is accepted after it, window_text() is a text of the document it names, and no
        upload under way across a deletion or a password field is stored."""
        ops = ("text", "text", "text", "ask", "cancel", "secure", "delete", "hide", "switch", "upload")
        SEEDS, STEPS = range(25), 40
        for seed in SEEDS:
            rng, steps, self.now, self.feed = random.Random(seed), [], T0, Feed()
            Path(self.tmp.name, "blacklist.json").unlink(missing_ok=True)
            m = self.manager(FakeVision())
            safari, docs = {"window_id": 5, "app": "Safari", "bundle_id": "com.apple.Safari"}, iter(range(1000))
            self.focus, asked, whole = {**safari, "title": f"doc{next(docs)}"}, None, {}  # whole: text -> its title

            def revoke(kind):
                if kind == "secure":
                    m.secure_input(True)
                    m.secure_input(False)
                else:
                    m.forget_since(T0)
                whole.clear()
                if asked:
                    asked["revoked"] = True

            def on_image(window_id, request_id, image, meta, *, consent, capture_valid):
                if revoking:
                    revoke(revoking)
                stored.append((revoking, capture_valid()))
                return "frame" if capture_valid() else None
            m.on_image = on_image

            def send(asked):
                content = f"<{self.now}>" + "x" * 250
                accepted = m.text(text(self.focus, content, request_id=asked and asked["request"]))["accepted"]
                self.assertFalse(accepted and asked and asked["revoked"], f"seed {seed}: {steps}")
                if accepted:
                    whole[content] = self.focus["title"]
            for _ in range(STEPS):
                op = rng.choice(ops)
                steps.append(op)
                self.now += 1
                if op == "ask":
                    # Refused while the window's last known document is hidden.
                    request = m.look(window_id=5)[1].get("request_id")
                    asked = request and {"request": request, "revoked": False}
                elif op == "text":
                    send(asked)
                    asked = None
                elif op == "cancel" and asked:
                    m.cancel(asked["request"], "turn_stopped")
                    asked["revoked"] = True
                elif op in ("secure", "delete"):
                    if op == "secure" and rng.random() < 0.5:  # a text comes while the password field is up
                        m.secure_input(True)
                        send({"request": None, "revoked": True})
                    revoke(op)
                elif op in ("hide", "switch"):
                    if op == "hide":
                        hides = lambda meta, title=self.focus["title"]: meta.get("title") == title  # noqa: E731
                        Blacklist(Path(self.tmp.name) / "blacklist.json").add(
                            "titles", f"^{self.focus['title']}$")
                        m.forget_hidden(hides)
                    self.focus, asked = {**safari, "title": f"doc{next(docs)}"}, None
                elif op == "upload":
                    _, body = m.look()
                    revoking, stored = rng.choice((None, "secure", "delete")), []
                    if "request_id" in body:
                        m.image(body["request_id"], 5, b"png")
                        self.assertEqual(stored, [(revoking, revoking is None)], f"seed {seed}: {steps}")
                shown = m.window_text()
                self.assertTrue(shown is None or whole.get(shown["text"]) == shown["title"], f"seed {seed}: {steps}")

    def test_a_look_is_over_once_its_picture_came_which_is_taken_once_whether_or_not_its_frame_is_stored(self):
        for frame in ("frame", None):
            with self.subTest(frame=frame):
                vision, stored = FakeVision(), []
                m = self.manager(vision)
                m.on_image = lambda *args, **kwargs: stored.append(args[2]) or frame
                _, body = m.look()
                self.assertEqual(m.image(body["request_id"], 2, b"png")[0], 202)
                self.assertEqual((m.result(body["request_id"]), stored, vision.images), ("ready", [b"png"], []))
                self.assertEqual((m.view()["observation_id"], m.view()["text"]), (frame, None))
                self.assertEqual([m.picture(body["request_id"]) for _ in range(2)], [(b"png", frame), None])
                self.assertEqual((m.budget.today()["used"], m.budget.today()["reserved"]), (1, 0))

    def test_no_picture_is_held_for_a_line_that_no_longer_waits(self):
        for came_first in (True, False):
            with self.subTest(came_first=came_first):
                m = self.manager(FakeVision())
                _, body = m.look()
                steps = [lambda: m.image(body["request_id"], 2, b"png", keep=False), lambda: m.leave(body["request_id"])]
                for step in steps if came_first else reversed(steps):
                    step()
                self.assertEqual((m.result(body["request_id"]), m.picture(body["request_id"]), m.view()), ("ready", None, None))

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

    def test_forget_since_drops_what_was_asked_for_or_answered_after_it(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, "x" * 10))
        [early] = list(m.observations)
        _, window = m.look(window_id=77)
        _, image = m.look()
        self.now += 2
        m.text(text(self.NOTES, LONG, request_id=window["request_id"]))
        m.text(text(CODE, LONG))
        m.image(image["request_id"], 2, b"png")
        self.assertIsNotNone(m.view())
        _, late = m.look()
        self.assertEqual(m.forget_since(T0 + 1), 3)
        self.assertEqual([m.observation(r["request_id"]) for r in (window, image, late)], [None] * 3)
        self.assertEqual((m.view(), m.window_text()), (None, None))
        self.assertIsNotNone(m.observation(early))

    def test_a_window_in_front_keeps_its_pictures_after_a_deletion_and_after_a_day_of_the_same_text(self):
        def pictured():
            m.tick()
            return [m.image(r["request_id"], CODE["window_id"], b"png")[0] for r in self.requests()].count(202)

        for name, wait in (("deletion", 10), ("day", 86400)):
            with self.subTest(name):
                self.feed = Feed()
                m = self.manager(FakeVision())
                m.on_image = Mock(return_value="picture")
                m.text(text(CODE, LONG, text_area_ratio=0.2, window_area=800 * 600))
                self.assertEqual(pictured(), 1)
                self.now += wait
                pictured()
                if name == "deletion":
                    m.forget_since(T0)
                m.text(text(self.NOTES, LONG))
                self.now += PICTURE_REPEAT
                self.assertEqual(pictured(), 1)

    def test_a_text_that_comes_back_still_counts_what_ocr_read_for_it(self):
        m = self.manager(FakeVision())
        m.text(text(CODE, "x" * 50))
        [ocr] = self.requests()
        m.text(text(CODE, LONG, "ocr", request_id=ocr["request_id"]))
        m.text(text(CODE, LONG))
        m.text(text(CODE, "x" * 50))
        self.assertEqual([r["mode"] for r in self.requests()], ["ocr"])
        for title in ("another.py", CODE["title"]):  # a tab and back
            self.focus = {**CODE, "title": title}
            m.text(text(self.focus, LONG if title == "another.py" else "x" * 50))
        self.assertEqual([r["mode"] for r in self.requests()], ["ocr"])

    def test_a_revocation_saved_together_with_a_grant_ends_what_came_before_it(self):
        m = self.manager(FakeVision())
        scope = [{"window_text": True, "screenshots": False, "background_screenshots": False}, 0]
        m.consent = lambda: tuple(scope)
        m.text(text(CODE, LONG))
        self.assertIsNotNone(m.window_text())
        scope[:] = {**scope[0], "screenshots": True}, 0
        self.assertIsNotNone(m.window_text(), "a grant alone keeps it")
        scope[:] = {**scope[0], "background_screenshots": True}, 1
        self.assertIsNone(m.window_text())

    def test_a_background_picture_that_could_not_be_stored_gives_its_place_back_whatever_failed(self):
        for error in (sqlite3.OperationalError("disk I/O error"), OSError(28, "No space left on device")):
            with self.subTest(type(error).__name__):
                self.feed = Feed()
                m = self.manager(FakeVision())
                m.on_image = Mock(side_effect=error)
                m.text(text(CODE, ""))
                [request] = [r for r in self.requests() if r["mode"] == "image"]
                with self.assertRaises(type(error)):
                    m.image(request["request_id"], CODE["window_id"], b"png")
                self.assertEqual(m.observation(request["request_id"])["status"], "failed")
                self.assertEqual(m.budget.today()["reserved"], 0)

    def test_view_is_dropped_when_the_focus_moves(self):
        m = self.manager(FakeVision())
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        self.assertEqual(m.view()["window_id"], 2)
        self.focus = {"app": "<hidden>"}
        self.assertIsNone(m.view())
        self.focus = dict(CODE)
        _, body = m.look()
        m.image(body["request_id"], 2, b"png")
        self.focus = dict(KEYCHAIN)
        self.assertIsNone(m.view())
        self.focus = dict(CODE)
        m.text(text({**CODE, "bundle_id": "com.apple.keychainaccess"}, "x"))
        self.assertIsNone(m.view())


def png(width=100, height=80, tail=b"SECRET-PIXELS"):
    return (b"\x89PNG\r\n\x1a\n" + (13).to_bytes(4, "big") + b"IHDR" + width.to_bytes(4, "big")
            + height.to_bytes(4, "big") + b"\x08\x02\x00\x00\x00" + tail)


def jpeg(width=100, height=80, marker=0xC0, tail=b"SECRET-PIXELS"):
    app0 = b"\xff\xe0" + (16).to_bytes(2, "big") + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    frame = (bytes([0xFF, marker]) + (17).to_bytes(2, "big") + b"\x08" + height.to_bytes(2, "big")
             + width.to_bytes(2, "big") + b"\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01")
    return b"\xff\xd8" + app0 + frame + tail


class CaptureServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        enable_plugins(self, "screen_awareness", "screen_reading")
        attention = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                   Blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.addCleanup(attention.close)
        self.script = Script(["[intent:explain]好。"])
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, mouth=ScriptedMouth(self.script), attention=attention)
        give_stores(self, self.server)
        self.server.character_agent = KernelLines(self.server)
        self.server.capture = build_capture(self.server.feed, attention, self.tmp.name, True, budget_store(self))
        self.server.capture.vision = self.vision = FakeVision()
        serve_in_thread(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        now = time.time()
        for i in range(9):
            self.post("/user/coarse", {"ts": now - 8 + i, "idle_s": 0.0, "window": {"front": CODE, "mouse": None}})

    def post(self, path, body):
        return request(self, "POST", path, body)

    def requests(self):
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "request"]

    def test_voice_look_waits_for_the_view_then_answers(self):
        status, body = self.post("/say", {"text": "你看看这个", "source": "voice", "look": True})
        self.assertEqual((status, body.get("command")), (202, "look"))
        until(self, self.requests, timeout=10)
        [asked] = self.requests()
        time.sleep(0.3)
        self.assertEqual(self.script.calls, [])  # no answer before the image is in
        self.assertEqual(self.post("/context/image", {"request_id": asked["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()})[0], 202)
        until(self, lambda: self.script.calls, timeout=10)
        self.assertEqual(self.vision.images, [png()])
        self.assertIn("The user's window, just looked at", json.dumps(self.script.calls[0][1], ensure_ascii=False))

    def test_a_picture_that_comes_after_the_line_went_on_without_it_is_held_for_nobody(self):
        with patch("daemon.line.LOOK_WAIT", 0.05):
            self.post("/say", {"text": "你看看这个", "source": "voice", "look": True})
            until(self, lambda: any(i["event"] == "line" and i["data"]["final"] for i in self.server.feed.since(0)), timeout=10)
        self.assertIn("(reason: timeout)", json.dumps(self.script.calls[0][1]))
        until(self, lambda: not self.server._live_lines, timeout=10)
        [asked] = self.requests()
        self.assertEqual(self.post("/context/image", {"request_id": asked["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()})[0], 202)
        self.assertEqual((self.server.capture.result(asked["request_id"]), self.server.capture.picture(asked["request_id"])), ("ready", None))

    def test_voice_look_stopped_before_the_view_calls_no_model(self):
        self.assertEqual(self.post("/say", {"text": "看一下", "source": "voice", "look": True})[0], 202)
        until(self, self.requests, timeout=10)
        self.assertEqual(self.post("/say", {"text": "停下", "source": "voice"}), (200, {"command": "stop"}))
        until(self, lambda: any(i["event"] == "line" and i["data"]["final"] for i in self.server.feed.since(0)), timeout=10)
        [line] = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertTrue(line["cancelled"])
        time.sleep(0.3)
        self.assertEqual(self.script.calls, [])
        # Control: the lock is free, so the next line streams, and without look it asks for no image.
        asked = len(self.requests())
        self.assertEqual(self.post("/say", {"text": "这个报错是什么意思"})[0], 202)
        until(self, lambda: self.script.calls, timeout=10)
        self.assertEqual(len(self.requests()), asked)

    def test_hiding_her_withdraws_the_open_image_and_ocr_requests(self):
        manager = self.server.capture
        self.assertEqual(self.post("/context/text", text(CODE, "x" * 10)), (202, {"accepted": True}))
        [ocr] = [r for r in self.requests() if r["mode"] == "ocr"]
        _, looked = self.server.look()
        self.assertEqual(manager.budget.today()["reserved"], 1)
        self.server.set_avatar(False, "user")
        self.assertEqual([manager.result(r["request_id"]) for r in (ocr, looked)], ["cancelled"] * 2)
        self.assertEqual(self.post("/context/image", {"request_id": looked["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()}),
                         (200, {"paused": True}))
        self.assertEqual((manager.budget.today()["reserved"], manager.budget.today()["used"]), (0, 0))
        self.assertEqual((self.vision.images, manager.view()), ([], None))

    def test_a_pause_still_reads_the_window_the_user_names_and_keeps_nothing_of_it(self):
        kept = []
        self.server.capture.on_image = lambda *args, **options: kept.append(args)
        timeline = open_timeline(self, Path(self.tmp.name) / "timeline.sqlite", self.server.capture.blacklist, self.server)
        stored = lambda: timeline.db.execute("SELECT tree_text FROM timeline").fetchall()  # noqa: E731
        window = {"window_id": 9, "app": "Chrome", "bundle_id": "com.google.Chrome", "title": "Docs"}
        self.assertEqual(self.server.look(window=window, image=False)[0], 202)  # open when the pause begins
        self.server.set_quiet_until(time.time() + 600)
        first = self.requests()[-1]
        text = {**window, "text": "窗口里的字", "source": "ax"}
        self.assertEqual(self.post("/context/text", text), (200, {"paused": True}))
        self.assertEqual(self.post("/context/text", {**text, "request_id": first["request_id"]}), (202, {"accepted": True}))
        self.assertEqual(self.server.capture.observation(first["request_id"])["text"], "窗口里的字")
        status, asked = self.server.look(window=window)
        self.assertEqual(status, 202, asked)
        picture = {"window_id": 9, "png_base64": base64.b64encode(png()).decode()}
        self.assertEqual(self.post("/context/image", {**picture, "request_id": asked["request_id"]})[0], 202)
        self.assertEqual(self.server.capture.picture(asked["request_id"]), (png(), None))
        self.assertEqual((kept, stored(), self.server.capture.view(), self.server.capture.window_text()), ([], [], None, None))
        self.assertEqual(self.post("/context/image", {**picture, "request_id": "other"}), (200, {"paused": True}))
        self.assertEqual(self.server.look()[0], 409)
        _, picture_once = self.server.look(window=CODE)
        _, text_once = self.server.look(window=CODE, image=False)
        self.server.set_quiet_until(None)
        self.assertEqual(self.post("/context/image", {**picture, "window_id": 2, "request_id": picture_once["request_id"]})[0], 202)
        self.assertEqual(self.post("/context/text", {**text, **CODE, "request_id": text_once["request_id"]}), (202, {"accepted": True}))
        self.assertEqual(self.server.capture.picture(picture_once["request_id"]), (png(), None))
        self.assertIn("窗口里的字", self.server._attention_context(look=text_once["request_id"]))
        self.assertNotIn("窗口里的字", self.server._attention_context())
        self.assertEqual((kept, stored()), ([], []))
        self.assertEqual(self.post("/context/text", text), (202, {"accepted": True}))
        self.assertEqual(stored(), [("窗口里的字",)])
        self.assertEqual(self.server.capture.windows[9]["record"], 1)

    def test_at_the_card_table_a_look_the_user_asks_for_is_read_and_nothing_of_the_screen_is_kept(self):
        kept, capture = [], self.server.capture
        capture.on_image = lambda *args, **options: kept.append(args)
        timeline = open_timeline(self, Path(self.tmp.name) / "timeline.sqlite", capture.blacklist, self.server)
        window = {"window_id": 9, "app": "Chrome", "bundle_id": "com.google.Chrome", "title": "Docs"}
        beat = {"idle_s": 0.0, "window": {"front": {**CODE, "title": "secret.py"}, "mouse": None}}
        with patch.object(self.server.spatial, "at_table", return_value=True):
            status, answer = self.post("/user/coarse", {"ts": time.time(), **beat})
            self.assertEqual((status, answer["presence"], answer["paused"]), (200, "present", True))
            _, asked = self.server.look(window=window, image=False)
            self.assertEqual(self.post("/context/text", {**window, "text": "窗口里的字", "source": "ax", "request_id": asked["request_id"]}),
                             (202, {"accepted": True}))
            self.assertEqual(capture.observation(asked["request_id"])["text"], "窗口里的字")
            _, asked = self.server.look()
            self.assertEqual(self.post("/context/image", {"window_id": 2, "png_base64": base64.b64encode(png()).decode(),
                                                          "request_id": asked["request_id"]})[0], 202)
            self.assertEqual(capture.picture(asked["request_id"]), (png(), None))
            _, late = self.server.look(window=window, image=False)
            _, late_picture = self.server.look()
        self.assertEqual(self.post("/context/text", {**window, "text": "窗口里的字", "source": "ax", "request_id": late["request_id"]})[0], 202)
        self.assertEqual(self.post("/context/image", {"window_id": 2, "png_base64": base64.b64encode(png()).decode(),
                                                      "request_id": late_picture["request_id"]})[0], 202)
        self.assertEqual((kept, timeline.db.execute("SELECT tree_text FROM timeline").fetchall(), capture.window_text()), ([], [], None))
        self.assertNotIn("secret.py", json.dumps(self.server.attention.focus() or {}))
        self.assertFalse(self.post("/user/coarse", {"ts": time.time(), **beat})[1]["paused"])

    def test_a_single_read_stays_single_when_text_is_empty_and_a_picture_answers_instead(self):
        self.server.set_avatar(False, "user")
        self.assertEqual(self.post("/say", {"text": "这个按钮做什么", "look_window": CODE})[0], 202)
        [asked] = until(self, self.requests)
        self.server.set_avatar(True, "user")
        self.assertEqual(self.post("/context/image", {"request_id": asked["request_id"], "window_id": 2, "error": "ax_empty"})[0], 200)
        picture = until(self, lambda: next((r for r in self.requests() if r["mode"] == "image"), None))
        self.assertEqual(self.post("/context/image", {"request_id": picture["request_id"], "window_id": 2,
                                                      "png_base64": base64.b64encode(png()).decode()})[0], 202)
        until(self, lambda: self.script.calls and not self.server._live_lines)
        self.assertEqual(self.post("/say", {"text": "几点了"})[0], 202)
        until(self, lambda: len(self.script.calls) == 2 and not self.server._live_lines)
        self.assertEqual(["用户在看代码" in context for _, context, _ in self.script.calls], [True, False])

    def test_a_jpeg_answers_an_image_request_and_is_checked_like_a_png(self):
        _, asked = self.server.look()
        good = jpeg(1280, 720, marker=0xC2)
        for status, images in ((400, {"jpeg_base64": jpeg(), "png_base64": png()}), (400, {"jpeg_base64": png()}),
                               (400, {"png_base64": jpeg()}), (400, {"jpeg_base64": jpeg()[:-30]}),
                               (413, {"jpeg_base64": jpeg(9000, 8000, marker=0xC2)}), (202, {"jpeg_base64": good})):
            body = {key: base64.b64encode(data).decode() for key, data in images.items()}
            self.assertEqual(self.post("/context/image", {"request_id": asked["request_id"], "window_id": 2, **body})[0], status)
        self.assertEqual(self.server.capture.picture(asked["request_id"]), (good, None))
