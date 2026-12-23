from pathlib import Path
from unittest import mock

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

    def test_a_large_file_changed_after_it_was_recorded_no_longer_verifies(self):
        folder = Path(self.service.output_folder(self.scope, 'run')); folder.mkdir(parents=True)
        (folder / 'clip.mov').write_bytes(bytes(2 * 1024 * 1024))
        self.assertTrue(self.service.record_files(self.scope, 'run'))
        self.assertTrue(self.service.verify_run('run', self.scope)['ok'])
        with (folder / 'clip.mov').open('ab') as stream: stream.write(b'x')
        self.assertFalse(self.service.verify_run('run', self.scope)['ok'])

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
