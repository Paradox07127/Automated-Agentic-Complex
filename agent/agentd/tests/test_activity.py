import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from observation.activity import assemble  # noqa: E402

FIXTURES = sorted((HERE / "fixtures" / "activity").glob("*.json"))
T0 = 1792300000.0


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


class AssembleTest(unittest.TestCase):
    def test_each_fixture_gives_its_expected_scene(self):
        for path in FIXTURES:
            with self.subTest(path.name):
                fixture = load(path)
                result = assemble(fixture["inputs"])
                self.assertEqual({key: result[key] for key in fixture["expect"]}, fixture["expect"])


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


class WindowsTerminalTest(unittest.TestCase):
    """A waiting Windows session is tied to the front window only when the app the hook found it running in is in front."""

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
