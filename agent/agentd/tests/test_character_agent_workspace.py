import errno
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from support import link_dir, link_file
from character_agent.services.workspace import WorkspaceError, WorkspaceService


class WorkspaceCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.inputs = self.root / 'inputs'; self.inputs.mkdir()
        self.output = self.root / 'output'
        self.service = WorkspaceService(self.root / 'state', egress=SimpleNamespace(observed=lambda text: text.replace('SECRET', '[hidden]')))
        self.scope = self.service.create_scope([str(self.inputs)], str(self.output))['scope_id']

    def tearDown(self):
        self.service.close(); self.temp.cleanup()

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

    def effect_states(self):
        return [row['state'] for row in self.service.db.execute("SELECT state FROM effects WHERE run_id='run'")]

    def test_an_overwrite_waiting_on_a_held_file_keeps_what_the_user_saved_meanwhile(self):
        first = self.write('first'); target = Path(first['absolute_path']); replace = os.replace
        def held(source, destination):
            if target.read_text(encoding='utf-8') == 'first':
                target.write_text('saved by the user', encoding='utf-8'); raise PermissionError('in use')
            return replace(source, destination)
        with patch('character_agent.services.workspace.os.replace', side_effect=held), \
                patch('character_agent.services.workspace.time.sleep'):
            self.assertCode('artifact_changed', lambda: self.write('second', expected_version=first['version']))
        self.assertEqual(target.read_text(encoding='utf-8'), 'saved by the user')
        self.assertEqual(self.effect_states(), ['committed', 'failed'])

    def target(self):
        return Path(self.service.output_folder(self.scope, 'run')) / 'out' / 'report.md'

    def test_a_first_write_the_disk_refused_settles_its_effect_as_failed(self):
        with patch('character_agent.services.workspace.os.link', side_effect=OSError(errno.ENOSPC, 'No space left on device')):
            self.assertRaises(OSError, lambda: self.write('first'))
        self.assertEqual(self.effect_states(), ['failed'])
        self.assertEqual(os.listdir(self.target().parent), [])
        verified = self.service.verify_run('run')
        self.assertIn({'check': 'effects_reconciled', 'ok': True}, verified['checks'])
        self.assertIn({'check': 'write_committed', 'path': 'out/report.md', 'ok': False}, verified['checks'])
        self.assertEqual(self.write('first')['version'], 1)
        self.assertEqual(self.target().read_text(encoding='utf-8'), 'first')
        self.assertEqual(self.effect_states(), ['committed'])

    def test_revert_writes_the_previous_version_back_as_a_new_version(self):
        first = self.write('first')
        self.write('second', expected_version=1)
        reverted = self.service.revert_artifact('run', 'out/report.md', scope_id=self.scope, expected_version=2)
        path = Path(first['absolute_path'])
        self.assertEqual(path.read_text(encoding='utf-8'), 'first')
        self.assertEqual(reverted['version'], 3)
        self.assertEqual(self.service.read_artifact('run', 'out/report.md')['current_sha256'], reverted['sha256'])
        versions = path.parent / '.versions'
        self.assertEqual(sorted(p.name for p in versions.iterdir()), ['report.md.v1', 'report.md.v2'])
        self.assertEqual((versions / 'report.md.v2').read_text(encoding='utf-8'), 'second')
        self.assertCode('version_conflict', lambda: self.service.revert_artifact(
            'run', 'out/report.md', scope_id=self.scope, expected_version=2))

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
        other = self.service.create_scope([str(self.inputs)], str(self.root / 'other-output'))['scope_id']
        self.assertCode('unknown_artifact', lambda: self.service.read_artifact('run', 'out/report.md', scope_id=other))

    def test_a_large_file_changed_after_it_was_recorded_no_longer_verifies(self):
        folder = Path(self.service.output_folder(self.scope, 'run')); folder.mkdir(parents=True)
        (folder / 'clip.mov').write_bytes(bytes(2 * 1024 * 1024))
        self.assertTrue(self.service.record_files(self.scope, 'run'))
        self.assertTrue(self.service.verify_run('run', self.scope)['ok'])
        with (folder / 'clip.mov').open('ab') as stream: stream.write(b'x')
        self.assertFalse(self.service.verify_run('run', self.scope)['ok'])

    def test_new_output_race_does_not_overwrite_unowned_file(self):
        original = os.link
        def publish(source, destination):
            Path(destination).write_bytes(b'belongs to another writer')
            return original(source, destination)
        with patch('character_agent.services.workspace.os.link', side_effect=publish):
            self.assertCode('output_exists', lambda: self.write())
        self.assertEqual(next(self.output.rglob('report.md')).read_text(encoding='utf-8'), 'belongs to another writer')
        self.assertEqual(self.service.run_artifacts('run'), [])


class DropScopeTests(WorkspaceCase):
    def setUp(self):
        super().setUp()
        self.folder = self.root / 'desktop'; self.folder.mkdir()
        (self.folder / 'note.md').write_text('picked note', encoding='utf-8')
        (self.folder / 'sibling.md').write_text('sibling words', encoding='utf-8')

    def drop(self, *names):
        return self.service.create_scope(files=[str(self.folder / name) for name in names])

    def test_drop_scope_holds_exactly_the_given_files_and_no_env_file(self):
        (self.folder / 'tool.py').write_text('print(1)\n', encoding='utf-8', newline='')
        (self.folder / 'run.log').write_text('started\n', encoding='utf-8', newline='')
        (self.folder / '.env').write_text('TOKEN=x\n', encoding='utf-8')
        scope = self.drop('tool.py', 'run.log', '.env')
        self.assertEqual(scope['unsupported'], [{'path': str(self.folder / '.env'), 'reason': 'unsupported_type'}])
        self.assertEqual([f['path'] for f in scope['files']], [str((self.folder / n).resolve()) for n in ('tool.py', 'run.log')])
        self.assertEqual(scope['roots'], [])
        self.assertTrue(Path(scope['output']['path']).is_relative_to((self.root / 'state').resolve()))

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
