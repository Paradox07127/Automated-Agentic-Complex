#!/usr/bin/env python3
"""The one gate runner: the nightly full check, the GPU and Windows checks, and packaging, each in a checkout of its own.

Usage: gate_daemon.py ensure | serve | status [--json] | link <worktree> | pack [--profile FILE] [--local] [--beta]
ensure  starts serve in the background, from the runner checkout, and prints the tiers that are red; land.py runs it after
        each landing.
serve   runs three tiers on three threads, each in a worktree and under a lock of its own; a FAIL reruns once:
        commit  once a night after 01:00, the commit profile on main without the result cache. land.py moves
                refs/endfield/green; a red night takes it away until the next landing.
        mac     once a night after that, while this Mac has had no input for IDLE_S: the mac profile on green, --changed since
                refs/endfield/green-mac. Input stops it; the suites that passed stay in the cache and it goes on that night.
        win     while the Windows host's GPU is free, the win-ci profile on a green, the first run of a night without the result
                cache; PASS moves refs/endfield/green-win. The Windows helper's desktop scenarios join it while a user is
                logged on there and nobody uses the computer; input stops them, and they are tried again later.
        When main's gate_daemon.py changes, serve stops the mac tier, lets the Windows one finish and runs the new one.
link    gives a worktree the main checkout's ignored inputs and a cloned agent/.venv, synced to the hashed Python locks.
pack    builds main in .claude/worktrees/pk. For publishing, the commit must be in refs/endfield/green-win; pack runs the
        commit profile and, when refs/endfield/green-mac lacks the commit, the mac profile first. --local signs without
        notarizing and checks nothing; --beta packs on the beta update channel; --profile builds with that release profile.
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
from release import GREEN, GREEN_MAC, GREEN_WIN, PROFILE_ENV, default_profile  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/platform'))
import fifo_lock  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate  # noqa: E402

POLL_S = 30
KEEP_LOGS = 10
MAIN = 'refs/heads/main'
# Local hours in which the mac profile, which takes the GPU and opens windows, may start.
NIGHT = range(1, 8)
# Seconds without keyboard or mouse input before it starts; input stops it within STOP_S.
IDLE_S = 300
STOP_S = 2
TIERS = {'daily': '每日完整检查', 'mac': '显卡和窗口检查', 'win': 'Windows 检查'}
# A tier's last PASS; the daily one's is in status.json, because each landing moves refs/endfield/green.
PASSED = {'mac': GREEN_MAC, 'win': GREEN_WIN}
LOCKS = ['runner', 'runner-mac', 'runner-win', 'gate', 'gpu', 'private-build', 'pack']
WINHOST = 'private/remote/winhost.py'
WIN_HOST_CONFIG = 'private/windows/host.json'
WIN_TASK = 'runner-win'
# Seconds before each is killed as failed; the host ends the suites itself WIN_SUITES_S after they start.
PROBE_S, SYNC_S, TEST_S, WIN_SUITES_S = 20, 30 * 60, 90 * 60, 60 * 60
# Percent. quser reports no idle time for a console session, so input cannot tell whether somebody uses the host.
WIN_BUSY_GPU = 20
WIN_RETRY_S = 30 * 60
# The Windows helper's scenarios that need a visible desktop, what their result depends on, and the seconds they may take.
WIN_DESKTOP = 'helper-win desktop scenarios'
WIN_DESKTOP_SOURCES = ('app/helpers/windows', 'protocol/C12-platform-helper')
WIN_DESKTOP_S = 30 * 60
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


def now():
    return datetime.datetime.now().astimezone()


def night_start():
    """The latest start of NIGHT up to now(), as utc() writes it."""
    start = now().replace(hour=NIGHT.start, minute=0, second=0, microsecond=0)
    return utc((start if start <= now() else start - datetime.timedelta(days=1)).astimezone(datetime.timezone.utc))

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
    """A gate.py run its stop() ended."""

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
        # What git show main:<this file> has while this is the current one.
        self.source = git(self.root, 'hash-object', str(Path(__file__).resolve()))
        # The tiers' threads share status.json, events.jsonl and the log directory.
        self.mutex = threading.RLock()
        self.busy = set()
        self.children = set()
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
            # Other processes (pack, a test) update status.json too.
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

    def run_gate(self, checkout, logs_name, *extra, profile='commit', stop=None):
        """Runs gate.py in a runner checkout; returns (passed, red suite ids, receipt path). A true stop() raises Stopped."""
        command = [sys.executable, '-I', str(checkout / 'tools/qa/gate.py'), '--profile', profile,
                   '--checkout', str(checkout), '--logs', str(self.logs / logs_name), *extra]
        env = dict(os.environ, **{fifo_lock.FIRST_ENV: 'gate'})
        if profile == 'mac':
            # No first ticket: a mac run of up to 15 min queues behind the waiting sessions, and commit runs and land pass it.
            del env[fifo_lock.FIRST_ENV]
        print(' '.join(command), flush=True)
        self.logs.mkdir(parents=True, exist_ok=True)
        self.busy.add(logs_name)
        child, stopped = None, False
        try:
            child = subprocess.Popen(command, cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                     encoding='utf-8', errors='replace', env=env, start_new_session=True)
            self.children.add(child.pid)
            while True:
                try:
                    output, _ = child.communicate(timeout=STOP_S)
                    break
                except subprocess.TimeoutExpired:
                    if stop and not stopped and stop():
                        stopped = True
                        with contextlib.suppress(ProcessLookupError, PermissionError):
                            os.killpg(child.pid, signal.SIGTERM)
        finally:
            self.busy.discard(logs_name)
            if child:
                self.children.discard(child.pid)
        print(output, end='', flush=True)
        # gate.py's SIGTERM exit.
        if stopped and child.returncode == 143:
            raise Stopped
        lines = output.splitlines()
        receipt = gate.receipt_path(lines)
        red = []
        if receipt and Path(receipt).is_file():
            red = gate.red_suites(json.loads(Path(receipt).read_text(encoding='utf-8')))
        prune(self.logs, set(self.busy))
        return child.returncode == 0 and lines[-1:] == ['GATE PASS'], red, receipt

    def finish(self, tier, sha, passed, red, receipt, logs=None):
        """Records tier's verdict on sha in status.json; a red one notifies. logs: where the receipt's logs are, when not
        beside it."""
        logs = logs or (receipt and Path(receipt).parent)
        suites = json.loads(Path(receipt).read_text(encoding='utf-8'))['suites'] if receipt else []
        done = dict(sha=sha, result='PASS' if passed else 'FAIL', red=red, receipt=receipt, at=utc(),
                    logs={s['id']: str(logs / s['log']) for s in suites if s['id'] in red},
                    passed=sha if passed else rev(self.root, PASSED[tier]) if tier in PASSED
                    else (self.load().get(tier) or {}).get('passed'))
        self.update(**{tier: done})
        self.event(tier, sha=sha, result=done['result'], suites=red, receipt=receipt)
        if not passed:
            notify(f'Agentic Complex {TIERS[tier]}红', '\n'.join([f'{sha[:8]} 红: {", ".join(red) or "见日志"}', *self.commits(done)]))

    def commits(self, done):
        """The newest 20 commits of a red verdict since its tier's last PASS, one of which turned it red."""
        return git(self.root, 'log', '-20', '--format=%h %s', f'{done["passed"]}..{done["sha"]}').splitlines() if done['passed'] else []

    def tier_note(self, tier):
        """The lines that say tier's last verdict; none before its first."""
        if not (done := self.load().get(tier)):
            return []
        line = f'{tier}: {done["sha"][:12]} {done["result"]} at {done["at"]}'
        if done['result'] == 'PASS':
            return [line]
        return [f'{line}: {", ".join(done["red"]) or "see logs"}; last PASS {done["passed"]}',
                *(f'  {suite}: {log}' for suite, log in done['logs'].items()),
                *(f'  since then: {commit}' for commit in self.commits(done))]

    def judge(self, sha, kind, profile, *extra, stop=None):
        """(passed, red, receipt) of profile on sha; a FAIL reruns once, with the results the first run stored."""
        checkout, lock = (self.gm, 'runner-mac') if kind == 'mac' else (self.gr, 'runner')
        def attempt(again, *extra):
            with fifo_lock.held(lock, f'gate-daemon {kind}{again} {sha[:12]}', self.locks):
                self.checkout(checkout, sha)
                return self.run_gate(checkout, f'{sha[:12]}-{kind}{again}', *extra, profile=profile, stop=stop)
        passed, red, first = attempt('', *extra)
        if passed:
            return passed, red, first
        self.event('rerun', sha=sha, suites=red, profile=profile)
        passed, red2, receipt = attempt('-rerun', *(arg for arg in extra if arg != '--no-cache'))
        if passed:
            self.record_flaky(sha, red, first)
        return passed, red2, receipt

    def record_flaky(self, sha, red, receipt=None):
        """The failed tests of the suites that were red and passed on the rerun, from the logs beside receipt; else the suites."""
        suites = json.loads(Path(receipt).read_text(encoding='utf-8'))['suites'] if receipt and Path(receipt).is_file() else []
        logs = {s['id']: Path(receipt).parent / s['log'] for s in suites if s.get('log')}
        with self.mutex, open(self.state / 'flaky.jsonl', 'a', encoding='utf-8') as f:
            for suite in red:
                log = logs.get(suite)
                files = sorted(p for p in log.rglob('*') if p.is_file()) if log and log.is_dir() else [log] if log and log.is_file() else []
                tests = list(dict.fromkeys(test for p in files for line in p.read_text(encoding='utf-8', errors='replace').splitlines()
                                           if (test := failed_test(line))))
                f.write(json.dumps(dict(at=utc(), sha=sha, suite=suite, tests=tests or [suite], log=log and str(log))) + '\n')

    def daily_run(self, sha):
        self.update(current=dict(sha=sha, kind='daily', started_at=utc()))
        try:
            passed, red, receipt = self.judge(sha, 'daily', 'commit', '--no-cache')
            if passed:
                self.greened(sha)
            elif rev(self.root, GREEN):
                git(self.root, 'update-ref', '-d', GREEN)
            self.finish('daily', sha, passed, red, receipt)
        finally:
            self.update(current=None)

    def greened(self, sha):
        green = rev(self.root, GREEN)
        # A landing during the run already moved it on.
        if not green or not ancestor(self.root, sha, green):
            git(self.root, 'update-ref', GREEN, sha)

    def mac_run(self, sha, stop=None):
        base = rev(self.root, GREEN_MAC)
        self.update(current_mac=dict(sha=sha, kind='mac', started_at=utc()))
        try:
            passed, red, receipt = self.judge(sha, 'mac', 'mac', *(['--changed', base] if base else []), stop=stop)
            # Without private/suites.json the mac profile has no suite: it verified nothing a later run may diff from.
            if passed and ((done := json.loads(Path(receipt).read_text(encoding='utf-8')))['suites'] or done['skipped_suites']):
                git(self.root, 'update-ref', GREEN_MAC, sha)
            self.finish('mac', sha, passed, red, receipt)
        except Stopped:
            self.event('mac-stopped', sha=sha)
        finally:
            self.update(current_mac=None)

    def tick(self):
        """One poll of the commit tier; returns True when main's gate_daemon.py differs from the running one."""
        main = rev(self.root, MAIN)
        if git(self.root, 'rev-parse', f'{main}:tools/qa/gate_daemon.py') != self.source:
            with fifo_lock.held('runner', f'gate-daemon reload {main[:12]}', self.locks):
                self.checkout(self.gr, main)
            return True
        daily = self.load().get('daily')
        if (not daily or daily['at'] < night_start()) and not fifo_lock.queue('land', self.locks) \
                and not fifo_lock.queue('gate', self.locks):
            self.daily_run(main)
        return False

    def mac_tick(self, reloading):
        start, status, green = night_start(), self.load(), rev(self.root, GREEN)
        at = lambda tier: (status.get(tier) or {}).get('at', '')
        # After the daily run, which would slow its windows down; at most one verdict a night.
        if now().hour not in NIGHT or at('daily') < start or at('mac') >= start or not green:
            return
        if (last := rev(self.root, GREEN_MAC)) and ancestor(self.root, green, last):
            return
        # None: ioreg does not say.
        used = lambda: (idle := idle_seconds()) is None or idle < IDLE_S
        if not used() and not reloading.is_set():
            self.mac_run(green, stop=lambda: reloading.is_set() or used())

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

    def win_test(self, log, suites, *extra):
        """winhost.py test of suites in gw with the options extra; returns (passed, red suite ids, receipt path, exit code)."""
        store = self.gw / RECEIPTS / 'win'
        pattern = f'*-{WIN_TASK}-*.json'
        before = set(store.glob(pattern))
        code = self.winhost(log, TEST_S, 'test', '--checkout', str(self.gw), '--task', WIN_TASK,
                            '--timeout', str(WIN_SUITES_S), *extra, *suites)
        # The store is every checkout's; a receipt that was there before this run is not its own.
        new = sorted(set(store.glob(pattern)) - before)
        receipt = str(new[-1]) if new else None
        red = gate.red_suites(json.loads(Path(receipt).read_text(encoding='utf-8'))) if receipt else []
        return code == 0, red, receipt, code

    def win_judge(self, sha, log, suites, *extra):
        """win_test in a win-gate slot while the host's GPU is free; None when it judged nothing: sha is retried later."""
        with fifo_lock.held('win-gate', f'gate-daemon win {sha[:12]}', self.locks):
            busy = win_gpu_busy(self.root)
            if busy is not None and busy < WIN_BUSY_GPU:
                passed, red, receipt, code = self.win_test(log, suites, *extra)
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
                # win_full: when the last run without the result cache started.
                started = utc()
                whole = self.load().get('win_full', '') < night_start()
                if not (done := self.win_judge(sha, logs / 'test.log', suites, *(['--no-cache'] if whole else []))):
                    return
                if whole:
                    self.update(win_full=started)
                passed, red, receipt = done
                if not passed:
                    self.event('rerun', sha=sha, suites=red, profile='win-ci')
                    if not (done := self.win_judge(sha, logs / 'test-rerun.log', suites)):
                        return
                    if done[0]:
                        self.record_flaky(sha, red)
                    passed, red, receipt = done
                if passed and self.win_desktop(sha, logs) == 'FAIL':
                    passed, red = False, [WIN_DESKTOP]
                self.win_receipt(receipt, sha)
                if passed:
                    git(self.root, 'update-ref', GREEN_WIN, sha)
                elif red != [WIN_DESKTOP]:
                    self.winhost(logs / 'fetch.log', SYNC_S, 'fetch', '--task', WIN_TASK, '--out', str(logs / 'host'),
                                 '--checkout', str(self.gw))
                self.finish('win', sha, passed, red, receipt, logs / 'host/out/gate')
        finally:
            self.busy.discard(name)
            self.update(current_win=None)
            prune(self.logs, set(self.busy))

    def win_desktop(self, sha, logs):
        """PASS or FAIL of WIN_DESKTOP on the sources of sha, from a run now unless they passed before; None when nobody has
        judged them, because the host had no idle desktop or its GPU was busy."""
        sources = git(self.root, 'rev-parse', *(f'{sha}:{path}' for path in WIN_DESKTOP_SOURCES)).split()
        was = self.load().get('win_desktop') or {}
        known = was.get('result') if was.get('sources') == sources else None
        if known == 'PASS':
            return known
        for _ in range(2):  # a FAIL reruns once
            with fifo_lock.held('win-gate', f'gate-daemon win {sha[:12]}', self.locks):
                busy = win_gpu_busy(self.root)
                if busy is None or busy >= WIN_BUSY_GPU:
                    return known
                code = self.winhost(logs / 'desktop.log', WIN_DESKTOP_S, 'test', '--checkout', str(self.gw), '--task', WIN_TASK,
                                    '--interactive', '--when-idle', 'helper-win')
            if code not in (0, 1):
                self.event('win-desktop-not-run', sha=sha, exit=code, log=str(logs / 'desktop.log'))
                return known
            if code == 0:
                break
        known = 'FAIL' if code else 'PASS'
        self.update(win_desktop=dict(sha=sha, sources=sources, result=known, at=utc(), log=str(logs / 'desktop.log'),
                                     passed=was.get('passed') if code else sha))
        return known

    def win_desktop_note(self, sha):
        """What is known of WIN_DESKTOP on the sources of sha."""
        done = self.load().get('win_desktop') or {}
        if done and done['sources'] == git(self.root, 'rev-parse', *(f'{sha}:{path}' for path in WIN_DESKTOP_SOURCES)).split():
            return f'{WIN_DESKTOP}: {done["result"]} at {done["at"]} on {done["sha"][:12]}; log {done["log"]}'
        return f'{WIN_DESKTOP}: not checked since {done["sha"][:12] if done else "the start"}'

    def win_receipt(self, receipt, sha):
        """Writes what is known of WIN_DESKTOP into the receipt of the Windows tier on sha."""
        path = Path(receipt)
        written = json.loads(path.read_text(encoding='utf-8'))
        path.write_text(json.dumps(dict(written, desktop=self.win_desktop_note(sha)), indent=1) + '\n', encoding='utf-8')

    def win_desktop_late(self, win):
        """The scenarios the last verdict of the Windows tier left unchecked; a red one takes that verdict back."""
        sha = win['sha']
        if self.win_desktop_note(sha).startswith(f'{WIN_DESKTOP}: not') and win['result'] == 'PASS':
            logs = self.logs / f'{sha[:12]}-win'
            logs.mkdir(parents=True, exist_ok=True)
            with fifo_lock.held('runner-win', f'gate-daemon win {sha[:12]}', self.locks):
                known = self.win_desktop(sha, logs)
            receipt = win['receipt'] if Path(win['receipt']).is_file() else None  # winhost.py prunes them after a day
            if known and receipt:
                self.win_receipt(receipt, sha)
            if known == 'FAIL':
                passed = self.load()['win_desktop']['passed']
                git(self.root, 'update-ref', *([GREEN_WIN, passed] if passed else ['-d', GREEN_WIN]))
                self.finish('win', sha, False, [WIN_DESKTOP], receipt)
            elif known is None:
                self.win_retry_at = time.monotonic() + WIN_RETRY_S

    def win_tick(self, reloading):
        green, win = rev(self.root, GREEN), self.load().get('win')
        if not green or not (self.root / WINHOST).is_file() or time.monotonic() < self.win_retry_at:
            return
        if win and win['sha'] == green:
            return self.win_desktop_late(win)
        busy = win_gpu_busy(self.root)
        if busy is None and self.win_online:
            self.event('win-offline', sha=green)
        self.win_online = busy is not None
        if busy is None or busy >= WIN_BUSY_GPU or reloading.is_set():
            return
        self.win_run(green, reloading)


def tier_serve(daemon, reloading, tick, tier):
    while not reloading.is_set():
        try:
            tick(reloading)
        except Exception:
            traceback.print_exc()
            daemon.event('error', tier=tier, error=traceback.format_exc().splitlines()[-1])
        reloading.wait(POLL_S)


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
        while True:
            try:
                if daemon.tick():
                    break
            except Exception:
                traceback.print_exc()
                daemon.event('error', error=traceback.format_exc().splitlines()[-1])
            time.sleep(POLL_S)
        reloading.set()
        while mac.is_alive() or win.is_alive():
            time.sleep(1)
        daemon.event('restart')
        script = str(daemon.gr / 'tools/qa/gate_daemon.py')
        # Keep ownership while the new interpreter starts.
        os.set_inheritable(lock.fileno(), True)
        os.execve(sys.executable, [sys.executable, '-I', script, 'serve'],
                  dict(os.environ, _GATE_DAEMON_LOCK_FD=str(lock.fileno())))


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
    # A hook an older ensure installed runs main_moved.py on each move of main; without that file git refuses the move.
    if hook.is_file() and '# Installed by tools/qa/gate_daemon.py ensure.' in hook.read_text(encoding='utf-8'):
        hook.unlink()
    for tier in TIERS:
        if (daemon.load().get(tier) or {}).get('result') == 'FAIL':
            print(*daemon.tier_note(tier), sep='\n')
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


def status(daemon, as_json):
    st = daemon.load()
    pid = daemon.running_pid()
    running = pid is not None
    main, green = rev(daemon.root, MAIN), rev(daemon.root, GREEN)
    ahead = int(git(daemon.root, 'rev-list', '--count', f'{green}..{main}')) if green and main else None
    flaky = read_jsonl(daemon.state / 'flaky.jsonl')
    doc = dict(running=running, pid=pid,
               **{k: st.get(k) if running else None for k in ('current', 'current_mac', 'current_win')},
               main=main, green=green, ahead=ahead, **{tier: st.get(tier) for tier in TIERS}, flaky=flaky[-5:],
               green_mac=rev(daemon.root, GREEN_MAC), green_win=rev(daemon.root, GREEN_WIN), locks={name: fifo_lock.queue(name, daemon.locks) for name in LOCKS})
    if as_json:
        print(json.dumps(doc, indent=1))
        return 0
    print(f'daemon: {"running, pid " + str(pid) if running else "not running (start: gate_daemon.py ensure)"}')
    for current in (doc['current'], doc['current_mac'], doc['current_win']):
        if current:
            print(f'checking: {current["sha"][:12]} ({current["kind"]}) since {current["started_at"]}')
    print(f'main:  {main}')
    print(f'green: {green or "none"}' + (f' (main is {ahead} ahead)' if ahead is not None else ''))
    for tier in TIERS:
        for line in daemon.tier_note(tier):
            print(line)
    if st.get('win'):
        print(daemon.win_desktop_note(st['win']['sha']))
    since = utc(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=14))
    counts = {}
    for record in flaky:
        for test in record['tests'] if record['at'] >= since else []:
            count, last = counts.get((record['suite'], test), (0, ''))
            counts[record['suite'], test] = count + 1, max(last, record['at'])
    for (suite, test), (count, last) in sorted(counts.items(), key=lambda item: item[1], reverse=True)[:5]:
        print(f'flaky: {suite}{"" if test == suite else " " + test} ×{count} (last {last[:10]})')
    if doc['green_mac']:
        print(f'green-mac: {doc["green_mac"]}')
    if doc['green_win']:
        print(f'green-win: {doc["green_win"]}')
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


def pack(daemon, profile=None, local=False, beta=False):
    sha = rev(daemon.root, MAIN)
    if profile:
        os.environ[PROFILE_ENV] = str(Path(profile).resolve())
    if not local:
        contains = lambda ref: (tip := rev(daemon.root, ref)) and ancestor(daemon.root, sha, tip)
        if not contains(GREEN_WIN):
            print(f'pack {sha[:12]}: {GREEN_WIN} lacks this commit. The runner checks it while the Windows host is on and '
                  'its GPU is free: see gate_daemon.py status; --local builds for this Mac without the checks')
            return 1
        passed, red, receipt = daemon.judge(sha, 'pack', 'commit')
        if passed:
            daemon.greened(sha)
            if not contains(GREEN_MAC):
                daemon.mac_run(sha)
                passed, red, receipt = contains(GREEN_MAC), *map(daemon.load()['mac'].get, ('red', 'receipt'))
        if not passed:
            print(f'pack {sha[:12]}: {", ".join(red) or "the gate"} failed; receipt {receipt}')
            return 1
    with fifo_lock.held('pack', f'gate-daemon pack {sha[:12]}', daemon.locks):
        daemon.checkout(daemon.pk, sha)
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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('ensure')
    sub.add_parser('serve')
    sub.add_parser('link').add_argument('checkout', type=Path)
    sub.add_parser('status').add_argument('--json', action='store_true')
    packed = sub.add_parser('pack')
    packed.add_argument('--profile', type=Path)
    packed.add_argument('--local', action='store_true', help='for an app run on this Mac only: no checks, not notarized')
    packed.add_argument('--beta', action='store_true', help='pack on the beta update channel: it updates from beta and regular releases')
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
    return pack(daemon, args.profile, args.local, args.beta)


if __name__ == '__main__':
    sys.exit(main())
