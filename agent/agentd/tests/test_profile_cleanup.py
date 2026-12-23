"""Runner actor lifetime and startup cleanup; no real model or profile access."""
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.cli_transports import CodexConfig, ManagedCodexSession
from character_agent.harness.profile_cleanup import purge_idle_runner_actors, purge_runner_indexes, runner_indexes
from character_agent.harness.transport import join_reapers
from support import link_dir
from test_character_agent_transport import FAKE_RUNNER

# Every bridged harness config names the directory its own tools work in.
WORK = {"workspace_dir": tempfile.gettempdir(), "native_tools": True}


def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()


def index(path, rows=1):
    path.parent.mkdir(parents=True,exist_ok=True)
    db=sqlite3.connect(path)
    db.execute('CREATE TABLE threads(id TEXT, rollout_path TEXT, cwd TEXT, source TEXT)')
    for i in range(rows):db.execute('INSERT INTO threads VALUES (?,?,?,?)',(str(i),'/native/sessions/canary','/native','cli'))
    db.commit();db.close()


class OwnedCleanupTests(unittest.TestCase):
    def setUp(self):self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name).resolve()
    def tearDown(self):self.tmp.cleanup()
    def test_native_root_arbitrary_files_and_links_cannot_be_cleanup_targets(self):
        original=self.root/'native/state_5.sqlite';index(original);before=sha(original)
        with self.assertRaisesRegex(ValueError,'unowned'):purge_runner_indexes(original.parent)
        runner=self.root/'product/character-agent/runner';directory=runner/'codex/isolated-state-v1/sqlite';directory.mkdir(parents=True)
        (directory/'state_5.sqlite').symlink_to(original)
        self.assertEqual(runner_indexes(runner),[]);purge_runner_indexes(runner)
        (directory/'state_5.sqlite').unlink();os.link(original,directory/'state_5.sqlite')
        with self.assertRaisesRegex(ValueError,'hardlink'):purge_runner_indexes(runner)
        self.assertEqual(sha(original),before)


class RunnerCleanupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.runner = self.root / 'character-agent/runner'
        self.script = self.root / 'fake_runner.py'
        self.script.write_text(FAKE_RUNNER, encoding='utf-8')
        self.sessions = []

    def tearDown(self):
        for session in self.sessions:
            session.close()
        join_reapers()
        self.tmp.cleanup()

    def session(self, backend, ident):
        actor = self.runner / backend / 'jobs' / ident
        session = ManagedCodexSession(CodexConfig(actor, 'fixture-model', 'fixture-key', cli_path=str(self.root / 'codex'), **WORK),
                                      runner_path=self.script)
        self.sessions.append(session)
        session._ensure('You are a personal assistant.')
        return session, actor

    def stale(self, path):
        stamp = time.time() - 601
        os.utime(path, (stamp, stamp))

    def test_active_actor_survives_other_close_and_startup_sweep(self):
        backend = 'codex'
        active, actor = self.session(backend, 'active')
        database = actor / 'sqlite/state_5.sqlite'
        index(database)
        before = database.read_bytes()
        self.stale(actor)
        other, closed = self.session(backend, 'other')
        other.close()
        join_reapers()
        stale = self.runner / backend / 'jobs/stale'
        stale.mkdir()
        self.stale(stale)
        result = subprocess.run([sys.executable, '-B', '-I', '-c',
            'import sys; sys.path.insert(0, sys.argv[1]); '
            'from character_agent.harness.profile_cleanup import purge_idle_runner_actors, purge_runner_indexes; '
            'purge_idle_runner_actors(sys.argv[2]); purge_runner_indexes(sys.argv[2])',
            str(Path(__file__).resolve().parents[1]), str(self.runner)], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(active._proc.poll())
        self.assertTrue(actor.is_dir())
        self.assertTrue(database.exists())
        self.assertEqual(database.read_bytes(), before)
        self.assertFalse(closed.exists())
        self.assertFalse(stale.exists())
        active.close()

    def test_symlinks_never_delete_outside_targets_or_runner_root(self):
        outside = self.root / 'outside'
        outside.mkdir()
        canary = outside / 'keep.txt'
        canary.write_text('keep', encoding='utf-8')
        backend = 'codex'
        for operation in ('close', 'sweep'):
            with self.subTest(operation=operation):
                session, actor = self.session(backend, operation)
                link_dir(actor / 'outside', outside)
                if operation == 'close':
                    session.close()
                    join_reapers()
                else:
                    session.close()
                    join_reapers()
                    actor.mkdir(parents=True, exist_ok=True)
                    (actor / 'outside').unlink(missing_ok=True)
                    link_dir(actor / 'outside', outside)
                    self.stale(actor)
                    purge_idle_runner_actors(self.runner)
                    purge_runner_indexes(self.runner)
                self.assertEqual(canary.read_text(encoding='utf-8'), 'keep')
                self.assertTrue(self.runner.is_dir())
                self.assertFalse(actor.exists())
        for component in ('runner', 'backend', 'jobs', 'actor'):
            with self.subTest(component=component):
                runner = self.root / component / 'character-agent/runner'
                actor = runner / 'codex/jobs/linked'
                link = {'runner': runner, 'backend': runner / 'codex',
                        'jobs': actor.parent, 'actor': actor}[component]
                link.parent.mkdir(parents=True, exist_ok=True)
                target = self.root / component / 'outside'
                job = target / actor.relative_to(link)  # what an old job left behind the link looks like
                job.mkdir(parents=True)
                (job / 'keep.txt').write_text('keep', encoding='utf-8')
                self.stale(job)
                link_dir(link, target)
                purge_idle_runner_actors(runner)
                purge_runner_indexes(runner)
                self.assertTrue(os.path.samefile(link, target))
                self.assertEqual((job / 'keep.txt').read_text(encoding='utf-8'), 'keep')
