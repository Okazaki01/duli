"""Extract the six user-supplied CPA PDFs locally, retaining their original page numbers.

Usage requires explicit source, private-output and evidence paths. The PDF text layer is
copied verbatim; no OCR, network service or changes to the PDF are performed. Output is
private because the text is copyrighted. Directory-page renders are inspection evidence.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import re
import statistics
from pathlib import Path

import pypdfium2 as pdfium

BOOKS = {
    "accounting": ("会计", (5, 10)),
    "audit": ("审计", (5, 10)),
    "tax": ("税法", (5, 7)),
    "law": ("经济法", (5, 7)),
    "strategy": ("战略", (5, 6)),
    "finance": ("财管", (5, 8)),
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def stats(text: str) -> dict:
    compact = re.sub(r"\s", "", text)
    cjk = sum("\u4e00" <= c <= "\u9fff" for c in compact)
    replacement = text.count("\ufffd")
    # A substantial replacement-character share or too few Han characters is a
    # conservative warning, not a language-quality certification.
    return {"chars": len(compact), "cjk": cjk, "replacement": replacement,
            "replacementRatio": round(replacement / max(1, len(compact)), 4),
            "quality": "low-text" if cjk < 50 or replacement / max(1, len(compact)) > .15 else "ocr"}


def write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temp.replace(path)


def extract(source: Path, private: Path, evidence: Path) -> None:
    private.mkdir(parents=True, exist_ok=True)
    render_dir = evidence / "toc"
    render_dir.mkdir(parents=True, exist_ok=True)
    reports = []
    for book_id, (name, (first_toc, last_toc)) in BOOKS.items():
        pdf_path = (source / f"2026年注会-{name}教材.pdf").resolve(strict=True)
        digest = sha256(pdf_path)
        doc = pdfium.PdfDocument(str(pdf_path))
        pages, qualities = [], []
        for i in range(len(doc)):
            page = doc[i]
            text_page = page.get_textpage()
            text = text_page.get_text_range()
            quality = stats(text)
            pages.append({"page": i + 1, "text": text, "quality": quality["quality"]})
            qualities.append(quality)
            if i + 1 in (2, *range(first_toc, last_toc + 1)):
                bitmap = page.render(scale=1.75)
                bitmap.to_pil().save(render_dir / f"{book_id}-{i+1:03d}.png")
                bitmap.close()
            text_page.close()
            page.close()
        write_json(private / f"{book_id}.pages.json", {"bookId": book_id, "sha256": digest, "pages": pages})
        low = [i+1 for i, q in enumerate(qualities) if q["quality"] == "low-text"]
        blank = [i+1 for i, q in enumerate(qualities) if not q["chars"]]
        reports.append({"id": book_id, "sourcePath": str(pdf_path), "sha256": digest,
                        "pages": len(pages), "tocPdfPages": [first_toc,last_toc],
                        "totalCharacters": sum(q["chars"] for q in qualities),
                        "totalCjk": sum(q["cjk"] for q in qualities),
                        "totalReplacementCharacters": sum(q["replacement"] for q in qualities),
                        "medianCjkPerPage": statistics.median(q["cjk"] for q in qualities),
                        "lowTextPages": low, "emptyPages": blank,
                        "samples": [{"page": i+1, **qualities[i]} for i in sorted({0, len(doc)//2, len(doc)-1})]})
        print(f"{book_id}: pages={len(pages)} low-text={len(low)} empty={len(blank)}", flush=True)
        doc.close()
    manifest = {"version": "CN-CPA-TEXTBOOKS-2026-v1", "totalPages": sum(b["pages"] for b in reports),
                "qualityDefinition": "ocr is the embedded uncorrected text layer, not professional proofreading; low-text means fewer than 50 Han characters or more than 15% replacement characters after whitespace removal.",
                "tocVerification": "renders exist for stated ranges; human review status is recorded in catalog and evidence, not inferred from rendering",
                "books": reports}
    write_json(private / "manifest.json", manifest)
    write_json(evidence / "extraction-report.json", manifest)
    print(f"total pages={manifest['totalPages']}", flush=True)


def build_knowledge(catalog_path: Path, private: Path, evidence: Path) -> None:
    """Build private, page-bounded source chunks; never create vectors or call a model."""
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    manifest_path = private / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    destination = private / "knowledge-records.jsonl"
    temp = destination.with_suffix(".jsonl.tmp")

    def chunks(text: str):
        pos = 0
        while pos < len(text):
            if len(text) - pos <= 1000:
                yield pos, len(text)
                break
            stop = pos + 1000
            window = text[pos + 600:stop]
            boundaries = [m.end() + pos + 600 for m in re.finditer(r"(?:[。！？；]\s*\n|\n\s*\n|[。！？；])", window)]
            if boundaries:
                end = boundaries[-1]
            else:
                split = text.rfind("\n", pos + 600, stop)
                end = split + 1 if split >= pos + 600 else stop
            yield pos, end
            pos = end

    def kind(text: str) -> str:
        if sum(1 for line in text.splitlines() if len(re.findall(r"\d", line)) >= 6) >= 3:
            return "table-candidate"
        if re.search(r"(?:[=＝]|[÷×±∑])", text) and re.search(r"\d", text):
            return "formula-candidate"
        return "text"

    counts, per_book, digest = collections.Counter(), {}, hashlib.sha256()
    with temp.open("wb") as output:
        for book in catalog["books"]:
            source = json.loads((private / (book["id"] + ".pages.json")).read_text(encoding="utf-8"))
            if source["sha256"] != book["sha256"] or len(source["pages"]) != book["pages"]:
                raise ValueError("Source mismatch: " + book["id"])
            count, nonempty = 0, 0
            for page in source["pages"]:
                text, pdf_page = page["text"], page["page"]
                if not text.strip():
                    continue
                nonempty += 1
                chapter = next((c for c in book["chapters"] if c["startPage"] <= pdf_page <= c["endPage"]), None)
                # Section labels from the source OCR were not independently
                # reviewed across all pages; omit them instead of inventing IDs.
                section_title = None
                for start, end in chunks(text):
                    body = text[start:end]
                    if not body.strip():
                        continue
                    chapter_start = bool(chapter and pdf_page == chapter["startPage"])
                    printed_status = ("toc-start-checked" if chapter["verification"] == "toc-and-page-checked" else "toc-start-estimated") if chapter_start else "unknown"
                    record = {
                        "id": hashlib.sha256(f"{book['sha256']}:{pdf_page}:{start}:{end}".encode()).hexdigest(),
                        "bookId": book["id"], "subject": book["subject"], "year": 2026, "stage": "professional",
                        "chapterId": chapter["id"] if chapter else None, "pdfPage": pdf_page,
                        "printedPage": chapter["printedStart"] if chapter_start else None, "printedPageStatus": printed_status,
                        "sectionTitle": section_title, "startOffset": start, "endOffset": end, "text": body,
                        "sourceSha256": book["sha256"], "quality": "ocr-unreviewed", "pageTextQuality": page["quality"],
                        "reviewStatus": "extracted-unreviewed", "rightsScope": "local-private-only", "kind": kind(body),
                    }
                    encoded = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
                    output.write(encoded)
                    digest.update(encoded)
                    count += 1
                    counts[record["kind"]] += 1
            per_book[book["id"]] = {"records": count, "nonemptyPages": nonempty, "pages": book["pages"]}
            print(f"{book['id']}: records={count} nonempty-pages={nonempty}", flush=True)
    temp.replace(destination)
    manifest["knowledgeRecords"] = {
        "file": "knowledge-records.jsonl", "sha256": digest.hexdigest(), "count": sum(counts.values()),
        "kinds": dict(counts), "perBook": per_book,
        "chunking": "per physical page; target 600-1000 text characters; preserve source offsets and paragraph/sentence boundaries where possible; short or empty pages remain short or unindexed",
        "printedPagePolicy": "Known only at checked or explicitly estimated chapter starts; null/unknown elsewhere to avoid fabricating labels across blank scan pages.",
        "classification": "Formula and table labels are heuristic candidates, not reviewed extraction.",
        "modelsCalled": False, "vectorDatabaseUsed": False,
    }
    write_json(manifest_path, manifest)
    write_json(evidence / "knowledge-report.json", manifest["knowledgeRecords"])
    print(f"knowledge records={sum(counts.values())} sha256={digest.hexdigest()}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-dir", type=Path, required=True)
    parser.add_argument("--private-output-dir", type=Path, required=True)
    parser.add_argument("--evidence-dir", type=Path, required=True)
    parser.add_argument("--knowledge-catalog", type=Path, help="Explicit local chapter metadata JSON, for private knowledge records")
    parser.add_argument("--knowledge-only", action="store_true", help="Use already extracted pages; do not rewrite them or re-render PDFs")
    args = parser.parse_args()
    source = args.source_dir.resolve(strict=True)
    private = args.private_output_dir.resolve()
    evidence = args.evidence_dir.resolve()
    if source == private or source in private.parents or source == evidence or source in evidence.parents:
        raise ValueError("Output directories must be outside the source PDF directory")
    if args.knowledge_only and not args.knowledge_catalog:
        raise ValueError("--knowledge-only requires --knowledge-catalog")
    if not args.knowledge_only:
        extract(source, private, evidence)
    if args.knowledge_catalog:
        build_knowledge(args.knowledge_catalog.resolve(strict=True), private, evidence)


if __name__ == "__main__":
    main()
