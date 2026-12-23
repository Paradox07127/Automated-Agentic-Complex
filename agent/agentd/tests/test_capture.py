import base64
import json
from pathlib import Path
import random
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.blacklist import Blacklist  # noqa: E402
from support import budget_store, deny_blacklist, enable_plugins, request, serve_in_thread, until  # noqa: E402
from observation.capture import Budget, CaptureManager
from character.feed import Feed  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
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


class FakeVision:
    def __init__(self):
        self.images, self.users = [], []

    def describe(self, png, user):
        self.images.append(png)
        self.users.append(user)
        return "用户在看代码"


class GatedVision:
    """Its description waits until the test opens the gate."""

    def __init__(self):
        self.gate = threading.Event()

    def describe(self, png, user):
        self.gate.wait(5)
        return "用户在看代码"


def settle(predicate, seconds=1.0):
    deadline = time.monotonic() + seconds
    while not predicate() and time.monotonic() < deadline:
        time.sleep(0.01)


class BudgetStoreTest(unittest.TestCase):
    """In the shared store a reservation ends sent or released once, and a restart keeps the day."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0

    def budget(self, **limits):
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        return Budget(db, lambda: self.now, **limits)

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


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        self.feed = Feed()
        self.focus = dict(CODE)
        self.log = Path(self.tmp.name) / "capture.jsonl"

    def manager(self, vision=None, share_text=None):
        return CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: self.focus,
                              self.log, budget_store(self), clock=lambda: self.now, vision=vision, share_text=share_text)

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
                self.assertEqual(m.refresh("image")["state"], "pending" if judged else "resource_limited")
                self.now += 60
                self.assertEqual(m.look()[0], looked)

    NOTES = {"window_id": 77, "app": "Notes", "bundle_id": "com.apple.Notes", "title": "清单"}

    def test_a_description_finished_after_a_password_field_or_a_deletion_is_dropped(self):
        for name, change in (("secure", lambda m: (m.secure_input(True), m.secure_input(False))),
                             ("deleted", lambda m: m.forget_since(T0 + 1))):
            with self.subTest(name):
                self.now, vision = T0, GatedVision()
                m = self.manager(vision)
                _, body = m.look()
                self.now += 2
                m.image(body["request_id"], 2, b"png")
                change(m)
                vision.gate.set()
                settle(lambda: m.view() is not None, 0.3)
                self.assertIsNone(m.view())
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

    def test_a_look_answers_with_what_the_picture_shows_whether_or_not_its_frame_is_stored(self):
        for frame in ("frame", None):
            with self.subTest(frame=frame):
                m, stored = self.manager(FakeVision()), []
                m.on_image = lambda *args, **kwargs: stored.append(args[2]) or frame
                _, body = m.look()
                self.assertEqual(m.image(body["request_id"], 2, b"png")[0], 202)
                settle(lambda: m.result(body["request_id"]) != "pending")
                seen = m.observation(body["request_id"])
                self.assertEqual((seen["status"], seen["text"], stored), ("ready", "用户在看代码", [b"png"]))
                self.assertEqual((m.budget.today()["used"], m.budget.today()["reserved"]), (1, 0))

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
        m = self.manager(FakeVision(), share_text=True)
        m.text(text(CODE, "x" * 10))
        [early] = list(m.observations)
        _, window = m.look(window_id=77)
        _, image = m.look()
        self.now += 2
        m.text(text(self.NOTES, LONG, request_id=window["request_id"]))
        m.text(text(CODE, LONG))
        m.image(image["request_id"], 2, b"png")
        settle(lambda: m.view() is not None)
        self.assertIsNotNone(m.view())
        _, late = m.look()
        self.assertEqual(m.forget_since(T0 + 1), 3)
        self.assertEqual([m.observation(r["request_id"]) for r in (window, image, late)], [None] * 3)
        self.assertEqual((m.view(), m.window_text()), (None, None))
        self.assertIsNotNone(m.observation(early))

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


HOOK, UI = "hook-token", "ui-token"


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
                                   Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")))
        self.addCleanup(attention.close)
        self.script = Script(["[intent:explain]好。"])
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, mouth=ScriptedMouth(self.script), attention=attention)
        self.server.character_agent = KernelLines(self.server)
        self.server.capture = build_capture(self.server.feed, attention, self.tmp.name, True, budget_store(self))
        self.server.capture.vision = self.vision = FakeVision()
        serve_in_thread(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        now = time.time()
        for i in range(9):
            self.post("/context/attention", {"ts": now - 8 + i, "front": CODE, "mouse": None, "idle_s": 0.0})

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
        self.server.character_agent.observations = SimpleNamespace(ingest_text=kept.append)
        window = {"window_id": 9, "app": "Chrome", "bundle_id": "com.google.Chrome", "title": "Docs"}
        self.assertEqual(self.server.look(window=window, image=False)[0], 202)  # open when the pause begins
        self.server.set_paused_until(time.time() + 600)
        first = self.requests()[-1]
        parts = pages({**window, "url_host": None}, ["前半", "后半"], first["request_id"], snapshot="s")
        for page in parts:
            self.assertEqual(self.post("/context/text", page), (202, {"accepted": True}))
        self.assertEqual(self.server.capture.observation(first["request_id"])["text"], "前半后半")
        status, asked = self.server.look(window=window)
        self.assertEqual(status, 202, asked)
        picture = {"window_id": 9, "png_base64": base64.b64encode(png()).decode()}
        self.assertEqual(self.post("/context/image", {**picture, "request_id": asked["request_id"]})[0], 202)
        until(self, lambda: self.server.capture.result(asked["request_id"]) == "ready", timeout=10)
        self.assertEqual(self.server.capture.observation(asked["request_id"])["text"], "用户在看代码")
        self.assertEqual((kept, self.server.capture.view(), self.server.capture.window_text()), ([], None, None))
        self.assertEqual(self.post("/context/image", {**picture, "request_id": "other"}), (200, {"paused": True}))
        self.assertEqual(self.server.look()[0], 409)

    def test_a_jpeg_answers_an_image_request_and_is_checked_like_a_png(self):
        _, asked = self.server.look()
        good = jpeg(1280, 720, marker=0xC2)
        for status, images in ((400, {"jpeg_base64": jpeg(), "png_base64": png()}), (400, {"jpeg_base64": png()}),
                               (400, {"png_base64": jpeg()}), (400, {"jpeg_base64": jpeg()[:-30]}),
                               (413, {"jpeg_base64": jpeg(9000, 8000, marker=0xC2)}), (202, {"jpeg_base64": good})):
            body = {key: base64.b64encode(data).decode() for key, data in images.items()}
            self.assertEqual(self.post("/context/image", {"request_id": asked["request_id"], "window_id": 2, **body})[0], status)
        until(self, lambda: self.server.capture.result(asked["request_id"]) == "ready", timeout=10)
        self.assertEqual(self.vision.images, [good])


if __name__ == "__main__":
    unittest.main()
