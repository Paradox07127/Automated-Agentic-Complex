#!/usr/bin/env python3
"""Records who moved refs/heads/main: one line per move in <main checkout>/.local/gate-daemon/landed.jsonl.

Run by the git reference-transaction hook that tools/qa/gate_daemon.py ensure installs (HOOK below), so every tool
that moves main is recorded: a Claude session (its CLAUDE_CODE_SESSION_ID), another agent, a terminal, the runner.
Reads the hook's "<old> <new> <ref>" lines for refs/heads/main on stdin.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

HOOK = '''#!/bin/sh
# Installed by tools/qa/gate_daemon.py ensure.
[ "$1" = committed ] || exit 0
lines=$(grep ' refs/heads/main$') || exit 0
printf '%s\\n' "$lines" | exec python3 -I "$(cd "$(git rev-parse --git-common-dir)/.." && pwd)/tools/qa/main_moved.py"
'''
# How many parent processes a record names: enough to reach the agent app above git, its shell and its tool runner.
ANCESTORS = 8


def ancestors():
    """The executable names of this process's parents, nearest first."""
    names, pid = [], os.getppid()
    for _ in range(ANCESTORS):
        line = subprocess.run(['ps', '-o', 'ppid=,comm=', '-p', str(pid)], capture_output=True, text=True).stdout.split(None, 1)
        if len(line) < 2:
            break
        names.append(Path(line[1].strip()).name)
        pid = int(line[0])
        if pid <= 1:
            break
    return names


def main():
    root = Path(subprocess.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], capture_output=True,
                               text=True, check=True).stdout.strip()).parent
    state = root / '.local/gate-daemon'
    for line in sys.stdin.read().splitlines():
        old, new, _ = line.split()
        if set(old) == {'0'} or set(new) == {'0'}:
            continue
        commits = subprocess.run(['git', 'rev-list', f'{old}..{new}'], capture_output=True, text=True).stdout.split()
        state.mkdir(parents=True, exist_ok=True)
        with open(state / 'landed.jsonl', 'a') as f:
            f.write(json.dumps(dict(at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                                    session=os.environ.get('CLAUDE_CODE_SESSION_ID'), cwd=os.getcwd(),
                                    processes=ancestors(), base=old, tip=new, commits=commits)) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
