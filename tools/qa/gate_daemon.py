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
           refs/endfield/green. A FAIL reruns once on the same commit (a second PASS is recorded as flaky), unless
           every red suite was red on the previous verdict too.
        2. a red verdict finds no culprit and reverts nothing: its event names each red suite's log, the commits since
           green with who moved main to each (landed.jsonl), and the files under the suites' git-ignored paths
           modified since green. The sessions that ran `wait` on those commits wake up with it and fix main.
        3. once main is verified and this Mac's input has been idle IDLE_S, a green not yet run on the mac profile
           runs `gate.py --profile mac --changed <refs/endfield/green-mac>`, rerun and red as in 1 and 2; PASS moves
           refs/endfield/green-mac.
        4. --no-cache on green once a day.
        gr changes only under the one-slot `runner` lock of tools/platform/fifo_lock.py; each gate.py run takes its
        own `gate` slot. Receipts go to the main checkout's .local/gate-receipts.
pack    builds the gated release of main, as main is when pack starts, in <root>/.claude/worktrees/pk; release.py builds
        it only with a PASS commit or release receipt for that commit. The app ships no characters.
        --local signs without notarizing: an app for this Mac only.
        --profile <file> builds with that release profile (AAC_RELEASE_PROFILE, which the fingerprint, the dirty check,
        the receipts and packaging read); without a PASS receipt of its fingerprint, it runs `gate.py --profile commit`
        on main in the runner checkout first (FAIL reruns once) and builds only when that passes.
wait    blocks until the commit profile has judged a main commit with <base>..<tip> in it (a lone sha is sha^..sha),
        then prints a RUNNER line, the red suites' logs and the commits since green: exit 0 PASS, 1 RED (a suite turned
        red with them in main), 2 BLOCKED (every red suite was red before they landed), 3 when the runner stops. A session runs it in the background after it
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

    def suspects(self, since, sha):
        """The commits after since up to sha, newest first, each with who moved main to it (landed.jsonl)."""
        landed = read_jsonl(self.state / 'landed.jsonl')
        commits = []
        for line in git(self.root, 'log', '--format=%H%x00%s', f'{since}..{sha}' if since else sha).splitlines()[:20]:
            commit, subject = line.split('\0', 1)
            record = next((r for r in reversed(landed) if commit in r['commits']), None)
            commits.append(dict(sha=commit, subject=subject,
                                landed_by=record and {key: record[key] for key in ('session', 'cwd', 'processes')}))
        return commits

    def red(self, kind, sha, red, receipt, since):
        """Records and announces sha red on red: the suites' log paths and the commits since `since`."""
        # A suite of modules logs to a directory; one its lock block did not run has no log but the block's, beside the receipt.
        suites = json.loads(Path(receipt).read_text())['suites'] if receipt else []
        logs = {s['id']: str(Path(receipt).parent / (s['log'] or '')) for s in suites if s['id'] in red}
        commits = self.suspects(since, sha)
        count = int(git(self.root, 'rev-list', '--count', f'{since}..{sha}' if since else sha))
        fields = dict(sha=sha, suites=red, receipt=receipt, logs=logs, commits=commits, commit_count=count)
        if kind == 'red' and since:
            fields['private_changed'] = self.private_changed(since)[:20]
        self.update(**{'last_red' if kind == 'red' else 'last_mac_red': dict(fields, at=utc())})
        self.event(kind, **fields)
        private = f'，private 自 green 起改了 {len(fields["private_changed"])} 个文件' if fields.get('private_changed') else ''
        notify('Endfield GPU 门禁红' if kind == 'red-mac' else 'Endfield 门禁红',
               f'{sha[:8]} 红: {", ".join(red) or "见日志"}，自 green 起 {count} 个提交{private}')

    def private_changed(self, green):
        """The files under the suites' git-ignored paths modified since green's commit time, sorted."""
        # The runner's own gate.py: the one in gr is whatever commit gr has checked out.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import gate
        return sorted(gate.private_changes(self.gr, gate.load_suites(), green))

    def judge(self, sha, kind, profile, extra, before):
        """Runs profile on sha; a FAIL reruns once unless its red suites were all red on the previous verdict.
        Returns (passed, red, receipt, reran)."""
        with fifo_lock.held('runner', f'gate-daemon {kind} {sha[:12]}', self.locks):
            self.checkout(self.gr, sha)
            passed, red, receipt = self.run_gate(sha[:12] + ('' if kind == 'verify' else f'-{kind}'), *extra, profile=profile)
        known = before.get('result') == 'FAIL' and red and set(red) <= set(before.get('red') or [])
        if passed or known:
            return passed, red, receipt, False
        self.event('rerun', sha=sha, suites=red, **({} if profile == 'commit' else dict(profile=profile)))
        with fifo_lock.held('runner', f'gate-daemon {kind}-rerun {sha[:12]}', self.locks):
            self.checkout(self.gr, sha)
            passed, red2, receipt = self.run_gate(sha[:12] + ('' if kind == 'verify' else f'-{kind}') + '-rerun',
                                                  *extra, profile=profile)
        if passed:
            self.update(flaky=self.load().get('flaky', [])[-19:] + [dict(sha=sha, suites=red, at=utc())])
        return passed, red2, receipt, True

    def verify(self, sha):
        before = self.load().get('last') or {}
        self.update(current=dict(sha=sha, kind='verify', started_at=utc()))
        try:
            passed, red, receipt, _ = self.judge(sha, 'verify', 'commit', [], before)
            if passed:
                git(self.root, 'update-ref', GREEN, sha)
                self.event('green', sha=sha, receipt=receipt)
                if before.get('result') == 'FAIL':
                    notify('Endfield 门禁转绿', f'{sha[:8]} 通过 commit 档')
            else:
                self.red('red', sha, red, receipt, rev(self.root, GREEN))
            self.update(verified=sha, last=dict(sha=sha, result='PASS' if passed else 'FAIL', red=red,
                                                receipt=receipt, finished_at=utc()))
        finally:
            self.update(current=None)

    def mac_run(self, sha):
        """Runs the mac profile on green sha, with --changed since green-mac."""
        base = rev(self.root, GREEN_MAC)
        self.update(current=dict(sha=sha, kind='mac', started_at=utc()))
        try:
            passed, red, receipt, _ = self.judge(sha, 'mac', 'mac', ['--changed', base] if base else [],
                                                 self.load().get('last_mac') or {})
            if not passed:
                self.red('red-mac', sha, red, receipt, base)
            # Without private/suites.json the mac profile has no suite: it verified nothing a later run may diff from.
            elif (done := json.loads(Path(receipt).read_text()))['suites'] or done['skipped_suites']:
                git(self.root, 'update-ref', GREEN_MAC, sha)
                self.event('green-mac', sha=sha, receipt=receipt)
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
    # --git-path follows core.hooksPath.
    hook = Path(git(daemon.root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'))
    if hook.is_file() and main_moved.HOOK.splitlines()[1] not in hook.read_text():
        print(f'gate-daemon: {hook} is not the one ensure installs; move it away, then run ensure again', file=sys.stderr)
        return 1
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_text(main_moved.HOOK)
    hook.chmod(0o755)
    pid = lock_pid(daemon.daemon_lock)
    if pid is not None and alive(pid):
        print(f'gate-daemon: running, pid {pid}')
        return 0
    # A runner stopped mid-run leaves gr on an older commit, whose gate_daemon.py would run.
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
               last_mac=st.get('last_mac'), last_mac_red=st.get('last_mac_red'),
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
        for suite, log in red.get('logs', {}).items():
            print(f'  {suite}: {log}')
        for commit in red.get('commits', []):
            print(f'  since green: {commit["sha"][:12]} {commit["subject"]} ({landed_by(commit)})')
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
        print(f'last mac red: {red["sha"][:12]} at {red["at"]}: {", ".join(red["suites"]) or "see logs"}')
        for suite, log in red.get('logs', {}).items():
            print(f'  {suite}: {log}')
    for name, tickets in doc['locks'].items():
        holds = ', '.join(f'{t["label"]} since {t["since"]} (pid {t["pid"]})' for t in tickets if t['holding'])
        waits = ', '.join(f'{t["label"]} since {t["since"]} (pid {t["pid"]})' for t in tickets if not t['holding'])
        print(f'lock {name}: ' + (f'held by {holds}' + (f'; waiting: {waits}' if waits else '') if tickets else 'free'))
    return 0


def landed_by(commit):
    """'landed by …' for a commit with a landed.jsonl record, else 'landed by unknown'."""
    by = commit.get('landed_by')
    if not by:
        return 'landed by unknown'
    return f'landed by Claude session {by["session"]}' if by['session'] else \
        f'landed from {by["cwd"]} by {" < ".join(by["processes"])}'


def verdict(daemon, tip, mine):
    """(exit code, report) once the commit profile has judged a main commit with tip in it, else None."""
    green = rev(daemon.root, GREEN)
    git_ok = lambda *args: subprocess.run(['git', '-C', str(daemon.root), *args], capture_output=True).returncode == 0
    if green and git_ok('merge-base', '--is-ancestor', tip, green):
        return 0, f'RUNNER PASS {tip[:12]}: green is {green[:12]}.'
    events = read_jsonl(daemon.state / 'events.jsonl')
    # The main commits the runner can have judged with tip in them.
    after = set(git(daemon.root, 'rev-list', '--ancestry-path', f'{tip}..{MAIN}').split()) | {tip}
    reds = [e for e in events if e['event'] == 'red' and e['sha'] in after]
    if not reds:
        return None
    red = reds[-1]
    # Suites red on the last verdict before these commits landed; a suite that passed since then and fails now is new.
    before = [e for e in events if e['event'] in ('green', 'red') and e['sha'] not in after and e['sha'] not in mine
              and git_ok('merge-base', '--is-ancestor', e['sha'], tip)]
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


def wait(daemon, commits):
    base, tip = commits.split('..', 1) if '..' in commits else (f'{commits}^', commits)
    tip = git(daemon.root, 'rev-parse', '--verify', f'{tip}^{{commit}}')
    if subprocess.run(['git', '-C', str(daemon.root), 'merge-base', '--is-ancestor', base, tip]).returncode:
        print(f'gate-daemon wait: {base} is not an ancestor of {tip[:12]}', file=sys.stderr)
        return 2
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
