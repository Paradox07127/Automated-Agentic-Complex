"""document_read: the PDF, Word, Excel and PowerPoint files the user selected for a conversation, read through the
scope's own path checks."""
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from character_agent.services.workspace import WorkspaceError, WorkspaceService
from tool_gateway.registry import BUILTIN, REGISTRY

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'documents'


class DocumentReadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.folder = self.root / 'folder'; (self.folder / 'sub').mkdir(parents=True)
        shutil.copy(FIXTURES / 'three-pages.pdf', self.folder / 'sub' / 'notes.pdf')
        shutil.copy(FIXTURES / 'two-sheets.xlsx', self.folder / 'budget.xlsx')
        (self.folder / 'plain.txt').write_text('plain', encoding='utf-8')
        self.outside = self.root / 'outside'; self.outside.mkdir()
        shutil.copy(FIXTURES / 'two-slides.pptx', self.outside / 'secret.pptx')
        self.drops = self.root / 'drops'; self.drops.mkdir()
        shutil.copy(FIXTURES / 'paragraphs-table.docx', self.drops / 'trip.docx')
        shutil.copy(FIXTURES / 'three-pages.pdf', self.drops / 'beside.pdf')
        self.egress = EgressPolicy()
        self.workspace = WorkspaceService(self.root / 'state', egress=self.egress)
        self.folder_scope = self.workspace.create_scope([str(self.folder)], str(self.root / 'out'))['scope_id']
        self.drop_scope = self.workspace.create_scope(files=[str(self.drops / 'trip.docx')])['scope_id']

    def tearDown(self):
        self.workspace.close(); self.tmp.cleanup()

    def read(self, scope_id, **args):
        return self.workspace.call('document_read', args, scope_id=scope_id, run_id='run-1')

    def assertRefused(self, code, scope_id, **args):
        with self.assertRaises(WorkspaceError) as raised: self.read(scope_id, **args)
        self.assertEqual(raised.exception.code, code)

    def test_the_tool_is_a_scoped_workspace_read(self):
        self.assertIn('document_read', [d['name'] for d in self.workspace.tool_definitions()])
        spec = BUILTIN['document_read']
        self.assertEqual((spec.family, spec.effect, spec.grant), ('workspace', 'read', 'scope'))
        offer = REGISTRY.offer('actions', self.workspace.tool_definitions())
        self.assertEqual(offer.family('document_read'), 'workspace')

    def test_a_dropped_file_is_read_by_its_listed_path(self):
        result = self.read(self.drop_scope, path=str(self.drops / 'trip.docx'))
        self.assertEqual((result['format'], result['title'], result['count']), ('docx', 'Trip plan', 1))
        self.assertIn('Pack the tent.', result['sections'][0]['text'])

    def test_only_the_dropped_file_of_its_directory_is_readable(self):
        self.assertRefused('path_not_allowed', self.drop_scope, path=str(self.drops / 'beside.pdf'))

    def test_a_folder_file_is_read_by_absolute_or_relative_path_with_a_page_range(self):
        result = self.read(self.folder_scope, path=str(self.folder / 'sub' / 'notes.pdf'), first=2, last=3)
        self.assertEqual([s['index'] for s in result['sections']], [2, 3])
        self.assertEqual(result['sections'][0]['text'], 'Bravo page two')
        one = self.read(self.folder_scope, path='sub/notes.pdf', first=3)
        self.assertEqual([s['text'] for s in one['sections']], ['Charlie page three'])
        sheet = self.read(self.folder_scope, path='budget.xlsx', last=1)
        self.assertEqual([s['name'] for s in sheet['sections']], ['Income'])

    def test_a_path_that_climbs_out_of_the_folder_is_refused(self):
        self.assertRefused('path_not_allowed', self.folder_scope, path='../outside/secret.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.folder / '..' / 'outside' / 'secret.pptx'))
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.outside / 'secret.pptx'))
        self.assertRefused('path_not_allowed', self.drop_scope, path=str(self.drops / '..' / 'outside' / 'secret.pptx'))

    @unittest.skipIf(sys.platform == 'win32', 'creating a symlink needs a privilege on Windows')
    def test_a_link_inside_the_folder_to_a_file_outside_is_refused(self):
        os.symlink(self.outside / 'secret.pptx', self.folder / 'link.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path='link.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.folder / 'link.pptx'))

    def test_other_formats_missing_files_and_bad_ranges_have_their_codes(self):
        self.assertRefused('document_unsupported', self.folder_scope, path='plain.txt')
        self.assertRefused('document_unreadable', self.folder_scope, path='absent.pdf')
        self.assertRefused('invalid_pages', self.folder_scope, path='sub/notes.pdf', first=4)
        self.assertRefused('invalid_pages', self.folder_scope, path='sub/notes.pdf', first=3, last=2)
        self.assertRefused('invalid_arguments', self.folder_scope, path='sub/notes.pdf', first=0)
        self.assertRefused('invalid_arguments', self.folder_scope, path='sub/notes.pdf', sheet='x')

    def test_a_revoked_scope_reads_nothing(self):
        self.workspace.revoke_scope(self.folder_scope)
        self.assertRefused('scope_revoked', self.folder_scope, path='sub/notes.pdf')

    def test_the_text_passes_egress(self):
        with mock.patch.object(self.egress, 'observed', side_effect=lambda text: text.replace('Bravo', '[masked]')) as observed:
            result = self.read(self.folder_scope, path='sub/notes.pdf', first=2)
        self.assertEqual(result['sections'][0]['text'], '[masked] page two')
        self.assertTrue(observed.called)


if __name__ == '__main__':
    unittest.main()
