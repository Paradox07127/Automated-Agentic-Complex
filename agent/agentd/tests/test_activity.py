import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from observation.activity import MODE, assemble, snapshot  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from character.feed import Feed  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from observation.user_state import derive  # noqa: E402

FIXTURES = sorted((HERE / "fixtures" / "activity").glob("*.json"))
T0 = 1792300000.0
NOTES = {"app": "Ledger", "bundle_id": "com.example.ledger"}  # an app no rule names


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def input_ids(inputs):
    """Every id an input record carries; facts may cite only these."""
    ids = {inputs[k]["id"] for k in ("focus", "presence", "user", "page", "selection", "window_text") if inputs.get(k)}
    ids |= {p["id"] for p in inputs["recent_pages"]}
    ids |= {o["request_id"] for o in inputs["observations"]}
    ids |= {s["display_session"] for s in inputs["sessions"]}
    ids |= {s["session_id"] for s in inputs["own_sessions"]}
    ids |= {e["id"] for e in inputs["events"]}
    return ids


class Tracked(dict):
    """An inputs dict that records which keys assemble looked up."""

    def __init__(self, *args):
        super().__init__(*args)
        self.read = set()

    def __getitem__(self, key):
        self.read.add(key)
        return super().__getitem__(key)

    def get(self, key, default=None):
        self.read.add(key)
        return super().get(key, default)


class AssembleTest(unittest.TestCase):
    def test_each_fixture_gives_its_expected_scene(self):
        for path in FIXTURES:
            with self.subTest(path.name):
                fixture = load(path)
                result = assemble(fixture["inputs"])
                self.assertEqual({key: result[key] for key in fixture["expect"]}, fixture["expect"])

    def test_every_fact_cites_evidence_from_the_inputs(self):
        for path in FIXTURES:
            inputs = load(path)["inputs"]
            ids = input_ids(inputs)
            for fact in assemble(inputs)["facts"]:
                with self.subTest(path.name, fact=fact["text"]):
                    self.assertTrue(fact["evidence_ids"])
                    self.assertLessEqual(set(fact["evidence_ids"]), ids)

    def test_secure_input_does_not_read_window_text(self):
        secure = [p for p in FIXTURES if (load(p)["inputs"].get("focus") or {}).get("secure_input")]
        self.assertTrue(secure)
        for path in secure:
            inputs = Tracked(load(path)["inputs"])
            self.assertTrue(inputs["window_text"])
            inputs.read.clear()
            result = assemble(inputs)
            self.assertNotIn("window_text", inputs.read)
            self.assertEqual((result["activity"], result["status"]), ("unreadable", "degraded"))
            self.assertIn("secure_input", result["degraded_reasons"])


class CorrectionTest(unittest.TestCase):
    def inputs(self, fullscreen=False, app="Code", bundle_id="com.microsoft.VSCode", window_text=None):
        return {"now": T0, "focus": {"id": "focus:a", "app": app, "bundle_id": bundle_id, "window_id": 2,
                                     "title": "ledger.py", "since": T0 - 100, "secure_input": False,
                                     "fullscreen": fullscreen},
                "dwell_s": 100.0, "presence": None, "user": None, "page": None, "recent_pages": [], "selection": None,
                "window_text": window_text, "observations": [], "sessions": [], "own_sessions": [], "events": []}

    def test_a_holding_correction_replaces_the_rules(self):
        correction = {"activity": "reading", "until": T0 + 120, "focus_id": "focus:a"}
        inferred = assemble(self.inputs())
        self.assertEqual((inferred["activity"], inferred["corrected"]), ("editing_code", False))
        result = assemble(self.inputs(), correction=correction)
        self.assertEqual({k: result[k] for k in ("activity", "confidence", "inference", "corrected", "can_interrupt",
                                                 "expires_with", "facts", "focus_id", "status")},
                         {"activity": "reading", "confidence": 1.0, "inference": None, "corrected": True,
                          "can_interrupt": True, "expires_with": ["focus_change", "page_revision", "ttl:300", "ttl:120"],
                          "facts": inferred["facts"], "focus_id": "focus:a", "status": "ok"})
        # A hold flag still blocks interrupting.
        self.assertFalse(assemble(self.inputs(fullscreen=True), correction=correction)["can_interrupt"])
        # A focus id of null holds on any focus.
        self.assertTrue(assemble(self.inputs(), correction={**correction, "focus_id": None})["corrected"])


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        root = Path(self.tmp.name)
        blacklist = Blacklist(deny_blacklist(root / "blacklist.json"))
        self.attention = AttentionStore(root / "attention.sqlite", blacklist, clock=lambda: self.now)
        self.addCleanup(self.attention.close)
        self.editor = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2,
                       "title": "ledger.py — orbit-ledger"}
        self.capture = CaptureManager(Feed(), blacklist, lambda: self.attention.focus(), root / "capture.jsonl",
                                      clock=lambda: self.now)
        self.registry = Registry(epoch=1, clock=lambda: self.now)

    def browse(self, pages):
        chrome = {"app": "Google Chrome", "bundle_id": "com.google.Chrome", "pid": 13, "window_id": 6, "title": "tab"}
        for host, title in pages:
            self.now += 2
            self.attention.ingest({"ts": self.now, "front": chrome, "mouse": None, "idle_s": 1.0})
            self.attention.ingest_browser({"type": "heartbeat", "ts": self.now, "url_host": host, "title": title,
                                           "tab_id": 1, "audible": False})
        return snapshot(self.attention, self.registry, None, None)

    def test_pages_blacklisted_since_are_not_in_the_scene(self):
        pages = [("a.com", "A"), ("b.com", "B")] * 3
        self.assertEqual(assemble(self.browse(pages))["activity"], "comparing_sources")  # control
        self.attention.blacklist.add("domains", "b.com")
        inputs = snapshot(self.attention, self.registry, None, None)
        self.assertEqual({p["url_host"] for p in inputs["recent_pages"]}, {"a.com"})
        self.assertIsNone(inputs["page"])
        self.assertNotIn("b.com", json.dumps(assemble(inputs)["facts"], ensure_ascii=False))

    def test_a_page_that_ended_at_the_edge_of_the_page_window_and_an_app_left_half_a_minute_ago_are_still_read(self):
        chrome = {"app": "Google Chrome", "bundle_id": "com.google.Chrome", "pid": 13, "window_id": 6, "title": "tab"}
        self.attention.ingest({"ts": self.now, "front": self.editor, "mouse": None, "idle_s": 1.0})
        self.browse([("a.com", "A"), ("a.com", "A"), ("b.com", "B")])
        first = self.attention.events("browser")[0]
        self.assertEqual(first["data"]["url_host"], "a.com")
        left_editor = max(e["start"] + e["duration"] for e in self.attention.events("window") if e["data"]["app"] == "Code")
        self.now = left_editor + 30
        self.attention.ingest({"ts": self.now, "front": chrome, "mouse": None, "idle_s": 1.0, "input": {"switches_60s": 6}})
        self.assertEqual(snapshot(self.attention, self.registry, None, None)["presence"]["apps_60s"], 2)
        self.now = first["start"] + first["duration"] + 300
        hosts = lambda value: ([page["url_host"] for page in value["recent_pages"]] if "recent_pages" in value else
                               [host for inner in value.values() if isinstance(inner, dict) for host in hosts(inner)])
        self.assertIn("a.com", hosts(snapshot(self.attention, self.registry, None, None)))

    def test_a_week_of_older_spans_leaves_the_scene_unchanged_and_unread(self):
        self.browse([("a.com", "A"), ("b.com", "B")] * 3)
        self.now += 1
        self.attention.ingest({"ts": self.now, "front": self.editor, "mouse": None, "idle_s": 1.0,
                               "input": {"switches_60s": 6}})
        expected = snapshot(self.attention, self.registry, None, None)
        self.assertEqual(expected["presence"]["apps_60s"], 2)  # control: the window history was read
        old = [(bucket, T0 - 6 * 86400 + i * 20, 10.0, json.dumps({"app": f"Old{i}", "url_host": f"old{i}.com", "tab_id": 1}))
               for i in range(10000) for bucket in ("browser", "window")]
        with self.attention.lock, self.attention.db:
            self.attention.db.executemany("INSERT INTO events (bucket, start, duration, data) VALUES (?, ?, ?, ?)", old)
        parsed = []
        loads = json.loads
        with patch("observation.attention.json.loads", lambda raw, **kw: parsed.append(raw) or loads(raw, **kw)):
            self.assertEqual(snapshot(self.attention, self.registry, None, None), expected)
        self.assertLess(len(parsed), 100)

    def test_the_window_text_id_follows_the_text_without_hashing_the_text_each_snapshot(self):
        self.capture.share_text = True
        self.attention.ingest({"ts": self.now, "front": self.editor, "mouse": None, "idle_s": 1.0})
        self.now += 5
        self.attention.ingest({"ts": self.now, "front": self.editor, "mouse": None, "idle_s": 1.0})
        window = {**self.editor, "source": "ax", "secure_input": False, "request_id": None}
        hashed, sha256 = [], hashlib.sha256

        def read(body):
            self.capture.text({**window, "text": body})
            with patch("observation.activity.hashlib.sha256", lambda data: hashed.append(data) or sha256(data)):
                return snapshot(self.attention, self.registry, self.capture, None)["window_text"]
        first = read("BODY-ONE " * 500)
        self.assertEqual(first["text"], "BODY-ONE " * 500)
        self.assertEqual(read("BODY-ONE " * 500)["id"], first["id"])
        self.assertNotEqual(read("BODY-TWO " * 500)["id"], first["id"])  # control: the id follows the text
        self.assertEqual(sum(b"BODY-" in data for data in hashed), 0)


class TypingFromKeysTest(unittest.TestCase):
    """Typing and meeting from user_now, switching from the heartbeat's counts (C6 `input`)."""

    QUIET = {"key_idle_s": 40.0, "pointer_idle_s": 40.0, "scroll_idle_s": 40.0, "click_idle_s": 40.0, "keys_10s": 0,
             "keys_60s": 0, "clicks_10s": 0, "scrolls_30s": 0, "moves_10s": 0, "switches_60s": 0}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = T0
        root = Path(self.tmp.name)
        self.blacklist = Blacklist(deny_blacklist(root / "blacklist.json"))
        self.attention = AttentionStore(root / "attention.sqlite", self.blacklist, clock=lambda: self.now)
        self.addCleanup(self.attention.close)
        self.registry = Registry(epoch=1, clock=lambda: self.now)
        self.editor = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 11, "window_id": 2,
                       "title": "ledger.py — orbit-ledger"}
        self.ledger = {**NOTES, "pid": 14, "window_id": 7, "title": "2026"}
        self.user = UserNow(clock=lambda: self.now)

    COARSE = ("mic_active", "camera_active", "screen_captured", "front_video", "fullscreen", "front_gpu", "screen_mode")

    def beats(self, count, front=None, idle_s=3.0, **sensed):
        """count beats one second apart, to attention and to user_now; `input` overrides QUIET, other keyword
        arguments ride as they are."""
        fronts = front if isinstance(front, list) else [front or self.editor]
        for step in range(count):
            self.now += 1
            beat = {"ts": self.now, "front": fronts[step % len(fronts)], "mouse": None, "idle_s": idle_s,
                    "locked": False, "asleep": False, "secure_input": False}
            coarse = {"ts": self.now, "idle_s": idle_s, **{k: v for k, v in sensed.items() if k in self.COARSE}}
            if "input" in sensed:
                beat["input"] = {**self.QUIET, **sensed["input"]}
                coarse["input"] = {k: v for k, v in beat["input"].items()
                                   if k in ("key_idle_s", "pointer_idle_s", "keys_10s", "keys_60s", "switches_60s")}
            beat.update({k: v for k, v in sensed.items() if k != "input"})
            self.attention.ingest(beat)
            self.user.coarse(coarse)

    def scene(self, **kwargs):
        return assemble(snapshot(self.attention, self.registry, None, None, self.user.snapshot(), **kwargs))

    def test_a_quiet_stage_holds_the_interruption(self):
        self.beats(1, input={})
        self.assertTrue(self.scene()["can_interrupt"])
        self.user.set_overrides(dnd_until=self.now + 600)
        self.assertEqual((self.scene()["activity"], self.scene()["can_interrupt"]), ("editing_code", False))
        self.user.set_overrides(dnd_until=None)
        self.assertTrue(self.scene()["can_interrupt"])

    def test_presentation_mode_holds_her_as_sharing_does(self):
        self.beats(3, front=self.ledger, input={}, screen_mode="presentation")
        result = self.scene()
        self.assertEqual((result["activity"], result["can_interrupt"]), ("unknown", False))
        self.assertIn("Presentation mode is on", [f["text"] for f in result["facts"]])
        self.beats(1, front=self.ledger, input={}, screen_mode="fullscreen")
        self.assertNotIn("Presentation mode is on", [f["text"] for f in self.scene()["facts"]])


class InterpretedTest(unittest.TestCase):
    """The continuous interpreter's fresh task for the focus window names an activity where no rule does."""

    def inputs(self, state="comparing", age=30.0, window_id=9, app="Ledger", bundle_id="com.example.ledger"):
        task = {"task_key": "wal-doc", "title": "对照 SQLite WAL 文档改写入代码", "summary": "读 checkpoint 一节",
                "state": state, "observed_at": T0 - age, "windows": [{"window_id": window_id, "bundle_id": bundle_id}]}
        return {"now": T0, "focus": {"id": "focus:c", "app": app, "bundle_id": bundle_id, "window_id": 9,
                                     "title": "WAL", "since": T0 - 100, "secure_input": False, "fullscreen": False},
                "dwell_s": 100.0, "presence": None, "user": None, "page": None, "recent_pages": [], "selection": None,
                "window_text": None, "observations": [], "sessions": [], "own_sessions": [], "events": [],
                "interpreted": [task]}

    def test_a_stale_task_or_another_window_names_nothing(self):
        for inputs in (self.inputs(age=181.0, **NOTES), self.inputs(window_id=10, **NOTES)):
            with self.subTest(inputs=inputs["interpreted"]):
                result = assemble(inputs)
                self.assertEqual(result["activity"], "unknown")
                self.assertIsNone(result["interpreted"])


def scene_inputs(focus, dwell=0.0, user=None, sensed=(), sessions=(), own=(), fullscreen=False):
    """assemble()'s inputs with focus in front for dwell seconds; sensed: ring entries, each at T0 unless it has a ts."""
    focus = focus and {"id": "focus:x", "window_id": 4, "title": None, "since": T0 - dwell, "secure_input": False,
                       "fullscreen": fullscreen, **focus}
    presence = {"id": "presence:x", "status": "active", "seconds": 60.0, "idle_s": 1.0,
                "inputs": [{"ts": T0, **e} for e in sensed], "apps_60s": None} if sensed else None
    user = None if user is None else {"id": "user:1", "doing": "idle", "typing": False, "input_active": False, "stage": "normal",
                     "presence": "present", **user}
    return {"now": T0, "focus": focus, "dwell_s": dwell, "presence": presence, "user": user, "page": None,
            "recent_pages": [], "selection": None, "window_text": None, "observations": [], "sessions": list(sessions),
            "own_sessions": list(own), "events": []}


class SessionAttributionTest(unittest.TestCase):
    """Only the user's own input is their activity: a session at work counts only through the window in front."""

    RUNNING = {"session_id": "own:1", "target": "claude", "cwd": "/w/orbit", "state": "running_tool", "title": "fix"}

    def test_a_session_at_work_in_the_background_is_not_the_users_activity(self):
        inputs = scene_inputs({"app": "Chrome", "bundle_id": "com.google.Chrome"}, own=[self.RUNNING])
        result = assemble(inputs)
        self.assertEqual(result["activity"], "browsing")
        self.assertEqual(derive([], inputs, result, T0)["mode"], MODE["browsing"])
        self.assertNotEqual(MODE["browsing"], "coding")


class WindowsTerminalTest(unittest.TestCase):
    """A waiting Windows session is tied to the front window only when the app the hook found it running in is in front."""

    def holds(self, term_program, bundle_id):
        session = {"display_session": "claude:s-w", "source": "claude", "cwd": "C:\\w\\orbit", "state": "awaiting_approval",
                   "origin": {"kind": "unknown", "term_program": term_program, "bundle_id": None}}
        return assemble(scene_inputs({"app": "App", "bundle_id": bundle_id}, sessions=[session]))["holds"]

    def test_the_session_s_own_app_in_front_is_not_elsewhere(self):
        for term_program, bundle_id in (("windowsterminal.exe", "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App"),
                                        ("windowsterminal.exe", "WindowsTerminal.exe"), ("code.exe", "code.exe"),
                                        ("cursor.exe", "cursor.exe"), ("iTerm.app", "com.googlecode.iterm2")):
            with self.subTest(term_program=term_program, bundle_id=bundle_id):
                self.assertNotIn("approval_elsewhere", self.holds(term_program, bundle_id))

    def test_another_editor_or_an_unknown_host_is_elsewhere(self):
        for term_program, bundle_id in (("code.exe", "cursor.exe"), ("cursor.exe", "code.exe"),
                                        ("vscode", "code.exe"), (None, "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App"),
                                        (None, None), ("Hyper", None)):
            with self.subTest(term_program=term_program, bundle_id=bundle_id):
                self.assertIn("approval_elsewhere", self.holds(term_program, bundle_id))

    def test_the_title_names_the_session_by_its_folder_alone_with_either_separator(self):
        for root, sep in (("C:\\Users\\alice\\src", "\\"), ("/Users/alice/src", "/")):
            with self.subTest(sep=sep):
                origin = {"kind": "unknown", "term_program": "windowsterminal.exe", "bundle_id": None}
                waiting = {"display_session": "claude:pay", "source": "claude", "cwd": root + sep + "payroll" + sep,
                           "state": "awaiting_approval", "origin": origin}
                other = {**waiting, "display_session": "claude:led", "cwd": root + sep + "ledger", "state": "running"}
                result = assemble(scene_inputs({"app": "Terminal", "bundle_id": "WindowsTerminal.exe",
                                                "title": "payroll - Windows Terminal"}, sessions=[other, waiting]))
                self.assertNotIn("approval_elsewhere", result["holds"])
                self.assertFalse(any("alice" in fact["text"] for fact in result["facts"]), result["facts"])


if __name__ == "__main__":
    unittest.main()
