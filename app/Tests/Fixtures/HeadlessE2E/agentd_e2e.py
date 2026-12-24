#!/usr/bin/env python3
"""agentd's server.py with in-memory secrets, for the headless e2e gate; same argv.

Each launch appends a line to <state-dir>/e2e-agentd-launches.jsonl.
"""
from functools import partial
import json
import os
from pathlib import Path
import runpy
import sys

AGENTD = Path(__file__).resolve().parents[4] / "agent/agentd"


def main():
    state = Path(sys.argv[sys.argv.index("--state-dir") + 1])
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(state / "e2e-agentd-launches.jsonl", "a") as f:
        f.write(json.dumps({"pid": os.getpid()}) + "\n")
    sys.path.insert(0, str(AGENTD))
    import daemon.main
    from infra.secrets import MemorySecrets
    daemon.main.main = partial(daemon.main.main, secret_store=MemorySecrets())
    runpy.run_path(str(AGENTD / "server.py"), run_name="__main__")


if __name__ == "__main__":
    main()
