"""Category classifier: the fine-tuned fallback for stories with no other category (#850).

A model directory comes from `training/train_category.py` (docs/classifier-training.md):
`model.onnx` (input_ids, attention_mask -> probs [batch, n], softmax, in `model.json`'s
`categories` order), `tokenizer.json` and `model.json`.

It ranks after the outlet's section and the LLM, and before the event vote
(`worker.categorise`). Each run it reads the title and lead of recent articles that have
no category but an event's, and no LLM score (an LLM call categorises the stories it
scores), and writes `article_topics` rows as `topic-classifier@1.0.0+<model digest>`.
The category step then treats those rows as another assigner's and drops its event rows.

- **Threshold.** The lowest probability cut-off whose held-out accuracy in `model.json`
  reaches CATEGORY_MIN_ACCURACY. A model that reaches it at no cut-off is not used.
- **At most two.** The main category when its probability reaches the threshold, and the
  second when its probability reaches `SECOND_MIN_PROBABILITY` (training gives a second
  category 0.3 of the target).
- **Sports** needs 0.8 (`STRICT`): stories tagged sports are not bias-scored.
- **Unsure stories** stay uncategorised; the worker remembers them for this model and
  does not read them again until it restarts.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Protocol

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from worker.categorise import CATEGORY_WINDOW, MAX_CATEGORIES, Assignment
from worker.classifier_scorer import FILES, ClassifierModelError, model_digest
from worker.gemini_scorer import BASE_VERSION as GEMINI_VERSION
from worker.llm_scorer import BASE_VERSION as CLAUDE_VERSION

log = logging.getLogger(__name__)

ASSIGNER_NAME = "topic-classifier"
BASE_VERSION = "1.0.0"
OUTPUT = "probs"
SECOND_MIN_PROBABILITY = 0.25
#: Categories with a higher bar, as main or second: a story tagged sports is left out of
#: bias scoring (#846), so a wrong sports tag costs more than a missing one.
STRICT = {"sports": 0.8}
#: Articles fetched more recently are left to the score step's LLM call first.
DELAY = timedelta(hours=1)
#: Scorer names of the LLM families; an article one of them scored is left to the LLM.
LLM_SCORER_NAMES = tuple(v.split("@")[0] for v in (CLAUDE_VERSION, GEMINI_VERSION))
#: Most articles read per run.
BATCH = 200


@dataclass(frozen=True)
class CategoryCandidate:
    id: str
    title: str
    summary: str | None
    language: str


def pick_threshold(
    cutoffs: Mapping[str, Mapping[str, float | None]], min_accuracy: float
) -> float | None:
    """The lowest cut-off whose accuracy reaches `min_accuracy`; None when none does."""
    ok = [
        float(cut)
        for cut, m in cutoffs.items()
        if m.get("accuracy") is not None and float(m["accuracy"] or 0) >= min_accuracy
    ]
    return min(ok) if ok else None


class CategoryModel:
    def __init__(self, model_dir: Path, *, min_accuracy: float) -> None:
        missing = [n for n in FILES if not (model_dir / n).is_file()]
        if missing:
            raise ClassifierModelError(f"{model_dir}: missing {', '.join(missing)}")
        try:
            meta = json.loads((model_dir / "model.json").read_text(encoding="utf-8"))
            self.name = str(meta["name"])
            self.categories: list[str] = [str(c) for c in meta["categories"]]
            self.languages = frozenset(str(x).lower() for x in meta["languages"])
            max_length = int(meta["max_length"])
            cutoffs = dict(meta["test_metrics"]["cutoffs"])
        except (KeyError, TypeError, ValueError, AttributeError) as e:
            raise ClassifierModelError(f"{model_dir}/model.json: {e!r}") from e
        self.version = f"{ASSIGNER_NAME}@{BASE_VERSION}+{model_digest(model_dir)}"
        self.threshold = pick_threshold(cutoffs, min_accuracy)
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
        #: Articles it read and left without a category.
        self.unsure: set[str] = set()

    def probabilities(self, text: str) -> list[float]:
        enc = self.tokenizer.encode(text)
        ids = np.array([enc.ids], dtype=np.int64)
        mask = np.array([enc.attention_mask], dtype=np.int64)
        (probs,) = self.session.run([OUTPUT], {"input_ids": ids, "attention_mask": mask})
        return [float(x) for x in probs[0]]

    def assign(self, text: str) -> list[Assignment]:
        """Up to two categories of `text`, the main one first; none when unsure."""
        if self.threshold is None or not text.strip():
            return []
        probs = self.probabilities(text)
        ranked = sorted(zip(self.categories, probs, strict=True), key=lambda c: -c[1])
        (main, p1), (second, p2) = ranked[0], ranked[1]
        if p1 < max(self.threshold, STRICT.get(main, 0.0)):
            return []
        out = [Assignment(main, self.version, round(p1, 3))]
        if MAX_CATEGORIES > 1 and p2 >= max(SECOND_MIN_PROBABILITY, STRICT.get(second, 0.0)):
            out.append(Assignment(second, self.version, round(p2, 3)))
        return out


def candidate_text(c: CategoryCandidate) -> str:
    """Title and lead, as the model was trained on."""
    return f"{c.title}\n\n{c.summary}" if c.summary else c.title


class ClassifierCategoryStore(Protocol):
    async def classifier_candidates(
        self, *, since: datetime, fetched_before: datetime, skip: Collection[str], limit: int
    ) -> list[CategoryCandidate]:
        """Articles published at or after `since`, fetched before `fetched_before`, with no
        `article_topics` row but `topic-event` ones and no LLM score, not in `skip`."""
        ...

    async def add_classifier_categories(self, rows: Mapping[str, Sequence[Assignment]]) -> None:
        """Store the rows, replacing a `topic-event` row of the same category."""
        ...


@dataclass(frozen=True)
class ClassifyResult:
    read: int = 0
    categorised: int = 0


async def classify_categories(
    store: ClassifierCategoryStore, model: CategoryModel, *, now: datetime, limit: int = BATCH
) -> ClassifyResult:
    if model.threshold is None:
        return ClassifyResult()
    candidates = await store.classifier_candidates(
        since=now - CATEGORY_WINDOW, fetched_before=now - DELAY, skip=model.unsure, limit=limit
    )
    found: dict[str, list[Assignment]] = {}
    for c in candidates:
        rows: list[Assignment] = []
        if c.language.lower().split("-")[0] in model.languages:
            rows = await asyncio.to_thread(model.assign, candidate_text(c))
        if rows:
            found[c.id] = rows
        else:
            model.unsure.add(c.id)
    if found:
        await store.add_classifier_categories(found)
    return ClassifyResult(read=len(candidates), categorised=len(found))


def load_category_model(model_dir: str, *, min_accuracy: float) -> CategoryModel | None:
    """The model in CATEGORY_MODEL_DIR, or None when unset, unusable or never accurate
    enough (logged)."""
    if not model_dir.strip():
        return None
    try:
        model = CategoryModel(Path(model_dir.strip()), min_accuracy=min_accuracy)
    except Exception:
        log.exception("category model in %s not loaded; categories without it", model_dir)
        return None
    if model.threshold is None:
        log.warning("category model %s reaches accuracy %s at no cut-off; not used",
                    model.version, min_accuracy)  # fmt: skip
        return None
    log.info("category model %s on, threshold %s", model.version, model.threshold)
    return model
