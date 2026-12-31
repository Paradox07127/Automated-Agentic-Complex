"""C9: a real agentd writes discovery files with the examples' keys and JSON types, and ends with a stop or its parent."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

import support

AGENTD = Path(__file__).resolve().parents[1]
ROOT = AGENTD.parents[1]
EXAMPLES = ROOT / "protocol/C9-agentd-process/examples"
SERVER = AGENTD / "server.py"


def shape(value):
    return {key: type(item) for key, item in value.items()}


CLEAN_EXIT = "agentd: shut down cleanly"
# Run as the Companion's stand-in: starts agentd with itself as --parent-pid, its own stdin and stdout, and exits
# once agentd is ready.
PARENT = """
import pathlib, subprocess, sys, os, time
server, state = sys.argv[1:3]
proc = subprocess.Popen([sys.executable, "-I", server, "--parent-pid", str(os.getpid()), *sys.argv[3:]], stdin=0, stdout=1, stderr=subprocess.STDOUT)
deadline = time.monotonic() + 120
while not (pathlib.Path(state) / "ui-runtime.json").exists() and proc.poll() is None and time.monotonic() < deadline:
    time.sleep(0.1)
"""


class StopTest(unittest.TestCase):
    def agentd_args(self, tmp):
        state = Path(tmp) / "state"
        return state, ["--port", "0", "--state-dir", str(state), "--character", "aster",
                       *support.saved_config(tmp, proactive_speech=False, mute=True), "--plugin-off", "screen_awareness",
                       "--plugin-off", "light_ai"]  # with it on, a Codex installed here still writes to tmp when agentd has ended

    def test_a_real_agentd_writes_the_examples_files_and_a_stop_request_shuts_it_down_cleanly(self):
        """The Companion asks for a stop with SIGTERM, or on Windows, which has none, by closing agentd's stdin."""
        # As under a user name that no single ANSI code page can write: agentd prints its state directory.
        with tempfile.TemporaryDirectory(prefix="efc9-用户 한글-") as tmp:
            state, args = self.agentd_args(tmp)
            log = Path(tmp) / "agentd.log"
            with open(log, "wb") as out:
                proc = subprocess.Popen([sys.executable, "-I", str(SERVER), "--parent-pid", str(os.getpid()), *args],
                                        stdin=subprocess.PIPE, stdout=out, stderr=subprocess.STDOUT, env=support.home_env(tmp))
            try:
                files = [state / "ui-runtime.json", state / "events-runtime.json"]
                support.wait_for(lambda: all(f.exists() for f in files) or proc.poll() is not None, timeout=120, step=0.1)
                for written in files:
                    self.assertTrue(written.exists(), log.read_text(encoding="utf-8", errors="replace"))
                    value = json.loads(written.read_text(encoding="utf-8"))
                    example = json.loads((EXAMPLES / written.name).read_text(encoding="utf-8"))
                    self.assertEqual((shape(value), value["schema"]), (shape(example), example["schema"]))
                    self.assertEqual(value["base_url"].rsplit(":", 1)[0], "http://127.0.0.1")
                    support.assert_private(self, written)
                if sys.platform == "win32":
                    proc.stdin.close()
                else:
                    proc.terminate()
                code = proc.wait(30)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(10)
                if not proc.stdin.closed:
                    proc.stdin.close()
            text = log.read_text(encoding="utf-8", errors="replace")
            self.assertEqual(code, 0, text)
            self.assertIn(CLEAN_EXIT, text)
            self.assertIn(str((state / "hook.token").resolve()), text)

    def test_a_parent_already_gone_ends_the_start(self):
        with tempfile.TemporaryDirectory(prefix="efc9-") as tmp:
            state, args = self.agentd_args(tmp)
            gone = subprocess.Popen([sys.executable, "-I", "-c", ""])
            gone.wait()
            done = subprocess.run([sys.executable, "-I", str(SERVER), "--parent-pid", str(gone.pid), *args],
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=60, env=support.home_env(tmp))
            self.assertNotIn(b"Traceback", done.stderr)
            self.assertFalse(state.exists(), done.stderr)

    def test_parent_exit_ends_agentd(self):
        tmp = tempfile.mkdtemp(prefix="efc9-")
        try:
            state, args = self.agentd_args(tmp)
            # This test keeps agentd's stdin open, so only the parent's exit can end it.
            read, write = os.pipe()
            try:
                parent = subprocess.Popen([sys.executable, "-I", "-c", PARENT, str(SERVER), str(state), *args],
                                          stdin=read, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=support.home_env(tmp))
                os.close(read)
                # agentd holds the stdout pipe until it exits.
                output = parent.communicate(timeout=180)[0].decode("utf-8", "replace")
            finally:
                os.close(write)
            # The parent may exit before agentd prints its listening line: ui-runtime.json is written first.
            self.assertIn(CLEAN_EXIT, output)
        finally:
            # On Windows agentd's open files keep the directory until its process is gone, a moment after its stdout.
            deadline = time.monotonic() + 30
            while True:
                try:
                    shutil.rmtree(tmp)
                    break
                except PermissionError:
                    if time.monotonic() > deadline:
                        raise
                    time.sleep(0.2)
