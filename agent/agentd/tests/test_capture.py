import base64
import http.client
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
from support import deny_blacklist  # noqa: E402
from observation.capture import Budget, CaptureManager
from character.feed import Feed  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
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
        self.rules = CountingRules()
        self.log = Path(self.tmp.name) / "capture.jsonl"

    def manager(self, vision=None, share_text=None):
        return CaptureManager(self.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")), lambda: self.focus,
                              self.log, clock=lambda: self.now, rules=self.rules, vision=vision, share_text=share_text)

    def requests(self):
        return [i["data"] for i in self.feed.since(0) if i["event"] == "request"]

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

    def test_window_turning_blacklisted_or_secure_blocks_a_pending_image(self):
        for change, reason in (({"bundle_id": "com.apple.keychainaccess"}, "blacklisted"), ({"secure_input": True}, "secure_input")):
            with self.subTest(reason=reason):
                m = self.manager(FakeVision())
                _, body = m.look()
                m.text({**text(CODE, "x"), **change})
                self.assertEqual(m.image(body["request_id"], 2, b"png"),
                                 (409, {"error": "blocked", "reason": reason, "status": "declined"}))

    def test_without_vision_no_image_is_ever_requested(self):
        m = self.manager()
        self.rules.need_image = True
        m.text(text(CODE, LONG))
        self.assertEqual(self.requests(), [])
        self.assertEqual(m.look(), (409, {"error": "vision_off", "status": "unavailable"}))
        self.assertEqual(m.image("nope", 2, b"png"), (404, {"error": "unknown_request"}))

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


HOOK, UI = "hook-token", "ui-token"


class RecordedMouth(ScriptedMouth):
    """Plays fake's chunks and records each stream in fake's bodies, after the capture requests before it."""

    def __init__(self, fake):
        super().__init__(Script(fake.chunks))
        self.fake = fake

    def stream(self, text, context):
        self.fake.bodies.append(("mouth", {}, {"stream": True, "context": context, "text": text}))
        yield from super().stream(text, context)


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

    def test_say_without_look_asks_for_no_image(self):
        self.start(share=True)
        self.focus_code()
        status, body = self.post("/say", {"text": "这个报错是什么意思"})
        self.assertEqual(status, 202)
        self.assertNotIn("command", body)
        until(self, self.stream_bodies, timeout=10)
        self.assertEqual(self.requests(), [])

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
