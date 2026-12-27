#!/usr/bin/env python3
"""Lands worktree branches on main in batches.

Usage: land.py [--checkout <worktree>] [--tries N]
A run rebases its worktree on main unless it holds main already, refuses merge commits, queues a request in <main checkout>/.local/land-queue/ and waits for the `land` lock.
The run that gets it stacks up to BATCH requests in .claude/worktrees/land-batch, runs the dev gate there with its output
in .local/gate-logs/land-<branch>-<time>.log, and on GATE PASS fast-forwards main and refs/endfield/green. That PASS is
the verdict on the commits. On macOS this also starts gate_daemon.py for nightly checks. On Windows run with the
agentd Python interpreter or set AGENTD_PYTHON; the dev gate uses its local Windows suites.
A red stack retries its failed suites, then bisects prefixes with them; a prefix lands only after a --changed run of its
own, and a request is blamed only when its base passes the suites it fails. A test that was red under other branches in the
last day runs on main alone before anything else.
A conflict in generated files alone is solved by running their generators again.
Commits in the worktree's own clone of the private repository land with it, in a batch of one: they are stacked on that
repository's main in a clone, gated there with the request, and its main moves right before main.
Exit codes: 0 landed, 1 the request turns the gate red, 2 conflict with main, 3 main moved in each of N rounds, 4 refused
(stderr says why), 5 main is red on those suites without any request (a notification says so too).
"""
import argparse
import datetime
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'platform'))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'release'))
import fifo_lock  # noqa: E402
from release import GREEN  # noqa: E402
from gate import is_worktree, load_suites, on_stop, profile_suites, receipt_path, red_suites  # noqa: E402
from gate_daemon import clone_private, failed_tests, notify, read_jsonl, record_flaky, utc  # noqa: E402

# Requests one gate run stacks: each red one in a batch costs about log2(BATCH) more gate runs to find.
BATCH = 8
# The leader's current gate run on the stack, in the queue directory; gate_daemon.py status reads it.
LEADER = 'leader.json'
VENV = 'agent/.venv/bin/python3'
# {generated file: the commands that write it}. Not gen_messages.py's: it writes into the private directory, by a link the live one.
GENERATED = {name: [[VENV, '-I', f'protocol/tools/{script}.py', '--write']] for script, names in {
    'gen_plugins': ['agent/agentd/infra/plugins_generated.py', 'protocol/plugins/plugins.generated.mts'],
    'gen_settings': ['agent/agentd/infra/settings_generated.py', 'protocol/settings/settings.generated.mts'],
    'gen_routes': ['protocol/ui-bridge/routes.json', 'web/src/bridge/agentd-routes.generated.ts',
                   'agent/agentd/infra/request_schemas_generated.py'],
    'gen_c12': ['agent/agentd/infra/control_generated.py', 'app/helpers/mac/Sources/HelperCore/OpTable.generated.swift',
                'app/helpers/windows/src/ops_table.generated.h', 'app/electron/src/common/ops.generated.ts'],
    'gen_errors': ['protocol/errors/errors.generated.ts', 'agent/agentd/infra/errors_generated.py'],
    'gen_reasons': ['agent/agentd/voice/reasons_generated.py', 'web/src/domain/voiceReasons.generated.ts'],
}.items() for name in names}


def git(where, *args):
    return subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True,
                          encoding='utf-8', errors='replace')


def rev(where, name):
    return git(where, 'rev-parse', '--verify', '-q', f'{name}^{{commit}}').stdout.strip()


def conflicts(where):
    return git(where, 'diff', '--name-only', '--diff-filter=U').stdout.split()


def through(where, main_checkout, verb, *args):
    """`git <verb> <args>` in where, a rebase or cherry-pick; a stop on GENERATED files alone goes on with them written again."""
    run = git(where, verb, *args)
    while run.returncode and (files := conflicts(where)) and GENERATED.keys() >= set(files):
        # The generators import some of these files: conflict marks would stop them.
        if git(where, 'checkout', '--ours', '--', *files).returncode:
            break
        commands = {tuple(command): None for name in files for command in GENERATED[name]}
        python = os.environ.get('AGENTD_PYTHON', sys.executable) if os.name == 'nt' else str(main_checkout / VENV)
        done = [subprocess.run([python if command[0] == VENV else command[0], *command[1:]], cwd=where,
                               capture_output=True).returncode for command in commands]
        if any(done):
            git(where, 'checkout', '-m', '--', *files)
            break
        print(f'LAND wrote again after a conflict: {", ".join(files)}', flush=True)
        git(where, 'add', '-u')
        run = git(where, '-c', 'core.editor=true', verb, '--continue')
    return run


class MainRed(Exception):
    """main alone fails suites the batch fails: (suites, receipt)."""


class Refused(Exception):
    """No request of the batch can land: the gate gave no verdict twice, or the stack is not as land.py put it."""


def remove_readonly(function, path, error):
    # Git sets the Windows read-only attribute on objects in the stack's disposable private clone.
    if function is not os.unlink or not isinstance(error, PermissionError):
        raise error
    os.chmod(path, 0o600)
    function(path)


def gate(worktree, log, only=None, fresh=False):
    """((passed, red suites, receipt), directory of a red run's logs) of the worktree's dev gate; no verdict twice raises
    Refused. fresh: reads no stored result."""
    env = dict(os.environ, **{fifo_lock.FIRST_ENV: 'gate'})
    if os.name == 'nt':
        env.setdefault('AGENTD_PYTHON', sys.executable)
    head = rev(worktree, 'HEAD')
    for _ in range(2):
        lines = []
        with open(log, 'a', encoding='utf-8') as f:
            command = [sys.executable, '-I', str(worktree / 'tools/qa/gate.py'), '--profile', 'dev',
                       '--checkout', str(worktree), *(['--only', ','.join(only)] if only else ['--changed', 'main']),
                       *(['--no-cache'] if fresh else [])]
            run = fifo_lock.start_child(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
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
                fifo_lock.release_child(run)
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
        if passed and not data.get('suites') and head != rev(worktree, 'main'):
            raise Refused(f'LAND REFUSED: no dev suite ran for {head[:12]}; log {log}')
        if passed and Path(receipt).resolve().parent != (worktree / '.local/gate-receipts/dev').resolve():
            raise Refused(f'LAND REFUSED: GATE PASS without a stored dev receipt for {head[:12]}; log {log}')
        if passed or red:
            return (passed, red, receipt), next((line[len('logs: '):] for line in lines if line.startswith('logs: ')), None)
    raise Refused(f'LAND REFUSED: no stable dev gate verdict after two runs in {worktree}; '
                    f'nothing merged; log {log}')


def unpassed(receipt):
    """The suites of the receipt that did not pass: the red ones, then those skipped behind a failed one."""
    data = json.loads(Path(receipt).read_text(encoding='utf-8'))
    ids = [s['id'] for s in data.get('suites', []) if s.get('status') != 'PASS']
    behind = [s['id'] for s in data.get('skipped_suites', []) if s.get('reason', '').startswith('after failed ')]
    return list(dict.fromkeys(ids + behind))


class Batch:

    def __init__(self, main_checkout, log, tries, branch):
        self.main, self.log, self.tries, self.branch = main_checkout, log, tries, branch
        self.queue = main_checkout / '.local/land-queue'
        self.stack = main_checkout / '.claude/worktrees/land-batch'
        self.runs = 0
        self.story = []
        self.branches = []
        self.state = main_checkout / '.local/gate-daemon'
        self.pair = self.state / 'land-pair.json'
        # The private repository's main and its commit with the request's on it, while the stack has its own clone.
        self.private = None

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
        # One with commits of the private repository goes alone.
        paired = next((n for n, request in enumerate(requests) if request.get('private')), BATCH)
        return requests[:min(BATCH, max(paired, 1))]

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

    def unpaired(self):
        """Takes the stack's private directory away; gate_daemon.py link puts the link to the live one there."""
        own, self.private = self.stack / 'private', None
        if own.is_symlink():
            own.unlink()
        elif os.name == 'nt' and own.is_junction():
            own.rmdir()
        elif own.exists():
            if os.name == 'nt':
                shutil.rmtree(own, onexc=remove_readonly)
            else:
                shutil.rmtree(own)

    def paired(self, request):
        """Gives the stack a clone of the private repository with the request's commits on its main; False when they conflict."""
        live, own, theirs = self.main / 'private', self.stack / 'private', Path(request['worktree']) / 'private'
        self.unpaired()
        sha = request['private']
        try:
            base = clone_private(live, own)
        except subprocess.CalledProcessError as error:
            raise Refused(f'LAND REFUSED: {live} could not be cloned into {self.stack}: {error}; nothing merged. Run land.py again')
        if git(own, 'fetch', '-q', str(theirs), 'HEAD').returncode or rev(own, 'FETCH_HEAD') != sha:
            raise Refused(f'LAND REFUSED: {theirs} moved since its request for {sha[:12]}; nothing merged. Run land.py again')
        commits = git(own, 'rev-list', '--reverse', '--cherry-pick', '--right-only', f'{base}...{sha}').stdout.split()
        if git(own, 'merge-base', '--is-ancestor', base, sha).returncode == 0:
            picked = git(own, 'reset', '-q', '--hard', sha)
        else:
            # None are left when they reached that main while the request waited.
            picked = git(own, 'cherry-pick', '--empty=drop', *commits) if commits else None
        if picked and picked.returncode:
            files = conflicts(own)
            self.settle(request, 2, err=f'LAND CONFLICT: the private commits of {request["branch"]} do not apply on '
                        f'{live} main {base[:12]}:\n' + (''.join(f'conflict: {own.name}/{name}\n' for name in files) or picked.stderr) +
                        f'run `git -C {theirs} fetch {live} main` and `git -C {theirs} rebase FETCH_HEAD`, resolve, then run '
                        'land.py again\n')
            return False
        self.private = base, rev(own, 'HEAD')
        return True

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
                picked = through(self.stack, self.main, 'cherry-pick', '--empty=drop', *commits) if commits else None
                if picked and not picked.returncode and git(self.stack, 'merge-base', '--is-ancestor', head,
                                                            'HEAD').returncode:
                    self.settle(request, 4, err=f'LAND REFUSED: the cherry-pick of {sha[:12]} left {self.stack} off '
                                                f'{head[:12]}; nothing merged\n')
                    self.moved_to(head)
                    continue
                if picked and picked.returncode:
                    files = conflicts(self.stack)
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
        if self.private:
            refused = self.merged_private(tip, old)
            if refused:
                return refused
        merge = git(self.main, 'merge', '--ff-only', tip)
        if merge.returncode:
            if self.private and (left := self.undone(*self.private)):
                return left
            if rev(self.main, 'main') != old:
                return 'moved'
            return (f'LAND REFUSED: `git -C {self.main} merge --ff-only {tip}` failed with main unmoved:\n'
                    + merge.stdout + merge.stderr)
        self.pair.unlink(missing_ok=True)
        git(self.main, 'update-ref', GREEN, tip)
        return None

    def merged_private(self, tip, old):
        """Fast-forwards the private repository's main right before main, once both can; returns 'moved', a refusal or None."""
        live, (before, named) = self.main / 'private', self.private
        if rev(live, 'main') != before:
            return 'moved'
        if git(live, 'branch', '--show-current').stdout.strip() != 'main':
            return f'LAND REFUSED: {live} has no main checked out; nothing merged'
        git(live, 'fetch', '-q', str(self.stack / 'private'), 'HEAD')
        for where, sha in ((self.main, tip), (live, named)):
            # A dry run. It also refuses over a file git ignores, which merge would replace.
            free = git(where, 'read-tree', '-n', '-m', '-u', 'HEAD', sha)
            if free.returncode:
                return (f'LAND REFUSED: {where} has files in the way of {sha[:12]}, mostly uncommitted changes to the same '
                        f'files; nothing merged:\n{free.stderr}')
        # What settled() reads when this process is killed before main has moved too.
        self.pair.with_suffix('.tmp').write_text(json.dumps(dict(before=before, named=named, old=old, tip=tip)), encoding='utf-8')
        self.pair.with_suffix('.tmp').replace(self.pair)
        merge = git(live, 'merge', '-q', '--ff-only', '--no-overwrite-ignore', named)
        if merge.returncode:
            self.pair.unlink()
            if rev(live, 'main') != before:
                return 'moved'
            return f'LAND REFUSED: `git -C {live} merge --ff-only {named[:12]}` failed; nothing merged:\n{merge.stdout}{merge.stderr}'
        return None

    def undone(self, before, named):
        """Takes the private repository's main back to before; a line that says what is left when it holds more than named by now."""
        live = self.main / 'private'
        if rev(live, 'main') == named and git(live, 'reset', '-q', '--keep', before).returncode == 0:
            self.pair.unlink()
            return None
        return (f'LAND REFUSED: main did not move, but {live} main is at {rev(live, "main")[:12]} and holds {named[:12]}, which goes '
                f'with it: somebody works there now. {self.pair} names both halves; the next land.py run tries main again')

    def settled(self):
        """Ends a pair of merges that was cut between the two: main follows, or the private repository's main goes back."""
        if not self.pair.is_file():
            return
        cut = json.loads(self.pair.read_text(encoding='utf-8'))
        holds = lambda where, sha: git(where, 'merge-base', '--is-ancestor', sha, 'main').returncode == 0
        if holds(self.main, cut['tip']) or not holds(self.main / 'private', cut['named']):
            self.pair.unlink()
        elif rev(self.main, 'main') == cut['old'] and git(self.main, 'merge', '--ff-only', cut['tip']).returncode == 0:
            self.pair.unlink()
            self.say(f'LAND finished a landing that was cut off: main {cut["old"][:12]}..{cut["tip"][:12]}')
        elif left := self.undone(cut['before'], cut['named']):
            raise Refused(left)

    def landed(self, requests, old, tip):
        with open(self.state / 'landed.jsonl', 'a', encoding='utf-8') as f:
            for request in requests:
                base, mine = request['range']
                f.write(json.dumps(dict(at=utc(), session=request.get('session'), branch=request['branch'],
                                        base=base, tip=mine, **(dict(private=self.private[1]) if self.private else {}),
                                        commits=git(self.main, 'rev-list', f'{base}..{mine}').stdout.split())) + '\n')
        for request in requests:
            base, mine = request['range']
            empty = '' if base != mine else f'{request["branch"]} had no commits over main\n'
            if self.private:
                empty += f'private landed {self.private[0][:12]}..{self.private[1][:12]}\n'
            self.settle(request, 0, out=f'LANDED {old[:12]}..{tip[:12]}\nlanded as {mine}\n{empty}')

    def gated(self, sha, step, only=None, *, probe=False, fresh=False):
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
            linker = (self.stack if os.name == 'nt' else self.main) / 'tools/qa/gate_daemon.py'
            linked = subprocess.run([sys.executable, '-I', str(linker), 'link',
                                     str(self.stack)], stdout=f, stderr=subprocess.STDOUT)
        if linked.returncode:
            raise Refused(f'LAND REFUSED: `gate_daemon.py link {self.stack}` exited {linked.returncode} on '
                             f'{sha[:12]}; nothing merged; log {self.log}')
        if probe:
            # A later request may introduce a new suite. An empty --only would accidentally run --changed.
            known = set(profile_suites(load_suites(self.stack / 'tools/qa/suites.json',
                                                   self.stack / 'private/gate-suites.json'), 'dev'))
            only = [sid for sid in only if sid in known]
        if probe and not only:
            result = True, [], None
        else:
            result, self.logs = gate(self.stack, self.log, only, fresh)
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
            if self.private:
                self.unpaired()

    def probe_main(self, old, suites):
        """Raises MainRed when main alone fails one of suites twice. It reads no stored result: a test can turn red by the clock."""
        _, red, receipt = self.gated(old, 'base', only=suites, probe=True, fresh=True)
        if red:
            _, red, receipt = self.gated(old, 'base again', only=red, probe=True, fresh=True)
        if red and rev(self.main, 'main') == old:
            raise MainRed(red, receipt)

    def red_before(self, found):
        """The suites of found with a test that stayed red in the last day without these branches."""
        since = utc(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=1))
        before = {(record['suite'], test) for record in read_jsonl(self.state / 'land-red.jsonl') for test in record['tests']
                  if record['at'] >= since and not set(record['branches']) & set(self.branches)}
        return [suite for suite, (tests, _) in found.items() if any((suite, test) in before for test in tests)]

    def checked(self, sha, step):
        for _ in range(2):
            result = self.gated(sha, step)
            if result[0]:
                return result
            first = json.loads(Path(result[2]).read_text(encoding='utf-8'))
            again = unpassed(result[2])
            found = failed_tests(result[1], result[2], self.logs)
            # With private commits on the stack led() probes main, with the live private directory, only when the request stays red.
            if (known := self.red_before(found)) and not self.private:
                self.say(f'LAND red under other branches too in the last day: {", ".join(known)}; running main alone')
                self.probe_main(rev(self.main, 'main'), known)
            retry = self.gated(sha, 'again', only=again)
            second = json.loads(Path(retry[2]).read_text(encoding='utf-8'))
            if any(first.get(k) != second.get(k) for k in ('head', 'main', 'source', 'suites_sha256', 'runner_sha256')):
                self.say('LAND inputs changed between runs: checking the candidate again')
                continue
            if retry[0]:
                self.say(f'LAND flaky: {", ".join(again)} passed on rerun')
                record_flaky(self.state, sha, found)
            else:
                with open(self.state / 'land-red.jsonl', 'a', encoding='utf-8') as f:
                    for suite, (tests, _) in found.items():
                        f.write(json.dumps(dict(at=utc(), suite=suite, tests=tests, branches=self.branches)) + '\n')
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
        self.state.mkdir(parents=True, exist_ok=True)
        self.prepare()
        self.settled()
        while batch:
            old = rev(self.main, 'main')
            self.unpaired()
            placed = self.stacked(batch, old)
            if not placed or placed[0].get('private') and not self.paired(placed[0]):
                return
            self.branches = [r['branch'] for r in placed]
            self.say(f'LAND batch of {len(placed)} on main {old[:12]}: {", ".join(self.branches)}; log {self.log}')
            try:
                count, fault = self.candidate(placed)
                if not count:
                    # Main, unlike any other lower bound, has not yet been probed.
                    self.unpaired()
                    self.probe_main(old, fault[0])
            except MainRed as error:
                red, receipt = error.args
                self.say(f'LAND main is red on {", ".join(red)} without any request')
                notify('Agentic Complex main 红，合入停住', f'{old[:8]} 红: {", ".join(red)}')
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
            # A signal between the two merges would leave one half.
            # Windows termination cannot be masked. settled() recovers an interrupted pair.
            if os.name != 'nt':
                previous = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGHUP})
            try:
                refused = self.merged(tip, old) if count else ('moved' if rev(self.main, 'main') != old else None)
            finally:
                if os.name != 'nt':
                    signal.pthread_sigmask(signal.SIG_SETMASK, previous)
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
    own, live, private = worktree / 'private', main_checkout / 'private', None
    if own.is_dir() and not own.is_symlink() and not (os.name == 'nt' and own.is_junction()) and (live / '.git').exists():
        if not (own / '.git').exists():
            print(f'LAND note: {own} is a copy without its .git; what changed in it does not land', file=sys.stderr)
        elif dirty := git(own, 'status', '--porcelain').stdout:
            print(f'LAND REFUSED: uncommitted changes in {own}; commit or delete them first:\n{dirty}', end='', file=sys.stderr)
            return 4
        elif git(own, 'fetch', '-q', str(live), 'main').returncode == 0 and git(
                own, 'rev-list', '--cherry-pick', '--right-only', '--no-merges', 'FETCH_HEAD...HEAD').stdout:
            private = rev(own, 'HEAD')
    # A rebase would replay the solved conflicts of a branch that merged main; its merges are refused below instead.
    holds = git(worktree, 'merge-base', '--is-ancestor', 'main', 'HEAD').returncode == 0
    rebase = None if holds else through(worktree, main_checkout, 'rebase', 'main')
    if rebase and rebase.returncode:
        files = conflicts(worktree)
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
    on_stop(stop)
    batch = Batch(main_checkout, log, args.tries, branch)
    batch.queue.mkdir(parents=True, exist_ok=True)
    request = batch.queue / f'{time.time_ns():020d}-{os.getpid()}.json'
    # Written aside and renamed: a leader reads every *.json in the queue.
    request.with_suffix('.req').write_text(json.dumps(dict(worktree=str(worktree), branch=branch, sha=sha, pid=os.getpid(), private=private,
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
    if done['code'] == 0 and os.name != 'nt':
        subprocess.run([sys.executable, '-I', str(main_checkout / 'tools/qa/gate_daemon.py'), 'ensure'])
    return done['code']


if __name__ == '__main__':
    sys.exit(main())
