"""Fine-tune a bias classifier on an exported training set and export it as int8 ONNX.

Runs on a Kaggle GPU notebook (docs/classifier-training.md), standalone: it needs
torch, transformers, onnx and onnxruntime, not the worker package.

    python train_classifier.py --data /kaggle/input/unbiased-train \\
        --base xlm-roberta-base --name xlmr --languages en de fr es it pl \\
        --out /kaggle/working/clf-xlmr

    python train_classifier.py --data /kaggle/input/unbiased-train \\
        --base dbmdz/bert-base-turkish-cased --name berturk --languages tr \\
        --out /kaggle/working/clf-berturk

`--data` takes files or directories: a directory means every *.jsonl in it, so the
database export (`train.jsonl`) and the in-thread labels (`inthread-all.jsonl`) train
together as uploaded. A row id seen twice is read once.

The model is one encoder with one output per axis (economic, social,
government_alignment), squashed to [-1, 1] by tanh. Articles rarely carry a label on
every axis, so the loss is masked: an axis without a label adds nothing, and each label
counts by its judges' summed confidence (`weights`). Whole outlets are held out for the
test report, with the same hash split as `worker.eval` (no source leakage).

The output directory holds `model.onnx` (int8, dynamic quantisation), the tokenizer
and `model.json`: name, base model, axes, languages, max length, test metrics per axis
(the worker turns test MAE into confidence) and a digest of the training data.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
from collections.abc import Sequence
from pathlib import Path
from typing import Any

#: Output order of the model's heads; must match worker.scoring.AXIS_IDS.
AXES = ("economic", "social", "government_alignment")


def primary_language(tag: str) -> str:
    """Primary subtag of a BCP 47 tag, lower case: "en-US" -> "en"."""
    return tag.strip().replace("_", "-").split("-")[0].lower()


def data_files(paths: Sequence[Path]) -> list[Path]:
    """`paths` with each directory replaced by the *.jsonl files under it, sorted."""
    files: list[Path] = []
    for path in paths:
        files.extend(sorted(path.rglob("*.jsonl")) if path.is_dir() else [path])
    if not files:
        raise SystemExit(f"no .jsonl files in {', '.join(map(str, paths))}")
    return files


def load_rows(
    paths: Path | Sequence[Path],
    languages: Sequence[str] | None = None,
    *,
    field: str = "labels",
) -> list[dict[str, Any]]:
    """Rows of every file (directories: every *.jsonl inside) that carry `field` (bias
    `labels`, or `category` for train_category.py) and whose language's primary subtag is
    in `languages` (all when None). Other rows are skipped before ids are compared, so the
    category file and the bias files can share a dataset and ids (#848). Each row's
    `language` becomes its primary subtag, so "en-us" trains as "en". A row whose `id` was
    already read is skipped, so overlapping files can be uploaded together."""
    keep = {primary_language(x) for x in languages} if languages else None
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for path in data_files([paths] if isinstance(paths, Path) else paths):
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            if row.get(field) is None:
                continue
            rid = str(row.get("id", ""))
            if rid and rid in seen:
                continue
            seen.add(rid)
            row["language"] = primary_language(str(row.get("language") or ""))
            if keep is None or row["language"] in keep:
                rows.append(row)
    return rows


def split_outlets(outlets: set[str], test_fraction: float) -> tuple[set[str], set[str]]:
    """(train, test) outlets; identical to `worker.eval.split_outlets`."""
    ordered = sorted(outlets, key=lambda o: hashlib.sha256(o.encode()).digest())
    n_test = min(max(1, round(len(ordered) * test_fraction)), max(1, len(ordered) - 1))
    return set(ordered[n_test:]), set(ordered[:n_test])


def targets(row: dict[str, Any]) -> tuple[list[float], list[float]]:
    """(labels, weights) in AXES order; a missing axis has label 0 and weight 0."""
    labels, weights = [], []
    for axis in AXES:
        value = row["labels"].get(axis)
        if value is None:
            labels.append(0.0)
            weights.append(0.0)
        else:
            labels.append(float(value))
            weights.append(float(row.get("weights", {}).get(axis, 1.0)))
    return labels, weights


def spearman(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    if len(xs) < 3:
        return None

    def ranks(v: Sequence[float]) -> list[float]:
        order = sorted(range(len(v)), key=lambda i: v[i])
        r = [0.0] * len(v)
        i = 0
        while i < len(order):
            j = i
            while j + 1 < len(order) and v[order[j + 1]] == v[order[i]]:
                j += 1
            for k in range(i, j + 1):
                r[order[k]] = (i + j) / 2
            i = j + 1
        return r

    rx, ry = ranks(xs), ranks(ys)
    mx, my = sum(rx) / len(rx), sum(ry) / len(ry)
    cov = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    sx = math.sqrt(sum((a - mx) ** 2 for a in rx))
    sy = math.sqrt(sum((b - my) ** 2 for b in ry))
    return None if sx == 0 or sy == 0 else cov / (sx * sy)


def metrics(
    preds: Sequence[Sequence[float]],
    rows: Sequence[dict[str, Any]],
    baseline: dict[str, float],
) -> dict[str, dict[str, Any]]:
    """Per axis, over rows labelled on it: n, MAE, Spearman, and the MAE of always
    predicting `baseline[axis]` (the training mean) for reference."""
    out: dict[str, dict[str, Any]] = {}
    for i, axis in enumerate(AXES):
        pairs = [
            (p[i], r["labels"][axis])
            for p, r in zip(preds, rows, strict=True)
            if r["labels"].get(axis) is not None
        ]
        if not pairs:
            out[axis] = {"n": 0, "mae": None, "spearman": None, "baseline_mae": None}
            continue
        ps, gs = [p for p, _ in pairs], [g for _, g in pairs]
        out[axis] = {
            "n": len(pairs),
            "mae": round(sum(abs(p - g) for p, g in pairs) / len(pairs), 4),
            "spearman": None if (s := spearman(ps, gs)) is None else round(s, 4),
            "baseline_mae": round(sum(abs(baseline[axis] - g) for g in gs) / len(gs), 4),
        }
    return out


def label_means(rows: Sequence[dict[str, Any]]) -> dict[str, float]:
    means = {}
    for axis in AXES:
        vals = [r["labels"][axis] for r in rows if r["labels"].get(axis) is not None]
        means[axis] = sum(vals) / len(vals) if vals else 0.0
    return means


def file_digest(paths: Sequence[Path]) -> str:
    h = hashlib.sha256()
    for path in data_files(paths):
        h.update(path.name.encode() + b"\0" + path.read_bytes())
    return h.hexdigest()[:16]


def train(args: argparse.Namespace) -> dict[str, Any]:  # pragma: no cover - needs a GPU
    import torch
    from torch import nn
    from transformers import (
        AutoModelForSequenceClassification,
        AutoTokenizer,
        get_linear_schedule_with_warmup,
    )

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    rows = load_rows(args.data, args.languages)
    outlets = {r["outlet"] for r in rows}
    if len(outlets) < 2:
        raise SystemExit(f"need at least 2 outlets to hold some out, got {len(outlets)}")
    train_outlets, test_outlets = split_outlets(outlets, args.test_fraction)
    train_rows = [r for r in rows if r["outlet"] in train_outlets]
    test_rows = [r for r in rows if r["outlet"] in test_outlets]
    print(
        f"{len(train_rows)} train rows ({len(train_outlets)} outlets), "
        f"{len(test_rows)} test rows ({len(test_outlets)} outlets) on {device}"
    )

    tokenizer = AutoTokenizer.from_pretrained(args.base)
    model = AutoModelForSequenceClassification.from_pretrained(
        args.base, num_labels=len(AXES), problem_type="regression"
    ).to(device)

    def batches(subset: list[dict[str, Any]], shuffle: bool):  # type: ignore[no-untyped-def]
        order = list(range(len(subset)))
        if shuffle:
            random.shuffle(order)
        for start in range(0, len(order), args.batch_size):
            chunk = [subset[i] for i in order[start : start + args.batch_size]]
            enc = tokenizer(
                [r["text"] for r in chunk],
                truncation=True,
                max_length=args.max_length,
                padding=True,
                return_tensors="pt",
            )
            ys, ws = zip(*(targets(r) for r in chunk), strict=True)
            yield (
                chunk,
                enc.to(device),
                torch.tensor(ys, device=device),
                torch.tensor(ws, device=device),
            )

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    steps = args.epochs * math.ceil(len(train_rows) / args.batch_size)
    scheduler = get_linear_schedule_with_warmup(optimizer, int(0.1 * steps), steps)
    scaler = torch.amp.GradScaler(enabled=device == "cuda")
    for epoch in range(args.epochs):
        model.train()
        total, n_batches = 0.0, 0
        for _, enc, y, w in batches(train_rows, shuffle=True):
            with torch.autocast(device_type=device, enabled=device == "cuda"):
                pred = torch.tanh(model(**enc).logits.float())
            loss = (w * (pred - y) ** 2).sum() / w.sum().clamp(min=1e-6)
            optimizer.zero_grad()
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            scheduler.step()
            total += loss.item()
            n_batches += 1
        print(f"epoch {epoch + 1}: train loss {total / max(1, n_batches):.4f}")

    model.eval()
    preds: list[list[float]] = []
    with torch.no_grad():
        for _, enc, _, _ in batches(test_rows, shuffle=False):
            preds.extend(torch.tanh(model(**enc).logits.float()).cpu().tolist())
    report = metrics(preds, test_rows, label_means(train_rows))
    print(json.dumps(report, indent=2))

    args.out.mkdir(parents=True, exist_ok=True)
    export_onnx(model.cpu(), tokenizer, args.out, args.max_length)
    meta = {
        "name": args.name,
        "base_model": args.base,
        "axes": list(AXES),
        "languages": sorted({r["language"] for r in rows}),
        "max_length": args.max_length,
        "train_rows": len(train_rows),
        "test_rows": len(test_rows),
        "test_metrics": report,
        "data_digest": file_digest(args.data),
        "hyperparameters": {
            k: getattr(args, k) for k in ("epochs", "batch_size", "lr", "seed", "test_fraction")
        },
    }
    (args.out / "model.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return meta


def export_onnx(model: Any, tokenizer: Any, out: Path, max_length: int) -> None:  # pragma: no cover
    import torch
    from onnxruntime.quantization import QuantType, quantize_dynamic

    class Head(torch.nn.Module):
        def __init__(self, inner: Any) -> None:
            super().__init__()
            self.inner = inner

        def forward(self, input_ids: Any, attention_mask: Any) -> Any:
            return torch.tanh(self.inner(input_ids=input_ids, attention_mask=attention_mask).logits)

    dummy = tokenizer(["x"], return_tensors="pt", padding="max_length", max_length=16)
    fp32 = out / "model.fp32.onnx"
    torch.onnx.export(
        Head(model).eval(),
        (dummy["input_ids"], dummy["attention_mask"]),
        str(fp32),
        input_names=["input_ids", "attention_mask"],
        output_names=["scores"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "scores": {0: "batch"},
        },
        opset_version=17,
        dynamo=False,  # the TorchScript exporter honours dynamic_axes
    )
    quantize_dynamic(str(fp32), str(out / "model.onnx"), weight_type=QuantType.QInt8)
    fp32.unlink()
    tokenizer.save_pretrained(out)


def main(argv: list[str] | None = None) -> int:  # pragma: no cover
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument(
        "--data",
        type=Path,
        nargs="+",
        required=True,
        help="JSONL files or directories (every *.jsonl inside); duplicate ids are read once",
    )
    p.add_argument("--base", required=True, help="Hugging Face model id")
    p.add_argument("--name", required=True, help="short name, e.g. xlmr or berturk")
    p.add_argument("--languages", nargs="*", help="train on these languages only")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--epochs", type=int, default=3)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--lr", type=float, default=2e-5)
    p.add_argument("--max-length", type=int, default=512)
    p.add_argument("--test-fraction", type=float, default=0.2)
    p.add_argument("--seed", type=int, default=13)
    train(p.parse_args(argv))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
