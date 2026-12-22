"""Runner actor lifetime and startup cleanup; no real model or profile access."""
from contextlib import ExitStack
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.cli_transports import CodexConfig, ManagedCodexSession
from character_agent.harness.profile_cleanup import purge_idle_runner_actors, purge_runner_indexes, runner_indexes
from character_agent.harness.transport import join_reapers
from character_agent.integration import CharacterAgentController
from infra.platform import lock_file, open_private_file
from support import enable_plugins, link_dir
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
    def test_isolated_state_indexes_of_the_runner_and_its_jobs_are_removed(self):
        runner=self.root/'product/character-agent/runner'
        own=runner/'codex/isolated-state-v1/sqlite/state_5.sqlite';job=runner/'codex/jobs/embodied/isolated-state-v1/sqlite/state_5.sqlite'
        index(own,2);index(job,3);(job.parents[2]/'.session.lock').touch()
        self.assertEqual(sorted(runner_indexes(runner)),sorted([own,job]))
        purge_runner_indexes(runner)
        self.assertFalse(own.exists());self.assertFalse(job.exists())
        self.assertEqual(runner_indexes(runner),[])
    def test_native_root_arbitrary_files_and_links_cannot_be_cleanup_targets(self):
        original=self.root/'native/state_5.sqlite';index(original);before=sha(original)
        with self.assertRaisesRegex(ValueError,'unowned'):purge_runner_indexes(original.parent)
        runner=self.root/'product/character-agent/runner';directory=runner/'codex/isolated-state-v1/sqlite';directory.mkdir(parents=True)
        (directory/'state_5.sqlite').symlink_to(original)
        self.assertEqual(runner_indexes(runner),[]);purge_runner_indexes(runner)
        (directory/'state_5.sqlite').unlink();os.link(original,directory/'state_5.sqlite')
        with self.assertRaisesRegex(ValueError,'hardlink'):purge_runner_indexes(runner)
        self.assertEqual(sha(original),before)
    def test_wrong_schema_and_domain_databases_are_preserved(self):
        runner=self.root/'product/character-agent/runner';path=runner/'codex/isolated-state-v1/sqlite/state_9.sqlite';path.parent.mkdir(parents=True)
        db=sqlite3.connect(path);db.execute('CREATE TABLE facts(text TEXT)');db.close();before=sha(path)
        self.assertEqual(runner_indexes(runner),[]);purge_runner_indexes(runner);self.assertEqual(sha(path),before)


class RunnerCleanupTests(unittest.TestCase):
    def test_controller_becomes_ready_while_idle_cleanup_is_blocked(self):
        import test_character_agent_semantic as fixture
        entered,release,ready=threading.Event(),threading.Event(),threading.Event()
        case=fixture.SemanticTests('test_k03_semantic_records_turn_cost_for_both_harnesses')
        errors=[]
        def cleanup(*args,**kwargs):entered.set();release.wait(5)
        def initialize():
            try:case.setUp();ready.set()
            except BaseException as exc:errors.append(exc)
        worker=threading.Thread(target=initialize)
        try:
            with patch('character_agent.harness.profile_cleanup.purge_idle_runner_actors',side_effect=cleanup):
                worker.start()
                self.assertTrue(entered.wait(2),'cleanup did not start')
                self.assertTrue(ready.wait(2),'idle disposal blocked readiness')
                self.assertFalse(release.is_set())
                self.assertEqual(errors,[])
        finally:
            release.set();worker.join(5)
            if hasattr(case,'c'):case.tearDown()
            case.doCleanups()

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

    def test_windows_job_actor_reaches_ready_without_inherited_descriptors(self):
        enable_plugins(self, 'harness_bridge')
        controller = Mock(state_dir=self.root, python=sys.executable, session_factory_override=None)
        controller._model.return_value = 'fixture-model'
        controller._selected_runtime.return_value = {'entry_supported': True, 'path': str(self.root / 'codex')}
        controller.settings.workspace.return_value = self.root
        config = {'backend': 'codex', 'runtime_source': 'local', 'auth_source': 'existing_login', 'web_access': 'off'}
        session = CharacterAgentController._session_factory(controller, [], config, actor_id='semantic-one', native_tools=False)
        actor = self.runner / 'codex/jobs/semantic-one'
        self.assertEqual(session.config.state_dir, actor)
        session.runner_path = self.script
        popen = subprocess.Popen
        def launch(*args, **kwargs):
            self.assertNotIn('pass_fds', kwargs)
            return popen(*args, **kwargs)
        with ExitStack() as stack:
            if sys.platform != 'win32':
                # Windows' lock, a sibling file and no dir fds, without its delete-on-close.
                def lock_path(directory): return directory.with_name(f'.{directory.name}.lock')
                def lock_dir(root, directory):
                    lock = open_private_file(lock_path(directory), os.O_CREAT | os.O_RDWR)
                    lock_file(lock, blocking=False)
                    return lock, os.stat(directory), ()
                for name, value in (('dir_lock_path', lock_path), ('lock_dir', lock_dir),
                                    ('dir_may_be_locked', lambda directory: True)):
                    stack.enter_context(patch(f'character_agent.harness.profile_cleanup.{name}', value))
            stack.enter_context(patch.object(subprocess, 'Popen', side_effect=launch))
            try:
                self.assertEqual(session._ensure('You are a personal assistant.')['type'], 'ready')
            finally:
                session.close()
                join_reapers()
            self.assertFalse(actor.exists())

    def stale(self, path):
        stamp = time.time() - 601
        os.utime(path, (stamp, stamp))

    def test_active_actor_survives_other_close_and_startup_sweep(self):
        for backend in ('codex',):
            with self.subTest(backend=backend):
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
        for backend in ('codex',):
            for operation in ('close', 'sweep'):
                with self.subTest(backend=backend, operation=operation):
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
