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

    def test_unknown_effect_without_matching_output_is_not_replayed(self):
        # A crash part-way never reaches the handler; an OSError with the target absent is a refusal, settled as failed.
        with mock.patch('character_agent.services.workspace.os.link', side_effect=KeyboardInterrupt('simulated crash')):
            with self.assertRaises(KeyboardInterrupt): self.write()
        self.assertEqual(self.service.reconcile('run')[0]['state'], 'unknown')
        self.assertFalse(self.service.verify_run('run')['ok'])
        self.assertCode('effect_unknown', lambda: self.write())


if __name__ == '__main__': unittest.main()
