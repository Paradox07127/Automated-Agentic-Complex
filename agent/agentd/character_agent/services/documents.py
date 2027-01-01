from functools import partial
import io
from pathlib import Path
import posixpath
import threading
import zipfile

MAX_BYTES = 50 * 1024 * 1024
MAX_UNZIPPED_BYTES = 200 * 1024 * 1024
FORMATS = {'.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.pptx': 'pptx'}
# Characters masked past a part's end: more than the text of a key or an address that begins before it.
AHEAD = 8192
# PDFium is not thread-safe.
_PDFIUM = threading.Lock()
_NS = {'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
       'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
       'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
       'rel': 'http://schemas.openxmlformats.org/package/2006/relationships',
       'dc': 'http://purl.org/dc/elements/1.1/'}


class DocumentError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def extract(path, *, max_chars, pages=None, offset=0, clean=list, max_bytes=MAX_BYTES, joined=False):
    """pages: the 1-based inclusive (first, last) pages, sheets or slides. offset: characters of their text to skip. clean([text])
    masks the sections together and before they are cut, since a mask must see the whole of what it hides; offset counts in the
    masked text. joined: the pages of a PDF are one section."""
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
    if kind != 'pdf': data = _checked_zip(data)
    result = partial(_result, offset, offset + max_chars, clean)
    try:
        if kind == 'pdf':
            with _PDFIUM: return _pdf(data, pages, result, joined)
        return {'docx': _docx, 'xlsx': _xlsx, 'pptx': _pptx}[kind](data, pages, result)
    except DocumentError: raise
    except Exception as error:
        # The parsers raise many types on damaged input.
        raise DocumentError('document_unreadable') from error


def _checked_zip(data):
    """data as a stream, if its entries' declared sizes fit; zipfile reads no entry past its declared size."""
    stream = io.BytesIO(data)
    try:
        with zipfile.ZipFile(stream) as archive: total = sum(entry.file_size for entry in archive.infolist())
    except (zipfile.BadZipFile, ValueError) as error:
        raise DocumentError('document_unreadable') from error
    if total > MAX_UNZIPPED_BYTES: raise DocumentError('document_too_large')
    stream.seek(0)
    return stream


def _range(pages, count):
    if pages is None: return range(count)
    first, last = pages
    if not (isinstance(first, int) and isinstance(last, int)) or first < 1 or last < first or first > count:
        raise DocumentError('invalid_pages')
    return range(first - 1, min(last, count))


def _before(indexes, chunks):
    """The end of what stands ahead of the first of indexes, for the masks. chunks(index): the text of one page, sheet or slide."""
    before = []
    for index in reversed(range(indexes[0] if indexes else 0)):
        if sum(map(len, before)) >= AHEAD: break
        # A damaged part raises many types; it does not stop the reading of the good ones after it.
        try: text = '\n'.join(chunks(index))
        except Exception: text = ''
        before.insert(0, text[-AHEAD:])
    return before


def _result(begin, end, clean, kind, title, unit, count, sections, before=()):
    """What lies from begin to end in the text of the sections, and next_offset, None when that is all of it.
    before: the texts ahead of the sections, for the masks only."""
    found, size, texts, more = [], 0, [], True

    def read():
        for index, name, chunks in sections:
            found.append((index, name, []))
            for chunk in chunks:
                found[-1][2].append(chunk)
                yield len(chunk) + 1

    sizes = read()
    while more and sum(map(len, texts)) < end + AHEAD:  # a mask can make what was read much shorter
        enough = size + max(size, end + AHEAD)
        for length in sizes:
            size += length
            if size > enough: break
        else: more = False
        texts = clean([*before, *('\n'.join(chunks) for _, _, chunks in found)])[len(before):]
    out, at, cut = [], 0, None  # at: where the section begins
    for (index, name, _), text in zip(found, texts):
        part = text[max(begin - at, 0):max(end - at, 0)]
        if part or not text and at >= begin: out.append({'index': index, 'name': name, 'text': part})
        at += len(text)
        if at > end:
            cut = end
            break
    return {'format': kind, 'title': title or None, 'unit': unit, 'count': count, 'sections': out, 'next_offset': cut}


def _pdf(data, pages, result, joined):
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
            return value.replace('\r\n', '\n').replace('\r', '\n')

        indexes = _range(pages, count)
        sections = [(1, None, map(text, indexes))] if joined else ((index + 1, None, map(text, [index])) for index in indexes)
        return result('pdf', pdf.get_metadata_dict().get('Title'), 'page', count, sections, _before(indexes, lambda index: [text(index)]))
    finally:
        pdf.close()


def _docx(stream, pages, result):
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
    return result('docx', document.core_properties.title, 'document', 1, sections)


def _xlsx(stream, pages, result):
    import defusedxml  # noqa: F401  openpyxl refuses XML entities only where this is installed
    import openpyxl
    workbook = openpyxl.load_workbook(stream, read_only=True, data_only=True)
    try:
        sheets = workbook.worksheets

        def rows(index):
            for row in sheets[index].iter_rows(values_only=True):
                cells = ['' if value is None else str(value) for value in row]
                while cells and not cells[-1]: cells.pop()
                if cells: yield '\t'.join(cells)

        indexes = _range(pages, len(sheets))
        sections = ((index + 1, sheets[index].title, rows(index)) for index in indexes)
        return result('xlsx', workbook.properties.title, 'sheet', len(sheets), sections, _before(indexes, rows))
    finally:
        workbook.close()


def _pptx(stream, pages, result):
    from lxml import etree
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    with zipfile.ZipFile(stream) as archive:
        xml = lambda name: etree.fromstring(archive.read(name), parser)
        targets = {rel.get('Id'): rel.get('Target') for rel in xml('ppt/_rels/presentation.xml.rels').iterfind('rel:Relationship', _NS)}
        slides = [targets[slide.get(f'{{{_NS["r"]}}}id')] for slide in xml('ppt/presentation.xml').iterfind('p:sldIdLst/p:sldId', _NS)]
        names = set(archive.namelist())
        title = xml('docProps/core.xml').findtext('dc:title', namespaces=_NS) if 'docProps/core.xml' in names else None

        text, line_break = f'{{{_NS["a"]}}}t', f'{{{_NS["a"]}}}br'

        def paragraphs(index):
            target = slides[index]
            # A relationship target is relative to ppt/ unless it starts with a slash.
            for paragraph in xml(posixpath.normpath(posixpath.join('/ppt', target))[1:]).iterfind('.//a:p', _NS):
                yield ''.join('\n' if part.tag == line_break else part.text or ''
                              for part in paragraph.iter() if part.tag in (text, line_break))

        indexes = _range(pages, len(slides))
        sections = ((index + 1, None, paragraphs(index)) for index in indexes)
        return result('pptx', title, 'slide', len(slides), sections, _before(indexes, paragraphs))
