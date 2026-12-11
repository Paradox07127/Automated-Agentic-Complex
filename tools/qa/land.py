#!/usr/bin/env python3
"""Lands a worktree's branch on main: rebases it on main, runs its dev gate and fast-forwards main to the gated commit.

Usage: land.py [--checkout <worktree>] [--tries N]
Each round runs `git rebase main` in the worktree, then the worktree's own `tools/qa/gate.py --profile dev --checkout
<worktree> --changed main`, its output streamed and kept in <main checkout>/.local/gate-logs/land-<branch>-<time>.log.
On GATE PASS it takes the one-slot `land` lock of tools/platform/fifo_lock.py and, holding it, fast-forwards the main
checkout to the gated commit if main is still its ancestor, else rebases and gates again ahead of the waiting gate runs
(the result cache reruns only what the new base changed). It queues like gate.py: run it in the background.
Exit codes: 0 landed, 1 gate red, 2 rebase conflict (left for the session to resolve), 3 main moved in each of N
rounds, 4 refused (uncommitted changes to tracked files, the main checkout itself, the worktree changed during the
gate, main not checked out there, no dev PASS receipt for the commit, or the merge failed with main unmoved).
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'platform'))
import fifo_lock  # noqa: E402
import gate_guard  # noqa: E402


def git(where, *args):
    return subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True)


def rev(where, name):
    return git(where, 'rev-parse', '--verify', '-q', f'{name}^{{commit}}').stdout.strip()


def gate(worktree, log, first):
    """Runs the worktree's dev gate, with first ahead of the waiting gate runs; returns (passed, red suite ids,
    receipt path)."""
    lines = []
    env = dict(os.environ, **{fifo_lock.FIRST_ENV: 'gate'}) if first else None
    with open(log, 'a') as f:
        run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--profile', 'dev',
                                '--checkout', str(worktree), '--changed', 'main'],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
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
    def gated(round_, first):
        """Rebases on main and runs the dev gate; returns (exit code or None, gated sha, main it was gated on)."""
        rebase = git(worktree, 'rebase', 'main')
        if rebase.returncode:
            files = git(worktree, 'diff', '--name-only', '--diff-filter=U').stdout.split()
            print(f'LAND CONFLICT: `git rebase main` stopped in {worktree}', file=sys.stderr)
            print(rebase.stdout + rebase.stderr, end='', file=sys.stderr)
            for name in files:
                print(f'conflict: {name}', file=sys.stderr)
            print(f'resolve them, `git -C {worktree} add <files>` and `git -C {worktree} rebase --continue`, then run '
                  f'land.py again; or give up with `git -C {worktree} rebase --abort`', file=sys.stderr)
            return 2, None, None
        sha, old = rev(worktree, 'HEAD'), rev(worktree, 'main')
        print(f'LAND round {round_}/{args.tries}: gating {sha[:12]} on main {old[:12]}; log {log}', flush=True)
        with open(log, 'a') as f:
            f.write(f'== round {round_}: {sha} on main {old}\n')
        passed, red, receipt = gate(worktree, log, first)
        if not passed:
            print(f'LAND RED: {", ".join(red) or "see the log"}; log {log}; receipt {receipt}', file=sys.stderr)
            return 1, None, None
        # The gate reads the working tree when its slot comes up, so a PASS can include edits that are not in sha.
        dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout
        if dirty or rev(worktree, 'HEAD') != sha:
            print(f'LAND REFUSED: {worktree} changed during the gate (uncommitted tracked edits or a new commit), so '
                  f'its PASS may not match {sha[:12]}; nothing merged. Commit the edits and run land.py again:\n{dirty}',
                  end='', file=sys.stderr)
            return 4, None, None
        return None, sha, old

    round_ = 1
    code, sha, old = gated(round_, False)
    if code is not None:
        return code
    # Without this lock every landing restarts the gates of the others in flight, which then queue behind all waiting
    # gate runs again: with many sessions landing at once none gets through.
    with fifo_lock.held('land', f'land {branch}', main_checkout / '.local/cache', lambda text: print(text, flush=True)):
        while True:
            if git(worktree, 'merge-base', '--is-ancestor', 'main', sha).returncode:
                if round_ == args.tries:
                    print(f'LAND GAVE UP: main moved during each of {args.tries} gate runs; run land.py again',
                          file=sys.stderr)
                    return 3
                round_ += 1
                print(f'LAND main moved to {rev(worktree, "main")[:12]} since the gate; rebasing again', flush=True)
                code, sha, old = gated(round_, True)
                if code is not None:
                    return code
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
                    continue
                print(f'LAND REFUSED: `git -C {main_checkout} merge --ff-only {sha}` failed with main unmoved:',
                      file=sys.stderr)
                print(merge.stdout + merge.stderr, end='', file=sys.stderr)
                return 4
            print(f'LANDED {old[:12]}..{sha[:12]}')
            print(f'next (run_in_background: true): python3 -I tools/qa/gate_daemon.py wait {old[:12]}..{sha[:12]}')
            return 0

if __name__ == '__main__':
    sys.exit(main())
