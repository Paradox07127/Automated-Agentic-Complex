import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.tasks import run_verify  # noqa: E402
from support import exists, kill, until  # noqa: E402


class VerifierTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def test_a_verifier_does_not_inherit_agentds_own_variables(self):
        with unittest.mock.patch.dict(os.environ, {"AGENTD_HOOK_TOKEN": "hook-secret", "AAC_CODEX_API_KEY": "k"}):
            code, output = run_verify([sys.executable, "-c", "import os; print(sorted(k for k in os.environ"
                                       " if k.startswith(('AGENTD_', 'AAC_'))))"], self.tmp.name, 10)
        self.assertEqual((code, output.strip()), (0, b"[]"))

    def test_a_verifier_past_its_timeout_takes_what_it_started(self):
        pid_file = Path(self.tmp.name) / "child.pid"
        script = ("import subprocess, sys, time\n"
                  "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                  f"open({str(pid_file)!r}, 'w').write(str(child.pid))\n"
                  "print('started', flush=True)\n"
                  "time.sleep(60)\n")
        start = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired) as raised:
            run_verify([sys.executable, "-c", script], self.tmp.name, 1)
        self.assertLess(time.monotonic() - start, 5)
        self.assertIn(b"started", raised.exception.stdout)
        pid = int(pid_file.read_text(encoding="utf-8"))
        self.addCleanup(kill, pid)
        until(self, lambda: not exists(pid), 2, "the verifier's child outlived its timeout")


if __name__ == "__main__":
    unittest.main()
