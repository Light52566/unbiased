"""Fine-tune a news category classifier and export it as int8 ONNX (#848).

Runs on a Kaggle GPU notebook next to train_classifier.py (docs/classifier-training.md),
standalone: it needs torch, transformers, onnx and onnxruntime, not the worker package.

    python train_category.py --data /kaggle/input/unbiased-train \\
        --base xlm-roberta-base --name xlmr --out /kaggle/working/cat-xlmr

It trains on every row of `--data` that has a `category` (the ids of #461:
`CATEGORIES`) and an optional `category2`; rows with bias labels only are skipped. One
multilingual encoder covers every language: the worker runs it only on stories that
neither the outlet's section nor an LLM categorised.

The target is a distribution over the categories: the main one 1.0, or the main 0.7
and the second 0.3, trained with cross-entropy. Whole outlets are held out for the test
report, with the same hash split as the bias models (no source leakage).

The output directory holds `model.onnx` (input_ids, attention_mask -> probs [batch,
10], softmax, in `model.json`'s `categories` order), the tokenizer and `model.json`:
name, base model, categories, languages, max length, test metrics (top-1 accuracy,
top-2 hit rate, macro F1, the majority-class baseline, each category's precision,
recall and n, and accuracy and coverage at probability cut-offs, from which the worker
picks its threshold) and a digest of the training data.
"""

from __future__ import annotations

import argparse
import json
import math
import random
from collections import Counter
from collections.abc import Sequence
from typing import Any

from train_classifier import file_digest, load_rows, split_outlets

#: Category ids, in the model's output order; must match data/topics/categories.yaml.
CATEGORIES = (
    "politics",
    "world",
    "economy",
    "science-tech",
    "health",
    "environment",
    "sports",
    "arts-culture",
    "crime-justice",
    "society",
)
#: Share of the target on the second category, when a row has one.
SECOND_WEIGHT = 0.3
#: Probability cut-offs reported in model.json for the worker's threshold.
CUTOFFS = (0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9)


def usable(row: dict[str, Any]) -> bool:
    """A row whose main category is one of CATEGORIES (an unknown id is skipped)."""
    return row.get("category") in CATEGORIES


def check_fields(rows: Sequence[dict[str, Any]]) -> None:
    """SystemExit naming the first rows without an `outlet` or `language`: the split
    needs the outlet, and every stored story has a language (CLAUDE.md rule 7)."""
    bad = [str(r.get("id", "?")) for r in rows if not r.get("outlet") or not r.get("language")]
    if bad:
        raise SystemExit(f"{len(bad)} rows lack outlet or language, e.g. {', '.join(bad[:5])}")


def target(row: dict[str, Any]) -> list[float]:
    """The row's target distribution over CATEGORIES."""
    dist = [0.0] * len(CATEGORIES)
    main = CATEGORIES.index(row["category"])
    second = row.get("category2")
    if second in CATEGORIES and second != row["category"]:
        dist[main] = 1.0 - SECOND_WEIGHT
        dist[CATEGORIES.index(second)] = SECOND_WEIGHT
    else:
        dist[main] = 1.0
    return dist


def top(probs: Sequence[float], k: int) -> list[str]:
    order = sorted(range(len(probs)), key=lambda i: -probs[i])
    return [CATEGORIES[i] for i in order[:k]]


def category_metrics(
    probs: Sequence[Sequence[float]], rows: Sequence[dict[str, Any]], majority: str
) -> dict[str, Any]:
    """Test report: top-1 accuracy on the main category, top-2 hit rate (the main one in
    the model's first two), macro F1 over the categories present, the accuracy of always
    answering `majority` (the commonest training category), per-category precision,
    recall and n, and for each cut-off the share of rows whose top probability reaches it
    (coverage) and the accuracy on those."""
    n = len(rows)
    if n == 0:
        return {"n": 0}
    gold = [r["category"] for r in rows]
    first = [top(p, 1)[0] for p in probs]
    hits2 = sum(g in top(p, 2) for g, p in zip(gold, probs, strict=True))
    per: dict[str, dict[str, Any]] = {}
    f1s = []
    for c in CATEGORIES:
        tp = sum(g == c and f == c for g, f in zip(gold, first, strict=True))
        support = gold.count(c)
        predicted = first.count(c)
        precision = tp / predicted if predicted else None
        recall = tp / support if support else None
        if support:
            p, r = precision or 0.0, recall or 0.0
            f1s.append(2 * p * r / (p + r) if p + r else 0.0)
        per[c] = {
            "n": support,
            "precision": None if precision is None else round(precision, 4),
            "recall": None if recall is None else round(recall, 4),
        }
    cutoffs = {}
    for cut in CUTOFFS:
        kept = [(g, f) for g, f, p in zip(gold, first, probs, strict=True) if max(p) >= cut]
        cutoffs[str(cut)] = {
            "coverage": round(len(kept) / n, 4),
            "accuracy": round(sum(g == f for g, f in kept) / len(kept), 4) if kept else None,
        }
    return {
        "n": n,
        "accuracy": round(sum(g == f for g, f in zip(gold, first, strict=True)) / n, 4),
        "top2_hit": round(hits2 / n, 4),
        "macro_f1": round(sum(f1s) / len(f1s), 4) if f1s else None,
        "baseline_accuracy": round(gold.count(majority) / n, 4),
        "per_category": per,
        "cutoffs": cutoffs,
    }


def majority_category(rows: Sequence[dict[str, Any]]) -> str:
    return str(Counter(r["category"] for r in rows).most_common(1)[0][0])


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
    rows = [r for r in load_rows(args.data, args.languages, field="category") if usable(r)]
    check_fields(rows)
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
    print("categories:", Counter(r["category"] for r in rows).most_common())

    tokenizer = AutoTokenizer.from_pretrained(args.base)
    model = AutoModelForSequenceClassification.from_pretrained(
        args.base, num_labels=len(CATEGORIES)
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
            yield enc.to(device), torch.tensor([target(r) for r in chunk], device=device)

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    steps = args.epochs * math.ceil(len(train_rows) / args.batch_size)
    scheduler = get_linear_schedule_with_warmup(optimizer, int(0.1 * steps), steps)
    scaler = torch.amp.GradScaler(enabled=device == "cuda")
    for epoch in range(args.epochs):
        model.train()
        total, n_batches = 0.0, 0
        for enc, y in batches(train_rows, shuffle=True):
            with torch.autocast(device_type=device, enabled=device == "cuda"):
                logits = model(**enc).logits.float()
            loss = -(y * torch.log_softmax(logits, dim=-1)).sum(dim=-1).mean()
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
    probs: list[list[float]] = []
    with torch.no_grad():
        for enc, _ in batches(test_rows, shuffle=False):
            probs.extend(torch.softmax(model(**enc).logits.float(), dim=-1).cpu().tolist())
    report = category_metrics(probs, test_rows, majority_category(train_rows))
    print(json.dumps(report, indent=2))

    args.out.mkdir(parents=True, exist_ok=True)
    export_onnx(model.cpu(), tokenizer, args.out)
    meta = {
        "name": args.name,
        "task": "category",
        "base_model": args.base,
        "categories": list(CATEGORIES),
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


def export_onnx(model: Any, tokenizer: Any, out: Any) -> None:  # pragma: no cover
    import torch
    from onnxruntime.quantization import QuantType, quantize_dynamic

    class Probs(torch.nn.Module):
        def __init__(self, inner: Any) -> None:
            super().__init__()
            self.inner = inner

        def forward(self, input_ids: Any, attention_mask: Any) -> Any:
            logits = self.inner(input_ids=input_ids, attention_mask=attention_mask).logits
            return torch.softmax(logits, dim=-1)

    dummy = tokenizer(["x"], return_tensors="pt", padding="max_length", max_length=16)
    fp32 = out / "model.fp32.onnx"
    torch.onnx.export(
        Probs(model).eval(),
        (dummy["input_ids"], dummy["attention_mask"]),
        str(fp32),
        input_names=["input_ids", "attention_mask"],
        output_names=["probs"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "seq"},
            "attention_mask": {0: "batch", 1: "seq"},
            "probs": {0: "batch"},
        },
        opset_version=17,
        dynamo=False,  # the TorchScript exporter honours dynamic_axes
    )
    quantize_dynamic(str(fp32), str(out / "model.onnx"), weight_type=QuantType.QInt8)
    fp32.unlink()
    tokenizer.save_pretrained(out)


def main(argv: list[str] | None = None) -> int:  # pragma: no cover
    from pathlib import Path

    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument(
        "--data",
        type=Path,
        nargs="+",
        required=True,
        help="JSONL files or directories (every *.jsonl inside); rows without category skip",
    )
    p.add_argument("--base", default="xlm-roberta-base", help="Hugging Face model id")
    p.add_argument("--name", default="xlmr", help="short name, e.g. xlmr")
    p.add_argument("--languages", nargs="*", help="train on these languages only")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--epochs", type=int, default=4)
    p.add_argument("--batch-size", type=int, default=16)
    p.add_argument("--lr", type=float, default=2e-5)
    p.add_argument("--max-length", type=int, default=256)
    p.add_argument("--test-fraction", type=float, default=0.2)
    p.add_argument("--seed", type=int, default=13)
    train(p.parse_args(argv))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
