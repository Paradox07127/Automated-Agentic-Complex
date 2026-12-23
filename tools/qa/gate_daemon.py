#!/usr/bin/env python3
"""The one gate runner: verifies each new main commit in its own checkout and keeps refs/endfield/green.

Usage: gate_daemon.py ensure | serve | status [--json] | wait <base>..<tip> | link <worktree> |
       pack [--profile FILE] [--local] [--beta] | release [--profile FILE]
ensure  installs the git hook of tools/qa/main_moved.py and starts serve in the background, from the runner checkout.
serve   runs three tiers on three threads, each in a worktree and under a lock of its own; a FAIL reruns once:
        commit  each new main, then --no-cache on green once a day. PASS moves refs/endfield/green; a red event names the
                suites' logs and the commits since green, and reverts nothing.
        mac     once this Mac has been idle IDLE_S, the mac profile on a green, --changed since refs/endfield/green-mac.
        win     while the Windows host's GPU is free, the win-ci profile on a green; PASS moves refs/endfield/green-win.
        When the runner checkout's gate_daemon.py changes, serve lets the running tiers finish and runs the new one.
wait    blocks until the commit profile has judged <base>..<tip> (a lone sha is sha^..sha). Exit 0 PASS, 1 RED (a suite
        turned red with them), 2 BLOCKED (every red suite was red before), 3 the runner stopped, 4 no such commits on main.
link    gives a worktree the main checkout's ignored inputs and a cloned agent/.venv, synced to the hashed Python locks.
pack    builds main in .claude/worktrees/pk, which needs a PASS commit or release receipt for that commit. --local signs
        without notarizing; --beta packs on the beta update channel; --profile builds with that release profile and runs
        the commit profile first when it has no receipt.
release runs the release profile on main; only to publish or close a phase.
State lives in <main checkout>/.local/gate-daemon/: status.json, events.jsonl, landed.jsonl, flaky.jsonl, daemon.log, logs/.
"""
import argparse
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/release'))
import gate_receipt  # noqa: E402
from release import PROFILE_ENV, default_profile  # noqa: E402
import source_fingerprint  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/platform'))
import fifo_lock  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate  # noqa: E402
import main_moved  # noqa: E402

POLL_S = 30
WAKE_S = 1
WAIT_S = 2
FULL_EVERY = datetime.timedelta(hours=24)
KEEP_LOGS = 10
GREEN = 'refs/endfield/green'
GREEN_MAC = 'refs/endfield/green-mac'
GREEN_WIN = 'refs/endfield/green-win'
MAIN = 'refs/heads/main'
# Seconds without keyboard or mouse input before the mac profile, which takes the GPU and opens windows, may run.
IDLE_S = 300
LOCKS = ['runner', 'runner-mac', 'runner-win', 'gate', 'gpu', 'private-build', 'pack']
WINHOST = 'private/remote/winhost.py'
WIN_HOST_CONFIG = 'private/windows/host.json'
WIN_TASK = 'runner-win'
# Seconds before each is killed as failed; the host ends the suites itself WIN_SUITES_S after they start.
PROBE_S, SYNC_S, TEST_S, WIN_SUITES_S = 20, 30 * 60, 90 * 60, 60 * 60
# Percent. quser reports no idle time for a console session, so input cannot tell whether somebody uses the host.
WIN_BUSY_GPU = 20
WIN_RETRY_S = 30 * 60
# Caches a release build fills for every checkout; link makes them in the main checkout first.
SHARED_CACHES = ['.local/cache/gsv-server', '.local/cache/gsv-frontend', '.local/cache/breeze-server',
                 '.local/cache/voice-frontend-wheels']
# What a checkout takes from the main one; the release profile's directories join them.
LINKS = ['.local/inputs', '.local/cache/character-system',
         '.local/cache/personal-agent-runtime', '.local/gate-receipts', *SHARED_CACHES]
# What a checkout's Pi runtime is built from; its install is PI_STORE/<sha256 prefix>.
PI_LOCKS = ['agent/agentd/character_agent/pi-runtime/package-lock.json', 'agent/agentd/character_agent/harness/pi_install_runtime.py',
            'agent/agentd/character_agent/pi-runtime/package.json', 'agent/agentd/character_agent/pi-runtime/RUNTIME.md']
PI_STORE = '.local/pi-runtimes'  # Its installs are read-only: chmod -R u+w one before deleting it.
RECEIPTS = '.local/gate-receipts'
# A literal: private/remote/winhost.py reads it with ast.literal_eval.
VENV_LOCKS = ['agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock']
# In a checkout's agent/.venv: the sha256 of the VENV_LOCKS contents it was last synced to.
VENV_STAMP = '.gate-locks'


def utc(moment=None):
    return (moment or datetime.datetime.now(datetime.timezone.utc)).strftime('%Y-%m-%dT%H:%M:%SZ')


def parse_utc(text):
    return datetime.datetime.strptime(text, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=datetime.timezone.utc)


def git(cwd, *args):
    return subprocess.run(['git', '-C', str(cwd), *args], check=True, capture_output=True, text=True,
                          encoding='utf-8', errors='replace').stdout.strip()


def rev(cwd, ref):
    out = subprocess.run(['git', '-C', str(cwd), 'rev-parse', '--verify', '-q', f'{ref}^{{commit}}'],
                         capture_output=True, text=True, encoding='utf-8', errors='replace')
    return out.stdout.strip() if out.returncode == 0 else None


def ancestor(root, base, tip):
    return subprocess.run(['git', '-C', str(root), 'merge-base', '--is-ancestor', base, tip],
                          capture_output=True).returncode == 0


def idle_seconds():
    """Seconds since this Mac's last keyboard or mouse input; None when ioreg does not say."""
    out = subprocess.run(['ioreg', '-c', 'IOHIDSystem', '-d', '4'], capture_output=True, text=True, encoding='utf-8',
                         errors='replace').stdout
    found = re.search(r'"HIDIdleTime" = (\d+)', out)
    return int(found.group(1)) / 1e9 if found else None


def win_gpu_busy(root):
    """Percent, the busiest of several, 0 without nvidia-smi; None when ssh does not reach the host."""
    host = json.loads((Path(root) / WIN_HOST_CONFIG).read_text(encoding='utf-8'))
    try:
        done = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host['ssh'],
                               'nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits'],
                              capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=PROBE_S)
    except subprocess.TimeoutExpired:
        return None
    # ssh exits 255 when it reaches no host.
    return None if done.returncode == 255 else max((int(n) for n in re.findall(r'^\s*(\d+)\s*$', done.stdout, re.M)), default=0)


# unittest's `FAIL: test_x (module.Class.test_x)`, vitest's ` FAIL  file > test`, node:test's `not ok 3 - name`.
FAILED_TEST = re.compile(r'^(?:(?:FAIL|ERROR): \S+ \(([\w.]+)\)|\s*FAIL\s+(\S+ > .+?)\s*$|\s*not ok \d+ - (.+?)\s*$)')


def failed_test(line):
    match = FAILED_TEST.match(line)
    if not match or '# TODO' in line:
        return None
    return next(group for group in match.groups() if group)


def read_jsonl(path):
    """The complete lines of an append-only JSON-lines file; a line still being written is left out."""
    return [json.loads(line) for line in path.read_text(encoding='utf-8').split('\n')[:-1] if line] if path.is_file() else []


def notify(title, text):
    subprocess.run(['osascript', '-e', 'on run argv', '-e',
                    'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text],
                   capture_output=True)


def prune(logs, busy=()):
    dirs = sorted((p for p in Path(logs).glob('*/') if p.name not in busy), key=lambda p: p.stat().st_mtime)
    for old in dirs[:-KEEP_LOGS]:
        shutil.rmtree(old, ignore_errors=True)


class Stopped(Exception):
    """A gate.py run stop_waiting_mac stopped."""


class Daemon:
    def __init__(self, root):
        self.root = Path(root)
        self.state = self.root / '.local/gate-daemon'
        self.logs = self.state / 'logs'
        self.gr = self.root / '.claude/worktrees/gr'
        self.gm = self.root / '.claude/worktrees/gm'
        self.gw = self.root / '.claude/worktrees/gw'
        self.pk = self.root / '.claude/worktrees/pk'
        self.locks = self.root / '.local/cache'
        self.daemon_lock = self.locks / 'gate-daemon.flock'
        self.self_hash = gate.sha256(__file__)
        self.trigger = self.state / main_moved.TRIGGER
        # The tiers' threads share status.json, events.jsonl and the log directory.
        self.mutex = threading.RLock()
        self.busy = set()
        self.children = set()
        self.mac_gate = None
        self.stopped = set()
        self.win_online = True
        # time.monotonic() before which the win tier starts no run: a sync failed.
        self.win_retry_at = 0.0

    def running_pid(self):
        try:
            with self.daemon_lock.open(encoding='utf-8') as lock:
                pid = int(lock.read())
                if not fifo_lock.alive(pid):
                    return None
                # An unlocked file can still name a PID that has since been reused.
                try:
                    fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError:
                    return pid
        except (FileNotFoundError, ValueError):
            pass
        return None

    def load(self):
        path = self.state / 'status.json'
        return json.loads(path.read_text(encoding='utf-8')) if path.is_file() else {}

    def update(self, **fields):
        with self.mutex:
            self.state.mkdir(parents=True, exist_ok=True)
            # Other processes (pack, release, a test) update status.json too.
            with open(self.state / 'status.lock', 'a', encoding='utf-8') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                status = self.load()
                status.update(fields)
                tmp = self.state / f'.status.{os.getpid()}.tmp'
                tmp.write_text(json.dumps(status, indent=1) + '\n', encoding='utf-8')
                os.replace(tmp, self.state / 'status.json')
                return status

    def event(self, kind, **fields):
        with self.mutex:
            self.state.mkdir(parents=True, exist_ok=True)
            line = json.dumps(dict(at=utc(), event=kind, **fields))
            with open(self.state / 'events.jsonl', 'a', encoding='utf-8') as f:
                f.write(line + '\n')
            print(line, flush=True)

    def moved(self):
        try:
            return self.trigger.stat().st_mtime_ns
        except FileNotFoundError:
            return None

    def sleep(self, seconds, seen, wake=None):
        """Sleeps seconds, or until main moves after moved() returned seen, or until wake() is true."""
        end = time.monotonic() + seconds
        while (left := end - time.monotonic()) > 0 and self.moved() == seen and not (wake and wake()):
            time.sleep(min(WAKE_S, left))

    def prepare(self, checkout):
        if not checkout.exists():
            checkout.parent.mkdir(parents=True, exist_ok=True)
            git(self.root, 'worktree', 'add', '--detach', str(checkout), MAIN)
        if not os.path.lexists(checkout / 'agent/.venv'):
            (checkout / 'agent').mkdir(parents=True, exist_ok=True)
            subprocess.run(['cp', '-c', '-R', str(self.root / 'agent/.venv'), str(checkout / 'agent/.venv')], check=True)

    def checkout(self, checkout, sha):
        self.prepare(checkout)
        if not gate.is_worktree(self.root, checkout):
            raise RuntimeError(f'{checkout} is not a worktree of {self.root}; move it away')
        git(checkout, 'checkout', '-q', '--force', '--detach', sha)
        git(checkout, 'clean', '-fd')
        self.sync_venv(checkout)
        self.link(checkout)

    def sync_venv(self, checkout):
        locks = [checkout / name for name in VENV_LOCKS]
        key = hashlib.sha256(b''.join(path.read_bytes() for path in locks)).hexdigest()
        stamp = checkout / 'agent/.venv' / VENV_STAMP
        if stamp.is_file() and stamp.read_text(encoding='utf-8') == key:
            return
        subprocess.run(['uv', 'pip', 'install', '--python', str(checkout / 'agent/.venv/bin/python'), '--require-hashes',
                        '--only-binary=:all:', *[arg for path in locks for arg in ('-r', str(path))]], check=True)
        stamp.write_text(key, encoding='utf-8')

    def link(self, checkout):
        checkout = Path(checkout)
        names = list(LINKS)
        private = checkout / 'private'
        # A worktree's own copy of that directory has no history anywhere else; it is kept, never replaced.
        if (self.root / 'private').is_dir() and not os.path.lexists(private):
            private.symlink_to(self.root / 'private')
        # Read after the link: the local profile is private/release/release.json.
        profile = json.loads(default_profile(checkout).read_text(encoding='utf-8'))
        for path in [profile['character_catalog'], profile.get('ui_art'), profile.get('props')]:
            # A build output's whole .local/output/<name>, else its top directory (.local/library, .local/props).
            if path: names.append(str(Path(*Path(path).parts[:3 if Path(path).parts[1] == 'output' else 2])))
        for name in [RECEIPTS, *SHARED_CACHES]: (self.root / name).mkdir(parents=True, exist_ok=True)
        for name in names:
            link = checkout / name
            if not os.path.lexists(link):
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(self.root / name)
        key = hashlib.sha256(b''.join((checkout / name).read_bytes() for name in PI_LOCKS)).hexdigest()[:16]
        store = self.root / PI_STORE / key
        if not store.is_dir():
            store.parent.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix=key + '.', dir=store.parent))
            try:
                subprocess.run([sys.executable, '-I', str(checkout / PI_LOCKS[1]), '--destination', str(staging),
                                '--npm', shutil.which('npm') or 'npm', '--platform', 'darwin-arm64'], check=True)
                # Read-only: pi_install_runtime.py run into a worktree's link would change every checkout on that lock.
                subprocess.run(['chmod', '-R', 'a-w', str(staging)], check=True)
                staging.rename(store)
            except Exception:
                subprocess.run(['chmod', '-R', 'u+w', str(staging)], check=True)
                shutil.rmtree(staging)
                # Another link installed the same lock first.
                if not store.is_dir():
                    raise
        link = checkout / '.local/pi-runtime'
        # A checkout's own installed directory is kept; a link from before its lock changed is replaced.
        if link.is_symlink():
            link.unlink()
        if not link.exists():
            link.symlink_to(store)

    def run_gate(self, checkout, logs_name, *extra, profile='commit'):
        """Runs gate.py in a runner checkout; returns (passed, red suite ids, receipt path)."""
        command = [sys.executable, '-I', str(checkout / 'tools/qa/gate.py'), '--profile', profile,
                   '--checkout', str(checkout), '--logs', str(self.logs / logs_name), *extra]
        env = dict(os.environ, **{fifo_lock.FIRST_ENV: 'gate'})
        if profile == 'mac':
            # No first ticket: a mac run of up to 15 min queues behind the waiting sessions, and commit runs and land pass it.
            del env[fifo_lock.FIRST_ENV]
        print(' '.join(command), flush=True)
        self.logs.mkdir(parents=True, exist_ok=True)
        self.busy.add(logs_name)
        child = None
        try:
            child = subprocess.Popen(command, cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                     encoding='utf-8', errors='replace', env=env, start_new_session=True)
            self.children.add(child.pid)
            if profile == 'mac':
                self.mac_gate = child.pid
            output, _ = child.communicate()
        finally:
            self.busy.discard(logs_name)
            if child:
                self.children.discard(child.pid)
                if profile == 'mac':
                    self.mac_gate = None
        print(output, end='', flush=True)
        if child.pid in self.stopped:
            self.stopped.discard(child.pid)
            # gate.py's SIGTERM exit.
            if child.returncode == 143:
                raise Stopped(f'gate.py --profile {profile} stopped while it waited for a gate slot')
        lines = output.splitlines()
        receipt = gate.receipt_path(lines)
        red = []
        if receipt and Path(receipt).is_file():
            red = gate.red_suites(json.loads(Path(receipt).read_text(encoding='utf-8')))
        prune(self.logs, set(self.busy))
        return child.returncode == 0 and lines[-1:] == ['GATE PASS'], red, receipt

    def stop_waiting_mac(self):
        """Stops the mac tier's gate.py while it waits for a `gate` slot; one that holds a slot runs on."""
        pid = self.mac_gate
        if pid and any(t['pid'] == pid and not t['holding'] for t in fifo_lock.queue('gate', self.locks)):
            self.stopped.add(pid)
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(pid, signal.SIGTERM)

    def suspects(self, since, sha):
        landed = read_jsonl(self.state / 'landed.jsonl')
        commits = []
        for line in git(self.root, 'log', '--format=%H%x00%s', f'{since}..{sha}' if since else sha).splitlines()[:20]:
            commit, subject = line.split('\0', 1)
            record = next((r for r in reversed(landed) if commit in r['commits']), None)
            commits.append(dict(sha=commit, subject=subject,
                                landed_by=record and {key: record[key] for key in ('session', 'cwd', 'processes')}))
        return commits

    def red(self, kind, sha, red, receipt, since):
        suites = json.loads(Path(receipt).read_text(encoding='utf-8'))['suites'] if receipt else []
        logs = {s['id']: str(Path(receipt).parent / s['log']) for s in suites if s['id'] in red}
        commits = self.suspects(since, sha)
        count = int(git(self.root, 'rev-list', '--count', f'{since}..{sha}' if since else sha))
        fields = dict(sha=sha, suites=red, receipt=receipt, logs=logs, commits=commits, commit_count=count)
        if kind == 'red' and since:
            fields['private_changed'] = self.private_changed(since)[:20]
        self.update(**{'last_red' if kind == 'red' else 'last_mac_red': dict(fields, at=utc())})
        self.event(kind, **fields)
        private = f'，private 自 green 起改了 {len(fields["private_changed"])} 个文件' if fields.get('private_changed') else ''
        notify('Agentic Complex GPU 门禁红' if kind == 'red-mac' else 'Agentic Complex 门禁红',
               f'{sha[:8]} 红: {", ".join(red) or "见日志"}，自 green 起 {count} 个提交{private}')

    def private_changed(self, green):
        return sorted(gate.private_changes(self.gr, gate.load_suites(), green))

    def mac_unchanged(self, green):
        """Why mac need not run on green: the files changed since its red verdict reach none of the red suites; else None."""
        last = self.load().get('last_mac') or {}
        red = set(last.get('red') or [])
        if last.get('result') != 'FAIL' or not red:
            return None
        doc = gate.load_suites()
        changed = sorted(set(git(self.root, 'diff', '--name-only', last['sha'], green).splitlines())
                         | gate.private_changes(self.root, doc, last['sha']))
        picked, _ = gate.select(doc, changed) if changed else (set(), None)
        # doc is this checkout's suite table, not the candidate's: a changed table always runs.
        if picked is None or picked & red or not red <= set(doc['suites']) or any(
                f.endswith('suites.json') for f in changed):
            return None
        return f'{", ".join(sorted(red))} red on {last["sha"][:12]}; none of their paths changed in {len(changed)} files since'

    def judge(self, sha, kind, profile, extra, before):
        """(passed, red, receipt) of profile on sha; a FAIL reruns once unless its red suites were all red before."""
        checkout, lock = (self.gm, 'runner-mac') if kind == 'mac' else (self.gr, 'runner')
        def attempt(again=''):
            with fifo_lock.held(lock, f'gate-daemon {kind}{again} {sha[:12]}', self.locks):
                self.checkout(checkout, sha)
                return self.run_gate(checkout, sha[:12] + ('' if kind == 'verify' else f'-{kind}') + again, *extra,
                                     profile=profile)
        passed, red, receipt = attempt()
        known = before.get('result') == 'FAIL' and red and set(red) <= set(before.get('red') or [])
        if passed or known:
            return passed, red, receipt
        self.event('rerun', sha=sha, suites=red, **({} if profile == 'commit' else dict(profile=profile)))
        first = receipt
        passed, red2, receipt = attempt('-rerun')
        if passed:
            with self.mutex:
                self.record_flaky(sha, red)
                self.flaky_tests(sha, red, first)
        return passed, red2, receipt

    def record_flaky(self, sha, suites):
        """The caller holds self.mutex."""
        self.update(flaky=self.load().get('flaky', [])[-19:] + [dict(sha=sha, suites=suites, at=utc())])

    def flaky_tests(self, sha, red, receipt):
        suites = json.loads(Path(receipt).read_text(encoding='utf-8'))['suites'] if receipt and Path(receipt).is_file() else []
        logs = {s['id']: Path(receipt).parent / s['log'] for s in suites if s.get('log')}
        with open(self.state / 'flaky.jsonl', 'a', encoding='utf-8') as f:
            for suite in red:
                log = logs.get(suite)
                files = sorted(p for p in log.rglob('*') if p.is_file()) if log and log.is_dir() else [log] if log and log.is_file() else []
                tests = list(dict.fromkeys(test for p in files for line in p.read_text(encoding='utf-8', errors='replace').splitlines()
                                           if (test := failed_test(line))))
                f.write(json.dumps(dict(at=utc(), sha=sha, suite=suite, tests=tests or [suite], log=log and str(log))) + '\n')

    def verify(self, sha):
        before = self.load().get('last') or {}
        self.update(current=dict(sha=sha, kind='verify', started_at=utc()))
        try:
            passed, red, receipt = self.judge(sha, 'verify', 'commit', [], before)
            if passed:
                git(self.root, 'update-ref', GREEN, sha)
                self.event('green', sha=sha, receipt=receipt)
                if before.get('result') == 'FAIL':
                    notify('Agentic Complex 门禁转绿', f'{sha[:8]} 通过 commit 档')
            else:
                self.red('red', sha, red, receipt, rev(self.root, GREEN))
            self.update(verified=sha, last=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red,
                                                receipt=receipt, finished_at=utc()))
        finally:
            self.update(current=None)

    def mac_run(self, sha):
        base = rev(self.root, GREEN_MAC)
        self.update(current_mac=dict(sha=sha, kind='mac', started_at=utc()))
        try:
            try:
                passed, red, receipt = self.judge(sha, 'mac', 'mac', ['--changed', base] if base else [],
                                                  self.load().get('last_mac') or {})
            except Stopped:
                # Not run: the next serve runs it on its own code.
                self.event('mac-stopped', sha=sha)
                return
            if not passed:
                self.red('red-mac', sha, red, receipt, base)
            # Without private/suites.json the mac profile has no suite: it verified nothing a later run may diff from.
            elif (done := json.loads(Path(receipt).read_text(encoding='utf-8')))['suites'] or done['skipped_suites']:
                git(self.root, 'update-ref', GREEN_MAC, sha)
                self.event('green-mac', sha=sha, receipt=receipt)
            self.update(mac_verified=sha, last_mac=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red,
                                                        finished_at=utc()))
        finally:
            self.update(current_mac=None)

    def full_run(self, sha):
        with fifo_lock.held('runner', f'gate-daemon no-cache {sha[:12]}', self.locks):
            self.update(current=dict(sha=sha, kind='no-cache', started_at=utc()))
            try:
                self.checkout(self.gr, sha)
                passed, red, receipt = self.run_gate(self.gr, f'{sha[:12]}-full', '--no-cache')
                self.update(last_full=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red, receipt=receipt,
                                           at=utc()))
                self.event('no-cache', sha=sha, result='PASS' if passed else 'FAIL', suites=red)
                if not passed:
                    notify('Agentic Complex 门禁红', f'{sha[:8]} 无缓存全量红: {", ".join(red) or "见日志"}')
            finally:
                self.update(current=None)

    def tick(self):
        """One poll of the commit tier; returns True when the checked-out gate_daemon.py differs from the running one."""
        status = self.load()
        main = rev(self.root, MAIN)
        new = main and main != status.get('verified')
        if new:
            self.verify(main)
        mine = self.gr / 'tools/qa/gate_daemon.py'
        # A reload waiting for the mac tier execs gr's gate_daemon.py: a no-cache run would check out an older one.
        if mine.is_file() and gate.sha256(mine) != self.self_hash:
            return True
        if new:
            return False
        green = rev(self.root, GREEN)
        last_full = status.get('last_full')
        if green and (not last_full or
                      datetime.datetime.now(datetime.timezone.utc) - parse_utc(last_full['at']) > FULL_EVERY):
            if not fifo_lock.queue('land', self.locks) and not fifo_lock.queue('gate', self.locks):
                self.full_run(green)
        return False

    def mac_tick(self, reloading):
        green = rev(self.root, GREEN)
        if not green or green == rev(self.root, GREEN_MAC) or self.load().get('mac_verified') == green:
            return
        idle = idle_seconds()
        if idle is None or idle < IDLE_S:
            return
        reason = self.mac_unchanged(green)
        if reason:
            self.event('mac-skip', sha=green, reason=reason)
            self.update(mac_verified=green)
            return
        if reloading.is_set():
            return
        self.mac_run(green)

    def winhost(self, log, timeout, *args):
        """Runs gw's winhost.py; its exit code, 124 when killed after timeout s."""
        command = [sys.executable, '-I', str(self.gw / WINHOST), *args]
        print(' '.join(command), flush=True)
        with open(log, 'a', encoding='utf-8') as out:
            child = subprocess.Popen(command, cwd=self.gw, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                                     start_new_session=True)
            self.children.add(child.pid)
            try:
                return child.wait(timeout)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
                out.write(f'\ngate-daemon: killed after {timeout} s\n')
                return 124
            finally:
                self.children.discard(child.pid)

    def win_test(self, log, suites):
        """winhost.py test of suites in gw; returns (passed, red suite ids, receipt path, exit code)."""
        store = self.gw / RECEIPTS / 'win'
        pattern = f'*-{WIN_TASK}-*.json'
        before = set(store.glob(pattern))
        code = self.winhost(log, TEST_S, 'test', '--checkout', str(self.gw), '--task', WIN_TASK,
                            '--timeout', str(WIN_SUITES_S), *suites)
        # The store is every checkout's; a receipt that was there before this run is not its own.
        new = sorted(set(store.glob(pattern)) - before)
        receipt = str(new[-1]) if new else None
        red = gate.red_suites(json.loads(Path(receipt).read_text(encoding='utf-8'))) if receipt else []
        return code == 0, red, receipt, code

    def win_judge(self, sha, log, suites):
        """win_test in a win-gate slot while the host's GPU is free; None when it judged nothing: sha is retried later."""
        with fifo_lock.held('win-gate', f'gate-daemon win {sha[:12]}', self.locks):
            busy = win_gpu_busy(self.root)
            if busy is not None and busy < WIN_BUSY_GPU:
                passed, red, receipt, code = self.win_test(log, suites)
                # 69: the host is unreachable; 124: ssh or the test timed out; no receipt: a failed scp.
                if code not in (69, 124) and receipt:
                    return passed, red, receipt
                self.event('error', tier='win', sha=sha, error=f'winhost.py test exited {code}', log=str(log))
        self.win_retry_at = time.monotonic() + WIN_RETRY_S
        return None

    def win_run(self, sha, reloading):
        name = f'{sha[:12]}-win'
        logs = self.logs / name
        self.update(current_win=dict(sha=sha, kind='win', started_at=utc()))
        self.busy.add(name)
        try:
            with fifo_lock.held('runner-win', f'gate-daemon win {sha[:12]}', self.locks):
                if reloading.is_set():
                    return
                self.checkout(self.gw, sha)
                logs.mkdir(parents=True, exist_ok=True)
                code = self.winhost(logs / 'sync.log', SYNC_S, 'sync', '--checkout', str(self.gw), '--task', WIN_TASK)
                if code:
                    self.event('error', tier='win', sha=sha, error=f'winhost.py sync exited {code}',
                               log=str(logs / 'sync.log'))
                    self.win_retry_at = time.monotonic() + WIN_RETRY_S
                    return
                doc = gate.load_suites(self.gw / 'tools/qa/suites.json', self.gw / 'private/suites.json')
                suites = gate.profile_suites(doc, 'win-ci')
                log = logs / 'test.log'
                if not (done := self.win_judge(sha, log, suites)):
                    return
                passed, red, receipt = done
                if not passed:
                    self.event('rerun', sha=sha, suites=red, profile='win-ci')
                    first, log = red, logs / 'test-rerun.log'
                    if not (done := self.win_judge(sha, log, suites)):
                        return
                    passed, red, receipt = done
                    if passed:
                        with self.mutex:
                            self.record_flaky(sha, first)
                if passed:
                    git(self.root, 'update-ref', GREEN_WIN, sha)
                    self.event('green-win', sha=sha, receipt=receipt)
                else:
                    self.event('red-win', sha=sha, suites=red, receipt=receipt, log=str(log), host_logs=str(logs / 'host'))
                    notify('Agentic Complex 门禁红', f'{sha[:8]} Windows 红: {", ".join(red) or "见日志"}')
                    self.winhost(logs / 'fetch.log', SYNC_S, 'fetch', '--task', WIN_TASK, '--out', str(logs / 'host'),
                                 '--checkout', str(self.gw))
                self.update(win_verified=sha, last_win=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red,
                                                            finished_at=utc()))
        finally:
            self.busy.discard(name)
            self.update(current_win=None)
            prune(self.logs, set(self.busy))

    def win_tick(self, reloading):
        green = rev(self.root, GREEN)
        if (not green or self.load().get('win_verified') == green or not (self.root / WINHOST).is_file()
                or time.monotonic() < self.win_retry_at):
            return
        busy = win_gpu_busy(self.root)
        if busy is None and self.win_online:
            self.event('win-offline', sha=green)
        self.win_online = busy is not None
        if busy is None or busy >= WIN_BUSY_GPU or reloading.is_set():
            return
        self.win_run(green, reloading)


def tier_serve(daemon, reloading, tick, tier):
    while not reloading.is_set():
        seen = daemon.moved()
        try:
            tick(reloading)
        except Exception:
            traceback.print_exc()
            daemon.event('error', tier=tier, error=traceback.format_exc().splitlines()[-1])
        daemon.sleep(POLL_S, seen, reloading.is_set)


def serve(daemon):
    daemon.locks.mkdir(parents=True, exist_ok=True)
    inherited = os.environ.pop('_GATE_DAEMON_LOCK_FD', None)
    with open(int(inherited) if inherited is not None else daemon.daemon_lock, 'a+', encoding='utf-8') as lock:
        if inherited is not None:
            os.set_inheritable(lock.fileno(), False)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f'gate-daemon: already running (pid {daemon.running_pid()})', file=sys.stderr)
            return 1
        lock.truncate(0)
        lock.write(f'{os.getpid()}\n')
        lock.flush()

        def stopped(signum, _frame):
            # Each gate.py runs in a session of its own; its SIGTERM handler kills its suites.
            for pid in list(daemon.children):
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(pid, signal.SIGTERM)
            os._exit(128 + signum)
        signal.signal(signal.SIGTERM, stopped)
        daemon.update(pid=os.getpid(), started_at=utc(), current=None, current_mac=None, current_win=None)
        daemon.event('serve', pid=os.getpid())
        reloading = threading.Event()
        mac = threading.Thread(target=tier_serve, args=(daemon, reloading, daemon.mac_tick, 'mac'), name='mac-tier',
                               daemon=True)
        mac.start()
        win = threading.Thread(target=tier_serve, args=(daemon, reloading, daemon.win_tick, 'win'), name='win-tier',
                               daemon=True)
        win.start()
        tiers_done = lambda: not mac.is_alive() and not win.is_alive()
        while True:
            seen = daemon.moved()
            try:
                if daemon.tick() and not reloading.is_set():
                    reloading.set()
                    status = daemon.load()
                    running = {tier: status[f'current_{tier}'] for tier in ('mac', 'win') if status.get(f'current_{tier}')}
                    if running:
                        daemon.event('restart-wait', **running)
                if reloading.is_set():
                    # Its wait for a slot can take hours; the new serve runs it.
                    daemon.stop_waiting_mac()
            except Exception:
                traceback.print_exc()
                daemon.event('error', error=traceback.format_exc().splitlines()[-1])
            if reloading.is_set() and tiers_done():
                daemon.event('restart')
                script = str(daemon.gr / 'tools/qa/gate_daemon.py')
                # Keep ownership while the new interpreter starts.
                os.set_inheritable(lock.fileno(), True)
                os.execve(sys.executable, [sys.executable, '-I', script, 'serve'],
                          dict(os.environ, _GATE_DAEMON_LOCK_FD=str(lock.fileno())))
            daemon.sleep(POLL_S, seen, lambda: reloading.is_set() and tiers_done())


def stop_orphans(gr):
    """Stops the gate.py runs of gr that no serve owns: SIGTERM, then SIGKILL what is left after 30 s."""
    def running():
        out = subprocess.run(['pgrep', '-f', re.escape(str(gr / 'tools/qa/gate.py'))], capture_output=True, text=True,
                             encoding='utf-8', errors='replace')
        return [int(pid) for pid in out.stdout.split()]
    pids = running()
    if not pids:
        return
    for pid in pids:
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 30
    while (left := running()) and time.monotonic() < deadline:
        time.sleep(0.2)
    for pid in left:
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.kill(pid, signal.SIGKILL)
    print(f'gate-daemon: stopped gate.py left running in {gr}: pids {" ".join(map(str, pids))}')


def ensure(daemon):
    # --git-path follows core.hooksPath.
    hook = Path(git(daemon.root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'))
    if hook.is_file() and main_moved.HOOK.splitlines()[1] not in hook.read_text(encoding='utf-8'):
        print(f'gate-daemon: {hook} is not the one ensure installs; move it away, then run ensure again', file=sys.stderr)
        return 1
    if not hook.is_file() or hook.read_text(encoding='utf-8') != main_moved.HOOK or not os.access(hook, os.X_OK):
        hook.parent.mkdir(parents=True, exist_ok=True)
        # git may run the hook at any moment: it sees the old file or the whole new one.
        tmp = hook.parent / f'.reference-transaction.{os.getpid()}.tmp'
        tmp.write_text(main_moved.HOOK, encoding='utf-8')
        tmp.chmod(0o755)
        os.replace(tmp, hook)
    pid = daemon.running_pid()
    if pid is not None:
        print(f'gate-daemon: running, pid {pid}')
        return 0
    # A runner stopped mid-run leaves gr on an older commit, whose gate_daemon.py would run.
    with fifo_lock.held('runner', 'gate-daemon ensure', daemon.locks):
        stop_orphans(daemon.gr)
        daemon.checkout(daemon.gr, rev(daemon.root, MAIN))
    script = daemon.gr / 'tools/qa/gate_daemon.py'
    daemon.state.mkdir(parents=True, exist_ok=True)
    with open(daemon.state / 'daemon.log', 'a', encoding='utf-8') as log:
        child = subprocess.Popen([sys.executable, '-I', str(script), 'serve'], cwd=daemon.gr, stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    print(f'gate-daemon: started, pid {child.pid}, log {daemon.state / "daemon.log"}')
    return 0


def _recent_counts(root):
    """Newest full commit passes first. A concurrent writer can open or prune a receipt while we read."""
    try:
        paths = gate_receipt.runs(gate_receipt.store_dir(root) / 'commit')[-gate_receipt.KEEP:]
    except (OSError, ValueError):
        return
    for path in reversed(paths):
        try:
            doc = json.loads(path.read_text(encoding='utf-8'))
        except (FileNotFoundError, ValueError):
            continue
        if doc['profile'] != 'commit' or gate_receipt.validate(doc):
            continue
        rows = doc['suites']
        if not all(s['status'] == 'PASS' for s in rows):
            continue
        # Native runners report individual assertions in the tests field.
        counts = {s['id']: s['tests'] for s in rows if s.get('tests') is not None
                  and not any(re.search(r'\d+ checks, \d+ failed$', line) for line in s['lines'])}
        if counts:
            yield doc['head'], counts, rows


def test_review(root, head):
    if not head:
        return None
    runs = _recent_counts(root)
    latest = next(((counts, rows) for sha, counts, rows in runs if sha == head), None)
    if not latest:
        return None
    current, rows = latest

    def measured(field):
        return {s['id']: t for s in rows if not s.get('cached') and
                isinstance(t := s.get(field), (int, float)) and 0 < t < float('inf')}

    timed = measured('seconds')
    slow = sorted(timed, key=timed.get, reverse=True)[:3]
    report = dict(head=head, cases=sum(current.values()), counted=len(current), suites=len(rows),
                  slowest={k: timed[k] for k in slow}, build_wait_s=measured('build_wait_s'), comparisons=[])
    previous = {}
    for sha, counts, _ in runs:
        if sha != head:
            previous.setdefault(sha, counts)
    if not previous:
        return report
    for sha in dict.fromkeys((next(iter(previous)), next(reversed(previous)))):
        old = previous[sha]
        delta = {k: current[k] - old[k] for k in sorted(current.keys() & old.keys()) if current[k] != old[k]}
        report['comparisons'].append(dict(base=sha, delta=delta, added=sorted(current.keys() - old.keys()),
                                          removed=sorted(old.keys() - current.keys())))
    return report


def print_test_review(report):
    if not report:
        return
    print(f'TESTS {report["head"][:12]}  {report["cases"]} reported cases in {report["counted"]}/{report["suites"]} suites')
    for row in report['comparisons']:
        changes = row['delta']
        largest = sorted(changes, key=lambda k: abs(changes[k]), reverse=True)[:4]
        detail = ', '.join(f'{k} {changes[k]:+d}' for k in largest)
        if len(changes) > len(largest):
            detail += f', {len(changes) - len(largest)} more'
        print(f'  vs {row["base"][:12]}  {sum(changes.values()):+d} in shared suites' + (f' ({detail})' if detail else ''))
        if row['added'] or row['removed']:
            print('  counting scope  ' + ' '.join(['+' + k for k in row['added']] + ['-' + k for k in row['removed']]))
    if report['slowest']:
        print('  slowest uncached  ' + ', '.join(f'{k} {v:.1f}s' for k, v in report['slowest'].items()))
    if report['build_wait_s']:
        print('  waiting for private build  ' + ', '.join(f'{k} {v:.1f}s' for k, v in report['build_wait_s'].items()))


def status(daemon, as_json):
    st = daemon.load()
    pid = daemon.running_pid()
    running = pid is not None
    main, green = rev(daemon.root, MAIN), rev(daemon.root, GREEN)
    ahead = int(git(daemon.root, 'rev-list', '--count', f'{green}..{main}')) if green and main else None
    doc = dict(running=running, pid=pid,
               **{k: st.get(k) if running else None for k in ('current', 'current_mac', 'current_win')},
               main=main, green=green, ahead=ahead, last=st.get('last'), last_red=st.get('last_red'),
               flaky=st.get('flaky', []), last_full=st.get('last_full'), green_mac=rev(daemon.root, GREEN_MAC),
               last_mac=st.get('last_mac'), last_mac_red=st.get('last_mac_red'), green_win=rev(daemon.root, GREEN_WIN),
               last_win=st.get('last_win'), locks={name: fifo_lock.queue(name, daemon.locks) for name in LOCKS})
    doc['test_review'] = test_review(daemon.root, green)
    if as_json:
        print(json.dumps(doc, indent=1))
        return 0
    print(f'daemon: {"running, pid " + str(pid) if running else "not running (start: gate_daemon.py ensure)"}')
    for current in (doc['current'], doc['current_mac'], doc['current_win']):
        if current:
            print(f'checking: {current["sha"][:12]} ({current["kind"]}) since {current["started_at"]}')
    print(f'main:  {main}')
    print(f'green: {green or "none"}' + (f' (main is {ahead} ahead)' if ahead is not None else ''))
    if doc['last']:
        print(f'last:  {doc["last"]["sha"][:12]} {doc["last"]["result"]} at {doc["last"]["finished_at"]}')
    print_test_review(doc['test_review'])
    def print_red(name, red):
        print(f'{name}: {red["sha"][:12]} at {red["at"]}: {", ".join(red["suites"]) or "see logs"}')
        for suite, log in red.get('logs', {}).items():
            print(f'  {suite}: {log}')
    if doc['last_red']:
        print_red('last red', doc['last_red'])
        for commit in doc['last_red'].get('commits', []):
            print(f'  since green: {commit["sha"][:12]} {commit["subject"]} ({landed_by(commit)})')
    since = utc(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=14))
    tests = read_jsonl(daemon.state / 'flaky.jsonl')
    counts = {}
    for record in tests:
        for test in record['tests'] if record['at'] >= since else []:
            count, last = counts.get((record['suite'], test), (0, ''))
            counts[record['suite'], test] = count + 1, max(last, record['at'])
    for (suite, test), (count, last) in sorted(counts.items(), key=lambda item: item[1], reverse=True)[:5]:
        print(f'flaky: {suite}{"" if test == suite else " " + test} ×{count} (last {last[:10]})')
    # The runs flaky.jsonl names are counted above; the others (the Windows tier's) are listed by commit.
    named = {record['sha'] for record in tests}
    for flaky in [f for f in doc['flaky'] if f['sha'] not in named][-5:]:
        print(f'flaky: {flaky["sha"][:12]} {", ".join(flaky["suites"])} at {flaky["at"]}')
    if doc['last_full']:
        full = doc['last_full']
        print(f'no-cache: {full["sha"][:12]} {full["result"]} at {full["at"]}')
    if doc['green_mac']:
        print(f'green-mac: {doc["green_mac"]}')
    if doc['last_mac']:
        mac = doc['last_mac']
        print(f'last mac: {mac["sha"][:12]} {mac["result"]} at {mac["finished_at"]}')
    if doc['last_mac_red']:
        print_red('last mac red', doc['last_mac_red'])
    if doc['green_win']:
        print(f'green-win: {doc["green_win"]}')
    if doc['last_win']:
        win = doc['last_win']
        print(f'last win: {win["sha"][:12]} {win["result"]} at {win["finished_at"]}'
              + (f': {", ".join(win["red"])}' if win['red'] else ''))
    for name, tickets in doc['locks'].items():
        named = lambda t: f'{t["label"]} since {t["since"]} (pid {t["pid"]}{", first" if t.get("first") else ""})'
        holds = ', '.join(named(t) for t in tickets if t['holding'])
        waits = ', '.join(named(t) for t in tickets if not t['holding'])
        print(f'lock {name}: ' + (f'held by {holds}' + (f'; waiting: {waits}' if waits else '') if tickets else 'free'))
    queue = daemon.root / '.local/land-queue'
    leader = queue / 'leader.json'
    waiting = sum(1 for p in queue.glob('*.json') if p != leader and not p.with_suffix('.result').exists())
    with contextlib.suppress(OSError, ValueError):
        lead = json.loads(leader.read_text(encoding='utf-8'))
        print(f'land: {lead["branch"]} leads {len(lead["branches"])} ({lead["step"]}, run {lead["run"]}) since '
              f'{lead["started"]}; log {lead["log"]}')
    if waiting or leader.exists():
        print(f'land queue: {waiting} waiting')
    return 0


def landed_by(commit):
    by = commit.get('landed_by')
    if not by:
        return 'landed by unknown'
    return f'landed by Claude session {by["session"]}' if by['session'] else \
        f'landed from {by["cwd"]} by {" < ".join(by["processes"])}'


def verdict(daemon, tip, mine):
    """(exit code, report) once the commit profile has judged a main commit with tip in it, else None."""
    green = rev(daemon.root, GREEN)
    if green and ancestor(daemon.root, tip, green):
        return 0, f'RUNNER PASS {tip[:12]}: green is {green[:12]}.'
    events = read_jsonl(daemon.state / 'events.jsonl')
    after = set(git(daemon.root, 'rev-list', '--ancestry-path', f'{tip}..{MAIN}').split()) | {tip}
    reds = [e for e in events if e['event'] == 'red' and e['sha'] in after]
    if not reds:
        return None
    red = reds[-1]
    # Suites red on the last verdict before these commits landed; a suite that passed since then and fails now is new.
    before = [e for e in events if e['event'] in ('green', 'red') and e['sha'] not in after and e['sha'] not in mine
              and ancestor(daemon.root, e['sha'], tip)]
    earlier = set(before[-1]['suites']) if before and before[-1]['event'] == 'red' else set()
    new = [suite for suite in red['suites'] if suite not in earlier]
    lines = [f'  {suite}: {red.get("logs", {}).get(suite, "see gate_daemon.py status")}' for suite in red['suites']]
    lines += [f'  {c["sha"][:12]} {c["subject"]} ({"yours, " if c["sha"] in mine else ""}{landed_by(c)})'
              for c in red.get('commits', [])]
    if red['suites'] and not new:
        return 2, '\n'.join([f'RUNNER BLOCKED {red["sha"][:12]}: {", ".join(red["suites"])} were red on main before '
                              f'these commits landed; the commits are not judged yet. Logs, then the commits since green:',
                              *lines])
    return 1, '\n'.join([f'RUNNER RED {red["sha"][:12]}: {", ".join(new) or "no suite named"} red with these commits in '
                          f'main. Read the logs and fix main now. Logs, then the commits since green:', *lines])


def mac_note(daemon):
    last = daemon.load().get('last_mac') or {}
    if last.get('result') != 'FAIL':
        return None
    green = rev(daemon.root, GREEN_MAC)
    since = f'{green[:12]}, {git(daemon.root, "rev-list", "--count", f"{green}..{MAIN}")} main commits ago' if green else 'never green'
    return (f'MAC RED {last["sha"][:12]}: {", ".join(last.get("red") or []) or "see gate_daemon.py status"} '
            f'(last mac PASS {since}); logs {daemon.logs / (last["sha"][:12] + "-mac")}')


def wait(daemon, commits):
    base, tip = commits.split('..', 1) if '..' in commits else (f'{commits}^', commits)
    tip = rev(daemon.root, tip)
    if not tip:
        print(f'gate-daemon wait: {commits} names no commit', file=sys.stderr)
        return 4
    if not ancestor(daemon.root, base, tip):
        print(f'gate-daemon wait: {base} is not an ancestor of {tip[:12]}', file=sys.stderr)
        return 4
    mine = git(daemon.root, 'rev-list', '--reverse', f'{base}..{tip}').split()
    if not mine or not ancestor(daemon.root, tip, MAIN):
        print(f'gate-daemon wait: {commits} names no commit on main', file=sys.stderr)
        return 4
    while True:
        found = verdict(daemon, tip, mine)
        if found:
            print(found[1])
            if found[0] == 0:
                landed = read_jsonl(daemon.state / 'landed.jsonl')
                batch = next((item['tip'] for item in reversed(landed) if tip in item['commits']), tip)
                print_test_review(test_review(daemon.root, batch))
            if note := mac_note(daemon):
                print(note)
            return found[0]
        if daemon.running_pid() is None:
            print(f'RUNNER STOPPED before judging {tip[:12]}: run gate_daemon.py ensure, then wait again.')
            return 3
        time.sleep(WAIT_S)


def pack(daemon, profile=None, local=False, beta=False):
    sha = rev(daemon.root, MAIN)
    if profile:
        os.environ[PROFILE_ENV] = str(Path(profile).resolve())
    with fifo_lock.held('pack', f'gate-daemon pack {sha[:12]}', daemon.locks):
        daemon.checkout(daemon.pk, sha)
        if profile:
            try:
                gate_receipt.require(daemon.pk, source_fingerprint.compute(daemon.pk)[1])
            except ValueError:
                if not daemon.judge(sha, 'commit', 'commit', [], {})[0]:
                    print(f'pack {sha[:12]}: gate.py --profile commit under {os.environ[PROFILE_ENV]} failed, '
                          f'logs in {daemon.logs}')
                    return 1
        for package in ('web', 'app/electron'):
            subprocess.run(['npm', '--prefix', package, 'ci', '--ignore-scripts', '--prefer-offline'], cwd=daemon.pk,
                           check=True, stdout=subprocess.DEVNULL)
        built = subprocess.run(['bash', 'app/build_app.sh', *(['--skip-notarization'] if local else []), *(['--channel', 'beta'] if beta else [])], cwd=daemon.pk, stdout=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
        # One-line receipts only: a failed smoke prints its JSON across lines, opening with a lone "{".
        receipts = [line for line in built.stdout.splitlines() if line.startswith('{') and line.endswith('}')]
        if built.returncode == 0 and receipts:
            kept = (daemon.pk / json.loads(receipts[-1])['app']).parent
            for old in kept.parent.glob('*'):
                if old.is_dir() and old != kept:
                    shutil.rmtree(old)
    daemon.state.mkdir(parents=True, exist_ok=True)
    (daemon.state / 'pack.log').write_text(built.stdout, encoding='utf-8')
    if receipts:
        print(receipts[-1])
        print(f'app: {json.loads(receipts[-1]).get("app")}')
    print(f'pack {sha[:12]}: exit {built.returncode}, output {daemon.state / "pack.log"}')
    return built.returncode


def release(daemon, profile=None):
    if profile:
        os.environ[PROFILE_ENV] = str(Path(profile).resolve())
    return 0 if daemon.judge(rev(daemon.root, MAIN), 'release', 'release', [], {})[0] else 1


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
    packed.add_argument('--beta', action='store_true', help='pack on the beta update channel: it updates from beta and regular releases')
    sub.add_parser('release').add_argument('--profile', type=Path)
    args = parser.parse_args(argv)
    daemon = Daemon(gate.main_checkout(Path(__file__).resolve().parent))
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
        return pack(daemon, args.profile, args.local, args.beta)
    return release(daemon, args.profile)


if __name__ == '__main__':
    sys.exit(main())
