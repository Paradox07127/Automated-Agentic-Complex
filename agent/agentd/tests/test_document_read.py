"""document_read within what the user gave a conversation: the PDF, Word, Excel and PowerPoint files there, read through the
scope's own path checks."""
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from character_agent.services.workspace import WorkspaceError, WorkspaceService
from support import link_dir, link_file, pdf_of

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'documents'


class DocumentReadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.folder = self.root / 'folder'; (self.folder / 'sub').mkdir(parents=True)
        shutil.copy(FIXTURES / 'three-pages.pdf', self.folder / 'sub' / 'notes.pdf')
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

    def test_a_dropped_file_is_read_by_its_listed_path(self):
        result = self.read(self.drop_scope, path=str(self.drops / 'trip.docx'))
        self.assertEqual((result['format'], result['title'], result['count']), ('docx', 'Trip plan', 1))
        self.assertIn('Pack the tent.', result['sections'][0]['text'])

    def test_a_path_beside_the_dropped_file_or_out_of_the_folder_is_refused(self):
        self.assertRefused('path_not_allowed', self.drop_scope, path=str(self.drops / 'beside.pdf'))
        self.assertRefused('path_not_allowed', self.folder_scope, path='../outside/secret.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.folder / '..' / 'outside' / 'secret.pptx'))
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.outside / 'secret.pptx'))
        self.assertRefused('path_not_allowed', self.drop_scope, path=str(self.drops / '..' / 'outside' / 'secret.pptx'))

    def test_a_link_inside_the_folder_to_a_file_outside_is_refused(self):
        link_file(self, self.folder / 'link.pptx', self.outside / 'secret.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path='link.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.folder / 'link.pptx'))

    def test_a_file_behind_a_linked_directory_that_leads_outside_is_refused(self):
        link_dir(self.folder / 'linked', self.outside)
        self.assertRefused('path_not_allowed', self.folder_scope, path='linked/secret.pptx')
        self.assertRefused('path_not_allowed', self.folder_scope, path=str(self.folder / 'linked' / 'secret.pptx'))

    def test_a_revoked_scope_reads_nothing(self):
        self.workspace.revoke_scope(self.folder_scope)
        self.assertRefused('scope_revoked', self.folder_scope, path='sub/notes.pdf')

    def test_a_key_that_goes_on_over_a_page_is_masked_on_each(self):
        key = ['-----BEGIN PRIVATE KEY-----', *['Zm9yZXN0'] * 30]
        (self.folder / 'key.pdf').write_bytes(pdf_of(['Mail a@lake.example.', *key], ['Zm9yZXN0'] * 30, ['Zm9yZXN0', '-----END PRIVATE KEY-----', 'The end.'], ['Page four.']))
        whole = {1: 'Mail [已遮蔽:邮箱].\n[已遮蔽:私钥]', 2: '', 3: 'The end.', 4: 'Page four.'}
        for first, last in ((None, None), (2, 3), (3, 4)):
            with self.subTest(first=first):
                sections = self.read(self.folder_scope, path='key.pdf', **({'first': first, 'last': last} if first else {}))['sections']
                self.assertEqual({section['index']: section['text'].strip() for section in sections},
                                 {index: text for index, text in whole.items() if (first or 1) <= index <= (last or 4)})

    def test_a_slide_is_read_after_one_that_is_damaged(self):
        with zipfile.ZipFile(FIXTURES / 'two-slides.pptx') as good, zipfile.ZipFile(self.folder / 'damaged.pptx', 'w') as made:
            # The deck shows slide2.xml first.
            for entry in good.namelist(): made.writestr(entry, '<x' if entry == 'ppt/slides/slide2.xml' else good.read(entry))
        shutil.copy(FIXTURES / 'two-slides.pptx', self.folder / 'good.pptx')
        whole = self.read(self.folder_scope, path='good.pptx', first=2, last=2)['sections']
        self.assertEqual(self.read(self.folder_scope, path='damaged.pptx', first=2, last=2)['sections'], whole)

    def test_a_sheet_or_a_slide_is_masked_by_what_is_in_it_and_ahead_of_it(self):
        ns = 'xmlns="http://schemas.openxmlformats.org/'
        kinds = {'two-sheets.xlsx': ('xl/worksheets/sheet', f'<worksheet {ns}spreadsheetml/2006/main"><sheetData>%s</sheetData></worksheet>', '<row><c t="inlineStr"><is><t>%s</t></is></c></row>'),
                 'two-slides.pptx': ('ppt/slides/slide', f'<x {ns}drawingml/2006/main">%s</x>', '<p><t>%s</t></p>')}
        fields = ['{"token": {"value": "sample-three"}, "api_key": ["sample-one", "sample-two"]}'], ['Two']
        key = ['-----BEGIN PRIVATE KEY-----', 'Zm9yZXN0'], ['Zm9yZXN0', '-----END PRIVATE KEY-----', 'The end.']
        across = ['{"password": ["sample-one",'], ['"sample-two"], "note": "x"}']
        label = ['Authorization: Basic'], ['Password: demoSecret42']
        for name, (place, whole, line) in kinds.items():
            for parts, masked in ((fields, ['{"token": [已遮蔽:密钥], "api_key": [已遮蔽:密钥]}', 'Two']), (key, ['[已遮蔽:私钥]', 'The end.']),
                                  (across, ['{"password": [已遮蔽:密钥]', ', "note": "x"}']),
                                  (label, ['Authorization: [已遮蔽:密钥]', '[已遮蔽:密钥] [已遮蔽:密钥]'])):
                texts = iter(parts)
                with zipfile.ZipFile(FIXTURES / name) as good, zipfile.ZipFile(self.folder / name, 'w') as made:
                    for entry in good.namelist():
                        made.writestr(entry, whole % ''.join(line % text for text in next(texts)) if entry.startswith(place) else good.read(entry))
                for first in (1, 2):
                    with self.subTest(name=name, masked=masked, first=first):
                        sections = self.read(self.folder_scope, path=name, first=first, last=2)['sections']
                        self.assertEqual([section['text'].strip() for section in sections], masked[first - 1:])
