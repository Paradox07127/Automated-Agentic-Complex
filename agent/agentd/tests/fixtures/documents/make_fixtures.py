"""Writes the document fixtures next to this file; run with a Python that has the agentd lock installed."""
from pathlib import Path
import zipfile

import openpyxl

HERE = Path(__file__).resolve().parent


def pdf(objects, trailer=''):
    """A PDF whose object N is objects[N-1], with a correct cross-reference table."""
    out = bytearray(b'%PDF-1.4\n')
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f'{number} 0 obj\n{body}\nendobj\n'.encode('latin-1')
    xref = len(out)
    out += f'xref\n0 {len(objects) + 1}\n0000000000 65535 f \n'.encode()
    out += b''.join(f'{offset:010d} 00000 n \n'.encode() for offset in offsets)
    out += f'trailer\n<< /Size {len(objects) + 1} /Root 1 0 R {trailer}>>\nstartxref\n{xref}\n%%EOF\n'.encode('latin-1')
    return bytes(out)


def stream(text):
    content = f'BT /F1 18 Tf 72 720 Td ({text}) Tj ET'
    return f'<< /Length {len(content)} >>\nstream\n{content}\nendstream'


def pages_pdf(texts, trailer=''):
    first = 4  # objects 1-3 are the catalog, the page tree and the font
    kids = ' '.join(f'{first + 2 * i} 0 R' for i in range(len(texts)))
    objects = ['<< /Type /Catalog /Pages 2 0 R >>', f'<< /Type /Pages /Kids [{kids}] /Count {len(texts)} >>',
               '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    for i, text in enumerate(texts):
        objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {first + 2 * i + 1} 0 R '
                       '/Resources << /Font << /F1 3 0 R >> >> >>')
        objects.append(stream(text))
    return objects


def write_pdfs():
    objects = pages_pdf(['Alpha page one', 'Bravo page two', 'Charlie page three'])
    objects.append('<< /Title (Quarterly notes) >>')
    (HERE / 'three-pages.pdf').write_bytes(pdf(objects, f'/Info {len(objects)} 0 R '))
    # The standard security handler with a user password: neither the empty password nor any other opens it.
    objects = pages_pdf(['Secret'])
    objects.append('<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 '
                   f'/O <{"11" * 32}> /U <{"22" * 32}> >>')
    (HERE / 'encrypted.pdf').write_bytes(pdf(objects, f'/Encrypt {len(objects)} 0 R /ID [<{"33" * 16}> <{"33" * 16}>] '))


CORE = ('<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties '
        'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{}</dc:title></cp:coreProperties>')
RELATIONSHIP = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'


def write_zip(name, parts):
    with zipfile.ZipFile(HERE / name, 'w', zipfile.ZIP_DEFLATED) as archive:
        for part, text in parts.items(): archive.writestr(part, text)


def write_docx():
    """The smallest package python-docx opens: python-docx's own template is tens of kilobytes."""
    paragraph = lambda text: f'<w:p><w:r><w:t>{text}</w:t></w:r></w:p>'
    row = lambda *cells: '<w:tr>' + ''.join(f'<w:tc>{paragraph(cell)}</w:tc>' for cell in cells) + '</w:tr>'
    body = paragraph('Pack the tent.') + '<w:tbl>' + row('Day', 'Place') + row('Friday', 'Lake') + '</w:tbl>' + paragraph('Bring water.')
    write_zip('paragraphs-table.docx', {
        '[Content_Types].xml': (
            '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'),
        '_rels/.rels': (
            '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{RELATIONSHIP}officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" '
            'Target="docProps/core.xml"/></Relationships>'),
        'docProps/core.xml': CORE.format('Trip plan'),
        'word/document.xml': (
            '<?xml version="1.0" encoding="UTF-8"?><w:document '
            'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            f'<w:body>{body}</w:body></w:document>'),
    })


def write_xlsx():
    workbook = openpyxl.Workbook()
    workbook.properties.title = 'Budget'
    first = workbook.active
    first.title = 'Income'
    first.append(['Month', 'Amount'])
    first.append(['January', 1200])
    second = workbook.create_sheet('Costs')
    second.append(['Rent', 800])
    second.append([None, None])
    second.append(['Food', 250.5])
    workbook.save(HERE / 'two-sheets.xlsx')


PRESENTATION_NS = ('xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                   'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                   'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"')


def slide(paragraphs):
    body = ''.join('<a:p>' + ''.join(f'<a:r><a:t>{run}</a:t></a:r>' for run in runs) + '</a:p>' for runs in paragraphs)
    return (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld {PRESENTATION_NS}><p:cSld><p:spTree>'
            f'<p:sp><p:txBody>{body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>')


def write_pptx():
    """The parts the extractor reads; the presentation lists slide2.xml first, as after a reorder in PowerPoint."""
    write_zip('two-slides.pptx', {
        '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        'docProps/core.xml': CORE.format('Launch review'),
        'ppt/presentation.xml': (f'<?xml version="1.0" encoding="UTF-8"?><p:presentation {PRESENTATION_NS}><p:sldIdLst>'
                                 '<p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>'),
        'ppt/_rels/presentation.xml.rels': (
            '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{RELATIONSHIP}slide" Target="slides/slide1.xml"/>'
            f'<Relationship Id="rId2" Type="{RELATIONSHIP}slide" Target="slides/slide2.xml"/>'
            '</Relationships>'),
        'ppt/slides/slide2.xml': slide([['Launch ', 'plan'], ['Ship in May']]),
        'ppt/slides/slide1.xml': slide([['Risks'], ['Late parts']]),
    })


def write_zip_bomb():
    """A few kilobytes that inflate to 8 MiB of zeros under a .docx name."""
    with zipfile.ZipFile(HERE / 'inflates.docx', 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        archive.writestr('word/document.xml', b'\0' * (8 * 1024 * 1024))


if __name__ == '__main__':
    write_pdfs(); write_docx(); write_xlsx(); write_pptx(); write_zip_bomb()
