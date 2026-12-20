"""The errors the daemon records resolve to a user-facing reason."""
import importlib.util
import json
from pathlib import Path
import unittest

PROTOCOL = Path(__file__).resolve().parents[2]
ROOT = PROTOCOL.parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GEN = load("gen_errors", PROTOCOL / "tools" / "gen_errors.py")
TABLE = json.loads((PROTOCOL / "errors" / "errors.json").read_text(encoding="utf-8"))
AGENTD = ROOT / "agent" / "agentd"
ERROR_RECORD = load("agentd_error_record", AGENTD / "daemon" / "error_record.py")


class ErrorTableTest(unittest.TestCase):
    def test_every_fixed_code_agentd_writes_has_a_row(self):
        self.assertEqual([c for c in ERROR_RECORD.CODES if GEN.entry(TABLE, c) is None], [])
        self.assertEqual(GEN.entry(TABLE, "cli_exit_127")["code"], "cli_exit_")

if __name__ == "__main__":
    unittest.main()
