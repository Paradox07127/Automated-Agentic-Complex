import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from observation.activity import assemble  # noqa: E402

FIXTURES = sorted((HERE / "fixtures" / "activity").glob("*.json"))
T0 = 1792300000.0


def inputs(focus, dwell=0.0, sessions=()):
    """assemble()'s inputs with focus in front for dwell seconds."""
    return {"now": T0, "focus": {"id": "focus:a", "window_id": 2, "title": None, "since": T0 - dwell, "secure_input": False,
                                 "fullscreen": False, **focus},
            "dwell_s": dwell, "presence": None, "user": None, "page": None, "recent_pages": [], "selection": None,
            "window_text": None, "observations": [], "sessions": list(sessions), "own_sessions": [], "events": []}


class AssembleTest(unittest.TestCase):
    def test_each_fixture_gives_its_expected_scene(self):
        for path in FIXTURES:
            with self.subTest(path.name):
                fixture = json.loads(path.read_text(encoding="utf-8"))
                result = assemble(fixture["inputs"])
                self.assertEqual({key: result[key] for key in fixture["expect"]}, fixture["expect"])


class CorrectionTest(unittest.TestCase):
    def test_a_holding_correction_replaces_the_rules(self):
        code = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "ledger.py"}
        correction = {"activity": "reading", "until": T0 + 120, "focus_id": "focus:a"}
        inferred = assemble(inputs(code, 100.0))
        self.assertEqual((inferred["activity"], inferred["corrected"]), ("editing_code", False))
        result = assemble(inputs(code, 100.0), correction=correction)
        self.assertEqual({k: result[k] for k in ("activity", "confidence", "corrected", "can_interrupt", "facts",
                                                 "focus_id")},
                         {"activity": "reading", "confidence": 1.0, "corrected": True, "can_interrupt": True,
                          "facts": inferred["facts"], "focus_id": "focus:a"})
        # A hold flag still blocks interrupting.
        self.assertFalse(assemble(inputs({**code, "fullscreen": True}, 100.0), correction=correction)["can_interrupt"])
        # A focus id of null holds on any focus.
        self.assertTrue(assemble(inputs(code, 100.0), correction={**correction, "focus_id": None})["corrected"])


class WindowsTerminalTest(unittest.TestCase):
    """A waiting Windows session is tied to the front window only when the app the hook found it running in is in front."""

    def test_the_title_names_the_session_by_its_folder_alone_with_either_separator(self):
        for root, sep in (("C:\\Users\\alice\\src", "\\"), ("/Users/alice/src", "/")):
            with self.subTest(sep=sep):
                origin = {"kind": "unknown", "term_program": "windowsterminal.exe", "bundle_id": None}
                waiting = {"display_session": "claude:pay", "source": "claude", "cwd": root + sep + "payroll" + sep,
                           "state": "awaiting_approval", "origin": origin}
                other = {**waiting, "display_session": "claude:led", "cwd": root + sep + "ledger", "state": "running"}
                result = assemble(inputs({"app": "Terminal", "bundle_id": "WindowsTerminal.exe",
                                          "title": "payroll - Windows Terminal"}, sessions=[other, waiting]))
                self.assertNotIn("approval_elsewhere", result["holds"])
                self.assertFalse(any("alice" in fact for fact in result["facts"]), result["facts"])
