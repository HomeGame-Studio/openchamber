"""Create, read and remove format fixtures. Optional argv[1] selects the temporary parent."""
import csv
from contextlib import nullcontext
from html.parser import HTMLParser
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from docx import Document
from openpyxl import Workbook, load_workbook
from PIL import Image
from pptx import Presentation
from reportlab.pdfgen import canvas

parent = sys.argv[1] if len(sys.argv) > 1 else None
keep = '--keep' in sys.argv
context = nullcontext(tempfile.mkdtemp(prefix='.teamforge-artifacts-', dir=parent)) if keep else tempfile.TemporaryDirectory(prefix='.teamforge-artifacts-', dir=parent)
with context as temporary:
    root = Path(temporary)
    slides = Presentation()
    slide = slides.slides.add_slide(slides.slide_layouts[0])
    slide.shapes.title.text = 'Teamforge round trip'
    slides.save(root / 'report.pptx')
    assert Presentation(root / 'report.pptx').slides[0].shapes.title.text == 'Teamforge round trip'
    document = Document()
    document.add_paragraph('Teamforge round trip')
    document.save(root / 'report.docx')
    assert Document(root / 'report.docx').paragraphs[0].text == 'Teamforge round trip'
    book = Workbook()
    book.active.append(['item', 'count'])
    book.active.append(['alpha', 7])
    book.save(root / 'report.xlsx')
    restored = load_workbook(root / 'report.xlsx')
    assert restored.active['B2'].value == 7
    restored.close()
    for name in ['report.pptx', 'report.docx', 'report.xlsx']:
        with zipfile.ZipFile(root / name) as archive:
            assert archive.testzip() is None
            assert '[Content_Types].xml' in archive.namelist()
    pdf = canvas.Canvas(str(root / 'report.pdf'), invariant=1)
    pdf.drawString(72, 720, 'Teamforge round trip')
    pdf.showPage()
    pdf.save()
    data = (root / 'report.pdf').read_bytes()
    assert data.startswith(b'%PDF-') and data.rstrip().endswith(b'%%EOF')
    # ReportLab emits a traditional xref table; check its byte offset and page tree.
    offset = int(re.search(rb'startxref\s+(\d+)\s+%%EOF', data)[1])
    assert data[offset:offset+4] == b'xref' and re.search(rb'/Type\s*/Page\b', data)
    for extension in ['png', 'jpeg', 'webp', 'gif', 'tiff', 'bmp', 'ico']:
        size = (64, 64) if extension == 'ico' else (64, 32)
        image = Image.new('RGB', size, (32, 96, 192))
        image.save(root / ('chart.' + extension))
        with Image.open(root / ('chart.' + extension)) as restored_image:
            restored_image.verify()
        with Image.open(root / ('chart.' + extension)) as restored_image:
            assert restored_image.size == size
            assert restored_image.convert('RGB').getpixel((0, 0))[0] in range(28, 36)
    svg = ET.Element('svg', xmlns='http://www.w3.org/2000/svg', width='64', height='32')
    ET.SubElement(svg, 'rect', width='64', height='32', fill='#2060c0')
    ET.ElementTree(svg).write(root / 'chart.svg', encoding='utf-8', xml_declaration=True)
    assert ET.parse(root / 'chart.svg').getroot().tag == '{http://www.w3.org/2000/svg}svg'
    with (root / 'table.csv').open('w', newline='') as handle:
        csv.writer(handle).writerows([['item', 'count'], ['alpha', '7']])
    with (root / 'table.csv').open(newline='') as handle:
        assert list(csv.reader(handle))[1] == ['alpha', '7']
    (root / 'notes.txt').write_text('Teamforge round trip\n', encoding='utf-8')
    assert (root / 'notes.txt').read_text(encoding='utf-8') == 'Teamforge round trip\n'
    (root / 'data.json').write_text(json.dumps({'title': 'Teamforge', 'count': 7}), encoding='utf-8')
    assert json.loads((root / 'data.json').read_text()) == {'title': 'Teamforge', 'count': 7}
    (root / 'report.html').write_text('<!doctype html><html><head><title>Teamforge</title></head><body><h1>Round trip</h1></body></html>', encoding='utf-8')
    class Headings(HTMLParser):
        def __init__(self):
            super().__init__()
            self.headings = 0
        def handle_starttag(self, tag, attrs):
            if tag == 'h1': self.headings += 1
    parser = Headings()
    parser.feed((root / 'report.html').read_text())
    parser.close()
    assert parser.headings == 1
    with zipfile.ZipFile(root / 'bundle.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.write(root / 'notes.txt', 'notes.txt')
    with zipfile.ZipFile(root / 'bundle.zip') as archive:
        assert archive.testzip() is None
        assert archive.read('notes.txt') == (root / 'notes.txt').read_bytes()
    files = [{'name': path.name, 'bytes': path.stat().st_size, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()} for path in sorted(root.iterdir())]
    print(json.dumps({'formats': ['pptx', 'docx', 'xlsx', 'pdf', 'png', 'jpeg', 'webp', 'gif', 'tiff', 'bmp', 'ico', 'svg', 'csv', 'txt', 'json', 'html', 'zip'], 'files': files, 'folder': str(root)}))
