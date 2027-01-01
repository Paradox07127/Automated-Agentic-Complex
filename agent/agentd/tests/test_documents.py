"""Text extraction from the PDF, Word, Excel and PowerPoint files a user drops in."""
from functools import partial
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services import documents
from character_agent.services.documents import DocumentError

extract = partial(documents.extract, max_chars=32_000)
FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'documents'


class DocumentsTest(unittest.TestCase):
    def assertCode(self, code, *args, **kwargs):
        with self.assertRaises(DocumentError) as raised: extract(*args, **kwargs)
        self.assertEqual(raised.exception.code, code)

    def test_pdf_reads_only_the_requested_page(self):
        result = extract(FIXTURES / 'three-pages.pdf', pages=(2, 2))
        self.assertEqual((result['format'], result['unit'], result['count'], result['title']), ('pdf', 'page', 3, 'Quarterly notes'))
        self.assertEqual(result['sections'], [{'index': 2, 'name': None, 'text': 'Bravo page two'}])
        self.assertIsNone(result['next_offset'])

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

    def test_pptx_keeps_a_line_break_inside_a_paragraph(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'broken-line.pptx'
            with zipfile.ZipFile(FIXTURES / 'two-slides.pptx') as source, zipfile.ZipFile(path, 'w') as target:
                for name in source.namelist():
                    target.writestr(name, source.read(name).replace(b'Launch </a:t></a:r>', b'Launch</a:t></a:r><a:br/>'))
            self.assertEqual(extract(path, pages=(1, 1))['sections'][0]['text'], 'Launch\nplan\nShip in May')

    def test_pptx_finds_a_slide_whose_target_has_dot_segments(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'dots.pptx'
            with zipfile.ZipFile(FIXTURES / 'two-slides.pptx') as source, zipfile.ZipFile(path, 'w') as target:
                for name in source.namelist():
                    target.writestr(name, source.read(name).replace(b'Target="slides/slide1', b'Target="./slides/slide1')
                                    .replace(b'Target="slides/slide2', b'Target="../ppt/slides/slide2'))
            self.assertEqual(extract(path)['sections'], extract(FIXTURES / 'two-slides.pptx')['sections'])

    def test_a_text_too_long_for_one_answer_is_read_to_its_end_by_offset(self):
        for name in ('three-pages.pdf', 'paragraphs-table.docx', 'two-sheets.xlsx', 'two-slides.pptx'):
            with self.subTest(name=name):
                whole = extract(FIXTURES / name)
                read, offset = {}, 0
                while offset is not None:
                    part = extract(FIXTURES / name, offset=offset, max_chars=7)
                    self.assertLessEqual(sum(len(section['text']) for section in part['sections']), 7)
                    for section in part['sections']: read[section['index']] = read.get(section['index'], '') + section['text']
                    offset = part['next_offset']
                self.assertEqual(read, {section['index']: section['text'] for section in whole['sections']})

    def test_a_mask_sees_the_whole_of_what_it_hides_when_the_cut_falls_inside(self):
        clean = lambda texts: [text.replace('Pack the tent.', '[masked]') for text in texts]  # noqa: E731
        head = extract(FIXTURES / 'paragraphs-table.docx', max_chars=5, clean=clean)
        self.assertEqual((head['sections'][0]['text'], head['next_offset']), ('[mask', 5))
        self.assertTrue(extract(FIXTURES / 'paragraphs-table.docx', offset=5, clean=clean)['sections'][0]['text'].startswith('ed]\nDay'))

    def test_a_long_document_is_parsed_little_further_than_the_part_that_was_asked_for(self):
        rows = iter(range(1_000_000))
        result = documents._result(0, 1000, list, 'xlsx', None, 'sheet', 1, [(1, None, map(str, rows))])
        self.assertEqual((len(result['sections'][0]['text']), result['next_offset']), (1000, 1000))
        self.assertLess(next(rows), 20_000)

    def test_zip_that_inflates_past_the_limit_is_refused_before_parsing(self):
        with patch.object(documents, 'MAX_UNZIPPED_BYTES', 4 * 1024 * 1024):
            self.assertCode('document_too_large', FIXTURES / 'inflates.docx')

    def test_a_workbook_whose_xml_defines_entities_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'entities.xlsx'
            with zipfile.ZipFile(FIXTURES / 'two-sheets.xlsx') as good, zipfile.ZipFile(path, 'w') as bad:
                for name in good.namelist():
                    data = good.read(name)
                    if name == 'xl/worksheets/sheet1.xml':
                        head, body = data.split(b'<worksheet', 1)
                        data = head + b'<!DOCTYPE worksheet [<!ENTITY a "aaaa">]><worksheet' + body
                    bad.writestr(name, data)
            self.assertCode('document_unreadable', path)

    def test_unsupported_and_damaged_files(self):
        with tempfile.TemporaryDirectory() as directory:
            for name, data, code in (('notes.txt', b'plain', 'document_unsupported'), ('old.doc', b'\xd0\xcf\x11\xe0', 'document_unsupported'),
                                     ('broken.pdf', b'%PDF-1.4 garbage', 'document_unreadable'),
                                     ('broken.xlsx', b'PK\x03\x04 not a zip', 'document_unreadable'),
                                     ('empty.pptx', b'', 'document_unreadable')):
                path = Path(directory) / name
                path.write_bytes(data)
                with self.subTest(name=name): self.assertCode(code, path)
            self.assertCode('document_encrypted', FIXTURES / 'encrypted.pdf')
            self.assertCode('document_unreadable', Path(directory) / 'missing.pdf')
            (Path(directory) / 'folder.pdf').mkdir()
            self.assertCode('document_unreadable', Path(directory) / 'folder.pdf')
