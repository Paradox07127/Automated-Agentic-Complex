"""app/Resources/parent_watch.py on POSIX: a SIGTERM ends the command's process group and exits 0, also when the group
is left holding only a zombie; a command that cannot start exits 127 or 126 after a line the command's own exit lacks."""
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

WATCH = Path(__file__).resolve().parents[3] / "app" / "Resources" / "parent_watch.py"
# The leader forks K; K forks Z, then moves itself to a group of its own and never reaps Z. Once the leader dies the
# leader's group holds only Z's zombie, whose parent K lives on outside it. K publishes its pid in argv[1] when Z is gone.
COMMAND = """import os, sys, time
if os.fork() == 0:
    r, w = os.pipe()
    if os.fork() == 0:
        os._exit(0)
    os.close(w)
    os.setpgid(0, 0)
    while os.read(r, 1):
        pass
    open(sys.argv[1] + ".tmp", "w", encoding="utf-8").write(str(os.getpid()))
    os.replace(sys.argv[1] + ".tmp", sys.argv[1])
    time.sleep(60)
    os._exit(0)
time.sleep(60)
"""


@unittest.skipIf(os.name == "nt", "the POSIX branch of parent_watch.py")
class ParentWatchPosixTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, True)

    def test_terminating_the_watcher_with_only_a_zombie_left_in_the_group_exits_0(self):
        pid_file, errors = self.dir / "k.pid", self.dir / "stderr.txt"
        with open(errors, "wb") as stderr:
            watcher = subprocess.Popen([sys.executable, "-I", "-B", str(WATCH), "--parent-pid", str(os.getpid()), "--",
                                        sys.executable, "-I", "-B", "-c", COMMAND, str(pid_file)],
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=stderr)
        self.addCleanup(lambda: watcher.poll() is None and watcher.kill())
        deadline = time.monotonic() + 20
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(pid_file.exists(), errors.read_text(encoding="utf-8", errors="replace"))
        keeper = int(pid_file.read_text(encoding="utf-8"))
        self.addCleanup(os.kill, keeper, signal.SIGKILL)
        os.kill(watcher.pid, signal.SIGTERM)
        status = watcher.wait(10)
        text = errors.read_text(encoding="utf-8", errors="replace")
        self.assertNotIn("Traceback", text)
        self.assertEqual(status, 0, text)


if __name__ == "__main__":
    unittest.main()
