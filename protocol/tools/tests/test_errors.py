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


class ErrorTableTest(unittest.TestCase):
    def test_every_fixed_code_agentd_writes_has_a_row(self):
        rows = [e["code"] for e in TABLE["errors"]]
        prefixes = tuple(code for code in rows if code.endswith("_"))
        self.assertEqual([c for c in ERROR_RECORD.CODES if c not in rows and not c.startswith(prefixes)], [])

if __name__ == "__main__":
    unittest.main()
