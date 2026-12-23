"""C10: agentd and the shell judge one blacklist.json alike, and agentd reads the example privacy config."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

AGENTD = Path(__file__).resolve().parents[1]
C10 = AGENTD.parents[1] / "protocol/C10-shared-files"
sys.path.insert(0, str(AGENTD))

from observation.blacklist import DEFAULTS, Blacklist  # noqa: E402
from observation.privacy import saved_consent, saved_switch  # noqa: E402


class BlacklistMatchTest(unittest.TestCase):
    def test_the_shared_cases(self):
        """The cases the shell's attention hides() runs too; unreadable rules hide."""
        shared = json.loads((C10 / "fixtures/blacklist-matches.json").read_text(encoding="utf-8"))
        cases = [(c["name"], c["rules"], [[c["window"], c["hidden"]]]) for c in shared["cases"] + shared["dialect"]["cases"]]
        cases += [(f"generated {n}", rules, windows) for n, (rules, windows) in enumerate(shared["generated"]["cases"])]
        # Every default already offered, so the case's own rules are all the file holds.
        offered = {field: DEFAULTS[field] for field in ("bundle_ids", "app_names", "domains")}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "blacklist.json"
            for name, rules, windows in cases:
                path.write_text(json.dumps({**rules, "defaults_offered": offered} if isinstance(rules, dict) else rules),
                                encoding="utf-8")
                blacklist = Blacklist(path)
                for window, hidden in windows:
                    with self.subTest(name, window=window):
                        self.assertEqual(blacklist.hides(window), hidden)


class PrivacyReaderTest(unittest.TestCase):
    def test_reads_the_example(self):
        path = C10 / "examples/privacy-config.json"
        capabilities = dict.fromkeys(("window_text", "page_text", "screenshots", "background_screenshots", "typed_text", "agent_sessions"), True)
        self.assertEqual(saved_consent(path, capabilities),
                         ({"window_text": True, "page_text": True, "screenshots": False, "background_screenshots": False, "typed_text": False,
                           "agent_sessions": False}, "window"))
        self.assertIs(saved_switch(path, "share_page_text"), True)


if __name__ == "__main__":
    unittest.main()
