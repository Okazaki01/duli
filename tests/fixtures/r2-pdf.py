"""Deterministic multi-page synthetic PDF, with enough bytes to exercise chunks."""
import io
import random
import sys
from reportlab.pdfgen import canvas

buffer = io.BytesIO()
document = canvas.Canvas(buffer, pageCompression=0)
randomizer = random.Random(20261105)
for page in range(16):
    document.drawString(40, 790, f"DULI synthetic protected PDF page {page + 1}")
    for row in range(60):
        document.drawString(40, 770 - row * 12, randomizer.randbytes(28).hex())
    document.showPage()
document.save()
sys.stdout.buffer.write(buffer.getvalue())
