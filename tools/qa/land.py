#!/usr/bin/env python3
"""Lands a worktree's branch on main: rebases it on main, runs its dev gate and fast-forwards main to the gated commit.

Usage: land.py [--checkout <worktree>] [--tries N]
Each round runs `git rebase main` in the worktree, then the worktree's own `tools/qa/gate.py --profile dev --checkout
<worktree> --changed main`, its output streamed and kept in <main checkout>/.local/gate-logs/land-<branch>-<time>.log.
On GATE PASS it fast-forwards the main checkout to the gated commit if main is still its ancestor, else rebases and
gates again (the result cache reruns only what the new base changed). It queues like gate.py: run it in the background.
Exit codes: 0 landed, 1 gate red, 2 rebase conflict (left for the session to resolve), 3 main moved in each of N
rounds, 4 refused (uncommitted changes to tracked files, the main checkout itself, main not checked out there, or the
merge failed with main unmoved).
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate_guard  # noqa: E402


def git(where, *args):
    return subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True)


def rev(where, name):
    return git(where, 'rev-parse', '--verify', '-q', f'{name}^{{commit}}').stdout.strip()


def gate(worktree, log):
    """Runs the worktree's dev gate; returns (passed, red suite ids, receipt path)."""
    lines = []
    with open(log, 'a') as f:
        run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--profile', 'dev',
                                '--checkout', str(worktree), '--changed', 'main'],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for line in run.stdout:
            f.write(line)
            f.flush()
            print(line, end='', flush=True)
            lines.append(line.rstrip('\n'))
        code = run.wait()
    receipt = next((line[len('receipt: '):] for line in reversed(lines) if line.startswith('receipt: ')), None)
    red = []
    if receipt and Path(receipt).is_file():
        red = [s['id'] for s in json.loads(Path(receipt).read_text()).get('suites', []) if s.get('status') == 'FAIL']
    return code == 0 and lines[-1:] == ['GATE PASS'], red, receipt


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--checkout', type=Path, default=Path.cwd())
    parser.add_argument('--tries', type=int, default=3)
    args = parser.parse_args(argv)
    top = git(args.checkout, 'rev-parse', '--show-toplevel')
    common = git(args.checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    if top.returncode or common.returncode:
        print(f'LAND REFUSED: {args.checkout} is not in a git checkout', file=sys.stderr)
        return 4
    worktree, main_checkout = Path(top.stdout.strip()).resolve(), Path(common.stdout.strip()).resolve().parent
    if worktree == main_checkout:
        print(f'LAND REFUSED: {worktree} is the main checkout; run land.py from a worktree', file=sys.stderr)
        return 4
    dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout
    if dirty:
        print(f'LAND REFUSED: uncommitted changes to tracked files in {worktree}; commit them first:\n{dirty}',
              end='', file=sys.stderr)
        return 4
    branch = git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.strip().replace('/', '-')
    log = main_checkout / '.local/gate-logs' / f'land-{branch}-{time.strftime("%Y%m%d-%H%M%S")}.log'
    log.parent.mkdir(parents=True, exist_ok=True)
    for round_ in range(1, args.tries + 1):
        rebase = git(worktree, 'rebase', 'main')
        if rebase.returncode:
            files = git(worktree, 'diff', '--name-only', '--diff-filter=U').stdout.split()
            print(f'LAND CONFLICT: `git rebase main` stopped in {worktree}', file=sys.stderr)
            print(rebase.stdout + rebase.stderr, end='', file=sys.stderr)
            for name in files:
                print(f'conflict: {name}', file=sys.stderr)
            print(f'resolve them, `git -C {worktree} add <files>` and `git -C {worktree} rebase --continue`, then run '
                  f'land.py again; or give up with `git -C {worktree} rebase --abort`', file=sys.stderr)
            return 2
        sha, old = rev(worktree, 'HEAD'), rev(worktree, 'main')
        print(f'LAND round {round_}/{args.tries}: gating {sha[:12]} on main {old[:12]}; log {log}', flush=True)
        with open(log, 'a') as f:
            f.write(f'== round {round_}: {sha} on main {old}\n')
        passed, red, receipt = gate(worktree, log)
        if not passed:
            print(f'LAND RED: {", ".join(red) or "see the log"}; log {log}; receipt {receipt}', file=sys.stderr)
            return 1
        # The gate reads the working tree when its slot comes up, so a PASS can include edits that are not in sha.
        dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout
        if dirty or rev(worktree, 'HEAD') != sha:
            print(f'LAND REFUSED: {worktree} changed during the gate (uncommitted tracked edits or a new commit), so '
                  f'its PASS may not match {sha[:12]}; nothing merged. Commit the edits and run land.py again:\n{dirty}',
                  end='', file=sys.stderr)
            return 4
        if git(worktree, 'merge-base', '--is-ancestor', 'main', sha).returncode:
            print(f'LAND main moved to {rev(worktree, "main")[:12]} during the gate; rebasing again', flush=True)
            continue
        if git(main_checkout, 'branch', '--show-current').stdout.strip() != 'main':
            print(f'LAND REFUSED: {main_checkout} has no main checked out; nothing merged', file=sys.stderr)
            return 4
        # The Bash hook does not see this merge: the same dev PASS receipt rule is checked here.
        blocked = gate_guard.unpassed_merge(f'git merge --ff-only {sha}', str(main_checkout))
        if blocked is not None:
            print(f'LAND REFUSED: {blocked}', file=sys.stderr)
            return 4
        merge = git(main_checkout, 'merge', '--ff-only', sha)
        if merge.returncode:
            if rev(main_checkout, 'main') != old:
                print(f'LAND main moved to {rev(main_checkout, "main")[:12]} before the merge; rebasing again', flush=True)
                continue
            print(f'LAND REFUSED: `git -C {main_checkout} merge --ff-only {sha}` failed with main unmoved:', file=sys.stderr)
            print(merge.stdout + merge.stderr, end='', file=sys.stderr)
            return 4
        print(f'LANDED {old[:12]}..{sha[:12]}')
        print(f'next (run_in_background: true): python3 -I tools/qa/gate_daemon.py wait {old[:12]}..{sha[:12]}')
        return 0
    print(f'LAND GAVE UP: main moved during each of {args.tries} gate runs; run land.py again', file=sys.stderr)
    return 3


if __name__ == '__main__':
    sys.exit(main())
