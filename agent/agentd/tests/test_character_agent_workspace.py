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
        scope = self.service.create_scope([str(self.inputs)], str(self.output), ttl=1)
        self.service.clock = lambda: scope['expires_at'] + 1
        self.assertCode('scope_expired', lambda: self.service.validate_scope(scope['scope_id']))

    def test_artifact_read_applies_egress(self):
        self.call('artifact_write', {'path': 'x.md', 'content': 'hello SECRET'})
        self.assertEqual(self.call('artifact_read', {'path': 'x.md'})['text'], 'hello [hidden]')

    def test_cancelled_run_and_unknown_tools_cannot_execute(self):
        self.service.cancel_run('run')
        self.assertCode('run_cancelled', lambda: self.call('artifact_write', {'path': 'x.md', 'content': 'x'}))
        self.assertCode('unknown_tool', lambda: self.call('Bash', {'command': 'echo x'}, run='other'))
        self.assertCode('invalid_arguments', lambda: self.call('artifact_read', {'path': 'x.md', 'root': '/'}, run='other'))

    def write(self, content, **kwargs):
        return self.call('artifact_write', {'path': 'out/report.md', 'content': content, **kwargs})

    def test_overwrite_keeps_the_previous_version_beside_the_artifact(self):
        first = self.write('first')
        self.write('second', expected_version=first['version'])
        versions = Path(first['absolute_path']).parent / '.versions'
        self.assertEqual(sorted(p.name for p in versions.iterdir()), ['report.md.v1'])
        self.assertEqual((versions / 'report.md.v1').read_text(encoding='utf-8'), 'first')

    def test_overwrite_retries_while_another_process_holds_the_file(self):
        first = self.write('first'); replace = os.replace; refused = []
        def held(source, target):
            if not refused: refused.append(target); raise PermissionError('in use')
            return replace(source, target)
        with patch('character_agent.services.workspace.os.replace', side_effect=held):
            self.assertEqual(self.write('second', expected_version=first['version'])['version'], 2)
        self.assertEqual(len(refused), 1)
        self.assertEqual(Path(first['absolute_path']).read_text(encoding='utf-8'), 'second')

    def effect_states(self):
        return [row['state'] for row in self.service.db.execute("SELECT state FROM effects WHERE run_id='run'")]

    def test_an_overwrite_refused_after_every_retry_settles_its_effect_as_failed(self):
        first = self.write('first')
        with patch('character_agent.services.workspace.os.replace', side_effect=PermissionError('in use')), \
                patch('character_agent.services.workspace.time.sleep'):
            self.assertRaises(PermissionError, lambda: self.write('second', expected_version=first['version']))
        self.assertEqual(self.effect_states(), ['committed', 'failed'])
        self.assertEqual(Path(first['absolute_path']).read_text(encoding='utf-8'), 'first')
        verified = self.service.verify_run('run')
        reconciled = [c for c in verified['checks'] if c['check'] == 'effects_reconciled']
        self.assertEqual(reconciled, [{'check': 'effects_reconciled', 'ok': True}])
        # The draft on disk still verifies, but the version the run meant to write never landed.
        self.assertIn({'check': 'write_committed', 'path': 'out/report.md', 'ok': False}, verified['checks'])
        self.assertFalse(verified['ok'])
        self.assertEqual([(f['op'], f['added']) for f in self.service.run_files('run')], [('write', 1)])
        self.assertEqual(self.write('second', expected_version=first['version'])['version'], 2)
        self.assertEqual(self.effect_states(), ['committed', 'committed'])
        self.assertTrue(self.service.verify_run('run')['ok'])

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

    def test_a_first_write_beaten_by_an_unowned_file_settles_its_effect_as_failed(self):
        with patch('character_agent.services.workspace.os.link', side_effect=FileExistsError('appeared')):
            self.assertCode('output_exists', lambda: self.write('first'))
        self.assertEqual(self.effect_states(), ['failed'])
        reconciled = [c for c in self.service.verify_run('run')['checks'] if c['check'] == 'effects_reconciled']
        self.assertEqual(reconciled, [{'check': 'effects_reconciled', 'ok': True}])
        self.assertEqual(self.service.run_files('run'), [])
        # The refused write never touched the file, so the same write can be tried again.
        self.assertEqual(self.write('first')['version'], 1)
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

    def test_a_different_kept_version_is_not_overwritten(self):
        first = self.write('first')
        versions = Path(first['absolute_path']).parent / '.versions'; versions.mkdir()
        (versions / 'report.md.v1').write_text('other', encoding='utf-8')
        self.assertCode('version_store_conflict', lambda: self.write('second', expected_version=1))
        self.assertEqual(Path(first['absolute_path']).read_text(encoding='utf-8'), 'first')
        self.assertEqual((versions / 'report.md.v1').read_text(encoding='utf-8'), 'other')

    def test_a_version_store_linked_outside_the_output_is_refused(self):
        first = self.write('first')
        outside = self.root / 'elsewhere'; outside.mkdir()
        (Path(first['absolute_path']).parent / '.versions').symlink_to(outside, target_is_directory=True)
        self.assertCode('path_not_allowed', lambda: self.write('second', expected_version=1))
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual(Path(first['absolute_path']).read_text(encoding='utf-8'), 'first')

    def test_csv_row_failures_come_back_as_one_finding_per_column_and_calculation(self):
        rows = ['a,b,total'] + [f'{i},x,{i + 1}' if i % 2 else f'{i},1,{i + 1}' for i in range(10000)]
        self.call('artifact_write', {'path': 'big.csv', 'content': '\n'.join(rows)})
        checks = {'numeric_columns': ['a', 'b', 'total'], 'calculations': [{'column': 'total', 'sum': [{'column': 'a'}, {'column': 'b'}]}]}
        result = self.call('artifact_verify', {'path': 'big.csv', 'checks': checks})
        found = [c for c in result['checks'] if c['check'] in ('numeric_column', 'calculation')]
        self.assertEqual(len(found), 4); self.assertFalse(result['ok'])
        by = {(c['check'], c['column']): c for c in found}
        self.assertEqual((by['numeric_column', 'a']['ok'], by['numeric_column', 'a']['failed'], by['numeric_column', 'a']['rows']), (True, 0, []))
        self.assertEqual((by['numeric_column', 'b']['ok'], by['numeric_column', 'b']['failed']), (False, 5000))
        self.assertEqual(by['numeric_column', 'b']['rows'], list(range(2, 41, 2)))
        self.assertEqual((by['calculation', 'total']['ok'], by['calculation', 'total']['failed']), (False, 5000))
        self.assertEqual(len(by['calculation', 'total']['rows']), 20)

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

    def test_drop_scope_revoked_denies_writes(self):
        scope = self.drop('note.md')
        self.service.revoke_scope(scope['scope_id'])
        self.assertCode('scope_revoked', lambda: self.call(scope, 'artifact_write', {'path': 'x.md', 'content': 'x'}))

    def test_drop_mixes_directory_file_and_unsupported(self):
        (self.folder / 'sub').mkdir(); (self.folder / 'b.xyz').write_text('other', encoding='utf-8')
        scope = self.drop('sub', 'note.md', 'b.xyz')
        self.assertEqual([r['path'] for r in scope['roots']], [str((self.folder / 'sub').resolve())])
        self.assertEqual([f['path'] for f in scope['files']], [str((self.folder / 'note.md').resolve())])
        self.assertEqual(scope['unsupported'], [{'path': str(self.folder / 'b.xyz'), 'reason': 'unsupported_type'}])


if __name__ == '__main__': unittest.main()
