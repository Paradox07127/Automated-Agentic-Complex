import errno
import os
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unicodedata
import unittest
from unittest.mock import patch

from support import link_dir, link_file
from character_agent.services.store import RunStore
from character_agent.services.workspace import WorkspaceError, WorkspaceService
from daemon.lifecycle import forget_workspace
from infra import paths


class WorkspaceCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.inputs = self.root / 'inputs'; self.inputs.mkdir()
        self.output = self.root / 'output'
        self.service = WorkspaceService(self.root / 'state', egress=SimpleNamespace(observed=lambda text: text.replace('SECRET', '[hidden]'))); self.addCleanup(self.service.close)
        self.scope = self.service.create_scope([str(self.inputs)], str(self.output))['scope_id']

    def call(self, name, args, run='run', **kwargs):
        return self.service.call(name, args, scope_id=self.scope, run_id=run, **kwargs)

    def assertCode(self, code, fn):
        with self.assertRaises(WorkspaceError) as error: fn()
        self.assertEqual(error.exception.code, code)


class WorkspaceTests(WorkspaceCase):
    def test_artifact_read_applies_egress(self):
        self.call('artifact_write', {'path': 'x.md', 'content': 'hello SECRET'})
        self.assertEqual(self.call('artifact_read', {'path': 'x.md'})['text'], 'hello [hidden]')

    def write(self, content='report', path='out/report.md', **kwargs):
        return self.call('artifact_write', {'path': path, 'content': content, **kwargs})

    def target(self):
        return Path(self.service.output_folder(self.scope, 'run')) / 'out' / 'report.md'

    def test_an_overwrite_waiting_on_a_held_file_keeps_what_the_user_saved_meanwhile(self):
        self.write('first'); replace, held = os.replace, []
        def busy(source, destination):
            if Path(destination) == self.target() and not held:
                held.append(1); self.target().write_text('saved by the user', encoding='utf-8'); raise PermissionError('in use')
            return replace(source, destination)
        with patch('character_agent.services.workspace.os.replace', side_effect=busy), \
                patch('character_agent.services.workspace.time.sleep'):
            self.write('second')
        self.assertEqual(self.target().read_text(encoding='utf-8'), 'second')
        self.service.revert_artifact('run', 'out/report.md', expected_version=2)
        self.assertEqual(self.target().read_text(encoding='utf-8'), 'saved by the user')

    def test_a_write_the_disk_refused_or_the_user_stopped_leaves_the_file_as_it_was(self):
        self.write('first')
        with patch('character_agent.services.workspace.os.replace', side_effect=OSError(errno.ENOSPC, 'No space left on device')):
            self.assertRaises(OSError, lambda: self.write('second'))
        live = iter([True])
        self.assertCode('run_cancelled', lambda: self.call('artifact_write', {'path': 'out/report.md', 'content': 'second'},
                                                           is_current=lambda: next(live, False)))
        self.assertEqual(self.target().read_text(encoding='utf-8'), 'first')
        self.assertEqual([name for name in os.listdir(self.target().parent) if name != '.versions'], ['report.md'])
        self.assertEqual(self.write('second')['version'], 2)

    def test_the_user_goes_back_to_the_content_before_the_last_write_and_forth_again(self):
        self.write('first'); self.write('second'); self.write('third')
        text = lambda: self.target().read_text(encoding='utf-8')
        self.assertCode('version_conflict', lambda: self.service.revert_artifact('run', 'out/report.md', expected_version=2))
        self.assertEqual(text(), 'third')
        self.assertEqual((self.service.revert_artifact('run', 'out/report.md', expected_version=3)['version'], text()), (4, 'second'))
        self.assertEqual((self.service.revert_artifact('run', 'out/report.md', expected_version=4)['version'], text()), (5, 'third'))
        self.assertEqual(len(os.listdir(self.target().parent / '.versions')), 1)

    def test_a_file_carried_into_the_next_run_can_go_back_to_the_earlier_runs_content(self):
        self.write('first')
        later = self.call('artifact_write', {'path': 'out/report.md', 'content': 'second'}, run='later', previous_run_id='run')
        self.assertEqual(later['version'], 2)
        self.service.revert_artifact('later', 'out/report.md', expected_version=2)
        self.assertEqual(Path(later['absolute_path']).read_text(encoding='utf-8'), 'first')
        self.assertEqual(self.target().read_text(encoding='utf-8'), 'first')
        self.assertCode('no_previous_version', lambda: self.service.revert_artifact('run', 'out/report.md', expected_version=1))

    def test_a_file_the_user_named_counts_wherever_the_work_wrote_it(self):
        scope = self.service.create_scope([str(self.inputs)])['scope_id']
        self.write()
        (self.inputs / 'out').mkdir()
        (self.inputs / 'out' / unicodedata.normalize('NFD', 'データ.md')).write_text('x', encoding='utf-8')
        names = ['report.md', 'Report.MD', 'データ.md', str(self.inputs / 'データ.md'), 'table.csv']
        self.assertEqual(self.service.missing(scope, 'run', names, time.time()), ['table.csv'])
        # What lay there untouched since before the work began was not written.
        self.assertEqual(self.service.missing(scope, 'run', names, time.time() + 60), names[2:])
        # On the Desktop, say: outside every folder the work was given.
        (self.root / 'table.csv').write_text('a,b', encoding='utf-8')
        self.service.note_files(scope, 'run', [str(self.root / 'table.csv')])
        self.assertEqual(self.service.missing(scope, 'run', names, time.time()), [])

    def test_scope_mismatch_and_output_path_escapes_are_rejected(self):
        self.assertCode('invalid_path', lambda: self.write(path='../outside.md'))
        self.assertCode('invalid_path', lambda: self.write(path='/outside.md'))
        self.assertCode('unsupported_format', lambda: self.write(path='command.exe'))
        receipt = self.write()
        run_dir = Path(receipt['absolute_path']).parent
        outside = self.root / 'outside'; outside.mkdir()
        link_dir(run_dir / 'redirect', outside)
        self.assertCode('path_not_allowed', lambda: self.write(path='out/redirect/escape.md'))
        self.assertFalse((outside / 'escape.md').exists())

    def test_a_file_this_run_did_not_write_is_not_overwritten(self):
        self.target().parent.mkdir(parents=True)
        self.target().write_text('belongs to another writer', encoding='utf-8')
        self.assertCode('output_exists', lambda: self.write())
        self.assertEqual(self.target().read_text(encoding='utf-8'), 'belongs to another writer')
        self.assertEqual(self.service.run_artifacts('run'), [])


class DropScopeTests(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.folder = self.root / 'desktop'; self.folder.mkdir()
        (self.folder / 'note.md').write_text('picked note', encoding='utf-8')
        (self.folder / 'sibling.md').write_text('sibling words', encoding='utf-8')

    def drop(self, *names):
        return self.service.create_scope(files=[str(self.folder / name) for name in names])

    def test_a_forgotten_scope_takes_only_the_copies_the_app_made_of_pasted_pictures(self):
        self.assertEqual(paths.pasted(paths.app_state_dir()), paths.TOKEN_DIR / 'pasted')
        state, pasted = self.root / 'support' / 'agentd', self.root / 'support' / 'pasted'
        (pasted / 'sub').mkdir(parents=True)
        service = WorkspaceService(paths.character_files(state)); self.addCleanup(service.close)
        only, shared, linked, nested = (pasted / name for name in ('only.png', 'shared.png', 'linked.png', 'sub/nested.png'))
        dropped = self.folder / 'dropped.png'
        for file in (only, shared, linked, nested, dropped): file.write_bytes(b'png')

        def forget(*files):
            scope = service.create_scope(files=[str(file) for file in files])['scope_id']
            return lambda: forget_workspace(state, lambda opened: opened.forget_runs((), scope_ids=[scope]))
        first, again, link = forget(only, shared, nested, dropped), forget(only), forget(linked)
        service.create_scope(files=[str(shared)])
        again()
        self.assertTrue(only.exists())  # the first scope still names it
        first()
        self.assertEqual([file.exists() for file in (only, shared, nested, dropped)], [False, True, True, True])
        linked.unlink(); link_file(self, linked, dropped)
        link()
        self.assertTrue(linked.is_symlink() and dropped.exists())

    def test_drop_scope_holds_exactly_the_given_files_and_no_env_file(self):
        (self.folder / 'tool.py').write_text('print(1)\n', encoding='utf-8', newline='')
        (self.folder / 'run.log').write_text('started\n', encoding='utf-8', newline='')
        (self.folder / '.env').write_text('TOKEN=x\n', encoding='utf-8')
        scope = self.drop('tool.py', 'run.log', '.env')
        self.assertEqual(scope['unsupported'], [{'path': str(self.folder / '.env'), 'reason': 'unsupported_type'}])
        self.assertEqual([f['path'] for f in scope['files']], [str((self.folder / n).resolve()) for n in ('tool.py', 'run.log')])
        self.assertEqual(scope['roots'], [])
        self.assertTrue(Path(scope['output']['path']).is_relative_to((self.root / 'state').resolve()))

    def test_a_dropped_file_can_be_read_and_worked_on_a_day_later_until_it_is_taken_back(self):
        now = time.time()
        self.service.clock = lambda: now
        scope = self.drop('note.md')['scope_id']
        old = self.drop('sibling.md')['scope_id']  # as an earlier version kept it, with an end
        self.service.db.execute("UPDATE scopes SET data=json_set(data,'$.expires_at',?) WHERE id=?", (now + 1, old))
        for text in ('one', 'two'): self.service.write_artifact(scope, 'run', 'out.md', text)
        now += 90_000
        self.assertEqual([self.service.validate_scope(ident)['revoked'] for ident in (scope, old)], [False, False])
        self.service.revert_artifact('run', 'out.md', expected_version=2)
        self.assertEqual(self.service.read_artifact('run', 'out.md')['text'], 'one')
        self.service.revoke_scope(scope)
        self.assertCode('scope_revoked', lambda: self.service.validate_scope(scope))

    def test_history_retention_lets_go_of_a_dropped_file_that_neither_a_run_it_keeps_nor_a_job_was_given(self):
        runs = RunStore(self.root / 'runs.sqlite', retention=lambda: 7 * 86400, forget_files=self.service.forget_runs); self.addCleanup(runs.close)
        alone, shared, job = (self.drop('note.md')['scope_id'] for _ in range(3))
        for run, scope in (('old', alone), ('older', shared), ('recent', shared), ('asked', job), ('bg-1', job)):
            runs.begin(run, 'c', 'aster', 0, scope, purpose='background_job' if run == 'bg-1' else 'conversation')
            runs.finish(run, 'completed')
        runs.db.execute("UPDATE character_runs SET ended_at=? WHERE run_id<>'recent'", (time.time() - 8 * 86400,)); runs.db.commit()
        runs.expire()
        self.assertEqual([scope['scope_id'] for scope in self.service.list_scopes() if scope['kind'] == 'drop'], [job, shared])

    def test_a_link_to_an_env_file_is_not_dropped(self):
        (self.folder / '.env').write_text('TOKEN=x\n', encoding='utf-8')
        link_file(self, self.folder / 'notes', self.folder / '.env')
        scope = self.drop('note.md', 'notes')
        self.assertEqual(scope['unsupported'], [{'path': str(self.folder / 'notes'), 'reason': 'unsupported_type'}])
        self.assertEqual([Path(f['path']).name for f in scope['files']], ['note.md'])

    def test_on_windows_a_stream_or_trailing_space_spelling_of_a_file_is_not_dropped(self):
        from character_agent.services import workspace
        from infra.platform import windows_name_alias
        (self.folder / '.env').write_text('TOKEN=x\n', encoding='utf-8')
        names = ['.env::$DATA', '.env ', 'note.md:hidden.md']
        # On macOS files of these names; on NTFS the first two write .env itself, the last a stream of note.md.
        for name in names:
            (self.folder / name).write_text('TOKEN=x\n', encoding='utf-8')
        with patch.object(workspace, 'name_alias', windows_name_alias):
            scope = self.drop('note.md', *names)
            self.assertEqual(scope['unsupported'], [{'path': str(self.folder / name), 'reason': 'unsupported_type'} for name in names])
            self.assertEqual([Path(f['path']).name for f in scope['files']], ['note.md'])
            self.assertCode('unsupported_format', lambda: self.service.call(
                'artifact_write', {'path': '.env::$DATA', 'content': 'x'}, scope_id=scope['scope_id'], run_id='run'))
