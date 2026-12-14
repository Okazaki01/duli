"""Offline, blind NLI control for the public jev-cpa-v1 pilot inputs.

The model and tokenizers must first be cached under the task directory. This
runner never opens gold.json or sends inference requests to a remote service.
From the repository root: python scripts/jev-pilot/local_nli.py --output
work/tasks/duli-jev-pilot-20261122/local-nli/predictions.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
TASK = ROOT / "work" / "tasks" / "duli-jev-pilot-20261122" / "local-nli"
CACHE = TASK / "cache"
CASES = ROOT / "data" / "evals" / "jev-cpa-v1" / "cases.json"
SOURCES = ROOT / "data" / "evals" / "jev-cpa-v1" / "sources.json"
MODEL = "MoritzLaurer/mDeBERTa-v3-base-mnli-xnli"
REVISION = "8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c"
MODEL_SHA256 = "27c39e884c14b03cf46cfc5485971b6db70ff330220d93dfe729c63fde43af0e"
TOKENIZER_SHA256 = "3aca3ce69a0a35aeb144a52c4f1d41c4246b8785f8f398315cc8fb6b24057810"
CONFIG_SHA256 = "4e4430c95100d613df80fa01276f231931e1b535557cf62fbb3cc50323e50cca"
TOKENIZER_CONFIG_SHA256 = "df9fd3a4482cc4a866788244824573fab8e74dadd1609d4f0e5997f9e96921dc"
EXPECTED_LABELS = {"0": "entailment", "1": "neutral", "2": "contradiction"}
CHOICES = ("supported", "not_stated", "contradicted")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def canonical(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def checked_file(path: Path, expected: str) -> None:
    actual = sha256_file(path)
    if actual != expected:
        raise ValueError(f"Cached {path.name} SHA-256 mismatch: {actual}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, help="New JSON result file inside the local-nli task directory")
    args = parser.parse_args()
    output = Path(args.output).resolve()
    if not output.is_relative_to(TASK.resolve()) or output == TASK.resolve():
        parser.error("--output must be a file inside the local-nli task directory")
    if output.exists():
        parser.error("--output already exists; choose a new file to preserve the earlier run")
    if not output.parent.is_dir():
        parser.error("--output parent directory must exist")

    sys.path.insert(0, str(TASK / "deps"))
    import numpy as np
    import onnxruntime as ort
    import tokenizers

    model_file = CACHE / "onnx" / "model_quantized.onnx"
    tokenizer_file = CACHE / "tokenizer.json"
    config_file = CACHE / "config.json"
    tokenizer_config_file = CACHE / "tokenizer_config.json"
    for path, digest in ((model_file, MODEL_SHA256), (tokenizer_file, TOKENIZER_SHA256),
                         (config_file, CONFIG_SHA256), (tokenizer_config_file, TOKENIZER_CONFIG_SHA256)):
        checked_file(path, digest)

    config = json.loads(config_file.read_text(encoding="utf-8"))
    tokenizer_config = json.loads(tokenizer_config_file.read_text(encoding="utf-8"))
    if config.get("id2label") != EXPECTED_LABELS or config.get("label2id") != {
        name: int(index) for index, name in EXPECTED_LABELS.items()
    }:
        raise ValueError("Model label mapping does not match the pinned configuration")
    max_tokens = config["max_position_embeddings"]
    if max_tokens != tokenizer_config["model_max_length"]:
        raise ValueError("Model and tokenizer maximum lengths disagree")

    cases_bytes = CASES.read_bytes()
    sources_bytes = SOURCES.read_bytes()
    cases_doc = json.loads(cases_bytes)
    sources_doc = json.loads(sources_bytes)
    if cases_doc.get("version") != "jev-cpa-v1" or sources_doc.get("version") != "jev-cpa-v1":
        raise ValueError("Unexpected public input version")
    cases = cases_doc["cases"]
    sources = sources_doc["sources"]
    by_id = {source["id"]: source for source in sources}
    if len(by_id) != len(sources) or len({case["id"] for case in cases}) != len(cases) or len(cases) != 24:
        raise ValueError("Duplicate source/case IDs or unexpected case count")

    tokenizer = tokenizers.Tokenizer.from_file(str(tokenizer_file))
    tokenizer.no_truncation()
    tokenizer.no_padding()
    prepared = []
    fingerprint_input = []
    for case in cases:
        ids = case["passageIds"]
        if not ids or len(set(ids)) != len(ids):
            raise ValueError(f"Invalid passage IDs for {case['id']}")
        passages = []
        for source_id in ids:
            source = by_id[source_id]
            passages.append(
                f"来源：{source['title']}；定位：{source['locator']}；"
                f"发布日期：{source['documentDate']}；施行日期：{source['effectiveDate']}\n"
                f"资料内容：{source['text']}"
            )
        premise = "\n".join(passages) + f"\n题设时点：{case['asOf']}\n题设：{case['question']}"
        hypothesis = case["claim"]
        encoded = tokenizer.encode(premise, hypothesis, add_special_tokens=True)
        count = len(encoded.ids)
        if count > max_tokens:
            raise ValueError(f"{case['id']} requires {count} tokens, exceeding {max_tokens}; no truncation was applied")
        fingerprint_input.append({"id": case["id"], "premise": premise, "hypothesis": hypothesis})
        prepared.append((case, premise, hypothesis, encoded,
                         len(tokenizer.encode(premise, add_special_tokens=False).ids),
                         len(tokenizer.encode(hypothesis, add_special_tokens=False).ids)))

    session = ort.InferenceSession(str(model_file), providers=["CPUExecutionProvider"])
    if session.get_providers() != ["CPUExecutionProvider"]:
        raise ValueError(f"Unexpected execution providers: {session.get_providers()}")
    names = {entry.name for entry in session.get_inputs()}
    if not names.issubset({"input_ids", "attention_mask", "token_type_ids"}) or "input_ids" not in names:
        raise ValueError(f"Unexpected model input names: {sorted(names)}")

    items = []
    for case, premise, hypothesis, encoded, premise_tokens, hypothesis_tokens in prepared:
        arrays = {
            "input_ids": np.array([encoded.ids], dtype=np.int64),
            "attention_mask": np.array([encoded.attention_mask], dtype=np.int64),
            "token_type_ids": np.array([encoded.type_ids], dtype=np.int64),
        }
        started = time.perf_counter()
        raw = session.run(None, {name: arrays[name] for name in names})
        latency_ms = (time.perf_counter() - started) * 1000
        logits = np.asarray(raw[0], dtype=np.float64).reshape(-1)
        if logits.shape != (3,) or not np.isfinite(logits).all():
            raise ValueError(f"Unexpected or non-finite model logits for {case['id']}")
        weights = np.exp(logits - np.max(logits))
        probabilities = weights / weights.sum()
        choice = CHOICES[int(np.argmax(probabilities))]
        items.append({
            "id": case["id"],
            "choice": choice,
            "probabilities": {name: float(probabilities[index]) for index, name in enumerate(CHOICES)},
            "latencyMs": round(latency_ms, 3),
            "inputTokens": len(encoded.ids),
            "premiseTokens": premise_tokens,
            "hypothesisTokens": hypothesis_tokens,
            "truncated": False,
            "sourceIds": case["passageIds"],
            "premiseSha256": sha256_text(premise),
            "hypothesisSha256": sha256_text(hypothesis),
        })
        print(f"{case['id']}: {choice}; {len(encoded.ids)} tokens; {latency_ms:.0f} ms", flush=True)

    result = {
        "method": "local-nli",
        "model": MODEL,
        "revision": REVISION,
        "modelFile": "onnx/model_quantized.onnx",
        "modelSha256": MODEL_SHA256,
        "tokenizerSha256": TOKENIZER_SHA256,
        "configSha256": CONFIG_SHA256,
        "inputFingerprint": hashlib.sha256(canonical(fingerprint_input)).hexdigest(),
        "inputFingerprintDefinition": "SHA-256 of UTF-8 JSON with sorted object keys, no spaces, ensure_ascii=false; an ordered array of {id,premise,hypothesis} in cases.json order",
        "inputTemplate": "For each passageId in order: 来源：{title}；定位：{locator}；发布日期：{documentDate}；施行日期：{effectiveDate}\\n资料内容：{text}; join passages with newline, then append \\n题设时点：{asOf}\\n题设：{question}. Hypothesis is claim verbatim.",
        "caseFileSha256": hashlib.sha256(cases_bytes).hexdigest(),
        "sourceFileSha256": hashlib.sha256(sources_bytes).hexdigest(),
        "runnerSha256": sha256_file(Path(__file__)),
        "maxInputTokens": max_tokens,
        "truncationPolicy": "disabled; fail before inference if any encoded pair exceeds the model limit",
        "labelMapping": {"entailment": "supported", "neutral": "not_stated", "contradiction": "contradicted"},
        "choicePolicy": "argmax of the three softmax scores; no tuned threshold; scores are not calibrated probabilities",
        "latencyDefinition": "session.run only, milliseconds, per case; excludes tokenization and model initialization",
        "execution": {
            "provider": "CPUExecutionProvider",
            "onnxruntime": ort.__version__,
            "tokenizers": tokenizers.__version__,
            "numpy": np.__version__,
            "python": platform.python_version(),
            "platform": platform.platform(),
            "processor": platform.processor(),
            "logicalCpus": os.cpu_count(),
            "quantized": True,
            "precisionNote": "Publisher's quantized ONNX artifact; precision and CPU/ORT differences can change logits, labels and latency versus other configurations.",
        },
        "items": items,
    }
    with output.open("x", encoding="utf-8", newline="\n") as handle:
        json.dump(result, handle, ensure_ascii=False, indent=2, allow_nan=False)
        handle.write("\n")
    print(f"Wrote {len(items)} predictions to {output}", flush=True)


if __name__ == "__main__":
    main()
