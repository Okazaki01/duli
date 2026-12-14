import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

# The desktop's bundled PDFium has no dependency on the model runtime.
sys.path.append(str(Path.home() / ".cache/codex-runtimes/codex-primary-runtime/dependencies/python/Lib/site-packages"))
import pypdfium2 as pdfium

def han_count(text):
    return len(re.findall(r"[\u3400-\u9fff]", text))

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    source, output = Path(args.source), Path(args.output)
    partial = output.with_suffix(output.suffix + ".partial")
    output.parent.mkdir(parents=True, exist_ok=True)
    doc = pdfium.PdfDocument(str(source))
    ocr = None
    result = {"pages": len(doc), "ocrPages": [], "emptyPages": [], "lowTextPages": []}
    try:
        with partial.open("w", encoding="utf-8", newline="\n") as dst:
            for i in range(len(doc)):
                page = doc[i]
                textpage = page.get_textpage()
                text = textpage.get_text_bounded().replace("\x00", "").strip()
                textpage.close()
                quality = "pdf-text"
                if han_count(text) < 80:
                    # Re-extract sparse pages as images. Covers and true blank pages
                    # are retained as such instead of invented text.
                    if ocr is None:
                        import numpy as np
                        from rapidocr_onnxruntime import RapidOCR
                        ocr = RapidOCR(intra_op_num_threads=4, inter_op_num_threads=1)
                    image = np.array(page.render(scale=2).to_pil().convert("RGB"))[:, :, ::-1].copy()
                    lines, _ = ocr(image)
                    recognized = "\n".join(str(row[1]) for row in (lines or []) if len(row) >= 3 and float(row[2]) >= 0.5)
                    if han_count(recognized) > han_count(text):
                        text = recognized.strip()
                        quality = "ocr-local"
                        result["ocrPages"].append(i + 1)
                    if han_count(text) < 80:
                        result["lowTextPages"].append(i + 1)
                if not text:
                    result["emptyPages"].append(i + 1)
                dst.write(json.dumps({"page": i + 1, "text": text, "quality": quality}, ensure_ascii=False) + "\n")
                page.close()
                if (i + 1) % 25 == 0:
                    print(json.dumps({"stage": "extract", "page": i + 1, "total": len(doc)}), file=sys.stderr, flush=True)
            dst.flush()
            os.fsync(dst.fileno())
        os.replace(partial, output)
        print(json.dumps(result, ensure_ascii=False), flush=True)
    finally:
        doc.close()

if __name__ == "__main__":
    main()
