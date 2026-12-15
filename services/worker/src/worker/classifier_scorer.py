"""Bias classifier scorer: a fine-tuned encoder exported as int8 ONNX, run on CPU (#647).

A model directory comes from `training/train_classifier.py` (docs/classifier-training.md):
`model.onnx` (input_ids, attention_mask -> scores [batch, 3] in [-1, 1], one column per
axis in `model.json`'s `axes`), `tokenizer.json` and `model.json`.

- **Version.** `clf-<name>@1.0.0+<digest>`, the digest covering the three files, so a
  retrained model is a new `scorer_version` and never overwrites old scores.
- **Axes.** Only axes where the model's held-out MAE beat the always-the-mean baseline in
  `model.json`; the rest are not offered.
- **Languages.** A language the model was not trained on is not scored: the result has
  confidence 0 (no weight in a blend, "not covered" in `worker.eval`), never a guess.
- **Confidence.** `1 - 2 * test MAE` on that axis, kept in [0.05, 0.9]: an MAE of 0.15
  gives 0.7. The same for every article; the model gives no per-article uncertainty.
- **No evidence spans:** a classifier has no quotes to show.

One forward pass scores all axes; the last results are cached per text, and requests for
a text already being scored wait for that run, so the score step asking for every axis at
once runs the model once per article.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections import OrderedDict
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from worker.scoring import AXIS_IDS, CLASSIFIER_PREFIX, AxisId, ScoreResult

BASE_VERSION = "1.0.0"
FILES = ("model.onnx", "tokenizer.json", "model.json")
MIN_CONFIDENCE = 0.05
MAX_CONFIDENCE = 0.9
#: Texts whose scores are kept, so each axis does not re-run the model.
CACHE_SIZE = 256
#: The model's output: [batch, len(axes)] scores in [-1, 1].
OUTPUT = "scores"


class ClassifierModelError(ValueError):
    """The model directory is missing a file or its model.json is unusable."""


def model_digest(model_dir: Path) -> str:
    h = hashlib.sha256()
    for name in FILES:
        h.update(name.encode() + b"\0" + (model_dir / name).read_bytes())
    return h.hexdigest()[:12]


def confidence_from_mae(mae: float) -> float:
    return min(MAX_CONFIDENCE, max(MIN_CONFIDENCE, 1.0 - 2.0 * mae))


class ClassifierScorer:
    def __init__(self, model_dir: Path) -> None:
        missing = [n for n in FILES if not (model_dir / n).is_file()]
        if missing:
            raise ClassifierModelError(f"{model_dir}: missing {', '.join(missing)}")
        try:
            meta = json.loads((model_dir / "model.json").read_text(encoding="utf-8"))
            self.name = str(meta["name"])
            self.columns: list[str] = list(meta["axes"])
            self.languages = frozenset(str(x).lower() for x in meta["languages"])
            max_length = int(meta["max_length"])
            metrics = dict(meta["test_metrics"])
        except (KeyError, TypeError, ValueError, AttributeError) as e:
            raise ClassifierModelError(f"{model_dir}/model.json: {e!r}") from e
        self.version = f"{CLASSIFIER_PREFIX}{self.name}@{BASE_VERSION}+{model_digest(model_dir)}"
        self.confidence: dict[AxisId, float] = {}
        for axis in AXIS_IDS:
            m = metrics.get(axis) or {}
            mae, baseline = m.get("mae"), m.get("baseline_mae")
            if axis in self.columns and mae is not None and baseline is not None and mae < baseline:
                self.confidence[axis] = confidence_from_mae(float(mae))
        self.axes: frozenset[AxisId] = frozenset(self.confidence)
        self.tokenizer = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length)
        self.tokenizer.no_padding()
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2  # share the CPU with the rest of the stack
        self.session = ort.InferenceSession(
            str(model_dir / "model.onnx"), options, providers=["CPUExecutionProvider"]
        )
        outputs = [o.name for o in self.session.get_outputs()]
        if OUTPUT not in outputs:
            raise ClassifierModelError(f"{model_dir}/model.onnx: no {OUTPUT!r} output in {outputs}")
        self._cache: OrderedDict[str, asyncio.Future[list[float]]] = OrderedDict()

    def _predict(self, text: str) -> list[float]:
        enc = self.tokenizer.encode(text)
        ids = np.array([enc.ids], dtype=np.int64)
        mask = np.array([enc.attention_mask], dtype=np.int64)
        (scores,) = self.session.run([OUTPUT], {"input_ids": ids, "attention_mask": mask})
        return [float(x) for x in scores[0]]

    async def _scores(self, text: str) -> list[float]:
        key = hashlib.sha256(text.encode()).hexdigest()
        cached = self._cache.get(key)
        if cached is not None:
            self._cache.move_to_end(key)
            return await asyncio.shield(cached)
        run = asyncio.ensure_future(asyncio.to_thread(self._predict, text))
        self._cache[key] = run
        if len(self._cache) > CACHE_SIZE:
            self._cache.popitem(last=False)
        try:
            return await asyncio.shield(run)
        except Exception:
            if self._cache.get(key) is run:
                del self._cache[key]  # a failed run is not cached
            raise

    async def score(self, text: str, *, language: str, country: str, axis: AxisId) -> ScoreResult:
        if axis not in self.axes:
            raise ValueError(f"{self.version} does not score {axis!r}")
        if language.lower().split("-")[0] not in self.languages or not text.strip():
            return ScoreResult(axis, 0.0, 0.0, (), self.version, calibrated=False)
        raw = (await self._scores(text))[self.columns.index(axis)]
        score = min(1.0, max(-1.0, raw))
        return ScoreResult(axis, score, self.confidence[axis], (), self.version, calibrated=False)
