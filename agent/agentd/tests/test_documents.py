"""Text extraction from the PDF, Word, Excel and PowerPoint files a user drops in."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.documents import DocumentError, extract

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'documents'


class DocumentsTest(unittest.TestCase):
    def assertCode(self, code, *args, **kwargs):
        with self.assertRaises(DocumentError) as raised: extract(*args, **kwargs)
        self.assertEqual(raised.exception.code, code)

    def test_pdf_reads_only_the_requested_page(self):
        result = extract(FIXTURES / 'three-pages.pdf', pages=(2, 2))
        self.assertEqual((result['format'], result['unit'], result['count'], result['title']), ('pdf', 'page', 3, 'Quarterly notes'))
        self.assertEqual(result['sections'], [{'index': 2, 'name': None, 'text': 'Bravo page two'}])
        self.assertFalse(result['truncated'])

    def test_pdf_range_past_the_end_stops_at_the_last_page_and_one_past_it_is_refused(self):
        result = extract(FIXTURES / 'three-pages.pdf', pages=(2, 9))
        self.assertEqual([s['text'] for s in result['sections']], ['Bravo page two', 'Charlie page three'])
        self.assertCode('invalid_pages', FIXTURES / 'three-pages.pdf', pages=(4, 4))
        self.assertCode('invalid_pages', FIXTURES / 'three-pages.pdf', pages=(2, 1))

    def test_encrypted_pdf_is_reported(self):
        self.assertCode('document_encrypted', FIXTURES / 'encrypted.pdf')

    def test_docx_keeps_paragraphs_and_table_rows_in_order(self):
        result = extract(FIXTURES / 'paragraphs-table.docx')
        self.assertEqual((result['format'], result['unit'], result['count'], result['title']), ('docx', 'document', 1, 'Trip plan'))
        self.assertEqual(result['sections'], [{'index': 1, 'name': None,
                                               'text': 'Pack the tent.\nDay\tPlace\nFriday\tLake\nBring water.'}])

    def test_xlsx_has_one_section_per_sheet_and_skips_empty_rows(self):
        result = extract(FIXTURES / 'two-sheets.xlsx')
        self.assertEqual((result['format'], result['unit'], result['count'], result['title']), ('xlsx', 'sheet', 2, 'Budget'))
        self.assertEqual(result['sections'], [{'index': 1, 'name': 'Income', 'text': 'Month\tAmount\nJanuary\t1200'},
                                              {'index': 2, 'name': 'Costs', 'text': 'Rent\t800\nFood\t250.5'}])
        self.assertEqual([s['name'] for s in extract(FIXTURES / 'two-sheets.xlsx', pages=(2, 2))['sections']], ['Costs'])

    def test_pptx_follows_the_presentation_order(self):
        result = extract(FIXTURES / 'two-slides.pptx')
        self.assertEqual((result['format'], result['unit'], result['count'], result['title']), ('pptx', 'slide', 2, 'Launch review'))
        self.assertEqual(result['sections'], [{'index': 1, 'name': None, 'text': 'Launch plan\nShip in May'},
                                              {'index': 2, 'name': None, 'text': 'Risks\nLate parts'}])

    def test_zip_that_inflates_past_the_limit_is_refused_before_parsing(self):
        self.assertCode('document_too_large', FIXTURES / 'inflates.docx', max_unzipped_bytes=4 * 1024 * 1024)

    def test_file_over_the_byte_limit_is_refused(self):
        self.assertCode('document_too_large', FIXTURES / 'three-pages.pdf', max_bytes=1000)

    def test_character_limit_cuts_the_text_and_says_so(self):
        result = extract(FIXTURES / 'three-pages.pdf', max_chars=19)
        self.assertEqual([s['text'] for s in result['sections']], ['Alpha page one', 'Bravo'])
        self.assertTrue(result['truncated'])

    def test_unsupported_and_damaged_files(self):
        with tempfile.TemporaryDirectory() as directory:
            for name, data, code in (('notes.txt', b'plain', 'document_unsupported'), ('old.doc', b'\xd0\xcf\x11\xe0', 'document_unsupported'),
                                     ('broken.pdf', b'%PDF-1.4 garbage', 'document_unreadable'),
                                     ('broken.xlsx', b'PK\x03\x04 not a zip', 'document_unreadable'),
                                     ('empty.pptx', b'', 'document_unreadable')):
                path = Path(directory) / name
                path.write_bytes(data)
                with self.subTest(name=name): self.assertCode(code, path)
            self.assertCode('document_unreadable', Path(directory) / 'missing.pdf')
            (Path(directory) / 'folder.pdf').mkdir()
            self.assertCode('document_unreadable', Path(directory) / 'folder.pdf')


if __name__ == '__main__':
    unittest.main()
