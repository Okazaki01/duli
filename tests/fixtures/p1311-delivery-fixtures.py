"""Create small, synthetic, real files on stdout for the P1.3.11 tests."""
import io
import sys
import zipfile

kind = sys.argv[1]
output = io.BytesIO()

if kind in ("png", "jpg"):
    from PIL import Image

    Image.new("RGB", (3, 2), (71, 110, 135)).save(
        output, format="PNG" if kind == "png" else "JPEG"
    )
elif kind == "pdf":
    from reportlab.pdfgen import canvas

    page = canvas.Canvas(output)
    page.drawString(40, 760, "DULI synthetic document")
    page.save()
elif kind == "docx":
    from docx import Document

    document = Document()
    document.add_paragraph("DULI synthetic document")
    document.save(output)
elif kind in ("pptx", "pptx-default"):
    from pptx import Presentation

    deck = Presentation()
    deck.slides.add_slide(deck.slide_layouts[6])
    deck.save(output)
    if kind == "pptx":
        # Office inspection currently rejects printer settings binary parts.
        # Remove that optional part and its references for the supported case.
        import xml.etree.ElementTree as tree

        original = zipfile.ZipFile(io.BytesIO(output.getvalue()))
        output = io.BytesIO()
        with original, zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as clean:
            for item in original.infolist():
                if item.filename.lower().startswith("ppt/printersettings/"):
                    continue
                data = original.read(item)
                if item.filename.endswith(".rels"):
                    root = tree.fromstring(data)
                    for relation in list(root):
                        if "printersettings" in relation.attrib.get("Type", "").lower():
                            root.remove(relation)
                    data = tree.tostring(root, encoding="utf-8", xml_declaration=True)
                clean.writestr(item.filename, data)
elif kind in ("xlsx", "formula"):
    from openpyxl import Workbook

    book = Workbook()
    book.active["A1"] = "=1+1" if kind == "formula" else "DULI synthetic data"
    book.save(output)
elif kind == "zip":
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("notes/readme.txt", "DULI synthetic archive")
else:
    raise ValueError("unsupported fixture")

sys.stdout.buffer.write(output.getvalue())
