"""Plain text and metadata of a PDF, Word, Excel or PowerPoint file, split by page, sheet or slide.

Only reads; the caller decides which paths may be read. The file is read once into memory
and every parser works on those bytes.
"""
from __future__ import annotations

import io
from pathlib import Path
import threading
import zipfile

MAX_BYTES = 50 * 1024 * 1024
MAX_UNZIPPED_BYTES = 200 * 1024 * 1024
MAX_CHARS = 100_000
FORMATS = {'.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.pptx': 'pptx'}
# PDFium is not thread-safe.
_PDFIUM = threading.Lock()
_NS = {'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
       'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
       'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
       'rel': 'http://schemas.openxmlformats.org/package/2006/relationships',
       'dc': 'http://purl.org/dc/elements/1.1/'}


class DocumentError(ValueError):
    def __init__(self, code, message=None):
        self.code = code
        self.message = message or code
        super().__init__(self.message)


def extract(path, *, pages=None, max_chars=MAX_CHARS, max_bytes=MAX_BYTES, max_unzipped_bytes=MAX_UNZIPPED_BYTES):
    """{format, title, unit, count, sections: [{index, name, text}], truncated} of the file at path.

    pages is a 1-based inclusive (first, last) range of pages, sheets or slides; a last past the end
    stops at the end. Text past max_chars in total is cut off and truncated is True.
    """
    path = Path(path)
    kind = FORMATS.get(path.suffix.lower())
    if kind is None: raise DocumentError('document_unsupported')
    try:
        # Only regular files are opened: opening a FIFO would block.
        if not path.is_file(): raise DocumentError('document_unreadable')
        with open(path, 'rb') as stream: data = stream.read(max_bytes + 1)
    except OSError as error:
        raise DocumentError('document_unreadable') from error
    if len(data) > max_bytes: raise DocumentError('document_too_large')
    if kind != 'pdf': data = _checked_zip(data, max_unzipped_bytes)
    try:
        if kind == 'pdf':
            with _PDFIUM: return _pdf(data, pages, max_chars)
        return {'docx': _docx, 'xlsx': _xlsx, 'pptx': _pptx}[kind](data, pages, max_chars)
    except DocumentError: raise
    except Exception as error:
        # The parsers raise many types on damaged input.
        raise DocumentError('document_unreadable') from error


def _checked_zip(data, limit):
    """data as a stream, once the sizes its entries declare add up to no more than limit; zipfile reads no entry past its declared size."""
    stream = io.BytesIO(data)
    try:
        with zipfile.ZipFile(stream) as archive: total = sum(entry.file_size for entry in archive.infolist())
    except (zipfile.BadZipFile, ValueError) as error:
        raise DocumentError('document_unreadable') from error
    if total > limit: raise DocumentError('document_too_large')
    stream.seek(0)
    return stream


def _range(pages, count):
    """The 0-based indexes pages selects out of count units."""
    if pages is None: return range(count)
    first, last = pages
    if not (isinstance(first, int) and isinstance(last, int)) or first < 1 or last < first or first > count:
        raise DocumentError('invalid_pages')
    return range(first - 1, min(last, count))


def _result(kind, title, unit, count, sections, max_chars):
    """sections yields (index, name, chunks); chunks are joined by newlines and stop being read at max_chars."""
    out, left = [], max_chars
    for index, name, chunks in sections:
        parts = []
        for chunk in chunks:
            cost = len(chunk) + (1 if parts else 0)
            if cost > left:
                if left > (1 if parts else 0): parts.append(chunk[:left - (1 if parts else 0)])
                out.append({'index': index, 'name': name, 'text': '\n'.join(parts)})
                return {'format': kind, 'title': title or None, 'unit': unit, 'count': count, 'sections': out, 'truncated': True}
            parts.append(chunk); left -= cost
        out.append({'index': index, 'name': name, 'text': '\n'.join(parts)})
    return {'format': kind, 'title': title or None, 'unit': unit, 'count': count, 'sections': out, 'truncated': False}


def _pdf(data, pages, max_chars):
    # Not at module level, nor the other parsers below: they slow agentd's start.
    import pypdfium2
    import pypdfium2.raw as pdfium_c
    try:
        pdf = pypdfium2.PdfDocument(data)
    except pypdfium2.PdfiumError as error:
        raise DocumentError('document_encrypted' if error.err_code == pdfium_c.FPDF_ERR_PASSWORD else 'document_unreadable') from error
    try:
        count = len(pdf)

        def text(index):
            page = pdf[index]
            textpage = page.get_textpage()
            try: value = textpage.get_text_range()
            finally: textpage.close(); page.close()
            yield value.replace('\r\n', '\n').replace('\r', '\n')

        sections = ((index + 1, None, text(index)) for index in _range(pages, count))
        return _result('pdf', pdf.get_metadata_dict().get('Title'), 'page', count, sections, max_chars)
    finally:
        pdf.close()


def _docx(stream, pages, max_chars):
    import docx
    from docx.table import Table
    document = docx.Document(stream)

    def blocks():
        for block in document.iter_inner_content():
            if isinstance(block, Table):
                for row in block.rows: yield '\t'.join(cell.text for cell in row.cells)
            else:
                yield block.text

    sections = ((1, None, blocks()) for _ in _range(pages, 1))
    return _result('docx', document.core_properties.title, 'document', 1, sections, max_chars)


def _xlsx(stream, pages, max_chars):
    import openpyxl
    workbook = openpyxl.load_workbook(stream, read_only=True, data_only=True)
    try:
        sheets = workbook.worksheets

        def rows(sheet):
            for row in sheet.iter_rows(values_only=True):
                cells = ['' if value is None else str(value) for value in row]
                while cells and not cells[-1]: cells.pop()
                if cells: yield '\t'.join(cells)

        sections = ((index + 1, sheets[index].title, rows(sheets[index])) for index in _range(pages, len(sheets)))
        return _result('xlsx', workbook.properties.title, 'sheet', len(sheets), sections, max_chars)
    finally:
        workbook.close()


def _pptx(stream, pages, max_chars):
    from lxml import etree
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    with zipfile.ZipFile(stream) as archive:
        xml = lambda name: etree.fromstring(archive.read(name), parser)
        targets = {rel.get('Id'): rel.get('Target') for rel in xml('ppt/_rels/presentation.xml.rels').iterfind('rel:Relationship', _NS)}
        slides = [targets[slide.get(f'{{{_NS["r"]}}}id')] for slide in xml('ppt/presentation.xml').iterfind('p:sldIdLst/p:sldId', _NS)]
        names = set(archive.namelist())
        title = xml('docProps/core.xml').findtext('dc:title', namespaces=_NS) if 'docProps/core.xml' in names else None

        def paragraphs(target):
            # A relationship target is relative to ppt/ unless it starts with a slash.
            for paragraph in xml(target[1:] if target.startswith('/') else 'ppt/' + target).iterfind('.//a:p', _NS):
                yield ''.join(run.text or '' for run in paragraph.iterfind('.//a:t', _NS))

        sections = ((index + 1, None, paragraphs(slides[index])) for index in _range(pages, len(slides)))
        return _result('pptx', title, 'slide', len(slides), sections, max_chars)
