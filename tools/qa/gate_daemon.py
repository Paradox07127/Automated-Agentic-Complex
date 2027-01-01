#!/usr/bin/env python3
"""The one gate runner: the nightly full check, the GPU and Windows checks, and packaging, each in a checkout of its own.

Usage: gate_daemon.py ensure | serve | night | status | link <worktree> | pack [--commit SHA] [--profile FILE] [--local] [--beta]
ensure  starts serve in the background, from the runner checkout, and prints the tiers that are red; land.py runs it after
        each landing.
serve   polls every POLL_S; a FAIL reruns once:
        daily   once a night after 01:00, the dev profile on main without the result cache. land.py moves
                refs/endfield/green; a red night takes it away until the next landing.
        mac     once a night after that, while this Mac has had no input for IDLE_S: the mac profile on green, --changed since
                refs/endfield/green-mac. Input stops it; the suites that passed stay in the cache and it goes on that night.
        win     in a process of its own (the command win <commit>), while the Windows host's GPU is free, the win-ci profile
                on a green, the first run of a night without the result cache; PASS moves refs/endfield/green-win. The Windows
                helper's desktop scenarios join it while a user is logged on there and nobody uses the computer; input stops
                them, and they are tried again later.
        After a night whose main has another gate_daemon.py, serve goes on as that one.
night   runs the three on main now, with stored results; mac and win only when their ref lacks the commit.
link    gives a worktree the main checkout's ignored inputs and, on macOS, a cloned agent/.venv synced to the Python locks.
        On Windows only link runs locally and uses directory junctions. Run the other commands on the Mac that coordinates the two build hosts.
pack    builds main in .claude/worktrees/pk and the Windows package on its host, with the same build version, while night checks
        the commit; a red check stops both builds and deletes the app. Its Windows check and package go ahead of the others
        that wait for the host, and end serve's check of another commit there. --local signs without notarizing, checks nothing
        and builds only the app for this Mac; --beta packs on the beta update channel; --profile builds only the Mac app, with that release profile;
        --commit checks and builds that commit of main, whatever landed after it.
State lives in <main checkout>/.local/gate-daemon/: status.json, events.jsonl, landed.jsonl, land-red.jsonl, flaky.jsonl, daemon.log,
logs/.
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
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback

if os.name != 'nt':
    import fcntl

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/release'))
from release import GREEN, GREEN_MAC, GREEN_WIN, PROFILE_ENV, default_build_version, default_profile  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/platform'))
import fifo_lock  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate  # noqa: E402

POLL_S = 30
KEEP_LOGS = 10
# At the start of a night a log of more bytes than this is set aside as <name>.1.
LOG_MAX = 1_000_000
MAIN = 'refs/heads/main'
# Local hours in which the mac profile, which takes the GPU and opens windows, may start.
NIGHT = range(1, 8)
# Seconds without keyboard or mouse input before it starts; input stops it within STOP_S.
IDLE_S = 300
STOP_S = 2
TIERS = {'daily': '每日完整检查', 'mac': '显卡和窗口检查', 'win': 'Windows 检查'}
# A tier's last PASS; the daily one's is in status.json, because each landing moves refs/endfield/green.
PASSED = {'mac': GREEN_MAC, 'win': GREEN_WIN}
LOCKS = ['runner', 'runner-win', 'gate', 'gpu', 'private-build', 'pack']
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
                 '.local/cache/voice-frontend-wheels', '.local/cache/helper-models', '.local/cache/meaning']
# What a checkout takes from the main one; the release profile's directories join them.
LINKS = ['.local/inputs', '.local/cache/character-system',
         '.local/cache/personal-agent-runtime', '.local/gate-receipts', '.local/symbols', *SHARED_CACHES]
# What a checkout's Pi runtime is built from; its install is PI_STORE/<sha256 prefix>.
PI_LOCKS = ['agent/agentd/character_agent/pi-runtime/package-lock.json', 'agent/agentd/character_agent/harness/pi_install_runtime.py',
            'agent/agentd/character_agent/pi-runtime/package.json', 'agent/agentd/character_agent/pi-runtime/RUNTIME.md']
PI_STORE = '.local/pi-runtimes'  # Its installs are read-only: chmod -R u+w one before deleting it.
RECEIPTS = '.local/gate-receipts'
SYMBOLS = '.local/symbols'  # each release's, by its version, to read error reports with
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


def failed_tests(red, receipt, logs):
    """{suite of red: (its failed tests, its log)}, from the logs of receipt in the directory logs; else the suite and None."""
    suites = json.loads(Path(receipt).read_text(encoding='utf-8'))['suites'] if receipt and logs and Path(receipt).is_file() else []
    paths = {s['id']: Path(logs) / s['log'] for s in suites if s.get('log')}
    found = {}
    for suite in red:
        log = paths.get(suite)
        files = sorted(p for p in log.rglob('*') if p.is_file()) if log and log.is_dir() else [log] if log and log.is_file() else []
        tests = list(dict.fromkeys(test for p in files for line in p.read_text(encoding='utf-8', errors='replace').splitlines()
                                   if (test := failed_test(line))))
        found[suite] = tests or [suite], log and str(log)
    return found


def record_flaky(state, sha, found):
    """Adds failed_tests' suites, which were red and passed on the rerun, to flaky.jsonl, and keeps their logs in flaky/."""
    with open(state / 'flaky.jsonl', 'a', encoding='utf-8') as f:
        for suite, (tests, log) in found.items():
            if log and Path(log).exists():
                # Windows forbids colons in a directory name. Keep the JSON timestamp in UTC.
                stamp = utc().replace(':', '-')
                kept = state / 'flaky' / f'{stamp}-{sha[:12]}-{suite}'
                kept.mkdir(parents=True, exist_ok=True)
                log = shutil.copytree(log, kept, dirs_exist_ok=True) if Path(log).is_dir() else shutil.copy(log, kept)
                log = str(log)
            f.write(json.dumps(dict(at=utc(), sha=sha, suite=suite, tests=tests, log=log)) + '\n')
    # By name, which starts with the time: a landing and the runner may both be here.
    for old in sorted((state / 'flaky').glob('*'))[:-KEEP_LOGS]:
        shutil.rmtree(old, ignore_errors=True)


def read_jsonl(path):
    """The complete lines of an append-only JSON-lines file; a line still being written is left out."""
    return [json.loads(line) for line in path.read_text(encoding='utf-8').split('\n')[:-1] if line] if path.is_file() else []


def notify(title, text):
    if os.name == 'nt':
        print(f'{title}: {text}', file=sys.stderr)
        return
    subprocess.run(['osascript', '-e', 'on run argv', '-e',
                    'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text],
                   capture_output=True)


def prune(logs):
    dirs = sorted(Path(logs).glob('*/'), key=lambda p: p.stat().st_mtime)
    for old in dirs[:-KEEP_LOGS]:
        shutil.rmtree(old, ignore_errors=True)


def link_directory(source, link):
    if os.name == 'nt':
        # Directory junctions need no developer mode or elevated token.
        import _winapi
        _winapi.CreateJunction(str(source), str(link))
    else:
        link.symlink_to(source)


class Stopped(Exception):
    """A gate.py run its stop() ended."""

class Daemon:
    def __init__(self, root):
        self.root = Path(root)
        self.state = self.root / '.local/gate-daemon'
        self.logs = self.state / 'logs'
        self.gr = self.root / '.claude/worktrees/gr'
        self.gw = self.root / '.claude/worktrees/gw'
        self.pk = self.root / '.claude/worktrees/pk'
        self.locks = self.root / '.local/cache'
        self.daemon_lock = self.locks / 'gate-daemon.flock'
        # What git show main:<this file> has while this is the current one.
        self.source = git(self.root, 'hash-object', str(Path(__file__).resolve()))
        # The gate.py or winhost.py running for this process, serve's win process, and pack's builds.
        self.child = self.win = None
        self.builds = []
        # Whether the last daily run's commit has another version of this file.
        self.renewed = False
        self.told = None  # the error of the daily step that the last notification named
        self.win_online = True
        # time.monotonic() before which no win process starts: the last one judged nothing.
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
        self.state.mkdir(parents=True, exist_ok=True)
        # Other processes (win, pack) update status.json too.
        with open(self.state / 'status.lock', 'a', encoding='utf-8') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            status = self.load()
            status.update(fields)
            tmp = self.state / f'.status.{os.getpid()}.tmp'
            tmp.write_text(json.dumps(status, indent=1) + '\n', encoding='utf-8')
            os.replace(tmp, self.state / 'status.json')
            return status

    def event(self, kind, **fields):
        self.state.mkdir(parents=True, exist_ok=True)
        line = json.dumps(dict(at=utc(), event=kind, **fields))
        with open(self.state / 'events.jsonl', 'a', encoding='utf-8') as f:
            f.write(line + '\n')
        print(line, flush=True)

    def turn_logs(self):
        for path in (self.state / 'daemon.log', self.state / 'events.jsonl'):
            if not path.is_file() or path.stat().st_size <= LOG_MAX:
                continue
            printed = os.path.samestat(path.stat(), os.fstat(1))
            os.replace(path, path.with_name(path.name + '.1'))
            if printed:
                with open(path, 'a', encoding='utf-8') as new:
                    os.dup2(new.fileno(), 1)
                    os.dup2(new.fileno(), 2)

    def terminate_children(self):
        """Each runner or build starts a separate process group."""
        for child in (self.child, self.win, *self.builds):
            if child and child.returncode is None:
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(child.pid, signal.SIGTERM)

    def stop_children(self, signum, _frame):
        self.terminate_children()
        os._exit(128 + signum)

    def prepare(self, checkout):
        if not checkout.exists():
            checkout.parent.mkdir(parents=True, exist_ok=True)
            git(self.root, 'worktree', 'add', '--detach', str(checkout), MAIN)
        if not gate.is_worktree(self.root, checkout):
            raise RuntimeError(f'{checkout} is not a worktree of {self.root}')
        if os.name != 'nt' and not os.path.lexists(checkout / 'agent/.venv'):
            # A clone cut off halfway must not pass for the environment. Git ignores it by the name .venv.
            staging = checkout / 'agent/.venv.new'
            shutil.rmtree(staging, ignore_errors=True)
            staging.mkdir(parents=True)
            subprocess.run(['cp', '-c', '-R', str(self.root / 'agent/.venv'), str(staging / '.venv')], check=True)
            (staging / '.venv').rename(checkout / 'agent/.venv')
            staging.rmdir()

    def checkout(self, checkout, sha):
        self.prepare(checkout)
        git(checkout, 'checkout', '-q', '--force', '--detach', sha)
        git(checkout, 'clean', '-fd')
        self.sync_venv(checkout)
        self.link(checkout)

    def sync_venv(self, checkout):
        if os.name == 'nt':
            # The Windows host runs the interpreter named by AGENTD_PYTHON directly.
            return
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
        # The Python environments of the private tools, which a public checkout lacks.
        if (own := checkout / 'private/gate-suites.json').is_file() and os.name != 'nt':
            names += json.loads(own.read_text(encoding='utf-8')).get('links', [])
        profile = json.loads(default_profile(checkout).read_text(encoding='utf-8'))
        for path in [profile['character_catalog'], profile.get('ui_art'), profile.get('props')]:
            # A build output's whole .local/output/<name>, else its top directory (.local/library, .local/props).
            if path: names.append(str(Path(*Path(path).parts[:3 if Path(path).parts[1] == 'output' else 2])))
        for name in [RECEIPTS, SYMBOLS, *SHARED_CACHES]: (self.root / name).mkdir(parents=True, exist_ok=True)
        for name in names:
            link = checkout / name
            if not os.path.lexists(link) and (os.name != 'nt' or (self.root / name).is_dir()):
                link.parent.mkdir(parents=True, exist_ok=True)
                link_directory(self.root / name, link)
        key = hashlib.sha256(b''.join((checkout / name).read_bytes() for name in PI_LOCKS)).hexdigest()[:16]
        platform = 'win32-x64' if os.name == 'nt' else 'darwin-arm64'
        store = self.root / PI_STORE / (platform + '-' + key if os.name == 'nt' else key)
        if not store.is_dir():
            store.parent.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix=key + '.', dir=store.parent))
            try:
                subprocess.run([sys.executable, '-I', str(checkout / PI_LOCKS[1]), '--destination', str(staging),
                                '--npm', shutil.which('npm') or 'npm', '--platform', platform], check=True)
                # Read-only: pi_install_runtime.py run into a worktree's link would change every checkout on that lock.
                if os.name != 'nt':
                    subprocess.run(['chmod', '-R', 'a-w', str(staging)], check=True)
                staging.rename(store)
            except Exception:
                if os.name != 'nt':
                    subprocess.run(['chmod', '-R', 'u+w', str(staging)], check=True)
                shutil.rmtree(staging)
                # Another link installed the same lock first.
                if not store.is_dir():
                    raise
        link = checkout / '.local/pi-runtime'
        # A checkout's own installed directory is kept; a link from before its lock changed is replaced.
        if link.is_symlink():
            link.unlink()
        elif os.name == 'nt' and link.is_junction():
            link.rmdir()
        if not link.exists():
            link_directory(store, link)

    def index(self, checkout):
        """Give checkout its own code index: without one codegraph answers from the main checkout's code, with a warning."""
        index, own = self.root / '.codegraph', checkout / '.codegraph'
        if sys.platform != 'darwin' or not (index / 'codegraph.db').is_file() or own.exists() or not shutil.which('codegraph'):
            return
        own.mkdir()
        with contextlib.closing(sqlite3.connect(index / 'codegraph.db', timeout=60)) as db:
            # No writer may start, and the log is copied last: it holds every page a checkpoint moves meanwhile.
            db.execute('BEGIN IMMEDIATE')
            for name in ('.gitignore', 'codegraph.db', 'codegraph.db-wal'):
                subprocess.run(['cp', '-c', str(index / name), str(own / name)], check=True)
        # An unsynced copy would still describe the main checkout, and no longer warn.
        if subprocess.run(['codegraph', 'sync'], cwd=checkout, stdout=subprocess.DEVNULL).returncode:
            shutil.rmtree(own)
            print(f'gate-daemon: codegraph sync failed; {checkout} has no code index of its own', file=sys.stderr)

    def run_gate(self, logs_name, profile, *extra, stop=None):
        """Runs gate.py in gr; returns (passed, red suite ids, receipt path). A true stop() raises Stopped."""
        command = [sys.executable, '-I', str(self.gr / 'tools/qa/gate.py'), '--profile', profile,
                   '--checkout', str(self.gr), '--logs', str(self.logs / logs_name), *extra]
        print(' '.join(command), flush=True)
        self.logs.mkdir(parents=True, exist_ok=True)
        stopped = False
        self.child = child = subprocess.Popen(command, cwd=self.gr, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                              encoding='utf-8', errors='replace', start_new_session=True)
        while True:
            try:
                output, _ = child.communicate(timeout=STOP_S)
                break
            except subprocess.TimeoutExpired:
                if stop and not stopped and stop():
                    stopped = True
                    with contextlib.suppress(ProcessLookupError, PermissionError):
                        os.killpg(child.pid, signal.SIGTERM)
        self.child = None
        print(output, end='', flush=True)
        # gate.py's SIGTERM exit.
        if stopped and child.returncode == 143:
            raise Stopped
        lines = output.splitlines()
        receipt = gate.receipt_path(lines)
        red = []
        if receipt and Path(receipt).is_file():
            red = gate.red_suites(json.loads(Path(receipt).read_text(encoding='utf-8')))
        prune(self.logs)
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

    def judge(self, sha, kind, *extra, stop=None):
        """(passed, red, receipt) of the tier kind on sha; a FAIL reruns once, with the results the first run stored."""
        profile = 'mac' if kind == 'mac' else 'dev'

        def attempt(again, *extra):
            with fifo_lock.held('runner', f'gate-daemon {kind}{again} {sha[:12]}', self.locks):
                self.checkout(self.gr, sha)
                return self.run_gate(f'{sha[:12]}-{kind}{again}', profile, *extra, stop=stop)
        passed, red, first = attempt('', *extra)
        if passed:
            return passed, red, first
        self.event('rerun', sha=sha, suites=red, profile=profile)
        passed, red2, receipt = attempt('-rerun', *(arg for arg in extra if arg != '--no-cache'))
        if passed:
            record_flaky(self.state, sha, failed_tests(red, first, first and Path(first).parent))
        return passed, red2, receipt

    def daily_run(self, sha, *extra):
        """Whether the whole dev profile passed on sha."""
        self.update(current=dict(sha=sha, kind='daily', started_at=utc(), pid=os.getpid()))
        try:
            passed, red, receipt = self.judge(sha, 'daily', *extra)
            green = rev(self.root, GREEN)
            if not passed and green:
                git(self.root, 'update-ref', '-d', GREEN)
            # A landing during the run already moved it on.
            elif passed and not (green and ancestor(self.root, sha, green)):
                git(self.root, 'update-ref', GREEN, sha)
            self.finish('daily', sha, passed, red, receipt)
            return passed
        finally:
            self.update(current=None)

    def mac_run(self, sha, stop=None):
        base = rev(self.root, GREEN_MAC)
        self.update(current=dict(sha=sha, kind='mac', started_at=utc(), pid=os.getpid()))
        try:
            passed, red, receipt = self.judge(sha, 'mac', *(['--changed', base] if base else []), stop=stop)
            if passed:
                git(self.root, 'update-ref', GREEN_MAC, sha)
            self.finish('mac', sha, passed, red, receipt)
        except Stopped:
            self.event('mac-stopped', sha=sha)
        finally:
            self.update(current=None)

    def poll(self):
        """One poll of serve; True when it is to go on as the gate_daemon.py of the last daily run's commit."""
        if self.win and self.win.poll() is not None:
            if self.win.returncode:
                self.win_retry_at = time.monotonic() + WIN_RETRY_S
            self.win = None
        for step in (self.renew,) if self.renewed else (self.record_moves, self.daily_tick, self.mac_tick, self.win_tick):
            try:
                if step():
                    return True
            except Exception:
                traceback.print_exc()
                error = traceback.format_exc().splitlines()[-1]
                self.event('error', step=step.__name__, error=error)
                if step == self.daily_tick:
                    if error != self.told:
                        notify('Agentic Complex 每日检查没能开始', error)
                    self.told = error
                    self.renewed = self.changed(MAIN)
        return False

    def renew(self):
        """True once no win process is left and gr is on main, whose gate_daemon.py serve goes on as."""
        if self.win:
            return False
        with fifo_lock.held('runner', 'gate-daemon restart', self.locks):
            self.checkout(self.gr, rev(self.root, MAIN))
        return True

    def record_moves(self):
        """Adds to landed.jsonl, without a session, a move of main that land.py did not make."""
        if fifo_lock.queue('land', self.locks) or not (landed := read_jsonl(self.state / 'landed.jsonl')):
            return
        base, tip = landed[-1]['tip'], rev(self.root, MAIN)
        if tip != base:
            with open(self.state / 'landed.jsonl', 'a', encoding='utf-8') as f:
                f.write(json.dumps(dict(at=utc(), session=None, base=base, tip=tip,
                                        commits=git(self.root, 'rev-list', f'{base}..{tip}').split())) + '\n')

    def daily_tick(self):
        # daily_full: when serve's last run started; daily may be the result of night, from the cache.
        if (self.load().get('daily_full', '') >= night_start() or fifo_lock.queue('land', self.locks)
                or fifo_lock.queue('gate', self.locks)):
            return
        self.turn_logs()
        started, sha = utc(), rev(self.root, MAIN)
        self.daily_run(sha, '--no-cache')
        self.update(daily_full=started)
        self.told, self.renewed = None, self.changed(sha)

    def changed(self, commit):
        """Whether commit has another gate_daemon.py than the one that runs."""
        return git(self.root, 'rev-parse', f'{commit}:tools/qa/gate_daemon.py') != self.source

    def mac_tick(self):
        start, status, green = night_start(), self.load(), rev(self.root, GREEN)
        # After the daily run; at most one verdict a night.
        if self.renewed or now().hour not in NIGHT or status.get('daily_full', '') < start \
                or (status.get('mac') or {}).get('at', '') >= start or not green or self.holds(GREEN_MAC, green):
            return
        # None: ioreg does not say.
        used = lambda: (idle := idle_seconds()) is None or idle < IDLE_S
        if not used():
            self.mac_run(green, stop=used)

    def holds(self, ref, sha):
        tip = rev(self.root, ref)
        return bool(tip) and ancestor(self.root, sha, tip)

    def night(self, sha, meanwhile=lambda: None):
        """Runs what serve does in a night on sha, a commit of main; returns the tiers that did not pass. meanwhile is called once
        the Windows checks have started."""
        self.win = None if self.holds(GREEN_WIN, sha) else self.win_start(sha)
        meanwhile()
        passed = self.daily_run(sha)
        if passed and not self.holds(GREEN_MAC, sha):
            self.mac_run(sha)
        if self.win:
            self.win.wait()
        # Not GREEN for the daily run: a landing during the Windows run moves it on.
        failed = [*(() if passed else ('daily',)), *(tier for tier, ref in PASSED.items() if not self.holds(ref, sha))]
        if 'win' in failed and (self.load().get('win') or {}).get('sha') != sha:
            print(f'win: no verdict; the Windows host must be on with its GPU free. The errors are in {self.state / "events.jsonl"}')
        return failed

    def winhost(self, log, timeout, *args):
        """Runs gw's winhost.py, for a caller that holds runner-win; its exit code, 124 when killed after timeout s."""
        command = [sys.executable, '-I', str(self.gw / WINHOST), *args]
        print(' '.join(command), flush=True)
        with open(log, 'a', encoding='utf-8') as out:
            self.child = child = subprocess.Popen(command, cwd=self.gw, stdin=subprocess.DEVNULL, stdout=out,
                                                  stderr=subprocess.STDOUT, start_new_session=True,
                                                  env=dict(os.environ, **{fifo_lock.variable('runner-win'): '1'}))
            try:
                return child.wait(timeout)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
                out.write(f'\ngate-daemon: killed after {timeout} s\n')
                return 124
            finally:
                self.child = None

    def win_test(self, log, *extra):
        """winhost.py test of the win-ci profile in gw with the options extra; returns (passed, red suite ids, receipt path, exit code)."""
        store = self.gw / RECEIPTS / 'win'
        pattern = f'*-{WIN_TASK}-*.json'
        before = set(store.glob(pattern))
        code = self.winhost(log, TEST_S, 'test', '--checkout', str(self.gw), '--task', WIN_TASK,
                            '--timeout', str(WIN_SUITES_S), *extra)
        # The store is every checkout's; a receipt that was there before this run is not its own.
        new = sorted(set(store.glob(pattern)) - before)
        receipt = str(new[-1]) if new else None
        red = gate.red_suites(json.loads(Path(receipt).read_text(encoding='utf-8'))) if receipt else []
        return code == 0, red, receipt, code

    def win_judge(self, sha, log, *extra):
        """win_test while the host's GPU is free; None when it judged nothing: sha is retried later."""
        busy = win_gpu_busy(self.root)
        if busy is not None and busy < WIN_BUSY_GPU:
            passed, red, receipt, code = self.win_test(log, *extra)
            # 69: the host is unreachable; 124: ssh or the test timed out; no receipt: a failed scp.
            if code not in (69, 124) and receipt:
                return passed, red, receipt
            self.event('error', tier='win', sha=sha, error=f'winhost.py test exited {code}', log=str(log))
        return None

    def win_run(self, sha):
        """Whether the Windows checks came to a verdict on sha."""
        name = f'{sha[:12]}-win'
        logs = self.logs / name
        self.update(current_win=dict(sha=sha, kind='win', started_at=utc(), pid=os.getpid()))
        try:
            with fifo_lock.held('runner-win', f'gate-daemon win {sha[:12]}', self.locks):
                self.checkout(self.gw, sha)
                logs.mkdir(parents=True, exist_ok=True)
                code = self.winhost(logs / 'sync.log', SYNC_S, 'sync', '--checkout', str(self.gw), '--task', WIN_TASK)
                if code:
                    self.event('error', tier='win', sha=sha, error=f'winhost.py sync exited {code}',
                               log=str(logs / 'sync.log'))
                    return False
                # win_full: when the last run without the result cache started.
                started = utc()
                whole = self.load().get('win_full', '') < night_start()
                if not (done := self.win_judge(sha, logs / 'test.log', *(['--no-cache'] if whole else []))):
                    return False
                if whole:
                    self.update(win_full=started)
                passed, red, receipt = done

                def fetch():
                    self.winhost(logs / 'fetch.log', SYNC_S, 'fetch', '--task', WIN_TASK, '--out', str(logs / 'host'),
                                 '--checkout', str(self.gw))
                if not passed:
                    self.event('rerun', sha=sha, suites=red, profile='win-ci')
                    fetch()  # the rerun writes over the host's logs
                    if not (done := self.win_judge(sha, logs / 'test-rerun.log')):
                        return False
                    if done[0]:
                        record_flaky(self.state, sha, failed_tests(red, receipt, logs / 'host/out/gate'))
                    passed, red, receipt = done
                if passed and self.win_desktop(sha, logs) == 'FAIL':
                    passed, red = False, [WIN_DESKTOP]
                self.win_receipt(receipt, sha)
                if passed:
                    git(self.root, 'update-ref', GREEN_WIN, sha)
                elif red != [WIN_DESKTOP]:
                    fetch()
                self.finish('win', sha, passed, red, receipt, logs / 'host/out/gate')
                return True
        finally:
            self.update(current_win=None)
            prune(self.logs)

    def win_desktop(self, sha, logs):
        """PASS or FAIL of WIN_DESKTOP on the sources of sha, from a run now unless they passed before; None when nobody has
        judged them, because the host had no idle desktop or its GPU was busy."""
        sources = git(self.root, 'rev-parse', *(f'{sha}:{path}' for path in WIN_DESKTOP_SOURCES)).split()
        was = self.load().get('win_desktop') or {}
        known = was.get('result') if was.get('sources') == sources else None
        if known == 'PASS':
            return known
        for _ in range(2):  # a FAIL reruns once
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
        """Runs the scenarios the PASS win of the Windows tier left unchecked, and whether that judged them; a red one takes that
        verdict back."""
        sha, logs = win['sha'], self.logs / f'{win["sha"][:12]}-win'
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
        return known is not None

    def win_check(self, sha):
        """win_run, or after its PASS on sha the desktop scenarios that left unchecked; whether that came to a verdict."""
        win = self.load().get('win') or {}
        return self.win_desktop_late(win) if win.get('sha') == sha and win['result'] == 'PASS' else self.win_run(sha)

    def win_start(self, sha):
        """The process that runs win_check(sha); it exits 1 without a verdict."""
        return subprocess.Popen([sys.executable, '-I', str(Path(__file__).resolve()), 'win', sha],
                                stdin=subprocess.DEVNULL, start_new_session=True)

    def win_clear(self, sha):
        """Ends serve's Windows run of another commit than sha; serve starts one again WIN_RETRY_S later."""
        serve = self.running_pid()
        for ticket in fifo_lock.queue('runner-win', self.locks):
            if not ticket['label'].startswith('gate-daemon win ') or ticket['label'].endswith(sha[:12]):
                continue
            parent = subprocess.run(['ps', '-o', 'ppid=', '-p', str(ticket['pid'])], capture_output=True, text=True, encoding='utf-8').stdout
            if parent.strip() == str(serve):
                print(f'pack: ends {ticket["label"]}', flush=True)
                with contextlib.suppress(ProcessLookupError):
                    os.kill(ticket['pid'], signal.SIGTERM)

    def win_tick(self):
        green, win = rev(self.root, GREEN), self.load().get('win') or {}
        if self.win or self.renewed or not green or not (self.root / WINHOST).is_file() or time.monotonic() < self.win_retry_at:
            return
        # A PASS that left the desktop scenarios unchecked starts them alone.
        if win.get('sha') == green and (win['result'] == 'FAIL' or ': not checked' not in self.win_desktop_note(green)):
            return
        busy = win_gpu_busy(self.root)
        if busy is None and self.win_online:
            self.event('win-offline', sha=green)
        self.win_online = busy is not None
        if busy is not None and busy < WIN_BUSY_GPU:
            self.win = self.win_start(green)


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

        signal.signal(signal.SIGTERM, daemon.stop_children)
        daemon.update(pid=os.getpid(), started_at=utc(), current=None, current_win=None)
        daemon.event('serve', pid=os.getpid())
        while not daemon.poll():
            time.sleep(POLL_S)
        daemon.event('restart')
        script = str(daemon.gr / 'tools/qa/gate_daemon.py')
        # Keep ownership while the new interpreter starts.
        os.set_inheritable(lock.fileno(), True)
        os.execve(sys.executable, [sys.executable, '-I', script, 'serve'],
                  dict(os.environ, _GATE_DAEMON_LOCK_FD=str(lock.fileno())))


def ensure(daemon):
    for tier in TIERS:
        if (daemon.load().get(tier) or {}).get('result') == 'FAIL':
            print(*daemon.tier_note(tier), sep='\n')
    pid = daemon.running_pid()
    if pid is not None:
        print(f'gate-daemon: running, pid {pid}')
        return 0
    # A runner stopped mid-run leaves gr on an older commit, whose gate_daemon.py would run.
    with fifo_lock.held('runner', 'gate-daemon ensure', daemon.locks):
        daemon.checkout(daemon.gr, rev(daemon.root, MAIN))
    script = daemon.gr / 'tools/qa/gate_daemon.py'
    daemon.state.mkdir(parents=True, exist_ok=True)
    with open(daemon.state / 'daemon.log', 'a', encoding='utf-8') as log:
        child = subprocess.Popen([sys.executable, '-I', str(script), 'serve'], cwd=daemon.gr, stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    print(f'gate-daemon: started, pid {child.pid}, log {daemon.state / "daemon.log"}')
    return 0


def status(daemon):
    st = daemon.load()
    pid = daemon.running_pid()
    main, green = rev(daemon.root, MAIN), rev(daemon.root, GREEN)
    ahead = int(git(daemon.root, 'rev-list', '--count', f'{green}..{main}')) if green and main else None
    flaky = read_jsonl(daemon.state / 'flaky.jsonl')
    # A run whose process was stopped is over.
    lives = lambda run: bool(run) and fifo_lock.alive(run.get('pid', os.getpid()))
    print(f'daemon: {"running, pid " + str(pid) if pid is not None else "not running (start: gate_daemon.py ensure)"}')
    for current in (st.get('current'), st.get('current_win')):
        if lives(current):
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
    if green_mac := rev(daemon.root, GREEN_MAC):
        print(f'green-mac: {green_mac}')
    if green_win := rev(daemon.root, GREEN_WIN):
        print(f'green-win: {green_win}')
    for name in LOCKS:
        tickets = fifo_lock.queue(name, daemon.locks)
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


def prune_releases(kept):
    """A custom output root can hold other work, and an old build may still be running from here."""
    try:
        running = subprocess.check_output(['ps', '-axww', '-o', 'comm='], encoding='utf-8', errors='surrogateescape').splitlines()
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f'pack: cannot check which builds are running, skipping cleanup: {exc}')
        return
    for old in kept.parent.iterdir():
        if old == kept or old.is_symlink() or not re.fullmatch(r'[0-9]{8}-[0-9]{6}-[0-9a-f]{8}', old.name):
            continue
        if not (old / 'source-manifest.json').is_file():
            continue
        if any(path.startswith(str(old) + os.sep) for path in running):
            print(f'pack: still running from {old}, keeping this build')
        else:
            shutil.rmtree(old)


def pack(daemon, profile=None, local=False, beta=False, commit=MAIN):
    sha = rev(daemon.root, commit)
    if sha is None or not ancestor(daemon.root, sha, MAIN):
        print(f'pack: {commit} is no commit of main')
        return 1
    log, windows_log = daemon.state / 'pack.log', daemon.state / 'pack-win.log'
    daemon.state.mkdir(parents=True, exist_ok=True)
    version, output = default_build_version(now()), None

    def start(log, command, **env):
        with open(log, 'w', encoding='utf-8') as out:
            daemon.builds.append(subprocess.Popen(command, cwd=daemon.pk, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                                                  start_new_session=True, env=dict(os.environ, **env)))

    def build():
        nonlocal output
        daemon.checkout(daemon.pk, sha)
        used = Path(profile).resolve() if profile else default_profile(daemon.pk)
        output = daemon.pk / json.loads(used.read_text(encoding='utf-8'))['output_root'] / f'{now():%Y%m%d-%H%M%S}-{sha[:8]}'
        start(log, ['bash', 'app/build_app.sh', '--build-version', version, '--output', str(output), *(['--skip-notarization'] if local else []),
                    *(['--channel', 'beta'] if beta else [])], **({PROFILE_ENV: str(used)} if profile else {}))
        if not local and not profile:  # the host packs with the default profile
            start(windows_log, [sys.executable, '-I', str(daemon.pk / WINHOST), 'pack', '--checkout', str(daemon.pk), '--publish',
                                '--build-version', version, *(['--beta'] if beta else [])])
    with fifo_lock.held('pack', f'gate-daemon pack {sha[:12]}', daemon.locks):
        failed = []
        try:
            if local:
                build()
            else:
                os.environ[fifo_lock.FIRST_ENV] = 'runner-win'
                daemon.win_clear(sha)
                failed = daemon.night(sha, build)
            if failed:
                daemon.terminate_children()
            built, *windows = [child.wait() for child in daemon.builds]
        finally:
            daemon.terminate_children()
            daemon.builds = []
        if failed:
            shutil.rmtree(output, ignore_errors=True)
            print(f'pack {sha[:12]}: {", ".join(failed)} did not pass, so its app is deleted; see gate_daemon.py status. '
                  '--local builds for this Mac without the checks')
            return 1
        # One-line receipts only: a failed smoke prints its JSON across lines, opening with a lone "{".
        receipts = [line for line in log.read_text(encoding='utf-8', errors='replace').splitlines() if line.startswith('{') and line.endswith('}')]
        if built == 0 and receipts:
            prune_releases(output)
    if receipts:
        print(receipts[-1])
        print(f'app: {json.loads(receipts[-1]).get("app")}')
    print(f'pack {sha[:12]} build {version}: exit {built}, output {log}')
    for code in windows:
        print(f'pack {sha[:12]} build {version} on Windows: exit {code}, output {windows_log}')
    return built or sum(windows)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('ensure')
    sub.add_parser('serve')
    sub.add_parser('night')
    sub.add_parser('win').add_argument('sha')
    sub.add_parser('link').add_argument('checkout', type=Path)
    sub.add_parser('status')
    packed = sub.add_parser('pack')
    packed.add_argument('--commit', default=MAIN, help='a commit of main; without it, main as it is now')
    packed.add_argument('--profile', type=Path)
    packed.add_argument('--local', action='store_true', help='for an app run on this Mac only: no checks, not notarized')
    packed.add_argument('--beta', action='store_true', help='pack on the beta update channel: it updates from beta and regular releases')
    args = parser.parse_args(argv)
    if os.name == 'nt' and args.command != 'link':
        parser.error('the nightly runner and packaging run on macOS')
    daemon = Daemon(gate.main_checkout(Path(__file__).resolve().parent))
    if args.command == 'ensure':
        return ensure(daemon)
    if args.command == 'link':
        checkout = args.checkout.resolve()
        if checkout == daemon.root.resolve():
            print('gate-daemon: link is for a worktree, not the main checkout', file=sys.stderr)
            return 1
        daemon.prepare(checkout)
        daemon.sync_venv(checkout)
        daemon.link(checkout)
        daemon.index(checkout)
        print(f'gate-daemon: linked inputs into {args.checkout}')
        return 0
    if args.command == 'serve':
        return serve(daemon)
    if args.command in ('night', 'win', 'pack'):
        signal.signal(signal.SIGTERM, daemon.stop_children)
        signal.signal(signal.SIGHUP, daemon.stop_children)
    if args.command == 'night':
        failed = daemon.night(rev(daemon.root, MAIN))
        print(f'night: {", ".join(failed)} did not pass; see gate_daemon.py status' if failed else 'night: every check passed')
        return 1 if failed else 0
    if args.command == 'win':
        return 0 if daemon.win_check(args.sha) else 1
    if args.command == 'status':
        return status(daemon)
    return pack(daemon, args.profile, args.local, args.beta, args.commit)


if __name__ == '__main__':
    sys.exit(main())
