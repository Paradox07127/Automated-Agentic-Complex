from pathlib import Path
import sys
from unittest import mock
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import link_dir
from test_character_agent_workspace import WorkspaceCase


class ArtifactTests(WorkspaceCase):
    def write(self, path='report.md', content='# Report\nA useful conclusion.', **kwargs):
        return self.call('artifact_write', {'path': path, 'content': content, **kwargs})

    def test_missing_artifact_never_succeeds(self):
        result = self.service.verify_run('run', self.scope)
        self.assertFalse(result['ok']); self.assertFalse(result['self_checked'])

    def test_empty_file_missing_file_and_tampering_fail(self):
        receipt = self.write(content='')
        self.assertFalse(self.service.verify_run('run')['ok'])
        Path(receipt['absolute_path']).write_text('externally changed', encoding='utf-8')
        self.assertFalse(self.service.verify_run('run')['ok'])
        Path(receipt['absolute_path']).unlink()
        self.assertFalse(self.service.verify_run('run')['ok'])

    def test_rewrite_requires_version_and_invalidates_old_validation(self):
        first = self.write()
        self.call('artifact_verify', {'path': 'report.md'})
        self.assertCode('version_conflict', lambda: self.write(content='new content'))
        second = self.write(content='new content', expected_version=first['version'])
        self.assertEqual(second['version'], 2); self.assertIsNone(second['validation'])
        self.assertFalse(self.service.run_artifacts('run')[0]['self_checked'])
        self.assertCode('version_conflict', lambda: self.write(content='third content', expected_version=1))

    def test_repeated_effect_is_idempotent_and_cannot_change_parameters(self):
        args = {'path': 'report.md', 'content': 'one'}
        first = self.call('artifact_write', args, effect_id='tool-1')
        second = self.call('artifact_write', args, effect_id='tool-1')
        self.assertEqual(first, second)
        self.assertEqual(len(self.service.run_artifacts('run')), 1)
        self.assertCode('effect_conflict', lambda: self.call('artifact_write', {**args, 'content': 'two'}, effect_id='tool-1'))

    def test_idempotent_receipt_cannot_hide_external_tampering(self):
        args = {'path': 'report.md', 'content': 'original'}
        first = self.call('artifact_write', args, effect_id='same')
        Path(first['absolute_path']).write_text('changed externally', encoding='utf-8')
        self.assertCode('artifact_changed', lambda: self.call('artifact_write', args, effect_id='same'))

    def test_scope_mismatch_and_output_path_escapes_are_rejected(self):
        self.assertCode('invalid_path', lambda: self.write(path='../outside.md'))
        self.assertCode('invalid_path', lambda: self.write(path='/outside.md'))
        self.assertCode('unsupported_format', lambda: self.write(path='command.exe'))
        receipt = self.write()
        run_dir = Path(receipt['absolute_path']).parent
        outside = self.root / 'outside'; outside.mkdir()
        link_dir(run_dir / 'redirect', outside)
        self.assertCode('path_not_allowed', lambda: self.write(path='redirect/escape.md'))
        self.assertFalse((outside / 'escape.md').exists())
        other = self.service.create_scope([str(self.inputs)], str(self.root / 'other-output'))['scope_id']
        self.assertCode('unknown_artifact', lambda: self.service.read_artifact('run', 'report.md', scope_id=other))

    def test_new_output_race_does_not_overwrite_unowned_file(self):
        import os
        original = os.link
        def publish(source, destination):
            Path(destination).write_bytes(b'belongs to another writer')
            return original(source, destination)
        with mock.patch('character_agent.services.workspace.os.link', side_effect=publish):
            self.assertCode('output_exists', lambda: self.write())
        self.assertEqual(next(self.output.rglob('report.md')).read_text(encoding='utf-8'), 'belongs to another writer')
        self.assertEqual(self.service.run_artifacts('run'), [])

    def test_cancel_before_commit_produces_no_artifact(self):
        calls = [0]
        def current():
            calls[0] += 1
            return calls[0] < 3
        self.assertCode('run_cancelled', lambda: self.call('artifact_write',
                        {'path': 'report.md', 'content': 'cancelled'}, is_current=current))
        self.assertEqual(self.service.run_artifacts('run'), [])
        self.assertEqual(list(self.output.rglob('*.md')), [])

    def test_host_contract_cannot_be_weakened_by_model_checks(self):
        self.service.set_expectations('run', {'artifacts': [{'path': 'report.md', 'checks': {'required_sections': ['Evidence']}}]})
        self.write()
        self.assertFalse(self.call('artifact_verify', {'path': 'report.md', 'checks': {}})['ok'])
        self.assertCode('expectations_frozen', lambda: self.service.set_expectations('run', {'artifacts': [{'path': 'other.md'}]}))
        self.assertFalse(self.service.verify_run('run')['ok'])

    def test_registered_checks_cannot_be_silently_weakened(self):
        self.write(content='Required')
        self.call('artifact_verify', {'path': 'report.md', 'checks': {'required_sections': ['Required']}})
        self.assertCode('checks_conflict', lambda: self.call('artifact_verify', {'path': 'report.md', 'checks': {'required_sections': []}}))

    def test_success_after_write_but_before_receipt_is_reconciled_not_replayed(self):
        with mock.patch.object(self.service, '_commit_receipt', side_effect=RuntimeError('simulated crash')):
            with self.assertRaises(RuntimeError): self.write()
        self.assertFalse(self.service.verify_run('run')['ok'])
        result = self.service.reconcile('run')
        self.assertEqual(result[0]['state'], 'committed')
        self.assertEqual(len(self.service.run_artifacts('run')), 1)
        self.assertTrue(self.service.verify_run('run')['ok'])

    def test_unknown_effect_without_matching_output_is_not_replayed(self):
        # A crash part-way never reaches the handler; an OSError with the target absent is a refusal, settled as failed.
        with mock.patch('character_agent.services.workspace.os.link', side_effect=KeyboardInterrupt('simulated crash')):
            with self.assertRaises(KeyboardInterrupt): self.write()
        self.assertEqual(self.service.reconcile('run')[0]['state'], 'unknown')
        self.assertFalse(self.service.verify_run('run')['ok'])
        self.assertCode('effect_unknown', lambda: self.write())


if __name__ == '__main__': unittest.main()
