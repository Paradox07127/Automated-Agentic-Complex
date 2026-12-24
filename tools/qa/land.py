#!/usr/bin/env python3
"""Lands worktree branches on main in batches.

Usage: land.py [--checkout <worktree>] [--tries N]
A run rebases its worktree on main unless it holds main already, refuses merge commits, queues a request in <main checkout>/.local/land-queue/ and waits for the `land` lock.
The run that gets it stacks up to BATCH requests in .claude/worktrees/land-batch, runs the dev gate there with its output
in .local/gate-logs/land-<branch>-<time>.log, and on GATE PASS fast-forwards main and refs/endfield/green. That PASS is
the verdict on the commits; gate_daemon.py, started here when it does not run, checks the whole of main once a night.
A red stack retries its failed suites, then bisects prefixes with them; a prefix lands only after a --changed run of its
own, and a request is blamed only when its base passes the suites it fails.
Exit codes: 0 landed, 1 the request turns the gate red, 2 conflict with main, 3 main moved in each of N rounds, 4 refused
(stderr says why), 5 main is red on those suites without any request.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'platform'))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'release'))
import fifo_lock  # noqa: E402
from release import GREEN  # noqa: E402
from gate import is_worktree, load_suites, profile_suites, receipt_path, red_suites  # noqa: E402

# Requests one gate run stacks: each red one in a batch costs about log2(BATCH) more gate runs to find.
BATCH = 8
# The leader's current gate run on the stack, in the queue directory; gate_daemon.py status reads it.
LEADER = 'leader.json'


def git(where, *args):
    return subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True,
                          encoding='utf-8', errors='replace')


def rev(where, name):
    return git(where, 'rev-parse', '--verify', '-q', f'{name}^{{commit}}').stdout.strip()


class Refused(Exception):
    """No request of the batch can land: the gate gave no verdict twice, or the stack is not as land.py put it."""


def gate(worktree, log, only=None):
    """(passed, red suites, receipt) of the worktree's dev gate; no verdict twice raises Refused."""
    env = dict(os.environ, **{fifo_lock.FIRST_ENV: 'gate'})
    head = rev(worktree, 'HEAD')
    for _ in range(2):
        lines = []
        with open(log, 'a', encoding='utf-8') as f:
            run = subprocess.Popen([sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--profile', 'dev',
                                    '--checkout', str(worktree),
                                    *(['--only', ','.join(only)] if only else ['--changed', 'main'])],
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                   encoding='utf-8', errors='replace', env=env)
            try:
                for line in run.stdout:
                    f.write(line)
                    f.flush()
                    print(line, end='', flush=True)
                    lines.append(line.rstrip('\n'))
            except BaseException:
                run.terminate()
                raise
            finally:
                code = run.wait()
        receipt = receipt_path(lines)
        if not receipt or not Path(receipt).is_file():
            continue
        data = json.loads(Path(receipt).read_text(encoding='utf-8'))
        # Shipping or test inputs can drift even when a suite also failed. Repeat the same selection.
        if 'SOURCES-CHANGED FAIL' in lines or data.get('source', {}).get('changed_during_run'):
            continue
        if data.get('profile') != 'dev' or data.get('head') != head:
            continue
        if not only and (data.get('selection') or {}).get('base') != 'main':
            continue
        red = red_suites(data)
        passed = code == 0 and lines[-1:] == ['GATE PASS'] and data.get('result') == 'PASS' and not red
        if passed and Path(receipt).resolve().parent != (worktree / '.local/gate-receipts/dev').resolve():
            raise Refused(f'LAND REFUSED: GATE PASS without a stored dev receipt for {head[:12]}; log {log}')
        if passed or red:
            return passed, red, receipt
    raise Refused(f'LAND REFUSED: no stable dev gate verdict after two runs in {worktree}; '
                    f'nothing merged; log {log}')


def unpassed(receipt):
    """The suites of the receipt that did not pass: the red ones, then those skipped behind a failed or fatal one."""
    data = json.loads(Path(receipt).read_text(encoding='utf-8'))
    ids = [s['id'] for s in data.get('suites', []) if s.get('status') != 'PASS']
    behind = [s['id'] for s in data.get('skipped_suites', []) if s.get('reason', '').startswith(('after failed ', 'after fatal '))]
    return list(dict.fromkeys(ids + behind))


class Batch:

    def __init__(self, main_checkout, log, tries, branch):
        self.main, self.log, self.tries, self.branch = main_checkout, log, tries, branch
        self.queue = main_checkout / '.local/land-queue'
        self.stack = main_checkout / '.claude/worktrees/land-batch'
        self.runs = 0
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
        # In a plain directory there, git would act on the main checkout.
        if not is_worktree(self.main, self.stack) or \
                git(self.stack, 'branch', '--show-current').stdout.strip() not in ('', 'land-batch'):
            raise Refused(f'LAND REFUSED: {self.stack} is not the land worktree of {self.main} (its git worktree on '
                             'land-batch or a detached HEAD); nothing merged. Move it away, then run land.py again')

    def moved_to(self, sha):
        reset = git(self.stack, 'reset', '-q', '--hard', sha)
        if reset.returncode or rev(self.stack, 'HEAD') != sha:
            raise Refused(f'LAND REFUSED: `git -C {self.stack} reset --hard {sha[:12]}` failed; nothing merged:\n'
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
        """Fast-forwards main from old to tip, and green to it; returns None, 'moved' when main is no longer old, or a refusal."""
        if rev(self.main, 'main') != old:
            return 'moved'
        if git(self.main, 'branch', '--show-current').stdout.strip() != 'main':
            return f'LAND REFUSED: {self.main} has no main checked out; nothing merged'
        merge = git(self.main, 'merge', '--ff-only', tip)
        if merge.returncode:
            if rev(self.main, 'main') != old:
                return 'moved'
            return (f'LAND REFUSED: `git -C {self.main} merge --ff-only {tip}` failed with main unmoved:\n'
                    + merge.stdout + merge.stderr)
        git(self.main, 'update-ref', GREEN, tip)
        return None

    def landed(self, requests, old, tip):
        state = self.main / '.local/gate-daemon'
        state.mkdir(parents=True, exist_ok=True)
        with open(state / 'landed.jsonl', 'a', encoding='utf-8') as f:
            for request in requests:
                base, mine = request['range']
                f.write(json.dumps(dict(at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), session=request.get('session'),
                                        base=base, tip=mine,
                                        commits=git(self.main, 'rev-list', f'{base}..{mine}').stdout.split())) + '\n')
        for request in requests:
            base, mine = request['range']
            empty = '' if base != mine else f'{request["branch"]} had no commits over main\n'
            self.settle(request, 0, out=f'LANDED {old[:12]}..{tip[:12]}\nlanded as {mine}\n{empty}')

    def gated(self, sha, step, only=None, *, probe=False):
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
            raise Refused(f'LAND REFUSED: `gate_daemon.py link {self.stack}` exited {linked.returncode} on '
                             f'{sha[:12]}; nothing merged; log {self.log}')
        if probe:
            # A later request may introduce a new suite. An empty --only would accidentally run --changed.
            known = set(profile_suites(load_suites(self.stack / 'tools/qa/suites.json',
                                                   self.stack / 'private/suites.json'), 'dev'))
            only = [sid for sid in only if sid in known]
        if probe and not only:
            result = True, [], None
        else:
            result = gate(self.stack, self.log, only)
            self.runs += 1
        after = rev(self.stack, 'HEAD')
        if after != sha:
            raise Refused(f'LAND REFUSED: {self.stack} moved from {sha[:12]} to {after[:12] or "nothing"} during '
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
        except Refused as error:
            print(error, flush=True)
            for request in queued:
                if not request['path'].with_suffix('.result').exists():
                    self.settle(request, 4, err=f'{error}\n')
        finally:
            (self.queue / LEADER).unlink(missing_ok=True)

    def checked(self, sha, step):
        for _ in range(2):
            result = self.gated(sha, step)
            if result[0]:
                return result
            first = json.loads(Path(result[2]).read_text(encoding='utf-8'))
            again = unpassed(result[2])
            retry = self.gated(sha, 'again', only=again)
            second = json.loads(Path(retry[2]).read_text(encoding='utf-8'))
            if any(first.get(k) != second.get(k) for k in ('head', 'main', 'source', 'suites_sha256', 'runner_sha256')):
                self.say('LAND inputs changed between runs: checking the candidate again')
                continue
            if retry[0]:
                self.say(f'LAND flaky: {", ".join(again)} passed on rerun')
            return retry
        raise Refused(f'LAND REFUSED: inputs kept changing at {sha[:12]}; log {self.log}')

    def candidate(self, placed):
        """Return the verified prefix length and any failure immediately after it. Each new search is shorter."""
        end, fault = len(placed), None
        while end:
            step = 'batch' if end == len(placed) else f'check prefix {end}'
            passed, red, receipt = self.checked(placed[end - 1]['range'][1], step)
            if passed:
                break
            # Only actual failures guide the probes. gate.py --only adds their transitive prerequisites.
            lo, hi, green = 0, end, set()
            while hi - lo > 1:
                mid = (lo + hi) // 2
                probe = self.gated(placed[mid - 1]['range'][1], f'prefix {mid} of {end}', only=red, probe=True)
                if probe[0]:
                    lo, green = mid, set(red)
                else:
                    hi = mid
                    _, red, receipt = probe
            if hi < end:
                # Only the top of the search was already retried. Recheck a red probe and its blocked suites.
                passed, red, receipt = self.gated(placed[hi - 1]['range'][1], 'again', only=unpassed(receipt))
                if passed:
                    end, fault = hi, None
                    continue
            # A nonempty lower bound has already passed the probe. Recheck it only if the failure changed.
            end, fault = lo, (red, receipt)
            if lo and set(red) - green:
                if not self.gated(placed[lo - 1]['range'][1], 'base', only=red, probe=True)[0]:
                    fault = None  # shared failure: validate the prefix and restack the next request
        return end, fault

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
            count, fault = self.candidate(placed)
            if not count:
                # Main, unlike any other lower bound, has not yet been probed.
                _, red, receipt = self.gated(old, 'base', only=fault[0], probe=True)
                if red and rev(self.main, 'main') == old:
                    self.say(f'LAND main is red on {", ".join(red)} without any request')
                    for request in placed:
                        self.settle(request, 5, err=f'LAND BLOCKED: main {old[:12]} is red on {", ".join(red)} '
                                    f'without any request; nothing merged; log {self.log}; receipt {receipt}. Run '
                                    'land.py again once main or the private directory is fixed\n')
                    return
            stopped = [r for r in placed[:count] if not r['path'].exists() or not fifo_lock.alive(r['pid'])]
            if stopped:
                self.say(f'LAND stopped while it waited: {", ".join(r["branch"] for r in stopped)}; stacking again')
                batch = [r for r in placed if r not in stopped]
                continue
            tip = placed[count - 1]['range'][1] if count else old
            refused = self.merged(tip, old) if count else ('moved' if rev(self.main, 'main') != old else None)
            if refused:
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
                batch = placed
                continue
            if count:
                self.say(f'LANDED {old[:12]}..{tip[:12]}')
                self.landed(placed[:count], old, tip)
            if fault:
                culprit = placed[count]
                self.say(f'LAND red: {culprit["branch"]} turns the gate red ({", ".join(fault[0])})')
                self.red(culprit, *fault, culprit['range'][0])
                count += 1
            batch = placed[count:]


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
    # A new file that .git/info/exclude matches by name would silently stay out of the commit.
    tracked = {(str(Path(name).parent), Path(name).suffix)
               for name in git(worktree, 'ls-files', '-z').stdout.split('\0') if name}
    missed = [name for name in git(worktree, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard',
                                   '--directory').stdout.split('\0')
              if name and not name.endswith('/') and Path(name).suffix
              and (str(Path(name).parent), Path(name).suffix) in tracked and not (main_checkout / name).exists()]
    if missed:
        print(f'LAND REFUSED: git ignores these new files beside tracked files of their kind in {worktree}; '
              f'commit them with `git add -f` or delete them:\n' + ''.join(f'{name}\n' for name in missed),
              end='', file=sys.stderr)
        return 4
    # A rebase would replay the solved conflicts of a branch that merged main; its merges are refused below instead.
    holds = git(worktree, 'merge-base', '--is-ancestor', 'main', 'HEAD').returncode == 0
    rebase = None if holds else git(worktree, 'rebase', 'main')
    if rebase and rebase.returncode:
        files = git(worktree, 'diff', '--name-only', '--diff-filter=U').stdout.split()
        print(f'LAND CONFLICT: `git rebase main` stopped in {worktree}', file=sys.stderr)
        print(rebase.stdout + rebase.stderr, end='', file=sys.stderr)
        for name in files:
            print(f'conflict: {name}', file=sys.stderr)
        print(f'resolve them, `git -C {worktree} add <files>` and `git -C {worktree} rebase --continue`, then run '
              f'land.py again; or give up with `git -C {worktree} rebase --abort`', file=sys.stderr)
        return 2
    merges = git(worktree, 'log', '--merges', '--abbrev=12', '--format=%h %s', 'main..HEAD').stdout
    if merges:
        print(f'LAND REFUSED: main takes no merge commits (CONTRIBUTING.md):\n{merges}'
              f'One feature: `git -C {worktree} reset --soft main` and commit it once. Several: `git -C {worktree} rebase '
              'main` drops the merges; keep one commit for each feature', file=sys.stderr)
        return 4
    branch = git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.strip().replace('/', '-')
    log = main_checkout / '.local/gate-logs' / f'land-{branch}-{time.strftime("%Y%m%d-%H%M%S")}.log'
    log.parent.mkdir(parents=True, exist_ok=True)
    sha = rev(worktree, 'HEAD')
    def stop(signum, _frame):
        raise SystemExit(128 + signum)
    # The finally below withdraws the request and stops the gate run.
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    batch = Batch(main_checkout, log, args.tries, branch)
    batch.queue.mkdir(parents=True, exist_ok=True)
    request = batch.queue / f'{time.time_ns():020d}-{os.getpid()}.json'
    # Written aside and renamed: a leader reads every *.json in the queue.
    request.with_suffix('.req').write_text(json.dumps(dict(worktree=str(worktree), branch=branch, sha=sha, pid=os.getpid(),
                                                         session=os.environ.get('CLAUDE_CODE_SESSION_ID'))), encoding='utf-8')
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
    print(('' if batch.runs else done['story']) + done['out'], end='')
    print(done['err'], end='', file=sys.stderr)
    landed = next((line[len('landed as '):] for line in done['out'].splitlines() if line.startswith('landed as ')), None)
    if (done['code'] == 0 and landed and landed != sha and rev(worktree, 'HEAD') == sha
            and git(worktree, 'merge-base', '--is-ancestor', landed, 'main').returncode == 0):
        moved = git(worktree, 'reset', '-q', '--keep', landed)
        if moved.returncode:
            print(f'LAND note: {worktree} stays on {sha[:12]}; its landed copy is {landed[:12]}: {moved.stderr.strip()}',
                  file=sys.stderr)
    if done['code'] == 0:
        subprocess.run([sys.executable, '-I', str(main_checkout / 'tools/qa/gate_daemon.py'), 'ensure'])
    return done['code']


if __name__ == '__main__':
    sys.exit(main())
