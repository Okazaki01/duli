"""Create deterministic R3 parser-adversarial XLSX/PPTX fixtures.

The inputs are synthetic XML/media payloads intended for rejection-path tests;
they are not represented as ordinary valid Office documents.
"""
from __future__ import annotations

import copy
import hashlib
import json
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path


BASE = Path(__file__).resolve().parents[2]
FIXTURES = BASE / "work" / "tasks" / "duli-p1311-r3" / "tmp" / "fixtures"
LOGS = BASE / "work" / "tasks" / "duli-p1311-r3" / "logs"
XLSX_SOURCE = FIXTURES / "study-multisheet-formulas.xlsx"
PPTX_SOURCE = FIXTURES / "study-rich-audio.pptx"
BASE_MANIFEST = FIXTURES / "manifest.json"
XLSX_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
PPT_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
ADV_NS = "urn:duli:r3:synthetic-adversarial"
SLIDE_REL_TYPE = REL_NS + "/slide"
NOTES_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"

OUTPUTS = {
    "cell_text": FIXTURES / "adversarial-cell-text-limit.xlsx",
    "xml_depth": FIXTURES / "adversarial-xml-depth.xlsx",
    "xml_names": FIXTURES / "adversarial-xml-name-budget.xlsx",
    "hidden_audio": FIXTURES / "adversarial-hidden-audio.pptx",
    "slide_reference_type": FIXTURES / "adversarial-slide-reference-type.pptx",
}
MANIFEST = FIXTURES / "adversarial-manifest.json"
VALIDATION_LOG = LOGS / "fixture-adversarial-validation.log"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def file_sha(path: Path) -> str:
    return sha256(path.read_bytes())


def serialize(root: ET.Element, default_ns: str, prefixes: dict[str, str] | None = None) -> bytes:
    ET.register_namespace("", default_ns)
    for prefix, uri in (prefixes or {}).items():
        ET.register_namespace(prefix, uri)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def mutate_zip(
    source: Path,
    target: Path,
    replacements: dict[str, bytes],
    additions: dict[str, bytes] | None = None,
    stored_parts: set[str] | None = None,
) -> None:
    additions = additions or {}
    stored_parts = stored_parts or set()
    with zipfile.ZipFile(source, "r") as src, zipfile.ZipFile(
        target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6
    ) as dst:
        source_names = set(src.namelist())
        if source_names.intersection(additions):
            raise FileExistsError("Addition collides with source ZIP part")
        for info in src.infolist():
            data = replacements.get(info.filename, src.read(info.filename))
            new_info = copy.copy(info)
            if info.filename in stored_parts:
                new_info.compress_type = zipfile.ZIP_STORED
            dst.writestr(new_info, data)
        for name, data in additions.items():
            dst.writestr(name, data, compress_type=zipfile.ZIP_DEFLATED)


def xlsx_xml(source: Path) -> bytes:
    with zipfile.ZipFile(source, "r") as archive:
        root = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    sheet_data = root.find(f"{{{XLSX_NS}}}sheetData")
    if sheet_data is None:
        raise ValueError("Source XLSX has no sheetData")
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def rich_text_cell() -> bytes:
    root = ET.fromstring(xlsx_xml(XLSX_SOURCE))
    sheet_data = root.find(f"{{{XLSX_NS}}}sheetData")
    assert sheet_data is not None
    sheet_data.clear()
    row = ET.SubElement(sheet_data, f"{{{XLSX_NS}}}row", {"r": "1"})
    cell = ET.SubElement(row, f"{{{XLSX_NS}}}c", {"r": "A1", "t": "inlineStr"})
    inline = ET.SubElement(cell, f"{{{XLSX_NS}}}is")
    for _ in range(3_000):
        run = ET.SubElement(inline, f"{{{XLSX_NS}}}r")
        text = ET.SubElement(run, f"{{{XLSX_NS}}}t")
        text.text = "A" * 2_048
    return serialize(root, XLSX_NS)


def append_ext_payload(root: ET.Element, payload: ET.Element) -> None:
    sheet_data = root.find(f"{{{XLSX_NS}}}sheetData")
    if sheet_data is None:
        raise ValueError("Source XLSX has no sheetData")
    extension_list = ET.Element(f"{{{XLSX_NS}}}extLst")
    extension = ET.SubElement(extension_list, f"{{{XLSX_NS}}}ext", {"uri": ADV_NS})
    extension.append(payload)
    root.insert(list(root).index(sheet_data) + 1, extension_list)


def depth_payload() -> bytes:
    root = ET.fromstring(xlsx_xml(XLSX_SOURCE))
    sheet_data = root.find(f"{{{XLSX_NS}}}sheetData")
    if sheet_data is None:
        raise ValueError("Source XLSX has no sheetData")
    xml = serialize(root, XLSX_NS)
    marker = b"</sheetData>"
    position = xml.find(marker)
    if position < 0:
        raise ValueError("Serialized worksheet has no sheetData closing tag")
    position += len(marker)
    payload = (
        f'<extLst xmlns="{XLSX_NS}"><ext uri="{ADV_NS}">'
        f'<adv:payload xmlns:adv="{ADV_NS}">'
    ).encode("utf-8")
    payload += b"<adv:x>" * 1_000 + b"</adv:x>" * 1_000
    payload += b"</adv:payload></ext></extLst>"
    return xml[:position] + payload + xml[position:]


def names_payload() -> bytes:
    root = ET.fromstring(xlsx_xml(XLSX_SOURCE))
    outer = ET.Element(f"{{{ADV_NS}}}payload")
    # The ext payload wrapper contributes one distinct name; add 599 more so
    # the synthetic extension uses exactly 600 distinct element names.
    for index in range(599):
        child = ET.SubElement(outer, f"{{{ADV_NS}}}n{index:x}")
        child.text = "x"
    append_ext_payload(root, outer)
    return serialize(root, XLSX_NS, {"adv": ADV_NS})


def make_hidden_audio() -> tuple[bytes, dict]:
    with zipfile.ZipFile(PPTX_SOURCE, "r") as archive:
        slide_parts = sorted(
            (name for name in archive.namelist() if name.startswith("ppt/slides/slide") and name.endswith(".xml")),
            key=lambda name: int(name.rsplit("slide", 1)[1][:-4]),
        )
        slide = ET.fromstring(archive.read(slide_parts[0]))
        original = {name: archive.read(name) for name in slide_parts}
    slide.set("show", "false")
    hidden_xml = serialize(slide, PPT_NS, {"a": DRAWING_NS, "r": REL_NS, "p": PPT_NS})
    audio_reference = slide.find(f".//{{{PPT_NS}}}nvPr/{{{DRAWING_NS}}}audioFile")
    if audio_reference is None:
        raise ValueError("Audio source slide has no a:audioFile reference")
    return hidden_xml, {"slide_parts": slide_parts, "original_slides": original, "hidden_slide": slide_parts[0]}


def make_bad_slide_reference() -> tuple[dict[str, bytes], dict[str, bytes]]:
    replacements: dict[str, bytes] = {}
    additions: dict[str, bytes] = {}
    rel_path = "ppt/_rels/presentation.xml.rels"
    with zipfile.ZipFile(PPTX_SOURCE, "r") as archive:
        rels = ET.fromstring(archive.read(rel_path))
        types = ET.fromstring(archive.read("[Content_Types].xml"))
    slide_relation = next((rel for rel in rels if rel.get("Type") == SLIDE_REL_TYPE), None)
    if slide_relation is None:
        raise ValueError("Presentation has no slide relation")
    slide_relation.set("Target", "notesSlides/adversarial-notes.xml")
    replacements[rel_path] = serialize(rels, PKG_REL_NS)
    if any(
        child.tag == f"{{{CONTENT_TYPES_NS}}}Override"
        and child.get("PartName") == "/ppt/notesSlides/adversarial-notes.xml"
        for child in types
    ):
        raise ValueError("Unexpected existing adversarial notes content type")
    ET.SubElement(
        types,
        f"{{{CONTENT_TYPES_NS}}}Override",
        {"PartName": "/ppt/notesSlides/adversarial-notes.xml", "ContentType": NOTES_CONTENT_TYPE},
    )
    replacements["[Content_Types].xml"] = serialize(types, CONTENT_TYPES_NS)
    notes = ET.Element(f"{{{PPT_NS}}}notes")
    additions["ppt/notesSlides/adversarial-notes.xml"] = serialize(notes, PPT_NS, {"p": PPT_NS})
    return replacements, additions


def check_xml_parts(path: Path) -> int:
    count = 0
    with zipfile.ZipFile(path, "r") as archive:
        for name in archive.namelist():
            if name.endswith((".xml", ".rels")):
                ET.fromstring(archive.read(name))
                count += 1
    return count


def zip_crc(path: Path) -> None:
    with zipfile.ZipFile(path, "r") as archive:
        bad = archive.testzip()
        if bad is not None:
            raise ValueError(f"ZIP CRC failure {path.name}:{bad}")


def hash_member(path: Path, member: str) -> str:
    with zipfile.ZipFile(path, "r") as archive:
        return sha256(archive.read(member))


def main() -> None:
    targets = (*OUTPUTS.values(), MANIFEST, VALIDATION_LOG)
    existing = [str(path) for path in targets if path.exists()]
    if existing:
        raise FileExistsError("Refusing to overwrite existing target(s): " + ", ".join(existing))
    for path in (XLSX_SOURCE, PPTX_SOURCE, BASE_MANIFEST):
        if not path.is_file():
            raise FileNotFoundError(path)
    LOGS.mkdir(parents=True, exist_ok=True)

    original_hashes = {path.name: file_sha(path) for path in (XLSX_SOURCE, PPTX_SOURCE, BASE_MANIFEST)}
    with zipfile.ZipFile(XLSX_SOURCE) as xlsx:
        rich = rich_text_cell()
        mutate_zip(XLSX_SOURCE, OUTPUTS["cell_text"], {"xl/worksheets/sheet1.xml": rich}, stored_parts={"xl/worksheets/sheet1.xml"})
        mutate_zip(XLSX_SOURCE, OUTPUTS["xml_depth"], {"xl/worksheets/sheet1.xml": depth_payload()})
        mutate_zip(XLSX_SOURCE, OUTPUTS["xml_names"], {"xl/worksheets/sheet1.xml": names_payload()})

    hidden_xml, hidden_info = make_hidden_audio()
    mutate_zip(PPTX_SOURCE, OUTPUTS["hidden_audio"], {hidden_info["hidden_slide"]: hidden_xml})
    slide_replacements, slide_additions = make_bad_slide_reference()
    mutate_zip(PPTX_SOURCE, OUTPUTS["slide_reference_type"], slide_replacements, slide_additions)

    expected = {
        "adversarial-cell-text-limit.xlsx": "CELL_TEXT_LIMIT",
        "adversarial-xml-depth.xlsx": "SHARED_XML_DEPTH",
        "adversarial-xml-name-budget.xlsx": "XML_NAME_BUDGET",
        "adversarial-hidden-audio.pptx": "7 visible slides; hidden slide audio excluded from visible media inventory",
        "adversarial-slide-reference-type.pptx": "SLIDE_REFERENCE/TYPE",
    }
    records = []
    checks: dict[str, dict] = {}
    for path in OUTPUTS.values():
        zip_crc(path)
        xml_count = check_xml_parts(path)
        with zipfile.ZipFile(path, "r") as archive:
            worksheet_compression = None
            if path.suffix == ".xlsx":
                worksheet_compression = archive.getinfo("xl/worksheets/sheet1.xml").compress_type
        if path.name == "adversarial-cell-text-limit.xlsx":
            if worksheet_compression != zipfile.ZIP_STORED:
                raise ValueError("Rich-text worksheet is not ZIP_STORED")
            with zipfile.ZipFile(path) as archive:
                root = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
                texts = root.findall(f".//{{{XLSX_NS}}}is/{{{XLSX_NS}}}r/{{{XLSX_NS}}}t")
                if len(texts) != 3_000 or any(len(item.text or "") != 2_048 for item in texts):
                    raise ValueError("Cell text-limit payload has wrong run count or text length")
        elif path.name == "adversarial-xml-depth.xlsx":
            with zipfile.ZipFile(path) as archive:
                root = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
            nodes = list(root.iter())
            depths = {id(root): 0}
            maximum = 0
            for parent in nodes:
                parent_depth = depths[id(parent)]
                for child in list(parent):
                    depths[id(child)] = parent_depth + 1
                    maximum = max(maximum, parent_depth + 1)
            if maximum < 1_000:
                raise ValueError(f"XML depth fixture is too shallow: {maximum}")
            checks[path.name] = {"xml_depth": maximum}
        elif path.name == "adversarial-xml-name-budget.xlsx":
            with zipfile.ZipFile(path) as archive:
                root = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
            distinct = {node.tag for node in root.iter() if node.tag.startswith(f"{{{ADV_NS}}}")}
            if len(distinct) != 600:
                raise ValueError(f"XML name fixture has {len(distinct)} synthetic names, expected 600 including payload")
            checks[path.name] = {"distinct_synthetic_names": len(distinct)}
        elif path.name == "adversarial-hidden-audio.pptx":
            with zipfile.ZipFile(path) as archive:
                slide_parts = hidden_info["slide_parts"]
                hidden = ET.fromstring(archive.read(hidden_info["hidden_slide"]))
                if hidden.get("show") != "false":
                    raise ValueError("Audio slide is not hidden")
                for slide_part in slide_parts[1:]:
                    if archive.read(slide_part) != hidden_info["original_slides"][slide_part]:
                        raise ValueError(f"Visible slide changed unexpectedly: {slide_part}")
                visible_audio = 0
                visible_count = 0
                for slide_part in slide_parts:
                    item = ET.fromstring(archive.read(slide_part))
                    if item.get("show") != "false":
                        visible_count += 1
                        visible_audio += len(item.findall(f".//{{{PPT_NS}}}nvPr/{{{DRAWING_NS}}}audioFile"))
                if visible_count != 7 or visible_audio != 0:
                    raise ValueError(f"Hidden audio inventory mismatch: visible={visible_count}, audio={visible_audio}")
            checks[path.name] = {"visible_slides": visible_count, "hidden_slide_audio_references": 1, "visible_audio_references": visible_audio}
        elif path.name == "adversarial-slide-reference-type.pptx":
            with zipfile.ZipFile(path) as archive:
                rels = ET.fromstring(archive.read("ppt/_rels/presentation.xml.rels"))
                relation = next((rel for rel in rels if rel.get("Type") == SLIDE_REL_TYPE and rel.get("Target") == "notesSlides/adversarial-notes.xml"), None)
                notes = ET.fromstring(archive.read("ppt/notesSlides/adversarial-notes.xml"))
                if relation is None or notes.tag != f"{{{PPT_NS}}}notes":
                    raise ValueError("Adversarial slide reference/notes part mismatch")
            checks[path.name] = {"relationship_type": SLIDE_REL_TYPE, "target": "notesSlides/adversarial-notes.xml", "target_root": "p:notes"}
        checks.setdefault(path.name, {}).update({"zip_crc": "passed", "xml_parts_parseable": xml_count, "worksheet_compression": worksheet_compression})
        data = path.read_bytes()
        records.append({
            "filename": path.name,
            "file_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" if path.suffix == ".xlsx" else "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "size_bytes": len(data),
            "sha256": sha256(data),
            "synthetic": True,
            "synthetic_marking": "Synthetic adversarial parser input generated locally; contains no user data or executable malware.",
            "expected_outcome": expected[path.name],
            "checks": checks[path.name],
        })

    current_hashes = {path.name: file_sha(path) for path in (XLSX_SOURCE, PPTX_SOURCE, BASE_MANIFEST)}
    if current_hashes != original_hashes:
        raise ValueError("Original fixture or manifest hashes changed")

    manifest = {
        "schema_version": 1,
        "synthetic": True,
        "source_hashes_before": original_hashes,
        "source_hashes_after": current_hashes,
        "sources_unchanged": original_hashes == current_hashes,
        "fixtures": records,
    }
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    log = {
        "status": "passed",
        "command": f'python "{Path(__file__).as_posix()}"',
        "fixture_count": len(records),
        "fixtures": checks,
        "source_hashes_before": original_hashes,
        "source_hashes_after": current_hashes,
        "sources_unchanged": True,
        "manifest": str(MANIFEST),
    }
    VALIDATION_LOG.write_text(json.dumps(log, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": log["status"], "fixture_count": len(records), "manifest": str(MANIFEST), "validation_log": str(VALIDATION_LOG)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
