"""The temporary repository, worktrees and stub gate that the test_land_*.py modules run land.py on."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

QA = Path(__file__).resolve().parent
LAND = QA / 'land.py'

# A stub gate records each checkout and can move main or fail selected suites.
STUB = '''import json, os, subprocess, sys, time
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, ctl = Path(opt('--checkout')), Path(os.environ['LAND_STUB_CTL'])
git = lambda where, *args: subprocess.run(['git', '-C', str(where), *args], capture_output=True, text=True).stdout.strip()
head = git(checkout, 'rev-parse', 'HEAD')
with open(ctl / 'calls.jsonl', 'a') as f:
    mine = checkout / 'private' / 'mine.txt'
    f.write(json.dumps(dict(argv=a, head=head, private=mine.read_text() if mine.exists() else None)) + '\\n')
if (ctl / 'hold').exists():
    (ctl / 'held').write_text(str(os.getpid()))
    while (ctl / 'hold').exists():
        time.sleep(0.05)
moves = int((ctl / 'move').read_text()) if (ctl / 'move').exists() else 0
if moves:
    (ctl / 'move').write_text(str(moves - 1))
    main = Path(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir')).parent
    git(main, 'commit', '-q', '--allow-empty', '-m', f'moved {moves}')
if (ctl / 'move-stack').exists():
    (ctl / 'move-stack').unlink()
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'stray')
red = []
if (ctl / 'red-once').exists():
    red = (ctl / 'red-once').read_text().split()
    (ctl / 'red-once').unlink()
if (ctl / 'red-times').exists():
    left, *names = (ctl / 'red-times').read_text().split()
    if int(left):
        red = names
        (ctl / 'red-times').write_text(' '.join([str(int(left) - 1), *names]))
if (ctl / 'red-file').exists() and (checkout / (ctl / 'red-file').read_text()).exists():
    red.append('web-unit')
elif (checkout / 'early-failure.txt').exists():
    red.append('repo-scan')
if opt('--only'):
    red = [s for s in red if s in opt('--only').split(',')]
behind = (ctl / 'skipped').read_text().split() if (ctl / 'skipped').exists() else []
skipped = [s for s in red if s in behind] if any(s not in behind for s in red) else []
red = [s for s in red if s not in skipped]
n = sum(1 for _ in open(ctl / 'calls.jsonl'))
receipts = checkout / '.local/gate-receipts' / ('none' if (ctl / 'no-receipt').exists() else 'dev')
receipts.mkdir(parents=True, exist_ok=True)
for suite in red:
    (receipts / (suite + '.log')).write_text('red ' + suite)
print('logs: ' + str(receipts))
suites = [dict(id=s, status='FAIL', log=s + '.log') for s in red] + [dict(id='swift', status='PASS', log='swift.log')]
if (ctl / 'empty').exists(): suites = []
receipt = receipts / f'{n}.json'
receipt.write_text(json.dumps(dict(profile='dev', head=head, selection=dict(base=opt('--changed')),
                                   result='FAIL' if red else 'PASS', suites=suites,
                                   skipped_suites=[dict(id=s, reason='after failed ' + red[0]) for s in skipped])))
print('receipt: ' + str(receipt))
print('GATE FAIL' if red else 'GATE PASS')
sys.exit(1 if red else 0)
'''
SUITES = {'suites': {name: {'parse': 'exit'} for name in ('swift', 'web-unit', 'web-ci', 'repo-scan')}}


class LandCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='land-test.')
        self.tmp = Path(folder.name).resolve()
        self.addCleanup(folder.cleanup)
        self.main, self.wt, self.ctl = self.tmp / 'main', self.tmp / 'wt', self.tmp / 'ctl'
        self.ctl.mkdir()
        self.main.mkdir()
        self.git(self.main, 'init', '-q', '-b', 'main')
        self.git(self.main, 'config', 'user.name', 'Test')
        self.git(self.main, 'config', 'user.email', 'test@example.invalid')
        self.git(self.main, 'config', 'commit.gpgsign', 'false')
        self.write(self.main, '.gitignore', '.local/\n')
        self.write(self.main, 'tools/qa/gate.py', STUB)
        self.write(self.main, 'tools/qa/gate_daemon.py', '')
        self.write(self.main, 'tools/qa/suites.json', json.dumps(SUITES))
        self.write(self.main, 'shared.txt', 'base\n')
        self.base = self.commit(self.main, 'base')
        self.git(self.main, 'worktree', 'add', '-q', '-b', 'work', str(self.wt), 'main')
        self.write(self.wt, 'feature.txt', 'feature\n')
        self.work = self.commit(self.wt, 'feature')
        self.lb = self.main / '.claude/worktrees/land-batch'
        # A red main notifies: a stand-in keeps that off this Mac's screen.
        self.write(self.tmp, 'bin/osascript', f'#!/bin/sh\necho "$@" >> {self.ctl}/notified\n')
        (self.tmp / 'bin/osascript').chmod(0o755)

    def git(self, where, *args):
        return subprocess.run(['git', '-C', str(where), *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, where, name, text):
        path = where / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def commit(self, where, subject):
        self.git(where, 'add', '-A')
        self.git(where, 'commit', '-q', '-m', subject)
        return self.git(where, 'rev-parse', 'HEAD')

    def env(self):
        # A land.py round that gates these tests ahead of the queue passes its AAC_LOCK_FIRST down to them.
        return dict({k: v for k, v in os.environ.items() if k != 'AAC_LOCK_FIRST'}, LAND_STUB_CTL=str(self.ctl),
                    PATH=f'{self.tmp}/bin{os.pathsep}{os.environ["PATH"]}',
                    CLAUDE_CODE_SESSION_ID='session-1')

    def land(self, *args, checkout=None):
        return subprocess.run([sys.executable, '-I', str(LAND), '--checkout', str(checkout or self.wt), *args],
                              capture_output=True, text=True, env=self.env())

    def worktree(self, name, files):
        """A second worktree on main with one commit that writes files ({name: text})."""
        where = self.tmp / name
        self.git(self.main, 'worktree', 'add', '-q', '-b', name, str(where), 'main')
        for path, text in files.items():
            self.write(where, path, text)
        return where, self.commit(where, name)

    def hold_land_lock(self):
        """Holds the land lock from another process; returns the function that releases it."""
        locks = self.main / '.local/cache'
        holder = subprocess.Popen([sys.executable, '-I', '-c',
                                   'import sys, time; sys.path.insert(0, sys.argv[1]); import fifo_lock\n'
                                   'with fifo_lock.held("land", "other"): time.sleep(60)',
                                   str(QA.parent / 'platform')], env=dict(os.environ, AAC_LOCK_DIR=str(locks)))
        release = lambda: holder.poll() is None and (holder.kill(), holder.wait())
        self.addCleanup(release)
        deadline = time.monotonic() + 30
        while not any(p.name[0].isdigit() for p in (locks / 'land.queue').glob('*')):
            self.assertIsNone(holder.poll(), 'fifo_lock exited before it held the land lock')
            self.assertLess(time.monotonic(), deadline, 'fifo_lock did not hold the land lock within 30 s')
            time.sleep(0.05)
        return release

    def queued(self, checkout):
        """A land.py run on checkout, started and read until it waits for the land lock."""
        land = subprocess.Popen([sys.executable, '-I', str(LAND), '--checkout', str(checkout)], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, env=self.env())
        self.addCleanup(lambda: land.poll() is None and land.kill())
        lines = []
        while not lines or 'lock land:' not in lines[-1]:
            lines.append(land.stdout.readline())
            self.assertTrue(lines[-1], ''.join(lines))
        return land

    def finish(self, *lands):
        """(exit code, output) of each land.py run."""
        return [(land.returncode, out) for land in lands for out, _ in [land.communicate(timeout=60)]]

    def calls(self):
        path = self.ctl / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []

    def checkouts(self):
        """The --checkout of each gate run."""
        return [Path(call['argv'][call['argv'].index('--checkout') + 1]) for call in self.calls()]

    def held(self):
        """Waits until the stub gate holds; its pid."""
        deadline = time.monotonic() + 30
        while not (self.ctl / 'held').exists() or not (self.ctl / 'held').read_text(encoding='utf-8'):
            self.assertLess(time.monotonic(), deadline, 'no gate run within 30 s')
            time.sleep(0.05)
        return int((self.ctl / 'held').read_text(encoding='utf-8'))

    def generator(self):
        """Gives main a generated file: the sorted lines of names.txt on one line, which any two changes conflict in."""
        self.write(self.main, 'names.txt', ''.join(f'{c}\n' for c in 'bdfhjlnp'))
        self.write(self.main, 'protocol/tools/gen_plugins.py', """from pathlib import Path
names = Path('names.txt').read_text().split()
Path('agent/agentd/infra/plugins_generated.py').write_text(' '.join(names) + '\\n')
""")
        self.write(self.main, 'agent/agentd/infra/plugins_generated.py', 'b d f h j l n p\n')
        self.write(self.main, '.gitignore', '.local/\n.venv/\n')
        if os.name != 'nt':
            (self.main / 'agent/.venv/bin').mkdir(parents=True)
            (self.main / 'agent/.venv/bin/python3').symlink_to(sys.executable)
        self.commit(self.main, 'generator')

    def private(self):
        """Gives main a private repository and wt a clone of it with a commit; returns the clone and both commits."""
        live, own = self.main / 'private', self.wt / 'private'
        self.write(self.main, '.git/info/exclude', '/private\n')
        live.mkdir()
        self.git(live, 'init', '-q', '-b', 'main')
        for key, value in (('user.name', 'Test'), ('user.email', 'test@example.invalid'), ('commit.gpgsign', 'false')):
            self.git(live, 'config', key, value)
        self.write(live, 'mine.txt', 'old\n')
        self.write(live, 'other.txt', 'old\n')
        self.write(live, 'gate-suites.json', '{"suites": {}}')
        base = self.commit(live, 'private base')
        shutil.copytree(live, own)
        self.write(own, 'mine.txt', 'new\n')
        return live, own, base, self.commit(own, 'private change')

    def between(self, live, script):
        """Runs script in the moment after the private repository's main moved and before main does."""
        hook = live / '.git/hooks/post-merge'
        hook.write_text(f'#!/bin/sh\nrm "{hook.as_posix()}"\n{script}\n', encoding='utf-8', newline='\n')
        hook.chmod(0o755)
