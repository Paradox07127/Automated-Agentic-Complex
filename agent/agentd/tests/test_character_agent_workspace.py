import errno
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.workspace import WorkspaceError, WorkspaceService
from support import link_file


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
    def test_scope_revocation_and_expiration_fail_closed(self):
        self.service.revoke_scope(self.scope)
        self.assertCode('scope_revoked', lambda: self.call('artifact_write', {'path': 'x.md', 'content': 'x'}))
        self.assertTrue(self.service.list_scopes()[0]['revoked'])
        scope = self.service.create_scope(output_root=str(self.output), files=[str(self.inputs)])
        self.service.clock = lambda: scope['expires_at'] + 1
        self.assertCode('scope_expired', lambda: self.service.validate_scope(scope['scope_id']))

    def test_artifact_read_applies_egress(self):
        self.call('artifact_write', {'path': 'x.md', 'content': 'hello SECRET'})
        self.assertEqual(self.call('artifact_read', {'path': 'x.md'})['text'], 'hello [hidden]')

    def write(self, content, **kwargs):
        return self.call('artifact_write', {'path': 'out/report.md', 'content': content, **kwargs})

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
        self.assertEqual(self.service.run_files('run'), [])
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

    def test_scope_and_artifact_survive_service_restart(self):
        first = self.write('kept')
        self.service.close(); self.service = WorkspaceService(self.root / 'state', egress=self.service.egress)
        self.assertEqual(self.call('artifact_read', {'path': 'out/report.md'})['current_sha256'], first['sha256'])


class DropScopeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.folder = self.root / 'desktop'; self.folder.mkdir()
        (self.folder / 'note.md').write_text('picked note', encoding='utf-8')
        (self.folder / 'sibling.md').write_text('sibling words', encoding='utf-8')
        self.service = WorkspaceService(self.root / 'state')

    def tearDown(self):
        self.service.close(); self.temp.cleanup()

    def drop(self, *names):
        return self.service.create_scope(files=[str(self.folder / name) for name in names])

    def call(self, scope, name, args):
        return self.service.call(name, args, scope_id=scope['scope_id'], run_id='run')

    def assertCode(self, code, fn):
        with self.assertRaises(WorkspaceError) as error: fn()
        self.assertEqual(error.exception.code, code)

    def test_drop_scope_holds_exactly_the_given_files(self):
        scope = self.drop('note.md')
        self.assertEqual(scope['kind'], 'drop')
        self.assertEqual([f['path'] for f in scope['files']], [str((self.folder / 'note.md').resolve())])
        self.assertEqual(scope['roots'], [])
        self.assertEqual(scope['expires_at'] - scope['created_at'], 86400)
        self.assertTrue(Path(scope['output']['path']).is_relative_to((self.root / 'state').resolve()))

    def test_drop_scope_accepts_source_code_and_logs_but_not_env_files(self):
        (self.folder / 'tool.py').write_text('print(1)\n', encoding='utf-8', newline='')
        (self.folder / 'run.log').write_text('started\n', encoding='utf-8', newline='')
        (self.folder / '.env').write_text('TOKEN=x\n', encoding='utf-8')
        scope = self.drop('tool.py', 'run.log', '.env')
        self.assertEqual(scope['unsupported'], [{'path': str(self.folder / '.env'), 'reason': 'unsupported_type'}])
        self.assertEqual([Path(f['path']).name for f in scope['files']], ['tool.py', 'run.log'])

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
            self.assertCode('unsupported_format', lambda: self.call(scope, 'artifact_write', {'path': '.env::$DATA', 'content': 'x'}))

if __name__ == '__main__': unittest.main()
