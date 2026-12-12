"""Fine-tune an encoder as a 3-axis bias regressor and export int8 ONNX (#646).

Built to run as one Kaggle GPU notebook cell (docs/classifier-training.md):

    python train_classifier.py --data /kaggle/input/<dataset>/train.jsonl \\
        --out /kaggle/working/model --encoder xlmr

Input is the JSONL from scripts/export_training_set.py (the eval dataset format plus
`weights`). Outlets are split with the same hash split as `worker.eval`, so the reported
metrics are on outlets the model never saw. The loss is a confidence-weighted MSE over
the axes a row has a label for; a missing axis adds nothing.

Output directory: `model.onnx` (int8, dynamic quantisation), the tokenizer files and
`model.json` (version, encoder, axes, languages, metrics).

This file is self-contained (no `worker` imports) so it can be uploaded to Kaggle on its
own. torch, transformers, onnx and onnxruntime are imported only when a model is trained.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Protocol

#: Output order of the regressor; must match `worker.scoring.AXIS_IDS`.
AXES = ("economic", "social", "government_alignment")
BASE_VERSION = "encoder-classifier@0.1.0"
ENCODERS = {
    "xlmr": "FacebookAI/xlm-roberta-base",
    "berturk": "dbmdz/bert-base-turkish-cased",
}


@dataclass(frozen=True)
class Example:
    id: str
    text: str
    language: str
    outlet: str
    #: Per axis in `AXES` order: target (0.0 when missing), 1/0 mask and loss weight.
    targets: tuple[float, ...]
    mask: tuple[float, ...]
    weights: tuple[float, ...]


def load_examples(path: Path, languages: set[str] | None = None) -> list[Example]:
    """Rows of a training JSONL file; rows with no labelled axis are skipped."""
    out: list[Example] = []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
            labels = {a: v for a, v in d["labels"].items() if v is not None}
            unknown = set(labels) - set(AXES)
            if unknown:
                raise ValueError(f"unknown axes {sorted(unknown)}")
            if any(not -1.0 <= float(v) <= 1.0 for v in labels.values()):
                raise ValueError("labels must be in [-1, 1]")
            weights = d.get("weights") or {}
            example = Example(
                id=str(d.get("id", n)),
                text=str(d["text"]),
                language=str(d["language"]),
                outlet=str(d["outlet"]),
                targets=tuple(float(labels.get(a, 0.0)) for a in AXES),
                mask=tuple(1.0 if a in labels else 0.0 for a in AXES),
                weights=tuple(float(weights.get(a) or 1.0) if a in labels else 0.0 for a in AXES),
            )
        except (KeyError, TypeError, ValueError) as e:
            raise ValueError(f"{path}:{n}: {e!r}") from e
        if not any(example.mask):
            continue
        if languages and example.language not in languages:
            continue
        out.append(example)
    return out


def split_outlets(outlets: set[str], test_fraction: float = 0.5) -> tuple[set[str], set[str]]:
    """(train, test) outlets; the same split as `worker.eval.split_outlets`."""
    ordered = sorted(outlets, key=lambda o: hashlib.sha256(o.encode()).digest())
    n_test = min(max(1, round(len(ordered) * test_fraction)), max(1, len(ordered) - 1))
    return set(ordered[n_test:]), set(ordered[:n_test])


def split(examples: Sequence[Example], test_fraction: float) -> tuple[list[Example], list[Example]]:
    train_outlets, _ = split_outlets({e.outlet for e in examples}, test_fraction)
    train = [e for e in examples if e.outlet in train_outlets]
    test = [e for e in examples if e.outlet not in train_outlets]
    return train, test


def masked_loss(pred: Any, target: Any, mask: Any, weight: Any) -> Any:
    """Weighted MSE over labelled axes only. Works on torch tensors and numpy arrays of
    shape (batch, axes); `weight` is already 0 where `mask` is 0."""
    w = mask * weight
    return (w * (pred - target) ** 2).sum() / (w.sum() + 1e-8)


def ranks(values: Sequence[float]) -> list[float]:
    """1-based ranks, ties get their average rank (as in `worker.eval`)."""
    order = sorted(range(len(values)), key=values.__getitem__)
    out = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        for k in range(i, j + 1):
            out[order[k]] = (i + j) / 2 + 1
        i = j + 1
    return out


def spearman(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    """Spearman rank correlation; None with fewer than 3 points or a constant side."""
    if len(xs) < 3:
        return None
    rx, ry = ranks(xs), ranks(ys)
    mx, my = sum(rx) / len(rx), sum(ry) / len(ry)
    cov = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    vx = sum((a - mx) ** 2 for a in rx)
    vy = sum((b - my) ** 2 for b in ry)
    return None if vx == 0 or vy == 0 else cov / math.sqrt(vx * vy)


def axis_metrics(
    examples: Sequence[Example], preds: Sequence[Sequence[float]]
) -> dict[str, dict[str, float | int | None]]:
    """Per axis: n, MAE and Spearman over the examples labelled on that axis."""
    out: dict[str, dict[str, float | int | None]] = {}
    for i, axis in enumerate(AXES):
        pairs = [(p[i], e.targets[i]) for e, p in zip(examples, preds, strict=True) if e.mask[i]]
        if not pairs:
            out[axis] = {"n": 0, "mae": None, "spearman": None}
            continue
        mae = sum(abs(p - g) for p, g in pairs) / len(pairs)
        rho = spearman([p for p, _ in pairs], [g for _, g in pairs])
        out[axis] = {
            "n": len(pairs),
            "mae": round(mae, 4),
            "spearman": None if rho is None else round(rho, 4),
        }
    return out


def evaluate(examples: Sequence[Example], preds: Sequence[Sequence[float]]) -> dict[str, Any]:
    """Held-out metrics per axis, overall and per language."""
    by_language: dict[str, Any] = {}
    for language in sorted({e.language for e in examples}):
        idx = [i for i, e in enumerate(examples) if e.language == language]
        by_language[language] = axis_metrics([examples[i] for i in idx], [preds[i] for i in idx])
    return {"all": axis_metrics(examples, preds), "by_language": by_language}


def model_version(data: bytes, config: dict[str, Any]) -> str:
    """`BASE_VERSION+hash` of the training data and settings: a new model, a new version."""
    h = hashlib.sha256(BASE_VERSION.encode())
    h.update(b"\0" + json.dumps(config, sort_keys=True).encode() + b"\0" + data)
    return f"{BASE_VERSION}+{h.hexdigest()[:12]}"


@dataclass
class Config:
    encoder: str = "xlmr"
    epochs: int = 3
    batch_size: int = 16
    lr: float = 2e-5
    max_length: int = 512
    test_fraction: float = 0.2
    seed: int = 13
    languages: list[str] = field(default_factory=list)


class Backend(Protocol):
    """The model side of training; stubbed in tests."""

    def fit(self, train: Sequence[Example], config: Config) -> None: ...

    def predict(self, texts: Sequence[str]) -> list[list[float]]: ...

    def export(self, out_dir: Path) -> None: ...


def run(data_path: Path, out_dir: Path, config: Config, backend: Backend) -> dict[str, Any]:
    """Train, evaluate on held-out outlets, export the model; returns `model.json`."""
    random.seed(config.seed)
    examples = load_examples(data_path, set(config.languages) or None)
    if not examples:
        raise ValueError(f"{data_path}: no labelled rows")
    train, test = split(examples, config.test_fraction)
    if len({e.outlet for e in examples}) < 2:
        print("warning: one outlet only; held-out metrics are on training data", file=sys.stderr)
        test = train
    backend.fit(train, config)
    preds = backend.predict([e.text for e in test]) if test else []
    out_dir.mkdir(parents=True, exist_ok=True)
    backend.export(out_dir)
    settings = asdict(config)
    card = {
        "version": model_version(data_path.read_bytes(), settings),
        "encoder": ENCODERS.get(config.encoder, config.encoder),
        "axes": list(AXES),
        "languages": sorted({e.language for e in examples}),
        "n_train": len(train),
        "n_test": len(test),
        "test_outlets": sorted({e.outlet for e in test}),
        "config": settings,
        "metrics": evaluate(test, preds),
    }
    (out_dir / "model.json").write_text(
        json.dumps(card, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return card


class TorchBackend:  # pragma: no cover - needs torch, transformers and a GPU-sized model
    """Encoder + mean pooling + linear head with tanh, so outputs stay in [-1, 1]."""

    def __init__(self, encoder: str) -> None:
        import torch
        from transformers import AutoModel, AutoTokenizer

        self.torch = torch
        self.name = ENCODERS.get(encoder, encoder)
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.tokenizer = AutoTokenizer.from_pretrained(self.name)
        encoder_model = AutoModel.from_pretrained(self.name)

        class Regressor(torch.nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.encoder = encoder_model
                self.head = torch.nn.Linear(encoder_model.config.hidden_size, len(AXES))

            def forward(self, input_ids: Any, attention_mask: Any) -> Any:
                hidden = self.encoder(input_ids=input_ids, attention_mask=attention_mask)[0]
                m = attention_mask.unsqueeze(-1).to(hidden.dtype)
                pooled = (hidden * m).sum(1) / m.sum(1).clamp(min=1e-6)
                return torch.tanh(self.head(pooled))

        self.model = Regressor().to(self.device)
        self.max_length = 512

    def _batch(self, texts: Sequence[str]) -> Any:
        enc = self.tokenizer(
            list(texts),
            truncation=True,
            max_length=self.max_length,
            padding=True,
            return_tensors="pt",
        )
        keep = ("input_ids", "attention_mask")
        return {k: v.to(self.device) for k, v in enc.items() if k in keep}

    def fit(self, train: Sequence[Example], config: Config) -> None:
        torch = self.torch
        from transformers import get_linear_schedule_with_warmup

        torch.manual_seed(config.seed)
        self.max_length = config.max_length
        opt = torch.optim.AdamW(self.model.parameters(), lr=config.lr, weight_decay=0.01)
        steps = config.epochs * math.ceil(len(train) / config.batch_size)
        sched = get_linear_schedule_with_warmup(opt, int(0.06 * steps), steps)
        use_amp = self.device == "cuda"
        scaler = torch.amp.GradScaler(enabled=use_amp)
        order = list(train)
        for epoch in range(config.epochs):
            self.model.train()
            random.shuffle(order)
            total = 0.0
            for start in range(0, len(order), config.batch_size):
                batch = order[start : start + config.batch_size]
                inputs = self._batch([e.text for e in batch])

                def t(rows: list[tuple[float, ...]]) -> Any:
                    return torch.tensor(rows, dtype=torch.float32, device=self.device)

                target = t([e.targets for e in batch])
                mask = t([e.mask for e in batch])
                weight = t([e.weights for e in batch])
                with torch.autocast(self.device, enabled=use_amp):
                    pred = self.model(**inputs)
                loss = masked_loss(pred.float(), target, mask, weight)
                opt.zero_grad()
                scaler.scale(loss).backward()
                scaler.unscale_(opt)
                torch.nn.utils.clip_grad_norm_(self.model.parameters(), 1.0)
                scaler.step(opt)
                scaler.update()
                sched.step()
                total += float(loss) * len(batch)
            print(f"epoch {epoch + 1}/{config.epochs} loss {total / len(order):.4f}")

    def predict(self, texts: Sequence[str]) -> list[list[float]]:
        torch = self.torch
        self.model.eval()
        out: list[list[float]] = []
        with torch.no_grad():
            for start in range(0, len(texts), 32):
                pred = self.model(**self._batch(texts[start : start + 32]))
                out.extend(pred.float().cpu().tolist())
        return out

    def export(self, out_dir: Path) -> None:
        torch = self.torch
        from onnxruntime.quantization import QuantType, quantize_dynamic

        self.model.eval().to("cpu")
        self.device = "cpu"
        sample = self._batch(["export"])
        fp32 = out_dir / "model.fp32.onnx"
        torch.onnx.export(
            self.model,
            (sample["input_ids"], sample["attention_mask"]),
            str(fp32),
            input_names=["input_ids", "attention_mask"],
            output_names=["scores"],
            dynamic_axes={
                "input_ids": {0: "batch", 1: "sequence"},
                "attention_mask": {0: "batch", 1: "sequence"},
                "scores": {0: "batch"},
            },
            opset_version=17,
            dynamo=False,
        )
        quantize_dynamic(str(fp32), str(out_dir / "model.onnx"), weight_type=QuantType.QInt8)
        fp32.unlink()
        for extra in out_dir.glob("model.fp32.onnx*"):
            extra.unlink()
        self.tokenizer.save_pretrained(str(out_dir))


def main(argv: list[str] | None = None) -> int:  # pragma: no cover - thin CLI
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--encoder", default="xlmr", help="xlmr, berturk or a Hub model id")
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--lr", type=float, default=2e-5)
    parser.add_argument("--max-length", type=int, default=512)
    parser.add_argument("--test-fraction", type=float, default=0.2)
    parser.add_argument("--seed", type=int, default=13)
    parser.add_argument("--languages", nargs="*", default=[])
    args = parser.parse_args(argv)
    config = Config(
        encoder=args.encoder,
        epochs=args.epochs,
        batch_size=args.batch_size,
        lr=args.lr,
        max_length=args.max_length,
        test_fraction=args.test_fraction,
        seed=args.seed,
        languages=args.languages,
    )
    card = run(args.data, args.out, config, TorchBackend(config.encoder))
    print(json.dumps(card["metrics"]["all"], indent=2))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
