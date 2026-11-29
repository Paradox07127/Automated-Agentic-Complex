#!/usr/bin/env python3
"""The one gate runner: verifies each new main commit in its own checkout and keeps refs/endfield/green.

Usage: gate_daemon.py ensure | serve | status [--json] | wait <base>..<tip> | link <worktree> | pack [--profile FILE] [--local] |
       release [--sha SHA] [--profile FILE]
link    gives a session's worktree the runner's links to the main checkout's ignored inputs and a cloned agent/.venv;
        it and each runner checkout sync that venv to the checkout's hashed Python locks with uv when they change.
ensure  installs the git reference-transaction hook of tools/qa/main_moved.py and starts serve in the background unless
        it runs; serve runs from the runner checkout, not the caller's tree.
serve   every 30 s, one job in this order:
        1. a new refs/heads/main runs `gate.py --profile commit` in <root>/.claude/worktrees/gr; PASS moves
           refs/endfield/green; FAIL reruns once on the same commit (a second PASS is recorded as flaky).
        2. a second FAIL bisects the first-parent commits since green with --only <red suites and what they require>,
           runs the red suites once more on main's tip (a PASS is recorded as flaky and reverts nothing), then
           reverts the first red commit on top of main in gr and runs the commit profile there. A PASS, or fewer red
           suites and no new one, fast-forwards the main checkout's main branch to the revert (merge --ff-only, never
           pushed); only a PASS moves green. A red event lists the files under the suites' git-ignored paths modified
           since green.
        3. once main is verified and this Mac's input has been idle IDLE_S, a green not yet run on the mac profile
           runs `gate.py --profile mac --changed <refs/endfield/green-mac>`; PASS moves refs/endfield/green-mac, a
           second FAIL bisects under the mac profile and reverts nothing.
        4. --no-cache on green once a day.
        gr changes only under the one-slot `runner` lock of tools/platform/fifo_lock.py; each gate.py run takes its
        own `gate` slot. Receipts go to the main checkout's .local/gate-receipts.
pack    builds the gated release of main, as main is when pack starts, in <root>/.claude/worktrees/pk; release.py builds
        it only with a PASS commit or release receipt for that commit. The app ships no characters.
        --local signs without notarizing: an app for this Mac only.
        --profile <file> builds with that release profile (AAC_RELEASE_PROFILE, which the fingerprint, the dirty check,
        the receipts and packaging read); without a PASS receipt of its fingerprint, it runs `gate.py --profile commit`
        on main in the runner checkout first (FAIL reruns once) and builds only when that passes.
wait    blocks until the commit profile has judged the commits of <base>..<tip> (a lone sha is sha^..sha), then prints
        one RUNNER line: exit 0 PASS or FLAKY, 1 when one of them is the first red commit (REVERTED or RED), 2 when the
        red comes from outside them (BLOCKED), 3 when the runner stops. A session runs it in the background after it
        fast-forwards main, so that the exit wakes it.
release runs `gate.py --profile release` on main (or --sha) in the runner checkout; only to publish or close a phase.
        FAIL reruns once on the same commit (a second PASS is recorded as flaky). --profile as for pack.
State lives in <root>/.local/gate-daemon/ (status.json, events.jsonl, daemon.log, logs/, and landed.jsonl, where
the git reference-transaction hook ensure installs records who moved main, via tools/qa/main_moved.py). Stdlib only.
"""
import argparse
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import traceback

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/release'))
import gate_receipt  # noqa: E402
from release import PROFILE_ENV, default_profile  # noqa: E402
import source_fingerprint  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/platform'))
import fifo_lock  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
import main_moved  # noqa: E402

POLL_S = 30
FULL_EVERY = datetime.timedelta(hours=24)
KEEP_LOGS = 10
GREEN = 'refs/endfield/green'
GREEN_MAC = 'refs/endfield/green-mac'
MAIN = 'refs/heads/main'
# Seconds without keyboard or mouse input before the mac profile, which takes the GPU and opens windows, may run.
IDLE_S = 300
# The fifo_lock locks status lists.
LOCKS = ['runner', 'gate', 'gpu', 'private-build']
# Inputs a checkout takes from the main checkout; the release profile's catalog and ui_art add the directories they
# name.
LINKS = ['.local/inputs', '.local/cache/character-system',
         '.local/cache/personal-agent-runtime', '.local/gate-receipts', '.local/pi-runtime']
# release.py in any checkout looks for receipts here; the runner's receipts must land in the main checkout's store.
RECEIPTS = '.local/gate-receipts'
# The hashed Python locks agentd's suites import from (tools/release/harness_runtime.py PYTHON_LOCKS, which a test
# holds it equal to). A literal: private/remote/winhost.py reads it with ast.literal_eval.
VENV_LOCKS = ['agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock']
# In a checkout's agent/.venv: the sha256 of the VENV_LOCKS contents it was last synced to.
VENV_STAMP = '.gate-locks'


def utc(moment=None):
    return (moment or datetime.datetime.now(datetime.timezone.utc)).strftime('%Y-%m-%dT%H:%M:%SZ')


def parse_utc(text):
    return datetime.datetime.strptime(text, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=datetime.timezone.utc)


def git(cwd, *args):
    return subprocess.run(['git', '-C', str(cwd), *args], check=True, capture_output=True, text=True).stdout.strip()


def rev(cwd, ref):
    out = subprocess.run(['git', '-C', str(cwd), 'rev-parse', '--verify', '-q', f'{ref}^{{commit}}'],
                         capture_output=True, text=True)
    return out.stdout.strip() if out.returncode == 0 else None


def main_root():
    here = Path(__file__).resolve().parent
    common = subprocess.run(['git', '-C', str(here), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                            capture_output=True, text=True).stdout.strip()
    return Path(common).parent if common else here.parents[1]


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def lock_pid(lock):
    try:
        return int((Path(lock) / 'pid').read_text().strip())
    except (OSError, ValueError):
        return None


def acquire(lock, label, wait=True):
    """Takes the mkdir lock as tools/platform/gpu-lock.sh does; a dead pid is reclaimed, our own pid (after execv) kept."""
    lock = Path(lock)
    lock.parent.mkdir(parents=True, exist_ok=True)
    while True:
        try:
            lock.mkdir()
            break
        except FileExistsError:
            pid = lock_pid(lock)
            if pid == os.getpid():
                break
            if pid is not None and not alive(pid):
                shutil.rmtree(lock, ignore_errors=True)
                continue
            # Without a pid a lock younger than 30 s may be one whose holder is still writing it.
            try:
                stale = pid is None and time.time() - lock.stat().st_mtime > 30
            except FileNotFoundError:
                continue
            if stale:
                shutil.rmtree(lock, ignore_errors=True)
                continue
            if not wait:
                return False
            time.sleep(5)
    (lock / 'pid').write_text(f'{os.getpid()}\n')
    (lock / 'owner').write_text(f'{label} {utc()}\n')
    return True


@contextlib.contextmanager
def held(lock, label):
    acquire(lock, label)
    try:
        yield
    finally:
        shutil.rmtree(lock, ignore_errors=True)


def idle_seconds():
    """Seconds since this Mac's last keyboard or mouse input; None when ioreg does not say."""
    out = subprocess.run(['ioreg', '-c', 'IOHIDSystem', '-d', '4'], capture_output=True, text=True).stdout
    found = re.search(r'"HIDIdleTime" = (\d+)', out)
    return int(found.group(1)) / 1e9 if found else None


def read_jsonl(path):
    """The complete lines of an append-only JSON-lines file; a line still being written is left out."""
    return [json.loads(line) for line in path.read_text().split('\n')[:-1] if line] if path.is_file() else []


def notify(title, text):
    subprocess.run(['osascript', '-e', 'on run argv', '-e',
                    'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text],
                   capture_output=True)


def with_requires(checkout, suites):
    """suites plus what they require in the checkout's tools/qa/suites.json and private/suites.json (gate.load_suites
    merges both); --only does not add those itself."""
    defined = {}
    for name in ('tools/qa/suites.json', 'private/suites.json'):
        path = Path(checkout) / name
        if path.is_file():
            defined.update(json.loads(path.read_text())['suites'])
    picked, todo = list(suites), list(suites)
    while todo:
        for need in defined.get(todo.pop(), {}).get('requires', []):
            if need not in picked:
                picked.append(need)
                todo.append(need)
    return picked


def prune(logs):
    dirs = sorted((p for p in Path(logs).iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime)
    for old in dirs[:-KEEP_LOGS]:
        shutil.rmtree(old, ignore_errors=True)


class Daemon:
    def __init__(self, root):
        self.root = Path(root)
        self.state = self.root / '.local/gate-daemon'
        self.logs = self.state / 'logs'
        self.gr = self.root / '.claude/worktrees/gr'
        self.pk = self.root / '.claude/worktrees/pk'
        cache = self.root / '.local/cache'
        self.daemon_lock = cache / 'gate-daemon.lock'
        # The fifo_lock directory of the one-slot `runner` lock, held whenever gr changes.
        self.locks = cache
        self.pack_lock = cache / 'pack.lock'
        self.self_hash = sha256(__file__)

    def load(self):
        path = self.state / 'status.json'
        return json.loads(path.read_text()) if path.is_file() else {}

    def update(self, **fields):
        status = self.load()
        status.update(fields)
        self.state.mkdir(parents=True, exist_ok=True)
        tmp = self.state / f'.status.{os.getpid()}.tmp'
        tmp.write_text(json.dumps(status, indent=1) + '\n')
        os.replace(tmp, self.state / 'status.json')
        return status

    def event(self, kind, **fields):
        self.state.mkdir(parents=True, exist_ok=True)
        line = json.dumps(dict(at=utc(), event=kind, **fields))
        with open(self.state / 'events.jsonl', 'a') as f:
            f.write(line + '\n')
        print(line, flush=True)

    def prepare(self, checkout):
        if not checkout.exists():
            checkout.parent.mkdir(parents=True, exist_ok=True)
            git(self.root, 'worktree', 'add', '--detach', str(checkout), MAIN)
        # tools/platform/agentd-python.sh takes <checkout>/agent/.venv/bin/python for the checkout's suites.
        if not os.path.lexists(checkout / 'agent/.venv'):
            (checkout / 'agent').mkdir(parents=True, exist_ok=True)
            subprocess.run(['cp', '-c', '-R', str(self.root / 'agent/.venv'), str(checkout / 'agent/.venv')], check=True)

    def checkout(self, checkout, sha):
        self.prepare(checkout)
        git(checkout, 'checkout', '-q', '--force', '--detach', sha)
        git(checkout, 'clean', '-fd')
        self.sync_venv(checkout)
        self.link(checkout)

    def sync_venv(self, checkout):
        """Installs the checkout's hashed Python locks into its agent/.venv when they differ from the last sync."""
        locks = [checkout / name for name in VENV_LOCKS]
        key = hashlib.sha256(b''.join(path.read_bytes() for path in locks)).hexdigest()
        stamp = checkout / 'agent/.venv' / VENV_STAMP
        if stamp.is_file() and stamp.read_text() == key:
            return
        subprocess.run(['uv', 'pip', 'install', '--python', str(checkout / 'agent/.venv/bin/python'), '--require-hashes',
                        '--only-binary=:all:', *[arg for path in locks for arg in ('-r', str(path))]], check=True)
        stamp.write_text(key)

    def link(self, checkout):
        """Links the git-ignored inputs the gates and packaging read from the main checkout into checkout."""
        checkout = Path(checkout)
        names = list(LINKS)
        private = checkout / 'private'
        # A worktree's own copy of that directory has no history anywhere else; it is kept, never replaced.
        if (self.root / 'private').is_dir() and not os.path.lexists(private):
            private.symlink_to(self.root / 'private')
        # Read after the link: the local profile is private/release/release.json.
        profile = json.loads(default_profile(checkout).read_text())
        for path in [profile['character_catalog'], profile.get('ui_art')]:
            # A build output's whole .local/output/<name>, else its top directory (.local/library).
            if path: names.append(str(Path(*Path(path).parts[:3 if Path(path).parts[1] == 'output' else 2])))
        (self.root / RECEIPTS).mkdir(parents=True, exist_ok=True)
        for name in names:
            link = checkout / name
            if not os.path.lexists(link):
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(self.root / name)

    def run_gate(self, logs_name, *extra, profile='commit'):
        """Runs gate.py in the runner checkout; returns (passed, red suite ids, receipt path)."""
        command = [sys.executable, '-I', str(self.gr / 'tools/qa/gate.py'), '--profile', profile,
                   '--checkout', str(self.gr), '--logs', str(self.logs / logs_name), *extra]
        print(' '.join(command), flush=True)
        self.logs.mkdir(parents=True, exist_ok=True)
        done = subprocess.run(command, cwd=self.gr, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        print(done.stdout, end='', flush=True)
        lines = done.stdout.splitlines()
        receipt = next((line[len('receipt: '):] for line in reversed(lines) if line.startswith('receipt: ')), None)
        red = []
        if receipt and Path(receipt).is_file():
            red = [s['id'] for s in json.loads(Path(receipt).read_text()).get('suites', []) if s.get('status') == 'FAIL']
        prune(self.logs)
        return done.returncode == 0 and lines[-1:] == ['GATE PASS'], red, receipt

    def commit_info(self, sha):
        when, subject = git(self.root, 'log', '-1', '--format=%aI%x00%s', sha).split('\0', 1)
        landed = next((r for r in reversed(read_jsonl(self.state / 'landed.jsonl')) if sha in r['commits']), None)
        by = landed and {key: landed[key] for key in ('session', 'cwd', 'processes')}
        return dict(sha=sha, author_time=when, subject=subject, landed_by=by)

    def bisect(self, green, sha, red, profile='commit'):
        """The first first-parent commit after green that fails red (sha itself fails); None without green."""
        if not green:
            return None
        commits = git(self.root, 'rev-list', '--first-parent', '--reverse', f'{green}..{sha}').split()
        lo, hi = 0, len(commits) - 1
        while lo < hi:
            mid = (lo + hi) // 2
            with fifo_lock.held('runner', f'gate-daemon bisect {commits[mid][:12]}', self.locks):
                self.checkout(self.gr, commits[mid])
                only = ['--only', ','.join(with_requires(self.gr, red))] if red else []
                passed = self.run_gate(commits[mid][:12], *only, profile=profile)[0]
            self.event('bisect', sha=commits[mid], result='PASS' if passed else 'FAIL')
            if passed:
                lo = mid + 1
            else:
                hi = mid
        with fifo_lock.held('runner', f'gate-daemon checkout {sha[:12]}', self.locks):
            self.checkout(self.gr, sha)
        return self.commit_info(commits[lo])

    def private_changed(self, green):
        """The files under the suites' git-ignored paths modified since green's commit time, sorted."""
        # The runner's own gate.py: the one in gr is whatever commit gr has checked out.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import gate
        return sorted(gate.private_changes(self.gr, gate.load_suites(), green))

    def verify(self, sha):
        before = self.load().get('last') or {}
        self.update(current=dict(sha=sha, kind='verify', started_at=utc()))
        try:
            with fifo_lock.held('runner', f'gate-daemon verify {sha[:12]}', self.locks):
                self.checkout(self.gr, sha)
                passed, red, receipt = self.run_gate(sha[:12])
            first_red, reran, first_bad = red, not passed, None
            if reran:
                self.event('rerun', sha=sha, suites=red)
                with fifo_lock.held('runner', f'gate-daemon rerun {sha[:12]}', self.locks):
                    self.checkout(self.gr, sha)
                    passed, red, receipt = self.run_gate(f'{sha[:12]}-rerun')
            if passed:
                git(self.root, 'update-ref', GREEN, sha)
                self.event('green', sha=sha, receipt=receipt)
                if reran:
                    flaky = self.load().get('flaky', [])[-19:] + [dict(sha=sha, suites=first_red, at=utc())]
                    self.update(flaky=flaky)
                if before.get('result') == 'FAIL':
                    notify('Endfield 门禁转绿', f'{sha[:8]} 通过 commit 档')
            else:
                green = rev(self.root, GREEN)
                first_bad = self.bisect(green, sha, red)
                changed = self.private_changed(green) if green else []
                extra = dict(private_changed=changed[:20]) if green else {}
                self.update(last_red=dict(sha=sha, suites=red, at=utc(), receipt=receipt, first_bad=first_bad, **extra))
                self.event('red', sha=sha, suites=red, first_bad=first_bad, **extra)
                culprit = f'，首个红提交 {first_bad["sha"][:8]} {first_bad["subject"]}' if first_bad else ''
                private = f'，private 自 green 起改了 {len(changed)} 个文件' if changed else ''
                notify('Endfield 门禁红', f'{sha[:8]} 红: {", ".join(red) or "见日志"}{culprit}{private}')
            self.update(verified=sha, last=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red,
                                                receipt=receipt, finished_at=utc()))
            if first_bad:
                self.revert(first_bad, red)
        finally:
            self.update(current=None)

    def revert(self, first_bad, red):
        """Reverts first_bad on top of main in gr; when the commit profile passes there, fast-forwards the main
        checkout's main to the revert and moves green to it."""
        culprit, subject = first_bad['sha'], first_bad['subject']
        with fifo_lock.held('runner', f'gate-daemon revert {culprit[:12]}', self.locks):
            tip = rev(self.root, MAIN)
            self.checkout(self.gr, tip)
            # A third failure of the red suites, now on main's tip, before anything is reverted: a flaky suite that
            # failed twice would otherwise revert an innocent commit once the revert's own run passes.
            flaky, now = False, []
            if red:
                flaky, now, _ = self.run_gate(f'{tip[:12]}-recheck', '--only', ','.join(with_requires(self.gr, red)))
            sha, passed = None, False
            if not flaky:
                merge = ['-m', '1'] if len(git(self.gr, 'rev-list', '--parents', '-n', '1', culprit).split()) > 2 else []
                undone = subprocess.run(['git', '-C', str(self.gr), 'revert', '--no-edit', *merge, culprit],
                                        capture_output=True, text=True)
                if undone.returncode != 0:
                    subprocess.run(['git', '-C', str(self.gr), 'revert', '--abort'], capture_output=True)
                else:
                    sha = git(self.gr, 'rev-parse', 'HEAD')
                    passed, left, receipt = self.run_gate(f'{sha[:12]}-revert')
        fields = {}
        if flaky:
            self.update(flaky=self.load().get('flaky', [])[-19:] + [dict(sha=tip, suites=red, at=utc())])
            result, text = 'flaky', f'{", ".join(red)} 在 main 顶上重跑通过，没有回退 {culprit[:8]}'
        elif sha is None:
            result, text = 'conflict', f'回退 {culprit[:8]} {subject} 冲突，没有回退'
        # With several red commits since green, one revert fixes only its own suites; it lands when its red suites are
        # some of the tip's, and the next verify bisects to the next one. A failed run that names no suite (no receipt,
        # SOURCES-CHANGED) proves nothing.
        elif not passed and not (left and set(left) < set(now)):
            changed = self.private_changed(rev(self.root, GREEN))
            private = f'，private 自 green 起改了 {len(changed)} 个文件' if changed else ''
            result, text = 'still-red', f'回退 {culprit[:8]} 没有修好任何红套件{private}'
        else:
            # merge --ff-only moves whatever branch the main checkout has checked out.
            branch = subprocess.run(['git', '-C', str(self.root), 'symbolic-ref', '-q', 'HEAD'], capture_output=True,
                                    text=True).stdout.strip()
            ff = subprocess.run(['git', '-C', str(self.root), 'merge', '--ff-only', sha], capture_output=True, text=True) \
                if branch == MAIN else subprocess.CompletedProcess([], 1, '', f'the main checkout has {branch or "no branch"} checked out')
            if ff.returncode != 0:
                fields = dict(error=ff.stderr.strip().splitlines())
                result, text = 'ff-refused', f'回退 {culprit[:8]} 通过但 main 没能快进: {" ".join(fields["error"][:1])}'
            elif passed:
                git(self.root, 'update-ref', GREEN, sha)
                self.update(verified=sha, last=dict(sha=sha, result='PASS', red=[], receipt=receipt, finished_at=utc()))
                result, text = 'merged', f'已回退 {culprit[:8]} {subject}'
            else:
                result, text = 'merged', f'已回退 {culprit[:8]} {subject}；仍红: {", ".join(left)}'
        self.update(last_revert=dict(culprit=culprit, revert=sha, result=result, at=utc()))
        self.event('revert', culprit=culprit, revert=sha, result=result, suites=red, **fields)
        notify('Endfield 门禁自动回退', text)

    def mac_run(self, sha):
        """Runs the mac profile on green sha, with --changed since green-mac; FAIL reruns once, a second FAIL bisects."""
        base = rev(self.root, GREEN_MAC)
        changed = ['--changed', base] if base else []
        self.update(current=dict(sha=sha, kind='mac', started_at=utc()))
        try:
            with fifo_lock.held('runner', f'gate-daemon mac {sha[:12]}', self.locks):
                self.checkout(self.gr, sha)
                passed, red, receipt = self.run_gate(f'{sha[:12]}-mac', *changed, profile='mac')
            first_red, reran = red, not passed
            if reran:
                self.event('rerun', sha=sha, suites=red, profile='mac')
                with fifo_lock.held('runner', f'gate-daemon mac-rerun {sha[:12]}', self.locks):
                    self.checkout(self.gr, sha)
                    passed, red, receipt = self.run_gate(f'{sha[:12]}-mac-rerun', *changed, profile='mac')
            if passed:
                git(self.root, 'update-ref', GREEN_MAC, sha)
                self.event('green-mac', sha=sha, receipt=receipt)
                if reran:
                    flaky = self.load().get('flaky', [])[-19:] + [dict(sha=sha, suites=first_red, at=utc())]
                    self.update(flaky=flaky)
            else:
                first_bad = self.bisect(base, sha, red, profile='mac')
                self.update(last_mac_red=dict(sha=sha, suites=red, at=utc(), receipt=receipt, first_bad=first_bad))
                self.event('red-mac', sha=sha, suites=red, first_bad=first_bad)
                culprit = f'，首个红提交 {first_bad["sha"][:8]} {first_bad["subject"]}' if first_bad else ''
                notify('Endfield GPU 门禁红', f'{sha[:8]} 红: {", ".join(red) or "见日志"}{culprit}')
            self.update(mac_verified=sha, last_mac=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red,
                                                        finished_at=utc()))
        finally:
            self.update(current=None)

    def full_run(self, sha):
        with fifo_lock.held('runner', f'gate-daemon no-cache {sha[:12]}', self.locks):
            self.update(current=dict(sha=sha, kind='no-cache', started_at=utc()))
            try:
                self.checkout(self.gr, sha)
                passed, red, receipt = self.run_gate(f'{sha[:12]}-full', '--no-cache')
                self.update(last_full=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red, receipt=receipt,
                                           at=utc()))
                self.event('no-cache', sha=sha, result='PASS' if passed else 'FAIL', suites=red)
                if not passed:
                    notify('Endfield 门禁红', f'{sha[:8]} 无缓存全量红: {", ".join(red) or "见日志"}')
            finally:
                self.update(current=None)

    def tick(self):
        """One poll; returns True when the checked-out gate_daemon.py differs from the running one."""
        status = self.load()
        main = rev(self.root, MAIN)
        if main and main != status.get('verified'):
            self.verify(main)
            mine = self.gr / 'tools/qa/gate_daemon.py'
            return mine.is_file() and sha256(mine) != self.self_hash
        green = rev(self.root, GREEN)
        if green and green != rev(self.root, GREEN_MAC) and status.get('mac_verified') != green:
            idle = idle_seconds()
            if idle is not None and idle >= IDLE_S:
                self.mac_run(green)
                return False
        last_full = status.get('last_full')
        if green and (not last_full or
                      datetime.datetime.now(datetime.timezone.utc) - parse_utc(last_full['at']) > FULL_EVERY):
            self.full_run(green)
        return False


def serve(daemon):
    if not acquire(daemon.daemon_lock, 'gate-daemon serve', wait=False):
        print(f'gate-daemon: already running (pid {lock_pid(daemon.daemon_lock)})', file=sys.stderr)
        return 1
    daemon.update(pid=os.getpid(), started_at=utc(), current=None)
    daemon.event('serve', pid=os.getpid())
    while True:
        restart = False
        try:
            restart = daemon.tick()
        except Exception:
            traceback.print_exc()
            daemon.event('error', error=traceback.format_exc().splitlines()[-1])
        if restart:
            daemon.event('restart')
            script = str(daemon.gr / 'tools/qa/gate_daemon.py')
            os.execv(sys.executable, [sys.executable, '-I', script, 'serve'])
        time.sleep(POLL_S)


def ensure(daemon):
    hook = Path(git(daemon.root, 'rev-parse', '--path-format=absolute', '--git-common-dir')) / 'hooks/reference-transaction'
    if not hook.is_file() or hook.read_text() != main_moved.HOOK:
        hook.write_text(main_moved.HOOK)
        hook.chmod(0o755)
    pid = lock_pid(daemon.daemon_lock)
    if pid is not None and alive(pid):
        print(f'gate-daemon: running, pid {pid}')
        return 0
    # A runner stopped mid-bisect leaves gr on an older commit, whose gate_daemon.py would run.
    with fifo_lock.held('runner', 'gate-daemon ensure', daemon.locks):
        daemon.checkout(daemon.gr, rev(daemon.root, MAIN))
    script = daemon.gr / 'tools/qa/gate_daemon.py'
    daemon.state.mkdir(parents=True, exist_ok=True)
    with open(daemon.state / 'daemon.log', 'a') as log:
        child = subprocess.Popen([sys.executable, '-I', str(script), 'serve'], cwd=daemon.gr, stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    print(f'gate-daemon: started, pid {child.pid}, log {daemon.state / "daemon.log"}')
    return 0


def status(daemon, as_json):
    st = daemon.load()
    pid = lock_pid(daemon.daemon_lock)
    running = pid is not None and alive(pid)
    main, green = rev(daemon.root, MAIN), rev(daemon.root, GREEN)
    ahead = int(git(daemon.root, 'rev-list', '--count', f'{green}..{main}')) if green and main else None
    doc = dict(running=running, pid=pid if running else None, current=st.get('current') if running else None,
               main=main, green=green, ahead=ahead, last=st.get('last'), last_red=st.get('last_red'),
               flaky=st.get('flaky', []), last_full=st.get('last_full'), green_mac=rev(daemon.root, GREEN_MAC),
               last_mac=st.get('last_mac'), last_mac_red=st.get('last_mac_red'), last_revert=st.get('last_revert'),
               locks={name: fifo_lock.queue(name, daemon.locks) for name in LOCKS})
    if as_json:
        print(json.dumps(doc, indent=1))
        return 0
    current = doc['current']
    print(f'daemon: {"running, pid " + str(pid) if running else "not running (start: gate_daemon.py ensure)"}')
    if current:
        print(f'checking: {current["sha"][:12]} ({current["kind"]}) since {current["started_at"]}')
    print(f'main:  {main}')
    print(f'green: {green or "none"}' + (f' (main is {ahead} ahead)' if ahead is not None else ''))
    if doc['last']:
        print(f'last:  {doc["last"]["sha"][:12]} {doc["last"]["result"]} at {doc["last"]["finished_at"]}')
    red = doc['last_red']
    if red:
        print(f'last red: {red["sha"][:12]} at {red["at"]}: {", ".join(red["suites"]) or "see logs"}')
        bad = red.get('first_bad')
        if bad:
            print(f'  first red commit: {bad["sha"][:12]} {bad["author_time"]} {bad["subject"]}{landed_by(bad)}')
    for flaky in doc['flaky'][-5:]:
        print(f'flaky: {flaky["sha"][:12]} {", ".join(flaky["suites"])} at {flaky["at"]}')
    if doc['last_full']:
        full = doc['last_full']
        print(f'no-cache: {full["sha"][:12]} {full["result"]} at {full["at"]}')
    if doc['green_mac']:
        print(f'green-mac: {doc["green_mac"]}')
    if doc['last_mac']:
        mac = doc['last_mac']
        print(f'last mac: {mac["sha"][:12]} {mac["result"]} at {mac["finished_at"]}')
    red = doc['last_mac_red']
    if red:
        bad = red.get('first_bad')
        culprit = f', first red commit {bad["sha"][:12]} {bad["subject"]}' if bad else ''
        print(f'last mac red: {red["sha"][:12]} at {red["at"]}: {", ".join(red["suites"]) or "see logs"}{culprit}')
    if doc['last_revert']:
        undo = doc['last_revert']
        made = f' as {undo["revert"][:12]}' if undo['revert'] else ''
        print(f'last revert: {undo["culprit"][:12]} {undo["result"]}{made} at {undo["at"]}')
    for name, tickets in doc['locks'].items():
        holds = ', '.join(f'{t["label"]} since {t["since"]} (pid {t["pid"]})' for t in tickets if t['holding'])
        waits = ', '.join(f'{t["label"]} since {t["since"]} (pid {t["pid"]})' for t in tickets if not t['holding'])
        print(f'lock {name}: ' + (f'held by {holds}' + (f'; waiting: {waits}' if waits else '') if tickets else 'free'))
    return 0


def landed_by(commit):
    """' (landed by …)' for a first red commit with a landed.jsonl record, else ''."""
    by = commit.get('landed_by')
    if not by:
        return ''
    return f' (landed by Claude session {by["session"]})' if by['session'] else \
        f' (landed from {by["cwd"]} by {" < ".join(by["processes"])})'


def verdict(daemon, tip, mine):
    """(exit code, RUNNER line) once the commit profile has judged mine, the commits ending at tip, else None."""
    events = read_jsonl(daemon.state / 'events.jsonl')
    reverts = {e['culprit']: e for e in events if e['event'] == 'revert'}
    for sha in mine:
        undo = reverts.get(sha)
        if undo is None:
            continue
        red = ', '.join(undo['suites'])
        if undo['result'] == 'merged':
            return 1, (f'RUNNER REVERTED {sha[:12]}: it was the first commit red on {red}; main has its revert '
                       f'{undo["revert"][:12]}. Fix it from main in a new worktree and land it again.')
        if undo['result'] in ('conflict', 'ff-refused'):
            return 1, (f'RUNNER RED {sha[:12]}: it was the first commit red on {red}; the runner did not revert it '
                       f'({undo["result"]}). Fix main now.')
        if undo['result'] == 'still-red':
            return 2, (f'RUNNER BLOCKED: main is red on {red}; reverting {sha[:12]} fixed none of them, so the cause is '
                       f'outside the commits (the git-ignored inputs, the character library, this Mac). See gate_daemon.py status.')
        return 0, f'RUNNER FLAKY {sha[:12]}: {red} failed twice, then passed on main\'s tip; nothing reverted.'
    green = rev(daemon.root, GREEN)
    if green and subprocess.run(['git', '-C', str(daemon.root), 'merge-base', '--is-ancestor', tip, green]).returncode == 0:
        return 0, f'RUNNER PASS {tip[:12]}: green is {green[:12]}.'
    # The main commits the runner can have judged with tip in them.
    after = set(git(daemon.root, 'rev-list', f'{tip}..{MAIN}').split()) | {tip}
    reds = [e for e in events if e['event'] == 'red' and e['sha'] in after]
    if not reds:
        return None
    red, bad = reds[-1], reds[-1]['first_bad']
    suites = ', '.join(red['suites']) or 'no suite named'
    if bad is None:
        return 2, f'RUNNER BLOCKED: {red["sha"][:12]} is red on {suites} and there is no green to bisect from.'
    if bad['sha'] in mine:
        return None  # its revert event comes next
    owner = landed_by(bad)
    if bad['sha'] in after:
        return 0, (f'RUNNER PASS {tip[:12]}: the commits pass {suites}; the first red commit is the later '
                   f'{bad["sha"][:12]} {bad["subject"]}{owner}.')
    undo = reverts.get(bad['sha'])
    if undo is None or undo['result'] == 'merged':
        return None  # the runner verifies main again after the revert
    if undo['result'] == 'flaky':
        return 0, f'RUNNER FLAKY {tip[:12]}: {suites} failed twice, then passed on main\'s tip.'
    return 2, (f'RUNNER BLOCKED: main is red on {suites} since the earlier {bad["sha"][:12]} {bad["subject"]}{owner}, '
               f'which the runner did not revert ({undo["result"]}); the commits are not judged yet.')


def wait(daemon, commits):
    base, tip = commits.split('..', 1) if '..' in commits else (f'{commits}^', commits)
    tip = git(daemon.root, 'rev-parse', '--verify', f'{tip}^{{commit}}')
    mine = git(daemon.root, 'rev-list', '--reverse', f'{base}..{tip}').split()
    if not mine or subprocess.run(['git', '-C', str(daemon.root), 'merge-base', '--is-ancestor', tip, MAIN]).returncode:
        print(f'gate-daemon wait: {commits} names no commit on main', file=sys.stderr)
        return 2
    while True:
        found = verdict(daemon, tip, mine)
        if found:
            print(found[1])
            return found[0]
        pid = lock_pid(daemon.daemon_lock)
        if pid is None or not alive(pid):
            print(f'RUNNER STOPPED before judging {tip[:12]}: run gate_daemon.py ensure, then wait again.')
            return 3
        time.sleep(POLL_S)


def gate_main(daemon, sha, profile):
    """Runs gate.py --profile profile on sha in the runner checkout; FAIL reruns once (a second PASS is recorded as flaky)."""
    with fifo_lock.held('runner', f'gate-daemon {profile} {sha[:12]}', daemon.locks):
        daemon.checkout(daemon.gr, sha)
        passed, red, _ = daemon.run_gate(f'{sha[:12]}-{profile}', profile=profile)
        if not passed:
            daemon.event('rerun', sha=sha, suites=red)
            daemon.checkout(daemon.gr, sha)
            passed = daemon.run_gate(f'{sha[:12]}-{profile}-rerun', profile=profile)[0]
            if passed:
                daemon.update(flaky=daemon.load().get('flaky', [])[-19:] + [dict(sha=sha, suites=red, at=utc())])
    return passed


def pack(daemon, profile=None, local=False):
    """The gated release of main as it is now, which needs a PASS commit or release receipt; with profile, of that release
    profile; local skips notarization."""
    sha = rev(daemon.root, MAIN)
    if profile:
        os.environ[PROFILE_ENV] = str(Path(profile).resolve())
    with held(daemon.pack_lock, f'gate-daemon pack {sha[:12]}'):
        daemon.checkout(daemon.pk, sha)
        if profile:
            try:
                gate_receipt.require(daemon.pk, source_fingerprint.compute(daemon.pk)[1])
            except ValueError:
                if not gate_main(daemon, sha, 'commit'):
                    print(f'pack {sha[:12]}: gate.py --profile commit under {os.environ[PROFILE_ENV]} failed, '
                          f'logs in {daemon.logs}')
                    return 1
        for package in ('web', 'app/electron'):
            subprocess.run(['npm', '--prefix', package, 'ci', '--ignore-scripts', '--prefer-offline'], cwd=daemon.pk,
                           check=True, stdout=subprocess.DEVNULL)
        built = subprocess.run(['bash', 'app/build_app.sh', *(['--skip-notarization'] if local else [])], cwd=daemon.pk, stdout=subprocess.PIPE, text=True)
        # One-line receipts only: a failed smoke prints its JSON across lines, opening with a lone "{".
        receipts = [line for line in built.stdout.splitlines() if line.startswith('{') and line.endswith('}')]
        if built.returncode == 0 and receipts:
            kept = Path(json.loads(receipts[-1])['app']).parent.name
            for old in (daemon.pk / 'app/build/releases').glob('*'):
                if old.is_dir() and old.name != kept:
                    shutil.rmtree(old)
    daemon.state.mkdir(parents=True, exist_ok=True)
    (daemon.state / 'pack.log').write_text(built.stdout)
    if receipts:
        print(receipts[-1])
        print(f'app: {json.loads(receipts[-1]).get("app")}')
    print(f'pack {sha[:12]}: exit {built.returncode}, output {daemon.state / "pack.log"}')
    return built.returncode


def release(daemon, sha, profile=None):
    if profile:
        os.environ[PROFILE_ENV] = str(Path(profile).resolve())
    return 0 if gate_main(daemon, rev(daemon.root, sha or MAIN), 'release') else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('ensure')
    sub.add_parser('serve')
    sub.add_parser('link').add_argument('checkout', type=Path)
    sub.add_parser('status').add_argument('--json', action='store_true')
    sub.add_parser('wait').add_argument('commits', help='<base>..<tip>, or one sha')
    packed = sub.add_parser('pack')
    packed.add_argument('--profile', type=Path)
    packed.add_argument('--local', action='store_true', help='skip notarization: for an app run on this Mac only')
    released = sub.add_parser('release')
    released.add_argument('--sha')
    released.add_argument('--profile', type=Path)
    args = parser.parse_args(argv)
    daemon = Daemon(main_root())
    if args.command == 'ensure':
        return ensure(daemon)
    if args.command == 'link':
        if args.checkout.resolve() == daemon.root.resolve():
            print('gate-daemon: link is for a worktree, not the main checkout', file=sys.stderr)
            return 1
        daemon.prepare(args.checkout.resolve())
        daemon.sync_venv(args.checkout.resolve())
        daemon.link(args.checkout.resolve())
        print(f'gate-daemon: linked inputs and agent/.venv into {args.checkout}')
        return 0
    if args.command == 'serve':
        return serve(daemon)
    if args.command == 'status':
        return status(daemon, args.json)
    if args.command == 'wait':
        return wait(daemon, args.commits)
    if args.command == 'pack':
        return pack(daemon, args.profile, args.local)
    return release(daemon, args.sha, args.profile)


if __name__ == '__main__':
    sys.exit(main())
