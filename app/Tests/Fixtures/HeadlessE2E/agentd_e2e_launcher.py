#!/usr/bin/env python3
"""agentd_launcher.py with in-memory secrets, for the headless e2e gate; same argv as agentd_launcher.py.

Each launch appends a line to <state-dir>/e2e-agentd-launches.jsonl. agentd always gets --ledger-root <state-dir>/ledger.
"""
import json
import os
from pathlib import Path
import runpy
import sys

LAUNCHER = Path(__file__).resolve().parents[3] / "Resources/agentd_launcher.py"


def option(argv, name):
    return argv[argv.index(name) + 1]


def main():
    split = sys.argv.index("--")
    agentd_dir, agentd_args = option(sys.argv[:split], "--agentd-dir"), sys.argv[split + 1:]
    state = Path(option(agentd_args, "--state-dir"))
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    (state / "ledger").mkdir(mode=0o700, exist_ok=True)
    with open(state / "e2e-agentd-launches.jsonl", "a") as f:
        f.write(json.dumps({"pid": os.getpid()}) + "\n")
    sys.path.insert(0, agentd_dir)
    from functools import partial
    from infra.secrets import MemorySecrets
    import server
    server.main = partial(server.main, secret_store=MemorySecrets())
    sys.argv = [str(LAUNCHER)] + sys.argv[1:] + ["--ledger-root", str(state / "ledger")]
    runpy.run_path(str(LAUNCHER), run_name="__main__")


if __name__ == "__main__":
    main()
