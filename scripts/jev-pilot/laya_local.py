"""Offline Laya v1 three-choice trial on the fixed public jev-cpa-v1 inputs.

From the repository root, first freeze inputs with --preflight, then infer with
--output. All output paths must be inside the task directory; files are never
overwritten. The model is the publisher's pinned multilingual checkpoint.
"""
from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import math
import os
import platform
import shutil
import socket
import sys
import time
from pathlib import Path

PROCESS_START = time.perf_counter()
sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
TASK = ROOT / "work" / "tasks" / "duli-jev-pilot-20261122" / "laya-local"
CACHE = TASK / "cache"
CASES = ROOT / "data" / "evals" / "jev-cpa-v1" / "cases.json"
SOURCES = ROOT / "data" / "evals" / "jev-cpa-v1" / "sources.json"
MANIFEST = TASK / "input-manifest.json"
MODEL = "convaiinnovations/laya-multilingual"
REVISION = "7888aeecb5e80bfde9952292c18de28e974eabc4"
MODEL_SHA256 = "9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204"
TOKENIZER_SHA256 = "609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f"
BLOBS = {
    "config.json": "7b4305a11f6d6936882e99492abe8e34d8ae6e3a",
    "encoder/config.json": "0de0e2d30638873790cf962def52e2acf4db3eef",
    "rl_agent_config.json": "00e35f88bb731bb9126a914666ab1cdac8a204c8",
    "tokenizer/tokenizer_config.json": "eea1ed61121530d74c1722dc2aab6ec917a75909",
}
# Freeze this question and insertion order before making any model predictions.
QUESTION = {
    "type": "choice",
    "instructions": "仅依据资料和题设，判断待判断主张是否成立；信息不足时不得补充假设。",
    "criteria": {
        "supported": "资料和题设足以支持该主张。",
        "contradicted": "资料和题设足以表明该主张不成立。",
        "not_stated": "资料和题设不足以确定该主张是否成立。",
    },
}
QUESTIONS = {"verdict": QUESTION}
LABELS = tuple(QUESTION["criteria"])


def sha_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def check_public_artifacts(include_model: bool) -> None:
    for name, expected in BLOBS.items():
        data = (CACHE / name).read_bytes()
        actual = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        if actual != expected:
            raise ValueError(f"Publisher git blob mismatch: {name}")
    if sha_file(CACHE / "tokenizer" / "tokenizer.json") != TOKENIZER_SHA256:
        raise ValueError("Publisher tokenizer SHA-256 mismatch")
    if include_model and sha_file(CACHE / "model.safetensors") != MODEL_SHA256:
        raise ValueError("Publisher model SHA-256 mismatch")


def task_output(raw: str) -> Path:
    output = Path(raw).resolve()
    if not output.is_relative_to(TASK.resolve()) or output == TASK.resolve():
        raise ValueError("Output must be a new file within the local Laya task directory")
    if output.exists() or not output.parent.is_dir():
        raise ValueError("Output already exists or its parent directory is missing")
    return output


def write_new(path: Path, value: object) -> None:
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")


def runtime_checkpoint() -> Path:
    """Give the SDK its own config copy; it rewrites tokenizer_config on load."""
    runtime = TASK / "runtime"
    for name in ("config.json", "encoder/config.json", "rl_agent_config.json",
                 "tokenizer/tokenizer_config.json", "tokenizer/tokenizer.json", "model.safetensors"):
        source = CACHE / name
        target = runtime / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            if name in ("tokenizer/tokenizer.json", "model.safetensors"):
                try:
                    os.link(source, target)
                except OSError:
                    shutil.copyfile(source, target)
            else:
                shutil.copyfile(source, target)
    return runtime


def make_inputs():
    case_bytes = CASES.read_bytes()
    source_bytes = SOURCES.read_bytes()
    case_doc = json.loads(case_bytes)
    source_doc = json.loads(source_bytes)
    if case_doc.get("version") != "jev-cpa-v1" or source_doc.get("version") != "jev-cpa-v1":
        raise ValueError("Unexpected public input version")
    cases = case_doc["cases"]
    sources = {item["id"]: item for item in source_doc["sources"]}
    if len(sources) != len(source_doc["sources"]) or len(cases) != 24 or len({c["id"] for c in cases}) != 24:
        raise ValueError("Unexpected number of cases or duplicate IDs")
    rows = []
    for case in cases:
        ids = case["passageIds"]
        if not ids or len(set(ids)) != len(ids):
            raise ValueError(f"Invalid passage IDs: {case['id']}")
        parts = []
        for source_id in ids:
            s = sources[source_id]
            parts.append(f"来源：{s['title']}；定位：{s['locator']}；发布日期：{s['documentDate']}；施行日期：{s['effectiveDate']}\n资料内容：{s['text']}")
        state = "\n".join(parts) + f"\n题设时点：{case['asOf']}\n题设：{case['question']}\n待判断主张：{case['claim']}"
        rows.append({"id": case["id"], "sourceIds": ids, "state": state})
    # An ordered option array is included because option order affects the checkpoint.
    fingerprint_data = {
        "rows": rows,
        "question": {"type": QUESTION["type"], "instructions": QUESTION["instructions"],
                     "orderedCriteria": list(QUESTION["criteria"].items())},
    }
    return rows, hashlib.sha256(case_bytes).hexdigest(), hashlib.sha256(source_bytes).hexdigest(), hashlib.sha256(canonical(fingerprint_data)).hexdigest()


def peak_working_set():
    if os.name != "nt":
        return None
    class Counters(ctypes.Structure):
        _fields_ = [("cb", ctypes.c_ulong), ("PageFaultCount", ctypes.c_ulong),
                    ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t)]
    stats = Counters()
    stats.cb = ctypes.sizeof(stats)
    ctypes.windll.kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    process = ctypes.windll.kernel32.GetCurrentProcess()
    ctypes.windll.psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong]
    if not ctypes.windll.psapi.GetProcessMemoryInfo(process, ctypes.byref(stats), stats.cb):
        return None
    return int(stats.PeakWorkingSetSize)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight", action="store_true", help="Freeze input manifest without loading weights")
    mode.add_argument("--output", help="New predictions JSON within the task directory")
    args = parser.parse_args()
    target = task_output(str(MANIFEST) if args.preflight else args.output)
    if not args.preflight and not MANIFEST.is_file():
        raise ValueError("Freeze --preflight before model inference")

    # Local cache only. Reject network connects even if a dependency tries one.
    os.environ["HF_HOME"] = str(TASK / "hf-cache")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["USE_TF"] = "0"
    os.environ["TEMP"] = str(TASK / "tmp")
    os.environ["TMP"] = str(TASK / "tmp")
    def deny_network(*_args, **_kwargs):
        raise OSError("Network disabled for this local inference process")
    socket.socket.connect = deny_network
    socket.create_connection = deny_network
    sys.path.insert(0, str(TASK / "deps"))

    import laya
    import torch
    import transformers
    # An incompatible globally installed torchaudio cannot load its native DLL.
    # This is text-only inference; suppress just that optional feature in this
    # process without changing the user's Python installation.
    transformers.utils.is_torchaudio_available = lambda: False
    transformers.utils.import_utils.is_torchaudio_available = lambda: False
    from laya.common import build_sequence, render_options
    from transformers import AutoTokenizer

    check_public_artifacts(include_model=not args.preflight)
    config = json.loads((CACHE / "rl_agent_config.json").read_text(encoding="utf-8"))
    if config["max_len"] != 1024 or config["head_max_len"] != 256 or config["temperature"] != [1.0, 1.0, 1.0] or config["temperature_by_options"]:
        raise ValueError("Unexpected model budgets or supplied temperatures")
    rows, case_hash, source_hash, fingerprint = make_inputs()
    tok = AutoTokenizer.from_pretrained(str(CACHE / "tokenizer"), local_files_only=True)
    internal = laya.Agent._to_internal(QUESTION)
    options = render_options(internal)
    option_lengths = [len(tok(" " + text, add_special_tokens=False, truncation=False)["input_ids"]) for text in options]
    instructions_len = len(tok("choice question: " + QUESTION["instructions"], add_special_tokens=False, truncation=False)["input_ids"])
    if max(option_lengths) > 48 or instructions_len > max(8, 256 - sum(length + 1 for length in option_lengths)):
        raise ValueError("Question or options would be truncated by the official head budget")

    preflight = []
    for row in rows:
        ids, markers, options_stats, state_stats = build_sequence(tok, row["state"], internal, 1024, 256,
                                                                   return_stats=True, return_truncation_stats=True)
        if state_stats["truncated"] or len(markers) != 3 or options_stats["options_distinct"] != 3 or options_stats["tokens_per_option"] is not None:
            raise ValueError(f"Official token budget would truncate or merge content for {row['id']}")
        preflight.append({"id": row["id"], "sourceIds": row["sourceIds"], "inputTokens": len(ids),
                          "stateTokens": state_stats["state_tokens"], "stateTokensDropped": state_stats["state_tokens_dropped"],
                          "truncated": False})
    manifest = {
        "version": "laya-local-choice-v1", "model": MODEL, "revision": REVISION,
        "caseFileSha256": case_hash, "sourceFileSha256": source_hash, "inputFingerprint": fingerprint,
        "inputFingerprintDefinition": "SHA-256 of UTF-8 JSON with sorted keys and no spaces for {rows:[{id,sourceIds,state}],question:{type,instructions,orderedCriteria:[[label,description],...]}}; arrays retain original order",
        "question": QUESTION, "optionOrder": list(LABELS), "optionTokenLengths": option_lengths,
        "inputTemplate": "For each passage: 来源/定位/发布日期/施行日期 and 资料内容; append 题设时点, 题设 and 待判断主张. Fields are newline-separated as implemented in make_inputs.",
        "maxInputTokens": 1024, "headMaxTokens": 256, "items": preflight,
    }
    if args.preflight:
        write_new(target, manifest)
        print(f"Frozen input manifest: {len(rows)} rows; fingerprint {fingerprint}", flush=True)
        return
    frozen = json.loads(MANIFEST.read_text(encoding="utf-8"))
    if frozen != manifest:
        raise ValueError("Public inputs, prompt, option order or tokenizer changed after the frozen manifest")

    runtime = runtime_checkpoint()
    started = time.perf_counter()
    agent = laya.Agent(str(runtime), device="cpu", backend="eager", expected_sha256={"model.safetensors": MODEL_SHA256, "tokenizer/tokenizer.json": TOKENIZER_SHA256})
    load_ms = (time.perf_counter() - started) * 1000
    ready_ms = (time.perf_counter() - PROCESS_START) * 1000
    items = []
    for row, prepared in zip(rows, preflight):
        started = time.perf_counter()
        result = agent.predict(row["state"], QUESTIONS)
        latency = (time.perf_counter() - started) * 1000
        answer = result["answers"]["verdict"]
        usage = result["usage"]
        probabilities = answer["probabilities"]
        if tuple(probabilities) != LABELS or answer["choice"] not in LABELS:
            raise ValueError(f"Unexpected official Choice label order for {row['id']}")
        if any(not math.isfinite(float(p)) or not 0 <= p <= 1 for p in probabilities.values()) or abs(sum(probabilities.values()) - 1) > 0.0002:
            raise ValueError(f"Invalid official Choice scores for {row['id']}")
        if usage["truncated"] or usage["input_tokens"] != prepared["inputTokens"]:
            raise ValueError(f"Actual SDK token accounting disagrees with preflight for {row['id']}")
        item = {
            "id": row["id"], "choice": answer["choice"], "probabilities": probabilities,
            "latencyMs": round(latency, 3), "inputTokens": usage["input_tokens"],
            "stateTokens": usage["state_tokens"], "stateTokensDropped": usage["state_tokens_dropped"],
            "truncated": usage["truncated"], "sourceIds": row["sourceIds"],
            "answerConfidence": answer.get("answer_confidence"), "confidence": answer.get("confidence"),
        }
        for key in ("action", "abstain", "route", "prediction_set", "unbound"):
            if key in answer:
                item[key] = answer[key]
        items.append(item)
        print(f"{row['id']}: {answer['choice']}; {usage['input_tokens']} tokens; {latency:.0f} ms", flush=True)

    output = {
        "method": "laya-local", "model": MODEL, "revision": REVISION, "modelSha256": MODEL_SHA256,
        "tokenizerSha256": TOKENIZER_SHA256, "caseFileSha256": case_hash, "sourceFileSha256": source_hash,
        "inputFingerprint": fingerprint, "inputFingerprintDefinition": manifest["inputFingerprintDefinition"],
        "inputManifestSha256": sha_file(MANIFEST), "runnerSha256": sha_file(Path(__file__)),
        "question": QUESTION, "optionOrder": list(LABELS), "maxInputTokens": 1024, "headMaxTokens": 256,
        "choicePolicy": "Official v1 Choice argmax with publisher temperature 1.0; no threshold tuning or recalibration",
        "probabilityNote": "Official SDK softmax scores rounded to 4 decimals; publisher reports this checkpoint is uncalibrated and often overconfident.",
        "latencyDefinition": "Per-case official agent.predict elapsed time, including tokenization, excluding model load and preflight.",
        "execution": {
            "backend": "official Laya PyTorch eager", "device": "cpu", "quantized": False,
            "torch": torch.__version__, "laya": laya.__version__, "transformers": transformers.__version__,
            "optionalDependencyWorkaround": "In-process Transformers torchaudio detection disabled for text-only inference because the host torchaudio native library failed to load; no global package changed.",
            "python": platform.python_version(), "platform": platform.platform(), "processor": platform.processor(),
            "logicalCpus": os.cpu_count(), "torchThreads": torch.get_num_threads(),
            "modelParameterDtypes": sorted({str(parameter.dtype) for parameter in agent.model.parameters()}),
            "agentFirstLoadMs": round(load_ms, 3), "processToAgentReadyMs": round(ready_ms, 3),
            "loadTimingNote": "First Agent construction in this process; model hash verification has already read the file, so the OS disk cache is warm; excludes preflight and package imports.",
            "peakProcessWorkingSetBytes": peak_working_set(),
        },
        "items": items,
    }
    write_new(target, output)
    print(f"Wrote {len(items)} predictions to {target}", flush=True)


if __name__ == "__main__":
    main()
