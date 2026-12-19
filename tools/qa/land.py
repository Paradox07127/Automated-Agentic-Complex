#!/usr/bin/env python3
"""Lands worktree branches on main in batches: each run gates its worktree and queues a green request, and the run that
gets the land lock stacks every queued request on main, runs one dev gate on the stack and fast-forwards main to it.

Usage: land.py [--checkout <worktree>] [--tries N]
A run rebases the worktree on main, links it (`gate_daemon.py link`) and runs its own `tools/qa/gate.py --profile dev
--changed main` in the worktree, behind the stack's gate runs, with its output in the log named below; a red there exits
1 at once and queues nothing. A green run writes a request to <main checkout>/.local/land-queue/ and waits for the
one-slot `land` lock of tools/platform/fifo_lock.py. A run whose request gets a result, while it waits or once it
holds the lock, prints it and exits; any other run holding the lock leads a batch: up to BATCH queued requests, oldest first. The leader stacks them in the runner-linked worktree
<main checkout>/.claude/worktrees/land-batch (a request based on the stack's head goes on as it is, any other is
cherry-picked), runs that worktree's `tools/qa/gate.py --profile dev --changed main`, with its output in
<main checkout>/.local/gate-logs/land-<branch>-<time>.log, and on GATE PASS fast-forwards main to the stack.
A red stack runs its red suites and those skipped behind them once more and lands when they pass there; else it is
searched by prefixes: the longest green prefix lands, the request after it is the one that turns the gate
red, and the requests after that are stacked again on the new main. A FAIL with no red suite (sources changed during
the run) is run once more; a second one, or a run with no receipt, refuses the batch and blames no request. Each gate
run first links the stack (`gate_daemon.py link`) for the commit it holds. A request that does not cherry-pick onto the
requests before it waits for the next batch. A landed request whose worktree still holds the requested commit moves to
its landed copy.
The request found red is checked before it is blamed: its prefix, unless it is the whole stack, runs the red suites and those skipped behind them
again, and a pass there lands the prefix; it is blamed only if its base alone passes the red suites its base knows
(else, on main, the batch is blocked; on a later prefix, that prefix lands and the request is stacked again). The stack
path must be land.py's own worktree of the repository, and each git step on it must leave it on the commit intended;
else the requests it holds are refused and nothing is merged.
Exit codes: 0 landed, 1 gate red (the worktree's own run or the stack), 5 blocked (main is red on those suites without any request; for the own run, by the runner's last verdict), 2 conflict with main (a rebase left for the session to resolve), 3 main moved in
each of N rounds, 4 refused (uncommitted changes to tracked files, the main checkout itself, the worktree moved since
its request, main not checked out there, no dev PASS receipt for the commit, the merge failed with main unmoved, the
stack path is not land.py's worktree, a git step or the link on the stack or the worktree failed, or the gate gave no
verdict).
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

# Requests one gate run stacks: each red one in a batch costs about log2(BATCH) more gate runs to find.
BATCH = 8
# The leader's current gate run on the stack, in the queue directory; gate_daemon.py status reads it.
LEADER = 'leader.json'


def git(where, *args):
    return subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True)


def rev(where, name):
    return git(where, 'rev-parse', '--verify', '-q', f'{name}^{{commit}}').stdout.strip()


class GateError(Exception):
    """The gate gave no verdict: it failed twice with no red suite in a receipt, or wrote none."""


def gate(worktree, log, first, only=None):
    """Runs the worktree's dev gate on the changes since main, or on the suites only names, with first ahead of the
    waiting gate runs; returns (passed, red suite ids, receipt path). A FAIL without a red suite runs once more, then
    raises GateError."""
    for attempt in range(2):
        lines = []
        env = dict(os.environ, **{fifo_lock.FIRST_ENV: 'gate'}) if first or attempt else None
        with open(log, 'a', encoding='utf-8') as f:
            run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--profile', 'dev',
                                    '--checkout', str(worktree),
                                    *(['--only', ','.join(only)] if only else ['--changed', 'main'])],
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
            red = [s['id'] for s in json.loads(Path(receipt).read_text(encoding='utf-8')).get('suites', []) if s.get('status') == 'FAIL']
        passed = code == 0 and lines[-1:] == ['GATE PASS']
        if passed or red:
            return passed, red, receipt
    raise GateError(f'LAND REFUSED: the gate in {worktree} exited {code} twice with no failed suite in '
                    f'{receipt or "a receipt"}; nothing merged; log {log}')


def unpassed(receipt):
    """The suites of the receipt that did not pass: the red ones, then those skipped behind a failed or fatal one."""
    data = json.loads(Path(receipt).read_text(encoding='utf-8'))
    ids = [s['id'] for s in data.get('suites', []) if s.get('status') != 'PASS']
    behind = [s['id'] for s in data.get('skipped_suites', []) if s.get('reason', '').startswith(('after failed ', 'after fatal '))]
    return list(dict.fromkeys(ids + behind))


class StackError(Exception):
    """The stack is not where land.py put it, is not land.py's own worktree or could not be linked: nothing in the batch
    can land."""


class Batch:
    """The leader's view of the queue: requests in, a result file for each request out."""

    def __init__(self, main_checkout, log, tries, branch):
        self.main, self.log, self.tries, self.branch = main_checkout, log, tries, branch
        self.queue = main_checkout / '.local/land-queue'
        self.stack = main_checkout / '.claude/worktrees/land-batch'
        self.runs = 0
        # The LAND lines of the batch, put before each request's result.
        self.story = []
        self.branches = []

    def say(self, line):
        print(line, flush=True)
        self.story.append(line)

    def pending(self):
        requests = []
        for path in sorted(self.queue.glob('*.json')):
            if path.name == LEADER or path.with_suffix('.result').exists():
                continue
            request = dict(json.loads(path.read_text(encoding='utf-8')), path=path)
            if fifo_lock.alive(request['pid']):
                requests.append(request)
            else:
                path.unlink(missing_ok=True)
        return requests[:BATCH]

    def settle(self, request, code, out='', err=''):
        """Writes the request's result, read by the run that queued it (or by this one)."""
        path = request['path'].with_suffix('.result')
        story = ''.join(line + '\n' for line in self.story)
        path.with_suffix('.tmp').write_text(json.dumps(dict(code=code, story=story, out=out, err=err)), encoding='utf-8')
        path.with_suffix('.tmp').replace(path)

    def prepare(self):
        if not self.stack.exists():
            git(self.main, 'worktree', 'prune')
            made = git(self.main, 'worktree', 'add', '-B', 'land-batch', str(self.stack), 'main')
            if made.returncode:
                raise SystemExit(f'LAND: git worktree add {self.stack} failed:\n{made.stderr}')
        self.owned()
        # A leader that died mid-stack leaves its cherry-pick.
        git(self.stack, 'cherry-pick', '--abort')

    def owned(self):
        """Raises StackError unless the stack is land.py's worktree of this repository: in a plain directory there, git
        would act on the main checkout."""
        found = git(self.stack, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir')
        common = git(self.main, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.strip()
        listed = {Path(line[len('worktree '):]).resolve() for line in
                  git(self.main, 'worktree', 'list', '--porcelain').stdout.splitlines() if line.startswith('worktree ')}
        top, mine = (found.stdout.split('\n') + ['', ''])[:2]
        if (found.returncode or self.stack.is_symlink() or Path(top).resolve() != self.stack.resolve()
                or Path(mine).resolve() != Path(common).resolve() or self.stack.resolve() not in listed
                or git(self.stack, 'branch', '--show-current').stdout.strip() not in ('', 'land-batch')):
            raise StackError(f'LAND REFUSED: {self.stack} is not the land worktree of {self.main} (its git worktree on '
                             'land-batch or a detached HEAD); nothing merged. Move it away, then run land.py again')

    def moved_to(self, sha):
        """Resets the stack to sha; raises StackError when it is not there after."""
        reset = git(self.stack, 'reset', '-q', '--hard', sha)
        if reset.returncode or rev(self.stack, 'HEAD') != sha:
            raise StackError(f'LAND REFUSED: `git -C {self.stack} reset --hard {sha[:12]}` failed; nothing merged:\n'
                             + reset.stderr)

    def stacked(self, batch, main_sha):
        """Stacks batch on main_sha; returns the requests on the stack, each with its range on it (base, tip)."""
        self.moved_to(main_sha)
        placed = []
        for request in batch:
            sha, worktree = request['sha'], Path(request['worktree'])
            if rev(worktree, 'HEAD') != sha:
                self.settle(request, 4, err=f'LAND REFUSED: {worktree} moved since its request for {sha[:12]}; nothing '
                                            f'merged. Run land.py again for its new commit\n')
                continue
            head = rev(self.stack, 'HEAD')
            if git(self.stack, 'merge-base', '--is-ancestor', head, sha).returncode == 0:
                merge = git(self.stack, 'merge', '-q', '--ff-only', sha)
                if merge.returncode or rev(self.stack, 'HEAD') != sha:
                    self.settle(request, 4, err=f'LAND REFUSED: `git -C {self.stack} merge --ff-only {sha[:12]}` '
                                                f'failed; nothing merged:\n{merge.stdout}{merge.stderr}')
                    self.moved_to(head)
                    continue
            else:
                listed = git(self.stack, 'rev-list', '--reverse', f'{head}..{sha}')
                if listed.returncode:
                    self.settle(request, 4, err=f'LAND REFUSED: `git -C {self.stack} rev-list {head[:12]}..{sha[:12]}` '
                                                f'failed; nothing merged:\n{listed.stderr}')
                    continue
                commits = listed.stdout.split()
                picked = git(self.stack, 'cherry-pick', '--empty=drop', *commits) if commits else None
                if picked and not picked.returncode and git(self.stack, 'merge-base', '--is-ancestor', head,
                                                            'HEAD').returncode:
                    self.settle(request, 4, err=f'LAND REFUSED: the cherry-pick of {sha[:12]} left {self.stack} off '
                                                f'{head[:12]}; nothing merged\n')
                    self.moved_to(head)
                    continue
                if picked and picked.returncode:
                    files = git(self.stack, 'diff', '--name-only', '--diff-filter=U').stdout.split()
                    git(self.stack, 'cherry-pick', '--abort')
                    self.moved_to(head)
                    if placed:
                        print(f'LAND {request["branch"]} does not apply after the requests before it '
                              f'({", ".join(files) or picked.stderr.strip()}); it waits for the next batch', flush=True)
                        continue
                    self.settle(request, 2, err=f'LAND CONFLICT: {request["branch"]} does not apply on main '
                                f'{main_sha[:12]}:\n' + ''.join(f'conflict: {name}\n' for name in files) +
                                (picked.stderr if not files else '') +
                                f'run `git -C {worktree} rebase main`, resolve, then run land.py again\n')
                    continue
            placed.append(dict(request, range=(head, rev(self.stack, 'HEAD'))))
        return placed

    def merged(self, tip, old):
        """Fast-forwards main from old to tip; returns None, 'moved' when main is no longer old, or a refusal."""
        if rev(self.main, 'main') != old:
            return 'moved'
        if git(self.main, 'branch', '--show-current').stdout.strip() != 'main':
            return f'LAND REFUSED: {self.main} has no main checked out; nothing merged'
        # The Bash hook does not see this merge: the same dev PASS receipt rule is checked here.
        blocked = gate_guard.unpassed_merge(f'git merge --ff-only {tip}', str(self.main))
        if blocked is not None:
            return f'LAND REFUSED: {blocked}'
        merge = git(self.main, 'merge', '--ff-only', tip)
        if merge.returncode:
            if rev(self.main, 'main') != old:
                return 'moved'
            return (f'LAND REFUSED: `git -C {self.main} merge --ff-only {tip}` failed with main unmoved:\n'
                    + merge.stdout + merge.stderr)
        return None

    def landed(self, requests, old, tip):
        for request in requests:
            base, mine = request['range']
            wait = (f'next (run_in_background: true): python3 -I tools/qa/gate_daemon.py wait {base[:12]}..{mine[:12]}'
                    if base != mine else f'{request["branch"]} had no commits over main')
            self.settle(request, 0, out=f'LANDED {old[:12]}..{tip[:12]}\nlanded as {mine}\n{wait}\n')

    def suites(self):
        """The suite ids the stack's gate knows: those its tools/qa/suites.json and private/suites.json define."""
        ids = set(json.loads((self.stack / 'tools/qa/suites.json').read_text(encoding='utf-8'))['suites'])
        private = self.stack / 'private/suites.json'
        if private.is_file():
            ids |= set(json.loads(private.read_text(encoding='utf-8'))['suites'])
        return ids

    def gated(self, sha, step, only=None):
        self.moved_to(sha)
        leader = self.queue / LEADER
        leader.with_suffix('.tmp').write_text(json.dumps(dict(
            branch=self.branch, log=str(self.log), branches=self.branches, run=self.runs + 1, step=step,
            started=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))), encoding='utf-8')
        leader.with_suffix('.tmp').replace(leader)
        with open(self.log, 'a', encoding='utf-8') as f:
            f.write(f'== run {self.runs + 1}: {sha} on main {rev(self.main, "main")}\n')
            f.flush()
            # The venv and the Pi runtime follow the locks of the commit the stack now holds.
            linked = subprocess.run([sys.executable, '-I', str(self.main / 'tools/qa/gate_daemon.py'), 'link',
                                     str(self.stack)], stdout=f, stderr=subprocess.STDOUT)
        if linked.returncode:
            raise StackError(f'LAND REFUSED: `gate_daemon.py link {self.stack}` exited {linked.returncode} on '
                             f'{sha[:12]}; nothing merged; log {self.log}')
        result = gate(self.stack, self.log, True, only)
        self.runs += 1
        after = rev(self.stack, 'HEAD')
        if after != sha:
            raise StackError(f'LAND REFUSED: {self.stack} moved from {sha[:12]} to {after[:12] or "nothing"} during '
                             f'its gate run; nothing merged; log {self.log}')
        return result

    def red(self, request, red, receipt, on):
        self.settle(request, 1, err=f'LAND RED: {", ".join(red) or "see the log"} with {request["branch"]} on main '
                                    f'{on[:12]}; log {self.log}; receipt {receipt}\n')

    def lead(self):
        queued = self.pending()
        self.story = []
        try:
            self.led(queued)
        except (StackError, GateError) as error:
            print(error, flush=True)
            for request in queued:
                if not request['path'].with_suffix('.result').exists():
                    self.settle(request, 4, err=f'{error}\n')
        finally:
            (self.queue / LEADER).unlink(missing_ok=True)

    def led(self, batch):
        moves = 0
        self.prepare()
        while batch:
            old = rev(self.main, 'main')
            placed = self.stacked(batch, old)
            if not placed:
                return
            self.branches = [r['branch'] for r in placed]
            self.say(f'LAND batch of {len(placed)} on main {old[:12]}: {", ".join(self.branches)}; log {self.log}')
            tip = placed[-1]['range'][1]
            passed, red, receipt = self.gated(tip, 'batch')
            if not passed:
                again = unpassed(receipt)
                passed, red, receipt = self.gated(tip, 'again', only=again)
                if passed:
                    with open(self.log, 'a', encoding='utf-8') as f:
                        f.write(f'LAND flaky: {", ".join(again)} passed on rerun\n')
                    self.say(f'LAND flaky: {", ".join(again)} passed on rerun')
            if passed:
                refused = self.merged(tip, old)
                if refused is None:
                    self.say(f'LANDED {old[:12]}..{tip[:12]}')
                    self.landed(placed, old, tip)
                    return
                if refused != 'moved':
                    for request in placed:
                        self.settle(request, 4, err=refused + '\n')
                    return
                moves += 1
                if moves == self.tries:
                    for request in placed:
                        self.settle(request, 3, err=f'LAND GAVE UP: main moved during each of {self.tries} gate runs; '
                                                    'run land.py again\n')
                    return
                self.say(f'LAND main moved to {rev(self.main, "main")[:12]} since the gate; stacking again')
                continue
            # Prefix i is main plus placed[:i]: prefix lo passed (prefix 0 is main), prefix hi is red.
            lo, hi, last = 0, len(placed), (red, receipt)
            while hi - lo > 1:
                mid = (lo + hi) // 2
                passed, red, receipt = self.gated(placed[mid - 1]['range'][1], f'prefix {mid} of {len(placed)}')
                if passed:
                    lo = mid
                else:
                    hi, last = mid, (red, receipt)
            culprit = placed[hi - 1]
            # Prefix hi is red once: its red suites and those skipped behind them run on it again, and a pass there
            # (every other suite of the selection passed in the red run) means the red was the machine's load. The
            # whole stack ran them again above.
            again = unpassed(last[1])
            if hi < len(placed) and self.gated(culprit['range'][1], 'again', only=again)[0]:
                self.say(f'LAND {", ".join(again)} passed again with {culprit["branch"]}: not its red')
                lo = hi
            else:
                # A request is red only if its base alone passes the same suites: a suite red on main, or on the
                # private directory every checkout shares, would otherwise blame each batch's first request in turn,
                # and the prefix before it may not have selected that suite. A suite its base does not know passes
                # there.
                base = culprit['range'][0]
                self.moved_to(base)
                known = [suite for suite in last[0] if suite in self.suites()]
                _, red, receipt = self.gated(base, 'base', only=known) if known else (True, [], None)
                red = [suite for suite in red if suite in last[0]]
                if red and lo == 0:
                    self.say(f'LAND main is red on {", ".join(red)} without any request')
                    for request in placed:
                        self.settle(request, 5, err=f'LAND BLOCKED: main {old[:12]} is red on {", ".join(red)} '
                                    f'without any request; nothing merged; log {self.log}; receipt {receipt}. Run '
                                    'land.py again once main or the private directory is fixed\n')
                    return
                if red:
                    self.say(f'LAND {", ".join(red)} red before {culprit["branch"]} too: not its red; it is stacked '
                             'again')
                    hi = lo
                else:
                    self.say(f'LAND red: {culprit["branch"]} turns the gate red ({", ".join(last[0])})')
                    self.red(culprit, *last, culprit['range'][0])
            batch = placed[hi:]
            if lo:
                tip = placed[lo - 1]['range'][1]
                refused = self.merged(tip, old)
                if refused is None:
                    self.say(f'LANDED {old[:12]}..{tip[:12]}')
                    self.landed(placed[:lo], old, tip)
                elif refused == 'moved':
                    batch = placed[:lo] + batch
                else:
                    for request in placed[:lo]:
                        self.settle(request, 4, err=refused + '\n')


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
    branch = git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.strip().replace('/', '-')
    log = main_checkout / '.local/gate-logs' / f'land-{branch}-{time.strftime("%Y%m%d-%H%M%S")}.log'
    log.parent.mkdir(parents=True, exist_ok=True)
    sha, main_sha = rev(worktree, 'HEAD'), rev(main_checkout, 'main')
    # A request red on its own would turn its batch red and cost the batch a prefix search.
    with open(log, 'a', encoding='utf-8') as f:
        f.write(f'== own run: {sha} on main {main_sha}\n')
        f.flush()
        linked = subprocess.run([sys.executable, '-I', str(main_checkout / 'tools/qa/gate_daemon.py'), 'link',
                                 str(worktree)], stdout=f, stderr=subprocess.STDOUT)
    if linked.returncode:
        print(f'LAND REFUSED: `gate_daemon.py link {worktree}` exited {linked.returncode}; nothing queued; log {log}',
              file=sys.stderr)
        return 4
    try:
        passed, red, receipt = gate(worktree, log, False)
    except GateError as error:
        print(error, file=sys.stderr)
        return 4
    if not passed:
        # The runner's last verdict, when red on a commit main holds, names the suites main is red on without any request.
        status = main_checkout / '.local/gate-daemon/status.json'
        last = (json.loads(status.read_text(encoding='utf-8')).get('last') or {}) if status.is_file() else {}
        mains = (set(last.get('red', [])) if last.get('result') == 'FAIL' and last.get('sha')
                 and git(main_checkout, 'merge-base', '--is-ancestor', last['sha'], main_sha).returncode == 0 else set())
        if red and set(red) <= mains:
            print(f'LAND BLOCKED: main {last["sha"][:12]} is red on {", ".join(red)} (the runner\'s verdict) without '
                  f'this request; nothing queued; log {log}. Run land.py again once main is green', file=sys.stderr)
            return 5
        also = [suite for suite in red if suite in mains]
        print(f'LAND RED: {", ".join(suite for suite in red if suite not in mains)} with {branch} on main '
              f'{main_sha[:12]}; log {log}; receipt {receipt}'
              + (f'; red on main {last["sha"][:12]} too: {", ".join(also)}' if also else ''), file=sys.stderr)
        return 1
    batch = Batch(main_checkout, log, args.tries, branch)
    batch.queue.mkdir(parents=True, exist_ok=True)
    request = batch.queue / f'{time.time_ns():020d}-{os.getpid()}.json'
    # Written aside and renamed: a leader reads every *.json in the queue.
    request.with_suffix('.req').write_text(json.dumps(dict(worktree=str(worktree), branch=branch, sha=sha, pid=os.getpid())), encoding='utf-8')
    request.with_suffix('.req').replace(request)
    print(f'LAND queued {sha[:12]} of {branch}', flush=True)
    result = request.with_suffix('.result')
    try:
        # A request a leader settles while this run waits is done without the lock: waited is None then.
        with fifo_lock.held('land', f'land {branch}', main_checkout / '.local/cache',
                            lambda text: print(text, flush=True), stop=result.exists) as waited:
            # A request the leader could not stack after the ones before it is still pending.
            while not result.exists():
                batch.lead()
        done = json.loads(result.read_text(encoding='utf-8'))
    finally:
        request.unlink(missing_ok=True)
        result.unlink(missing_ok=True)
    if waited is not None:
        print(f'LAND waited {waited / 60:.1f} min for the land lock', flush=True)
    # A run that led a batch printed its LAND lines as they came.
    print(('' if batch.runs else done['story']) + done['out'], end='')
    print(done['err'], end='', file=sys.stderr)
    landed = next((line[len('landed as '):] for line in done['out'].splitlines() if line.startswith('landed as ')), None)
    if (done['code'] == 0 and landed and landed != sha and rev(worktree, 'HEAD') == sha
            and git(worktree, 'merge-base', '--is-ancestor', landed, 'main').returncode == 0):
        moved = git(worktree, 'reset', '-q', '--keep', landed)
        if moved.returncode:
            print(f'LAND note: {worktree} stays on {sha[:12]}; its landed copy is {landed[:12]}: {moved.stderr.strip()}',
                  file=sys.stderr)
    return done['code']


if __name__ == '__main__':
    sys.exit(main())
