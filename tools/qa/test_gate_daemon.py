"""gate_daemon.py on a temporary git repo whose tools/qa/gate.py is a stub driven by $GATE_STUB_CTL."""
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate_daemon  # noqa: E402
import source_fingerprint  # noqa: E402

DAEMON = Path(__file__).resolve().parent / 'gate_daemon.py'
RELEASE = Path(__file__).resolve().parents[1] / 'release'
FIFO = Path(__file__).resolve().parents[1] / 'platform/fifo_lock.py'

# Fails every suite named in <checkout>/broken.
STUB = '''import json, os, subprocess, sys
from pathlib import Path
a = sys.argv[1:]
opt = lambda k: a[a.index(k) + 1] if k in a else None
checkout, logs = Path(opt('--checkout')), Path(opt('--logs'))
head = subprocess.run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
with open(Path(os.environ['GATE_STUB_CTL'], 'calls.jsonl'), 'a') as f:
    f.write(json.dumps(dict(argv=a, head=head)) + '\\n')
red = (checkout / 'broken').read_text().split() if (checkout / 'broken').exists() else []
logs.mkdir(parents=True, exist_ok=True)
(logs / 'gate-receipt.json').write_text(json.dumps(dict(profile=opt('--profile'), skipped_suites=[], suites=[
    *(dict(id=s, status='FAIL', log=s + '.log') for s in red), dict(id='swift', status='PASS', log='swift.log')])))
print('receipt: ' + str(logs / 'gate-receipt.json'))
print('GATE FAIL' if red else 'GATE PASS')
sys.exit(1 if red else 0)
'''


class GateDaemonTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='gate-daemon-test.')).resolve()
        self.addCleanup(shutil.rmtree, self.tmp)
        # Runs first: link leaves its Pi runtime installs read-only.
        self.addCleanup(subprocess.run, ['chmod', '-R', 'u+w', str(self.tmp)])
        self.repo = self.tmp / 'repo'
        self.ctl = self.tmp / 'ctl'
        self.ctl.mkdir()
        env = mock.patch.dict(os.environ, GATE_STUB_CTL=str(self.ctl))
        env.start()
        self.addCleanup(env.stop)
        patch = mock.patch.object(gate_daemon, 'notify', lambda title, text: None)
        patch.start()
        self.addCleanup(patch.stop)
        idle = mock.patch.object(gate_daemon, 'idle_seconds', lambda: None)
        idle.start()
        self.addCleanup(idle.stop)
        quiet = contextlib.redirect_stdout(io.StringIO())
        quiet.__enter__()
        self.addCleanup(quiet.__exit__, None, None, None)
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'commit.gpgsign', 'false')
        # /private without a slash, as in the main checkout: it ignores a worktree's private symlink too.
        self.write('.gitignore', '.claude/\n.local/\nagent/.venv\n/private\n')
        self.write('tools/qa/gate.py', STUB)
        self.write('tools/qa/gate_daemon.py', DAEMON.read_text(encoding='utf-8'))
        self.write('tools/platform/fifo_lock.py', FIFO.read_text(encoding='utf-8'))
        for name in ('release.py', 'gate_receipt.py', 'source_fingerprint.py'):
            self.write('tools/release/' + name, (RELEASE / name).read_text(encoding='utf-8'))
        self.write('app/packaging/release.json', json.dumps(dict(
            character_catalog='characters/library/current.json', ui_art=None)))
        self.write('characters/library/current.json', '{}')
        self.write('private/release/release.json', json.dumps(dict(character_catalog='.local/output/rel-1/library/current.json',
            ui_art='.local/output/ui-art-1/art')))
        self.write('agent/.venv/bin/python', 'stub')
        for name in ('agent/agentd/requirements-character-agent.lock', 'app/packaging/requirements-content.lock'):
            self.write(name, 'pkg==1 --hash=sha256:' + '0' * 64 + '\n')
        self.write('agent/agentd/character_agent/pi-runtime/package-lock.json', '{"pi": 1}\n')
        self.write('agent/agentd/character_agent/pi-runtime/package.json', '{"name": "pi"}\n')
        self.write('agent/agentd/character_agent/pi-runtime/RUNTIME.md', 'Pi\n')
        # link installs the Pi runtime a lock pins.
        self.write('agent/agentd/character_agent/harness/pi_install_runtime.py',
                   'import sys\nfrom pathlib import Path\n'
                   'Path(sys.argv[sys.argv.index("--destination") + 1], "node_modules").mkdir(parents=True)\n')
        # The runner syncs a checkout's agent/.venv to its locks with uv.
        uv_bin = self.tmp / 'uv-bin'
        uv_bin.mkdir()
        (uv_bin / 'uv').write_text('#!/bin/sh\n', encoding='utf-8')
        (uv_bin / 'uv').chmod(0o755)
        path = mock.patch.dict(os.environ, PATH=f'{uv_bin}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)
        self.c0 = self.commit('base')
        self.daemon = gate_daemon.Daemon(self.repo)

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True,
                              text=True).stdout.strip()

    def write(self, name, text):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def commit(self, subject):
        self.git('add', '-A')
        self.git('commit', '-q', '-m', subject)
        return self.git('rev-parse', 'HEAD')

    def calls(self):
        path = self.ctl / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []

    def green(self):
        return self.git('rev-parse', '--verify', '-q', 'refs/endfield/green')

    def test_green_moves_to_a_passing_main_and_stays_there_when_a_later_main_is_red(self):
        self.daemon.tick()
        self.assertEqual((self.calls()[0]['head'], self.green()), (self.c0, self.c0))
        c1 = self.commit_file('broken', 'agentd', 'Break agentd')
        self.daemon.tick()
        self.assertEqual((self.git('rev-parse', 'main'), self.green()), (c1, self.c0))
        self.assertEqual(gate_daemon.verdict(self.daemon, c1, [c1])[0], 1)

    def test_the_mac_profile_waits_for_an_idle_mac(self):
        for idle in (10, None):
            with self.subTest(idle=idle), mock.patch.object(gate_daemon, 'idle_seconds', lambda: idle):
                self.commit_file('one', str(idle), f'idle {idle}')
                self.daemon.tick()
                self.daemon.mac_tick(threading.Event())
                self.assertNotIn('mac', [c['argv'][1] for c in self.calls()])
                self.assertIsNone(self.daemon.load().get('mac_verified'))

    WIN_DOC = {'suites': {}, 'profiles': {'win-ci': {'phases': [
        {'lanes': [['win-sync', 'protocol-win'], ['helper-win']]}, {'lanes': [[{'suites': ['electron-e2e-win']}]]}]}}}

    def win_run(self, sync=0, tests=(), gpu=0):
        """win_run on c0 with a stub Windows host whose GPU is gpu percent busy: sync exits sync; each test leaves a receipt
        whose red suites are the next of tests, or exits the next of tests without a receipt when that is a code."""
        import gate
        tests = list(tests)
        store = self.daemon.gw / '.local/gate-receipts/win'

        def winhost(log, timeout, *args):
            if args[0] == 'sync':
                return sync
            if args[0] != 'test':
                return 0
            red = tests.pop(0)
            if isinstance(red, int):
                return red
            store.mkdir(parents=True, exist_ok=True)
            (store / f'20261218T0000{len(list(store.iterdir())):02d}Z-runner-win-win-ci.json').write_text(json.dumps(dict(
                result='FAIL' if red else 'PASS',
                suites=[dict(id=s, status='FAIL') for s in red] + [dict(id='protocol-win', status='PASS')])), encoding='utf-8')
            return 1 if red else 0
        with mock.patch.object(self.daemon, 'winhost', winhost), \
                mock.patch.object(gate_daemon, 'win_gpu_busy', lambda root: gpu), \
                mock.patch.object(gate, 'load_suites', return_value=self.WIN_DOC):
            self.daemon.win_run(self.c0, threading.Event())
        return gate_daemon.rev(self.repo, 'refs/endfield/green-win')

    def test_only_a_passing_windows_run_moves_green_win(self):
        for name, how in (('sync failed', dict(sync=69)), ('host unreachable', dict(tests=[69])), ('no receipt', dict(tests=[1])),
                          ('host GPU in use', dict(tests=[[]], gpu=gate_daemon.WIN_BUSY_GPU)),
                          ('red twice', dict(tests=[['helper-win'], ['helper-win']]))):
            with self.subTest(name):
                self.assertIsNone(self.win_run(**how))
        self.assertEqual(self.win_run(tests=[[]]), self.c0)

    def electron_pack(self):
        """A main whose sources the fingerprint reads, with npm and build_app stubs."""
        for relative in source_fingerprint.EXTRA_FILES:
            if not (self.repo / relative).exists():
                self.write(relative, 'stub\n')
        self.write('app/electron/src/main.ts', 'main\n')
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'npm').write_text('#!/bin/bash\n', encoding='utf-8')
        (bin_dir / 'npm').chmod(0o755)
        self.write('app/' + 'build_app.sh', f'touch {self.ctl}/built\n')
        self.commit('Add build stub')
        path = mock.patch.dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
        path.start()
        self.addCleanup(path.stop)

    def test_pack_with_a_profile_whose_gate_fails_builds_nothing(self):
        self.write('broken', 'web')
        self.electron_pack()
        profile = self.tmp / 'electron.json'
        profile.write_text(json.dumps(dict(character_catalog='characters/library/current.json', ui_art=None)), encoding='utf-8')
        self.assertEqual(gate_daemon.pack(self.daemon, profile), 1)
        self.assertFalse((self.ctl / 'built').exists())

    def test_pack_prunes_only_beside_the_release_it_kept(self):
        self.electron_pack()
        self.write('app/' + 'build_app.sh', 'mkdir -p app/build/releases/old out/old "out/new/Agentic Complex.app"\n'
                                            'echo "{\\"release_ready\\": true, \\"app\\": \\"$PWD/out/new/Agentic Complex.app\\"}"\n')
        self.commit('Build into out')
        self.assertEqual(gate_daemon.pack(self.daemon), 0)
        self.assertEqual(sorted(p.name for p in (self.daemon.pk / 'out').iterdir()), ['new'])
        self.assertTrue((self.daemon.pk / 'app/build/releases/old').is_dir())

    def test_checkout_refuses_a_runner_path_that_is_not_its_worktree(self):
        self.daemon.gr.mkdir(parents=True)
        (self.daemon.gr / 'agent/.venv').mkdir(parents=True)
        self.write('characters/library/current.json', '{"edited": true}')
        with self.assertRaisesRegex(RuntimeError, 'not a worktree'):
            self.daemon.checkout(self.daemon.gr, self.c0)
        self.assertEqual((self.repo / 'characters/library/current.json').read_text(encoding='utf-8'), '{"edited": true}')

    def test_ensure_removes_only_the_hook_an_older_ensure_installed(self):
        hook = self.repo / '.git/hooks/reference-transaction'
        with mock.patch.object(self.daemon, 'running_pid', return_value=1):
            for text, kept in (('#!/bin/sh\necho mine\n', True),
                               ('#!/bin/sh\n# Installed by tools/qa/gate_daemon.py ensure.\n', False)):
                hook.write_text(text, encoding='utf-8')
                self.assertEqual(gate_daemon.ensure(self.daemon), 0)
                self.assertEqual(hook.exists(), kept)

    def commit_file(self, name, text, subject):
        self.write(name, text)
        return self.commit(subject)

    def test_link_keeps_a_worktree_s_own_private_copy_and_links_the_rest(self):
        wt = self.tmp / 'own-private-wt'
        self.git('worktree', 'add', '-q', '--detach', str(wt), 'main')
        shutil.copytree(self.repo / 'private', wt / 'private')
        (wt / 'private/renderer').mkdir(parents=True)
        (wt / 'private/renderer/x.swift').write_text('edited', encoding='utf-8')
        self.daemon.link(wt)
        self.assertFalse((wt / 'private').is_symlink())
        self.assertEqual((wt / 'private/renderer/x.swift').read_text(encoding='utf-8'), 'edited')
        self.assertTrue((wt / '.local/gate-receipts').is_symlink())

if __name__ == '__main__':
    unittest.main()
