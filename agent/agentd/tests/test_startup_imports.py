"""Starting agentd imports none of the heavy libraries only reading pages or documents, speaking or serving MCP need."""
from pathlib import Path
import subprocess
import sys
import unittest

AGENTD = Path(__file__).resolve().parents[1]
DEFERRED = ("trafilatura", "courlan", "lxml", "mcp_types", "pydantic", "numpy", "docx", "openpyxl", "pypdfium2")


class StartupImportTests(unittest.TestCase):
    def test_importing_the_daemon_leaves_the_heavy_libraries_unloaded(self):
        # A fresh interpreter: this process may have imported them already.
        code = ("import sys; sys.path.insert(0, sys.argv[1]); import daemon.main; "
                "print(' '.join(m for m in sys.argv[2:] if m in sys.modules))")
        done = subprocess.run([sys.executable, "-I", "-c", code, str(AGENTD), *DEFERRED], capture_output=True,
                              text=True, encoding="utf-8", timeout=120)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        self.assertEqual(done.stdout.split(), [], f"imported at start: {done.stdout.strip()}")


if __name__ == "__main__":
    unittest.main()
