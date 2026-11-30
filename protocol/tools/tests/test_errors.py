"""The shared error table protocol/errors/errors.json and the C3 failure codes taken from it."""
import copy
import importlib.util
import json
from pathlib import Path
import unittest

PROTOCOL = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GEN = load("gen_errors", PROTOCOL / "tools" / "gen_errors.py")
C3 = load("c3_validate_errors", PROTOCOL / "C3-host-ipc" / "validate.py")
TABLE = json.loads((PROTOCOL / "errors" / "errors.json").read_text(encoding="utf-8"))


class ErrorTableTest(unittest.TestCase):
    def test_the_table_is_well_formed(self):
        self.assertEqual(GEN.problems(TABLE), [])

    def test_a_repeated_code_a_foreign_component_and_an_english_reason_are_named(self):
        bad = copy.deepcopy(TABLE)
        bad["errors"].append(dict(bad["errors"][0]))
        bad["errors"].append(dict(bad["errors"][0], code="Bad-Code", component="gpu", severity="fatal", user_reason="it broke"))
        wrong = GEN.problems(bad)
        self.assertEqual(len(wrong), 5, wrong)
        self.assertIn("code repeated", wrong[0])
        self.assertEqual([w.split(": ", 1)[1].split(" ")[0] for w in wrong[1:]], ["code", "component", "severity", "user_reason"])

    def test_a_row_with_another_key_or_order_is_refused(self):
        bad = copy.deepcopy(TABLE)
        bad["errors"][0] = {"component": "shell", **bad["errors"][0]}
        bad["errors"][1]["stage"] = "load"
        self.assertEqual(len(GEN.problems(bad)), 2)

    def test_the_codes_renderers_sent_before_the_table_stay_c3_failure_codes(self):
        self.assertLessEqual({"switching", "unknown_character", "pack_rejected", "load_failed"}, C3.CHARACTER_CHANGE_FAILED_REASONS)
        self.assertFalse({"timeout", "switch_timeout", "agentd_exit", "preview_disconnected"} & C3.CHARACTER_CHANGE_FAILED_REASONS)
        self.assertEqual(C3.MAX_DETAIL, TABLE["detail_max"])


if __name__ == "__main__":
    unittest.main()
