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


TABLE = json.loads((PROTOCOL / "errors" / "errors.json").read_text(encoding="utf-8"))
AGENTD = ROOT / "agent" / "agentd"
ERROR_RECORD = load("agentd_error_record", AGENTD / "daemon" / "error_record.py")


def entry(code):
    """The row of `code`: its own, else the prefix row (a code ending in `_`) it starts with; None for neither."""
    rows = TABLE["errors"]
    return next((e for e in rows if e["code"] == code), None) or \
        next((e for e in rows if e["code"].endswith("_") and code.startswith(e["code"])), None)


class ErrorTableTest(unittest.TestCase):
    def test_every_fixed_code_agentd_writes_has_a_row(self):
        self.assertEqual([c for c in ERROR_RECORD.CODES if entry(c) is None], [])
        self.assertEqual(entry("cli_exit_127")["code"], "cli_exit_")

if __name__ == "__main__":
    unittest.main()
