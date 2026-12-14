"""Offline, single-batch Laya bridge. The only protocol output is one JSON object."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import socket
import sys
import time

MODEL = "convaiinnovations/laya-multilingual"
REVISION = "7888aeecb5e80bfde9952292c18de28e974eabc4"
MODEL_SHA256 = "9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204"
TOKENIZER_SHA256 = "609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f"
FIXED_FILES = {
    "config.json": {"7add7c041b53f7091e65908553af79ab3f077946e5f2312d510ae13b17c7c134"},
    "encoder/config.json": {"83f6916d13ef0f556ac461f28308dc2bffa7ebeadee8ec9e2db5812020ea5bb4"},
    "rl_agent_config.json": {"25061739243b617ad88d1219ba6f8a9c86c5881ca28df024fa2d9b3b2fcc30c6"},
    # Laya 0.5.2 normalizes this publisher config on first load. Both bytes
    # describe the same two extra tokens; no other modification is accepted.
    "tokenizer/tokenizer_config.json": {
        "424b69444bf7b5809dc2cd2e36d0bd71b8055124dd24274d6db3c655d38205e7",
        "2c0c4d82d4b4bc6b4ac40b2375e067a1645f78b381a9774248d47915f33d751f",
    },
    "tokenizer/tokenizer.json": {TOKENIZER_SHA256},
    "model.safetensors": {MODEL_SHA256},
}
QUESTION = {
    "type": "choice",
    "instructions": "仅依据资料和题设，判断待判断主张是否成立；信息不足时不得补充假设。",
    "criteria": {
        "supported": "资料和题设足以支持该主张。",
        "contradicted": "资料和题设足以表明该主张不成立。",
        "not_stated": "资料和题设不足以确定该主张是否成立。",
    },
}
LABELS = tuple(QUESTION["criteria"])


class BridgeError(Exception):
    pass


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def checked_model(path: Path) -> None:
    for name, expected in FIXED_FILES.items():
        file = path / name
        if not file.is_file():
            raise BridgeError("LAYA_MODEL_INCOMPLETE")
        if digest(file) not in expected:
            raise BridgeError("LAYA_MODEL_HASH_MISMATCH")


def read_input():
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        raise BridgeError("LAYA_INPUT_INVALID") from None
    if not isinstance(payload, dict) or type(payload.get("version")) is not int or payload["version"] != 1:
        raise BridgeError("LAYA_INPUT_INVALID")
    rows = payload.get("rows")
    if not isinstance(rows, list):
        raise BridgeError("LAYA_INPUT_INVALID")
    seen = set()
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"]
                or not isinstance(row.get("state"), str) or row["id"] in seen):
            raise BridgeError("LAYA_INPUT_INVALID")
        seen.add(row["id"])
    return rows


def prevent_network(*_args, **_kwargs):
    raise OSError("Network disabled for local Laya inference")


def infer(model_dir: Path, rows):
    # These variables affect libraries only inside this short-lived process.
    if sys.prefix == sys.base_prefix:
        raise BridgeError("LAYA_RUNTIME_NOT_ISOLATED")
    runtime = Path(sys.prefix)
    os.environ["HF_HOME"] = str(runtime / "hf-cache")
    os.environ["TORCH_HOME"] = str(runtime / "torch-cache")
    os.environ["TORCHINDUCTOR_CACHE_DIR"] = str(runtime / "torchinductor-cache")
    os.environ["XDG_CACHE_HOME"] = str(runtime / "cache")
    os.environ["TEMP"] = str(runtime / "tmp")
    os.environ["TMP"] = str(runtime / "tmp")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["USE_TF"] = "0"
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    sys.dont_write_bytecode = True
    socket.socket.connect = prevent_network
    socket.socket.connect_ex = prevent_network
    socket.create_connection = prevent_network

    import importlib.metadata
    if importlib.metadata.version("laya") != "0.5.2":
        raise BridgeError("LAYA_RUNTIME_VERSION_MISMATCH")
    import laya
    import transformers
    # The checkpoint is text-only. Avoid accidentally importing a broken host
    # torchaudio installation; this does not change any installed package.
    transformers.utils.is_torchaudio_available = lambda: False
    transformers.utils.import_utils.is_torchaudio_available = lambda: False
    from laya.common import build_sequence, render_options
    from transformers import AutoTokenizer

    checked_model(model_dir)
    config = json.loads((model_dir / "rl_agent_config.json").read_text(encoding="utf-8"))
    if (config.get("max_len") != 1024 or config.get("head_max_len") != 256
            or config.get("temperature") != [1.0, 1.0, 1.0] or config.get("temperature_by_options")):
        raise BridgeError("LAYA_MODEL_CONFIG_MISMATCH")
    tokenizer = AutoTokenizer.from_pretrained(str(model_dir / "tokenizer"), local_files_only=True)
    internal = laya.Agent._to_internal(QUESTION)
    options = render_options(internal)
    option_lengths = [len(tokenizer(" " + text, add_special_tokens=False, truncation=False)["input_ids"]) for text in options]
    head_length = len(tokenizer("choice question: " + QUESTION["instructions"], add_special_tokens=False,
                                truncation=False)["input_ids"])
    if max(option_lengths) > 48 or head_length > max(8, 256 - sum(length + 1 for length in option_lengths)):
        raise BridgeError("LAYA_QUESTION_INVALID")

    prepared = []
    for row in rows:
        ids, markers, option_stats, state_stats = build_sequence(
            tokenizer, row["state"], internal, 1024, 256, return_stats=True, return_truncation_stats=True
        )
        if len(markers) != 3 or option_stats["options_distinct"] != 3 or option_stats["tokens_per_option"] is not None:
            raise BridgeError("LAYA_QUESTION_INVALID")
        # ids is already bounded by the SDK. Add dropped tokens to report the
        # length of the full input that would have been sent without truncation.
        input_tokens = len(ids) + state_stats["state_tokens_dropped"]
        prepared.append((input_tokens, state_stats["truncated"], state_stats["state_tokens_dropped"]))

    agent = None
    if any(not entry[1] for entry in prepared):
        agent = laya.Agent(str(model_dir), device="cpu", backend="eager", expected_sha256={
            "model.safetensors": MODEL_SHA256, "tokenizer/tokenizer.json": TOKENIZER_SHA256,
        })
    items = []
    for row, (input_tokens, truncated, dropped) in zip(rows, prepared):
        if truncated:
            items.append({"id": row["id"], "inputTokens": input_tokens, "truncated": True,
                          "stateTokensDropped": dropped})
            continue
        started = time.perf_counter()
        result = agent.predict(row["state"], {"verdict": QUESTION})
        latency_ms = (time.perf_counter() - started) * 1000
        answer = result["answers"]["verdict"]
        usage = result["usage"]
        probs = answer["probabilities"]
        if (tuple(probs) != LABELS or answer["choice"] not in LABELS or usage["truncated"]
                or usage["input_tokens"] != input_tokens):
            raise BridgeError("LAYA_RESULT_INVALID")
        if (any(not isinstance(p, (int, float)) or not math.isfinite(p) or not 0 <= p <= 1 for p in probs.values())
                or abs(sum(probs.values()) - 1) > 0.0002):
            raise BridgeError("LAYA_RESULT_INVALID")
        items.append({"id": row["id"], "choice": answer["choice"], "probabilities": probs,
                      "inputTokens": input_tokens, "truncated": False, "latencyMs": round(latency_ms, 3)})
    return {"version": 1, "model": MODEL, "revision": REVISION, "modelSha256": MODEL_SHA256, "items": items}


def main():
    # Redirect both file descriptors, including native-library writes. The
    # saved descriptors are the only route for protocol JSON/safe error codes.
    protocol_fd, error_fd = os.dup(1), os.dup(2)
    null_fd = os.open(os.devnull, os.O_WRONLY)
    os.dup2(null_fd, 1)
    os.dup2(null_fd, 2)
    try:
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("--model-dir", required=True)
        args = parser.parse_args()
        rows = read_input()
        response = infer(Path(args.model_dir).resolve(), rows)
        data = (json.dumps(response, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
        with os.fdopen(protocol_fd, "wb", closefd=True) as output:
            output.write(data)
        protocol_fd = -1
        return 0
    except BridgeError as exc:
        os.write(error_fd, (str(exc) + "\n").encode("ascii"))
        return 1
    except BaseException:
        os.write(error_fd, b"LAYA_RUNTIME_FAILED\n")
        return 1
    finally:
        if protocol_fd >= 0:
            os.close(protocol_fd)
        os.close(error_fd)
        os.close(null_fd)


if __name__ == "__main__":
    raise SystemExit(main())
