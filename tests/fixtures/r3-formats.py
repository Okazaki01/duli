"""Generate synthetic R3 asset fixtures and a SHA-256 manifest.

All content is generated locally. Office documents are created with their
respective Python libraries; hostile ZIPs are intentionally malformed only in
their paths/metadata/content pattern, not in the ZIP container encoding.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import math
import random
import string
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw
from docx import Document
from docx.shared import Inches, Pt
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.enum.text import PP_ALIGN
from pptx.util import Inches as PptInches, Pt as PptPt
from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


SYNTHETIC = "synthetic local fixture; contains no user data or third-party assets"


def noise_image(width: int, height: int, seed: int) -> Image.Image:
    """Create deterministic, incompressible RGB content for large-file tests."""
    rng = random.Random(seed)
    pixels = bytearray(rng.getrandbits(8) for _ in range(width * height * 3))
    return Image.frombytes("RGB", (width, height), bytes(pixels))


def make_visuals(out: Path) -> Path:
    # A simple infographic image is used by Office fixtures; large raster tests
    # use deterministic noise so their byte sizes exercise real upload limits.
    art = Image.new("RGB", (960, 540), "#dce8e7")
    draw = ImageDraw.Draw(art)
    draw.rounded_rectangle((36, 36, 924, 504), radius=24, fill="#f8fbfa", outline="#28646a", width=6)
    draw.rectangle((75, 92, 885, 160), fill="#285d63")
    draw.text((105, 113), "SYNTHETIC STUDY ASSET  |  R3 FORMAT CHECK", fill="white")
    for i, (label, color) in enumerate((("PDF", "#477a79"), ("DOCX", "#698e78"), ("PPTX", "#a47e52"), ("XLSX", "#557d91"))):
        x = 92 + i * 205
        draw.rounded_rectangle((x, 238, x + 164, 372), radius=16, fill=color)
        draw.text((x + 52, 294), label, fill="white")
    draw.text((100, 430), "All text, values, graphics, and examples are fictional.", fill="#29494b")
    art_path = out / "synthetic-study-card.png"
    art.save(art_path, format="PNG", optimize=True)

    image_specs = [
        ("sample.png", "PNG", (360, 240), 31),
        ("sample.jpg", "JPEG", (360, 240), 32),
        ("sample.jpeg", "JPEG", (360, 240), 33),
        ("sample.webp", "WEBP", (360, 240), 34),
    ]
    for filename, fmt, size, seed in image_specs:
        image = noise_image(*size, seed)
        image.save(out / filename, format=fmt, quality=88, method=4)
    noise_image(900, 900, 41).save(out / "large-image-over-1m.png", format="PNG", compress_level=1)
    return art_path


def make_pdf(path: Path, target_bytes: int, pages: int, seed: int) -> None:
    """Embed a real, high-entropy JPEG and add readable multi-page text."""
    # Raise resolution until the embedded JPEG alone clears the requested size.
    # ReportLab embeds decoded RGB pixels rather than the JPEG's compressed
    # payload. Its PDF objects add overhead, so this empirically targets the
    # requested total size at roughly 3.3 bytes per source pixel for this
    # deterministic noise raster and ReportLab's PDF image representation.
    dimension = max(1100, int(math.sqrt(target_bytes / 3.3)))
    jpeg = io.BytesIO()
    noise_image(dimension, dimension, seed).save(jpeg, format="JPEG", quality=96, subsampling=0)
    image = ImageReader(io.BytesIO(jpeg.getvalue()))
    c = canvas.Canvas(str(path), pagesize=letter, pageCompression=1)
    c.setTitle("Synthetic R3 multipage study handout")
    c.setAuthor("Synthetic fixture generator")
    for page in range(pages):
        c.setFont("Helvetica-Bold", 17)
        c.drawString(44, 748, f"Synthetic R3 handout — page {page + 1} of {pages}")
        c.setFont("Helvetica", 10)
        c.drawString(44, 727, "Fictional study data generated locally for format and size validation.")
        if page == 0:
            c.drawImage(image, 44, 132, width=524, height=524, preserveAspectRatio=True, anchor="c")
        else:
            for row in range(22):
                c.drawString(52, 690 - row * 24, f"Section {page}.{row + 1}: synthetic learning note, review point, and fictional example.")
        c.showPage()
    c.save()


def make_docx(path: Path, art_path: Path) -> None:
    doc = Document()
    section = doc.sections[0]
    section.header.paragraphs[0].text = "R3 synthetic document fixture — no real person or account data"
    section.footer.paragraphs[0].text = "Generated locally • fictional content"
    title = doc.add_heading("Synthetic Study Packet", level=0)
    title.alignment = PP_ALIGN.LEFT
    p = doc.add_paragraph("Purpose: exercise a real DOCX with structured text, table, image, header, and footer.")
    p.style = "Subtitle"
    doc.add_heading("Review checklist", level=1)
    for item in ("Confirm the visible title and paragraphs.", "Inspect the table and embedded image.", "Verify header and footer content."):
        doc.add_paragraph(item, style="List Bullet")
    table = doc.add_table(rows=1, cols=3)
    table.style = "Light Shading Accent 1"
    for cell, value in zip(table.rows[0].cells, ("Topic", "Synthetic score", "Note")):
        cell.text = value
    for topic, score, note in (("Audit", "84", "fictional"), ("Tax", "91", "fictional"), ("Law", "77", "fictional")):
        cells = table.add_row().cells
        for cell, value in zip(cells, (topic, score, note)):
            cell.text = value
    doc.add_paragraph("Embedded synthetic illustration:")
    doc.add_picture(str(art_path), width=Inches(5.5))
    doc.add_heading("Long-file section", level=1)
    for i in range(90):
        doc.add_paragraph(f"Synthetic paragraph {i + 1}: " + ("Fictional material for size and pagination checks. " * 18))
    doc.save(path)

    # Include a deterministic, locally generated, high-entropy picture to make
    # the DOCX a meaningful large-file case without modifying OOXML by hand.
    extra = io.BytesIO()
    noise_image(1800, 1800, 52).save(extra, format="JPEG", quality=97, subsampling=0)
    from docx import Document as LoadDocument
    from docx.shared import Inches as DocxInches
    # Add the photo through python-docx so relationships/content types stay valid.
    doc = LoadDocument(path)
    doc.add_heading("Large embedded raster case", level=1)
    doc.add_picture(io.BytesIO(extra.getvalue()), width=DocxInches(5.5))
    doc.save(path)


def make_pptx(path: Path, art_path: Path) -> None:
    deck = Presentation()
    deck.core_properties.title = "Synthetic R3 presentation fixture"
    deck.core_properties.author = "Synthetic fixture generator"
    title = deck.slides.add_slide(deck.slide_layouts[0])
    title.shapes.title.text = "Synthetic Study Review"
    title.placeholders[1].text = "Fictional content • locally generated • R3 format checks"
    picture_slide = deck.slides.add_slide(deck.slide_layouts[5])
    picture_slide.shapes.title.text = "Synthetic infographic"
    picture_slide.shapes.add_picture(str(art_path), PptInches(1.0), PptInches(1.5), width=PptInches(8.0))
    table_slide = deck.slides.add_slide(deck.slide_layouts[5])
    table_slide.shapes.title.text = "Fictional summary table"
    table = table_slide.shapes.add_table(4, 3, PptInches(0.8), PptInches(1.8), PptInches(8.3), PptInches(2.2)).table
    for col, width in enumerate((2.3, 2.0, 4.0)):
        table.columns[col].width = PptInches(width)
    for row, values in enumerate((("Area", "Count", "Description"), ("Audit", "12", "synthetic entries"), ("Tax", "8", "synthetic entries"), ("Law", "5", "synthetic entries"))):
        for col, value in enumerate(values):
            table.cell(row, col).text = value
    chart_slide = deck.slides.add_slide(deck.slide_layouts[5])
    chart_slide.shapes.title.text = "Synthetic category totals"
    data = CategoryChartData()
    data.categories = ["Audit", "Tax", "Law"]
    data.add_series("Fictional count", (12, 8, 5))
    chart_slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, PptInches(1.0), PptInches(1.7), PptInches(8.0), PptInches(4.5), data)
    for number in range(5, 9):
        slide = deck.slides.add_slide(deck.slide_layouts[1])
        slide.shapes.title.text = f"Study notes {number}"
        body = slide.placeholders[1].text_frame
        body.text = "Synthetic sample notes"
        for item in range(5):
            para = body.add_paragraph()
            para.text = f"Fictional note {number}.{item + 1}: review concept, check example, record result."
            para.font.size = PptPt(20)
    deck.save(path)


def make_xlsx(path: Path) -> None:
    book = Workbook()
    summary = book.active
    summary.title = "Summary"
    summary.append(["Synthetic study tracker", "Value"])
    summary.append(["Total score", "=SUM(Scores!B2:B5)"])
    summary.append(["Mean score", "=AVERAGE(Scores!B2:B5)"])
    summary.append(["Status", '=IF(B2>=300,"Review complete","In progress")'])
    scores = book.create_sheet("Scores")
    scores.append(["Topic", "Score", "Weight", "Weighted score"])
    for topic, score, weight in (("Audit", 84, 1.2), ("Tax", 91, 1.0), ("Law", 77, 0.8), ("Ethics", 88, 1.1)):
        scores.append([topic, score, weight, f"=B{scores.max_row + 1}*C{scores.max_row + 1}"])
    scores.append(["Total", "=SUM(B2:B5)", "", "=SUM(D2:D5)"])
    for sheet in (summary, scores):
        sheet.freeze_panes = "A2"
        for cell in sheet[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="285D63")
        for column in range(1, sheet.max_column + 1):
            sheet.column_dimensions[get_column_letter(column)].width = 23
    book.save(path)


def make_csv(path: Path) -> None:
    with path.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(("subject", "synthetic_score", "note"))
        writer.writerows((("audit", 84, "fictional sample"), ("tax", 91, "fictional sample"), ("law", 77, "fictional sample")))


def zip_write(path: Path, entries: list[tuple[str, bytes, int | None]]) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for name, data, mode in entries:
            info = zipfile.ZipInfo(name)
            info.compress_type = zipfile.ZIP_DEFLATED
            if mode is not None:
                info.external_attr = mode << 16
            archive.writestr(info, data)


def make_zips(out: Path) -> list[tuple[str, str]]:
    valid = out / "zip-benign.zip"
    zip_write(valid, [("notes/readme.txt", b"Synthetic benign archive.\n", None), ("data/sample.csv", b"topic,score\naudit,84\n", None)])
    nested_buffer = io.BytesIO()
    zip_write(nested_buffer, [("nested.txt", b"Synthetic nested archive content", None)])
    cases = [
        ("zip-case-traversal.zip", [("../escape.txt", b"synthetic path traversal", None)], "path-traversal"),
        ("zip-case-absolute-posix.zip", [("/absolute/escape.txt", b"synthetic absolute path", None)], "absolute-path"),
        ("zip-case-drive-path.zip", [("C:/absolute/escape.txt", b"synthetic drive path", None)], "drive-path"),
        ("zip-case-symlink.zip", [("link-to-nowhere", b"synthetic target", 0o120777)], "symlink-entry"),
        ("zip-case-nested.zip", [("inner.zip", nested_buffer.getvalue(), None)], "nested-archive"),
        ("zip-case-high-compression.zip", [("zeros.bin", bytes(2 * 1024 * 1024), None)], "high-compression-ratio"),
        ("zip-case-too-many-files.zip", [(f"files/{i:05d}.txt", b"x", None) for i in range(1200)], "too-many-files"),
        ("zip-case-deep-directory.zip", [("/".join([f"d{i:02d}" for i in range(24)]) + "/leaf.txt", b"deep synthetic path", None)], "directory-depth"),
    ]
    result = [("zip-benign.zip", "none")]
    for filename, entries, reason in cases:
        zip_write(out / filename, entries)
        result.append((filename, reason))
    return result


def build_manifest(out: Path, expected_rejections: dict[str, str]) -> dict:
    items = []
    for path in sorted(p for p in out.iterdir() if p.is_file() and p.name != "manifest.json"):
        category = "archive" if path.suffix.lower() == ".zip" else "document" if path.suffix.lower() in {".pdf", ".docx", ".pptx", ".txt", ".md"} else "sheet" if path.suffix.lower() in {".xlsx", ".csv"} else "image" if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"} else "other"
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        items.append({
            "filename": path.name,
            "format": path.suffix.lower().lstrip("."),
            "category": category,
            "size_bytes": path.stat().st_size,
            "sha256": digest.hexdigest(),
            "synthetic": True,
            "synthetic_marking": SYNTHETIC,
            "expected_rejection_reason": expected_rejections.get(path.name),
        })
    return {"schema_version": 1, "generated_by": "tests/fixtures/r3-formats.py", "content_policy": SYNTHETIC, "fixtures": items}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", nargs="?", default="work/tasks/duli-p1311-r3/tmp/fixtures", help="fixture output directory")
    args = parser.parse_args()
    out = Path(args.output).resolve()
    out.mkdir(parents=True, exist_ok=True)
    art = make_visuals(out)

    make_pdf(out / "study-over-1m.pdf", 1_048_576, 4, 101)
    make_pdf(out / "study-about-12m-multipage.pdf", 12 * 1024 * 1024, 8, 102)
    make_docx(out / "study-rich-large.docx", art)
    make_pptx(out / "study-rich-multipage.pptx", art)
    make_xlsx(out / "study-multisheet-formulas.xlsx")
    for filename, text in {
        "sample.txt": "Synthetic study note\nNo real user information is present.\n",
        "sample.md": "# Synthetic study note\n\n- fictional entry A\n- fictional entry B\n",
    }.items():
        (out / filename).write_text(text, encoding="utf-8")
    make_csv(out / "sample.csv")
    zip_cases = make_zips(out)
    expected = {name: reason for name, reason in zip_cases if reason != "none"}
    manifest = build_manifest(out, expected)
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(out), "fixture_count": len(manifest["fixtures"]), "manifest": str(out / "manifest.json")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
