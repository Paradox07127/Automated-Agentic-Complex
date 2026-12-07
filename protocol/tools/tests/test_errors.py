"""The shared error table protocol/errors/errors.json and the C3 failure codes taken from it."""
import copy
import importlib.util
import json
from pathlib import Path
import re
import unittest

PROTOCOL = Path(__file__).resolve().parents[2]
ROOT = PROTOCOL.parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GEN = load("gen_errors", PROTOCOL / "tools" / "gen_errors.py")
C3 = load("c3_validate_errors", PROTOCOL / "C3-host-ipc" / "validate.py")
TABLE = json.loads((PROTOCOL / "errors" / "errors.json").read_text(encoding="utf-8"))
AGENTD = ROOT / "agent" / "agentd"
ERROR_RECORD = load("agentd_error_record", AGENTD / "daemon" / "error_record.py")


def shell_codes():
    """The keys of ERROR_CODES in app/electron/src/common/error-record.ts."""
    text = (ROOT / "app" / "electron" / "src" / "common" / "error-record.ts").read_text(encoding="utf-8")
    body = text.split("export const ERROR_CODES = {", 1)[1].split("} as const;", 1)[0]
    return re.findall(r"^  ([a-z][a-z0-9_]*):", body, re.M)


def settings_rows():
    """id -> group of each row of RAW in web/src/pages/settings/registry.ts."""
    text = (ROOT / "web" / "src" / "pages" / "settings" / "registry.ts").read_text(encoding="utf-8")
    body = text.split("const RAW: Raw[] = [", 1)[1].split("\n];", 1)[0]
    return dict(re.findall(r"^  \['([^']+)', '([^']+)'", body, re.M))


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

    def test_every_code_the_shell_writes_has_a_row(self):
        codes = shell_codes()
        self.assertGreaterEqual(len(codes), 10)
        self.assertEqual([c for c in codes if GEN.entry(TABLE, c) is None], [])

    def test_every_fixed_code_agentd_writes_has_a_row(self):
        self.assertEqual([c for c in ERROR_RECORD.CODES if GEN.entry(TABLE, c) is None], [])
        self.assertEqual(GEN.entry(TABLE, "cli_exit_127")["code"], "cli_exit_")

    def test_every_code_agentd_records_by_name_is_in_its_codes(self):
        named = {m for path in AGENTD.rglob("*.py") if "tests" not in path.parts
                 for m in re.findall(r"errors\.record\(\s*\"([a-z][a-z0-9_]*)\"", path.read_text(encoding="utf-8"))}
        self.assertGreaterEqual(len(named), 6)
        self.assertEqual(sorted(named - set(ERROR_RECORD.CODES)), [])

    def test_every_action_of_a_row_is_in_the_action_table(self):
        actions = TABLE.get("actions", {})
        self.assertEqual([(e["code"], a) for e in TABLE["errors"] for a in e.get("actions", ()) if a not in actions], [])

    def test_every_settings_action_lands_on_a_row_of_its_group(self):
        rows = settings_rows()
        self.assertIn("copydiag", rows)
        targets = [(k, a["target"]) for k, a in TABLE.get("actions", {}).items()
                   if a["kind"] == "nav" and a["target"]["page"] == "settings"]
        self.assertGreater(len(targets), 0)
        self.assertEqual([(k, t) for k, t in targets if rows.get(t.get("item")) != t.get("group")], [])

    def test_the_codes_renderers_sent_before_the_table_stay_c3_failure_codes(self):
        self.assertLessEqual({"switching", "unknown_character", "pack_rejected", "load_failed"}, C3.CHARACTER_CHANGE_FAILED_REASONS)


if __name__ == "__main__":
    unittest.main()
