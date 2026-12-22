"""Runs agentd test files N times each on the Windows host with the gate's agentd python and flags.
usage: win_run.py <agentd python.exe> <runs> <test file>..."""
import os
import subprocess
import sys
from pathlib import Path

python, runs, files = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
src = Path(__file__).resolve().parent.parent
tests = src / "agent" / "agentd" / "tests"
env = {**os.environ, "AGENTD_DEV_CATALOG": str(tests / "fixtures" / "characters" / "current.json"),
       "PYTHONUTF8": "1"}
flags = ["-I", "-X", "faulthandler", "-X", "warn_default_encoding", "-W", "error::EncodingWarning"]
for name in files:
    for n in range(1, runs + 1):
        done = subprocess.run([python, *flags, "-m", "unittest", "discover", "-s", ".", "-p", name], cwd=tests, env=env,
                              capture_output=True, text=True, encoding="utf-8", errors="replace")
        lines = done.stderr.splitlines()
        result = [l for l in lines if l.startswith("Ran ") or l.startswith("OK") or l.startswith("FAILED")]
        print(f"{name} run {n}: exit={done.returncode} {' | '.join(result)}", flush=True)
        if done.returncode != 0:
            print("\n".join(l for l in lines if not l.startswith(".")), flush=True)
            print(done.stdout[-4000:], flush=True)
