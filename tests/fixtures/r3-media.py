"""Add a small synthetic WAV resource to a copy of the R3 PPTX fixture."""
from __future__ import annotations

import hashlib
import io
import json
import math
import struct
import sys
import wave
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


BASE = Path(__file__).resolve().parents[2]
FIXTURES = BASE / "work" / "tasks" / "duli-p1311-r3" / "tmp" / "fixtures"
LOGS = BASE / "work" / "tasks" / "duli-p1311-r3" / "logs"
SOURCE = FIXTURES / "study-rich-multipage.pptx"
SOURCE_MANIFEST = FIXTURES / "manifest.json"
OUTPUT = FIXTURES / "study-rich-audio.pptx"
MEDIA_MANIFEST = FIXTURES / "media-manifest.json"
VALIDATION_LOG = LOGS / "fixture-media-validation.log"

P = "http://schemas.openxmlformats.org/presentationml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
REL_AUDIO = R + "/audio"
MEDIA_PART = "ppt/media/r3-tone.wav"
REL_ID = "rIdR3Tone"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_hash(path: Path) -> str:
    return sha256(path.read_bytes())


def make_wav() -> bytes:
    sample_rate = 8_000
    frames = sample_rate
    amplitude = 7_000
    pcm = bytearray()
    for index in range(frames):
        value = round(amplitude * math.sin(2 * math.pi * 440 * index / sample_rate))
        pcm.extend(struct.pack("<h", value))
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        audio.writeframes(pcm)
    return output.getvalue()


def serialize(root: ET.Element, default_namespace: str, prefixes: dict[str, str] | None = None) -> bytes:
    ET.register_namespace("", default_namespace)
    for prefix, uri in (prefixes or {}).items():
        ET.register_namespace(prefix, uri)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def main() -> None:
    targets = (OUTPUT, MEDIA_MANIFEST, VALIDATION_LOG)
    existing = [str(path) for path in targets if path.exists()]
    if existing:
        raise FileExistsError("Refusing to overwrite existing target(s): " + ", ".join(existing))
    if not SOURCE.is_file() or not SOURCE_MANIFEST.is_file():
        raise FileNotFoundError("Required original fixture or manifest is missing")

    LOGS.mkdir(parents=True, exist_ok=True)
    manifest_before = read_hash(SOURCE_MANIFEST)
    source_before = read_hash(SOURCE)
    original_entries: dict[str, bytes]
    with zipfile.ZipFile(SOURCE, "r") as source_zip:
        if MEDIA_PART in source_zip.namelist():
            raise FileExistsError("Source already contains the requested media part")
        original_entries = {name: source_zip.read(name) for name in source_zip.namelist()}

    audio_bytes = make_wav()
    relationships = ET.fromstring(original_entries["ppt/slides/_rels/slide1.xml.rels"])
    if any(item.get("Id") == REL_ID for item in relationships):
        raise ValueError("Audio relationship ID already exists")
    ET.SubElement(
        relationships,
        f"{{{PKG_REL}}}Relationship",
        {"Id": REL_ID, "Type": REL_AUDIO, "Target": "../media/r3-tone.wav"},
    )

    slide = ET.fromstring(original_entries["ppt/slides/slide1.xml"])
    nonvisual = slide.find(f".//{{{P}}}nvSpPr/{{{P}}}nvPr")
    if nonvisual is None:
        raise ValueError("Slide 1 has no shape p:nvPr to bind the audio reference")
    if nonvisual.find(f"{{{A}}}audioFile") is not None:
        raise ValueError("Slide 1 already has a linked audioFile")
    audio_reference = ET.Element(f"{{{A}}}audioFile", {f"{{{R}}}link": REL_ID})
    placeholder = nonvisual.find(f"{{{P}}}ph")
    if placeholder is None:
        nonvisual.insert(0, audio_reference)
    else:
        nonvisual.insert(list(nonvisual).index(placeholder) + 1, audio_reference)

    types = ET.fromstring(original_entries["[Content_Types].xml"])
    wav_declared = any(
        child.tag == f"{{{CONTENT_TYPES}}}Default" and child.get("Extension", "").lower() == "wav"
        for child in types
    )
    if not wav_declared:
        ET.SubElement(
            types,
            f"{{{CONTENT_TYPES}}}Default",
            {"Extension": "wav", "ContentType": "audio/wav"},
        )

    modified = {
        "[Content_Types].xml": serialize(types, CONTENT_TYPES),
        "ppt/slides/slide1.xml": serialize(slide, P, {"a": A, "p": P, "r": R}),
        "ppt/slides/_rels/slide1.xml.rels": serialize(relationships, PKG_REL),
        MEDIA_PART: audio_bytes,
    }
    with zipfile.ZipFile(OUTPUT, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as output_zip:
        for name, data in original_entries.items():
            output_zip.writestr(name, modified.get(name, data))
        output_zip.writestr(MEDIA_PART, audio_bytes)

    # Reopen and validate the package and its linked PCM media before writing
    # the separate manifest or success log.
    with zipfile.ZipFile(OUTPUT, "r") as result_zip:
        bad_member = result_zip.testzip()
        if bad_member is not None:
            raise ValueError(f"ZIP CRC failure in {bad_member}")
        media_bytes = result_zip.read(MEDIA_PART)
        slide_check = ET.fromstring(result_zip.read("ppt/slides/slide1.xml"))
        rels_check = ET.fromstring(result_zip.read("ppt/slides/_rels/slide1.xml.rels"))
        types_check = ET.fromstring(result_zip.read("[Content_Types].xml"))
        link = slide_check.find(f".//{{{P}}}nvPr/{{{A}}}audioFile")
        if link is None or link.get(f"{{{R}}}link") != REL_ID:
            raise ValueError("Slide 1 audioFile reference is missing or incorrect")
        relation = next((item for item in rels_check if item.get("Id") == REL_ID), None)
        if relation is None or relation.get("Type") != REL_AUDIO or relation.get("Target") != "../media/r3-tone.wav":
            raise ValueError("Slide 1 audio relationship is missing or incorrect")
        if not any(
            child.tag == f"{{{CONTENT_TYPES}}}Default"
            and child.get("Extension", "").lower() == "wav"
            and child.get("ContentType") == "audio/wav"
            for child in types_check
        ):
            raise ValueError("WAV content type declaration is missing")
        with wave.open(io.BytesIO(media_bytes), "rb") as audio:
            audio_info = {
                "channels": audio.getnchannels(),
                "sample_width_bytes": audio.getsampwidth(),
                "sample_rate_hz": audio.getframerate(),
                "frames": audio.getnframes(),
                "duration_seconds": audio.getnframes() / audio.getframerate(),
                "compression": audio.getcomptype(),
            }
        if audio_info != {
            "channels": 1,
            "sample_width_bytes": 2,
            "sample_rate_hz": 8_000,
            "frames": 8_000,
            "duration_seconds": 1.0,
            "compression": "NONE",
        }:
            raise ValueError(f"Unexpected WAV characteristics: {audio_info}")
        # Verify that only the required OPC parts differ from the original.
        for name, data in original_entries.items():
            if name not in modified and result_zip.read(name) != data:
                raise ValueError(f"Unexpected source part change: {name}")
        media_parts = [name for name in result_zip.namelist() if name.startswith("ppt/media/")]

    # python-pptx must still parse the eight-slide source deck and its existing
    # image, table, and chart content. It is used only as a structural reader.
    from pptx import Presentation

    presentation = Presentation(str(OUTPUT))
    slides = len(presentation.slides)
    has_image = any(shape.shape_type == 13 for slide_item in presentation.slides for shape in slide_item.shapes)
    has_table = any(shape.has_table for slide_item in presentation.slides for shape in slide_item.shapes)
    has_chart = any(shape.has_chart for slide_item in presentation.slides for shape in slide_item.shapes)
    if slides != 8 or not (has_image and has_table and has_chart):
        raise ValueError("python-pptx could not confirm original slide/image/table/chart content")

    source_after = read_hash(SOURCE)
    manifest_after = read_hash(SOURCE_MANIFEST)
    if source_before != source_after or manifest_before != manifest_after:
        raise ValueError("Original source PPTX or manifest changed during fixture generation")

    output_bytes = OUTPUT.read_bytes()
    media_manifest = {
        "schema_version": 1,
        "synthetic": True,
        "synthetic_marking": "Synthetic locally generated PCM tone; no user or third-party media.",
        "source": {
            "filename": SOURCE.name,
            "file_type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "sha256_before": source_before,
            "sha256_after": source_after,
        },
        "original_manifest_sha256_before": manifest_before,
        "original_manifest_sha256_after": manifest_after,
        "fixture": {
            "filename": OUTPUT.name,
            "file_type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "size_bytes": len(output_bytes),
            "sha256": sha256(output_bytes),
            "slide_count": slides,
        },
        "media": {
            "part_name": MEDIA_PART,
            "file_type": "audio/wav",
            "size_bytes": len(media_bytes),
            "sha256": sha256(media_bytes),
            "synthetic": True,
            "format_features": audio_info,
            "relationship": {"part": "ppt/slides/slide1.xml.rels", "type": REL_AUDIO, "target": "../media/r3-tone.wav", "id": REL_ID},
            "xml_reference": {"part": "ppt/slides/slide1.xml", "element": "a:audioFile", "attribute": "r:link", "value": REL_ID},
            "content_type": "audio/wav",
        },
        "preserved_content": {"slides": slides, "image_present": has_image, "table_present": has_table, "chart_present": has_chart, "media_parts": media_parts},
    }
    MEDIA_MANIFEST.write_text(json.dumps(media_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    log = {
        "status": "passed",
        "command": f'python "{Path(__file__).as_posix()}"',
        "source_pptx": str(SOURCE),
        "source_manifest": str(SOURCE_MANIFEST),
        "output_pptx": str(OUTPUT),
        "media_manifest": str(MEDIA_MANIFEST),
        "zip_crc": "passed",
        "wav_readback": audio_info,
        "xml": {"parseable": True, "audioFile_link": REL_ID, "relationship_type": REL_AUDIO, "target": "../media/r3-tone.wav", "content_type": "audio/wav"},
        "python_pptx": {"readable": True, "slides": slides, "image": has_image, "table": has_table, "chart": has_chart},
        "original_immutability": {"source_pptx_sha256_before": source_before, "source_pptx_sha256_after": source_after, "manifest_sha256_before": manifest_before, "manifest_sha256_after": manifest_after, "unchanged": source_before == source_after and manifest_before == manifest_after},
        "output_sha256": sha256(output_bytes),
    }
    VALIDATION_LOG.write_text(json.dumps(log, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": log["status"], "output": str(OUTPUT), "media_manifest": str(MEDIA_MANIFEST), "validation_log": str(VALIDATION_LOG), "wav": audio_info}, ensure_ascii=False))


if __name__ == "__main__":
    main()
