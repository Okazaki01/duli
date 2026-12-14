"""Independently parse probe output in memory; no generated document is saved to disk."""
import base64
import csv
import io
import json
import sys

from docx import Document
from openpyxl import load_workbook
from PIL import Image, ImageChops
from pptx import Presentation
from pypdf import PdfReader


def require(condition, message):
    if not condition:
        raise AssertionError(message)


payload = json.load(sys.stdin)
read = lambda key: base64.b64decode(payload[key], validate=True)
expected = [("1", "TXT", "12345", "7"), ("2", "CSV", "98765", "13"), ("3", "PDF", "200123", "34")]

text = read("txt").decode("utf-8")
for row in expected:
    require("\t".join(row) in text, "TXT row missing")
markdown = read("md").decode("utf-8")
for row in expected:
    require("| " + " | ".join(row) + " |" in markdown, "Markdown row missing")
csv_rows = list(csv.reader(io.StringIO(read("csv").decode("utf-8"))))
require(csv_rows[0] == ["序号", "格式", "实际读取字节数", "行数"], "CSV header")
require(csv_rows[1:] == [list(row) for row in expected], "CSV values")

doc = Document(io.BytesIO(read("docx")))
paragraphs = [p.text for p in doc.paragraphs]
require("学习素材处理清单" in paragraphs, "DOCX title")
for row in expected:
    require("    ".join(row) in paragraphs, "DOCX row")

presentation = Presentation(io.BytesIO(read("pptx")))
require(len(presentation.slides) == 1, "PPTX page count")
slide_text = [shape.text for slide in presentation.slides for shape in slide.shapes if shape.has_text_frame]
for row in expected:
    require("      ".join(row) in slide_text, "PPTX row")

book = load_workbook(io.BytesIO(read("xlsx")), read_only=True, data_only=True)
sheet_rows = list(book["处理清单"].values)
require(sheet_rows[0] == ("序号", "格式", "实际读取字节数", "行数"), "XLSX header")
require(sheet_rows[1:] == expected, "XLSX values")
book.close()

for kind in ("png", "jpg"):
    image = Image.open(io.BytesIO(read(kind))).convert("RGB")
    changed = Image.open(io.BytesIO(read(kind + "_changed"))).convert("RGB")
    require(image.size == changed.size == (520, 192), kind + " dimensions")
    require(ImageChops.difference(image.crop((150, 121, 300, 138)), changed.crop((150, 121, 300, 138))).getbbox(), kind + " bytes field unchanged")
    require(ImageChops.difference(image.crop((340, 121, 500, 138)), changed.crop((340, 121, 500, 138))).getbbox(), kind + " lines field unchanged")

pdf = PdfReader(io.BytesIO(read("pdf")))
require(len(pdf.pages) == 1, "PDF page count")
def pdf_jpeg(document):
    image = document.pages[0]["/Resources"]["/XObject"]["/Im0"].get_object()
    require(image["/Filter"] == "/DCTDecode", "PDF image encoding")
    return image.get_data()

require(pdf_jpeg(pdf) == read("jpg"), "PDF embedded visual")
require(pdf_jpeg(PdfReader(io.BytesIO(read("pdf_changed")))) == read("jpg_changed"), "PDF changed visual")

maximum = [(str(i + 1), "JPEG", str(9223372036854775807 - i), str(9223372036854775807 - i)) for i in range(16)]
book = load_workbook(io.BytesIO(read("xlsx_max")), read_only=True, data_only=True)
require(list(book["处理清单"].values)[1:] == maximum, "XLSX 19-digit exactness")
book.close()
presentation = Presentation(io.BytesIO(read("pptx_max")))
require(len(presentation.slides) == 2, "PPTX pagination")
slide_text = [shape.text for slide in presentation.slides for shape in slide.shapes if shape.has_text_frame]
for row in maximum:
    require("      ".join(row) in slide_text, "PPTX paginated row")
for kind in ("png", "jpg"):
    maximum_image = Image.open(io.BytesIO(read(kind + "_max"))).convert("RGB")
    maximum_changed = Image.open(io.BytesIO(read(kind + "_max_changed"))).convert("RGB")
    require(maximum_image.size == maximum_changed.size == (520, 413), kind + " maximum dimensions")
    require(ImageChops.difference(maximum_image.crop((150, 376, 300, 393)), maximum_changed.crop((150, 376, 300, 393))).getbbox(), kind + " last bytes field unchanged")
    require(ImageChops.difference(maximum_image.crop((340, 376, 500, 393)), maximum_changed.crop((340, 376, 500, 393))).getbbox(), kind + " last lines field unchanged")
require(len(PdfReader(io.BytesIO(read("pdf_max"))).pages) == 1, "PDF maximum page")
require(pdf_jpeg(PdfReader(io.BytesIO(read("pdf_max_changed")))) == read("jpg_max_changed"), "PDF maximum changed visual")
print("PASS: nine formats independently parsed; exact source values, changed pixels, 16-source limits, 19-digit XLSX, two-slide PPTX")
