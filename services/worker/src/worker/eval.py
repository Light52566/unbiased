"""Evaluation harness: score a labelled set and report metrics as a markdown table.

Run from services/worker:

    uv run python -m worker.eval --dataset tests/fixtures/eval/tiny.jsonl --scorer dummy

The dataset format is documented in docs/eval-dataset.md. Outlets are split into a
calibration set and a held-out test set, so no outlet appears in both (no source
leakage). A per-axis linear map from score to gold label is fitted on the calibration
rows. The report gives, for the test rows, MAE, calibrated MAE, Spearman and coverage
per axis, per language and per country.
"""

import argparse
import asyncio
import hashlib
import json
import math
import sys
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

from worker.llm_scorer import LLMScoreError, build_llm_scorer
from worker.scoring import AXIS_IDS, AxisId, DummyScorer, ScoreContractError, Scorer, check_score

#: Scorers the CLI can run, by name.
SCORERS: dict[str, Callable[[], Scorer]] = {
    "dummy": DummyScorer,
    "llm": build_llm_scorer,
}

#: Scorer calls in flight at once (`--concurrency`).
DEFAULT_CONCURRENCY = 4

#: Covered points a group needs before Spearman and calibrated MAE are shown.
MIN_N = 3


@dataclass(frozen=True)
class Row:
    id: str
    text: str
    language: str
    country: str
    outlet: str
    labels: dict[AxisId, float]


@dataclass(frozen=True)
class Prediction:
    row: Row
    axis: AxisId
    gold: float
    #: None when the scorer failed or returned confidence 0 (not covered).
    score: float | None


def load_dataset(path: Path) -> list[Row]:
    rows: list[Row] = []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
            labels = {a: float(v) for a, v in d["labels"].items() if v is not None}
            unknown = set(labels) - set(AXIS_IDS)
            if unknown:
                raise ValueError(f"unknown axes {sorted(unknown)}")
            if any(not -1.0 <= v <= 1.0 for v in labels.values()):
                raise ValueError("labels must be in [-1, 1]")
            rows.append(
                Row(
                    id=str(d.get("id", n)),
                    text=str(d["text"]),
                    language=str(d["language"]),
                    country=str(d["country"]).upper(),
                    outlet=str(d["outlet"]),
                    labels=labels,
                )
            )
        except (KeyError, TypeError, ValueError) as e:
            raise ValueError(f"{path}:{n}: {e!r}") from e
    return rows


def split_outlets(rows: Iterable[Row], test_fraction: float = 0.5) -> tuple[set[str], set[str]]:
    """(calibration, test) outlets: a deterministic split, disjoint by construction.

    Outlets are ordered by a hash of their name; the first `test_fraction` go to test.
    With two or more outlets both sides get at least one.
    """
    outlets = sorted({r.outlet for r in rows}, key=lambda o: hashlib.sha256(o.encode()).digest())
    n_test = min(max(1, round(len(outlets) * test_fraction)), max(1, len(outlets) - 1))
    return set(outlets[n_test:]), set(outlets[:n_test])


async def predict(
    scorer: Scorer, rows: Iterable[Row], concurrency: int = DEFAULT_CONCURRENCY
) -> list[Prediction]:
    """Score every labelled (row, axis) pair, at most `concurrency` at a time.

    Predictions come back in dataset order (row, then label order) whatever order the
    calls finish in.
    """
    if concurrency < 1:
        raise ValueError("concurrency must be at least 1")
    semaphore = asyncio.Semaphore(concurrency)

    async def one(row: Row, axis: AxisId, gold: float) -> Prediction:
        score: float | None = None
        async with semaphore:
            try:
                result = await scorer.score(
                    row.text, language=row.language, country=row.country, axis=axis
                )
                check_score(result, text=row.text, axis=axis, scorer_version=scorer.version)
                if result.confidence > 0:
                    score = result.score
            except (LLMScoreError, ScoreContractError) as e:
                print(f"row {row.id} {axis}: {e}", file=sys.stderr)
        return Prediction(row, axis, gold, score)

    jobs = [
        one(row, axis, gold)
        for row in rows
        for axis, gold in row.labels.items()
        if axis in scorer.axes
    ]
    return list(await asyncio.gather(*jobs))


def ranks(values: list[float]) -> list[float]:
    """1-based ranks, ties get their average rank."""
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


def spearman(xs: list[float], ys: list[float]) -> float | None:
    """Spearman rank correlation; None with fewer than 2 points or a constant side."""
    if len(xs) < 2:
        return None
    rx, ry = ranks(xs), ranks(ys)
    mx, my = sum(rx) / len(rx), sum(ry) / len(ry)
    cov = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    vx = sum((a - mx) ** 2 for a in rx)
    vy = sum((b - my) ** 2 for b in ry)
    return None if vx == 0 or vy == 0 else cov / math.sqrt(vx * vy)


def fit_linear(preds: Iterable[Prediction]) -> tuple[float, float]:
    """(slope, intercept) of the least-squares fit gold ~ score; identity if underdetermined."""
    pairs = [(p.score, p.gold) for p in preds if p.score is not None]
    if len(pairs) < 2:
        return 1.0, 0.0
    mx = sum(x for x, _ in pairs) / len(pairs)
    my = sum(y for _, y in pairs) / len(pairs)
    vx = sum((x - mx) ** 2 for x, _ in pairs)
    if vx == 0:
        return 1.0, 0.0
    slope = sum((x - mx) * (y - my) for x, y in pairs) / vx
    return slope, my - slope * mx


@dataclass(frozen=True)
class Metrics:
    n: int
    coverage: float
    mae: float | None
    calibrated_mae: float | None
    spearman: float | None


def metrics(preds: list[Prediction], fit: tuple[float, float], min_n: int = MIN_N) -> Metrics:
    """Group metrics. Spearman and calibrated MAE are None below `min_n` covered points."""
    covered = [p for p in preds if p.score is not None]
    enough = len(covered) >= min_n
    scores = [p.score for p in covered if p.score is not None]
    golds = [p.gold for p in covered]
    slope, intercept = fit
    calibrated = [max(-1.0, min(1.0, slope * s + intercept)) for s in scores]

    def mae(xs: list[float]) -> float | None:
        return sum(abs(x - g) for x, g in zip(xs, golds, strict=True)) / len(xs) if xs else None

    return Metrics(
        n=len(preds),
        coverage=len(covered) / len(preds) if preds else 0.0,
        mae=mae(scores),
        calibrated_mae=mae(calibrated) if enough else None,
        spearman=spearman(scores, golds) if enough else None,
    )


def _fmt(value: float | None) -> str:
    return "–" if value is None else f"{value:.3f}"


def report(scorer_version: str, preds: list[Prediction], calib: set[str], test: set[str]) -> str:
    lines = [
        f"### Score report: `{scorer_version}`",
        "",
        f"Calibration outlets: {', '.join(sorted(calib)) or '–'}  ",
        f"Held-out test outlets: {', '.join(sorted(test)) or '–'}",
        "",
        "Metrics on held-out test outlets. Calibrated MAE applies a linear map fitted "
        f"per axis on the calibration outlets. Spearman and calibrated MAE show `–` below "
        f"{MIN_N} covered points.",
        "",
        "| Axis | Group | n | Coverage | MAE | Calibrated MAE | Spearman |",
        "|---|---|---:|---:|---:|---:|---:|",
    ]
    for axis in AXIS_IDS:
        on_axis = [p for p in preds if p.axis == axis]
        test_preds = [p for p in on_axis if p.row.outlet in test]
        if not test_preds:
            continue
        fit = fit_linear(p for p in on_axis if p.row.outlet in calib)
        groups: list[tuple[str, list[Prediction]]] = [("all", test_preds)]
        for key in ("language", "country"):
            for value in sorted({getattr(p.row, key) for p in test_preds}):
                groups.append(
                    (f"{key}={value}", [p for p in test_preds if getattr(p.row, key) == value])
                )
        for name, group in groups:
            m = metrics(group, fit)
            lines.append(
                f"| {axis} | {name} | {m.n} | {m.coverage:.0%} | {_fmt(m.mae)} "
                f"| {_fmt(m.calibrated_mae)} | {_fmt(m.spearman)} |"
            )
    return "\n".join(lines) + "\n"


async def evaluate(
    scorer: Scorer,
    rows: list[Row],
    test_fraction: float = 0.5,
    concurrency: int = DEFAULT_CONCURRENCY,
) -> str:
    calib, test = split_outlets(rows, test_fraction)
    if not calib:
        print(
            "warning: only one outlet, so there is no calibration set; "
            "calibrated MAE falls back to the identity map and equals raw MAE",
            file=sys.stderr,
        )
    return report(scorer.version, await predict(scorer, rows, concurrency), calib, test)


async def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="python -m worker.eval", description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True, help="labelled JSONL file")
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--scorer", choices=sorted(SCORERS))
    which.add_argument(
        "--classifier", type=Path, metavar="DIR", help="trained classifier model directory"
    )
    parser.add_argument("--test-fraction", type=float, default=0.5)
    parser.add_argument("--output", type=Path, help="also append the report to this file")
    parser.add_argument(
        "--concurrency",
        type=int,
        default=DEFAULT_CONCURRENCY,
        help=f"scorer calls in flight at once, default {DEFAULT_CONCURRENCY}",
    )
    args = parser.parse_args(argv)
    if not 0 < args.test_fraction < 1:
        parser.error("--test-fraction must be between 0 and 1")
    if args.concurrency < 1:
        parser.error("--concurrency must be at least 1")
    if args.classifier is not None:
        from worker.classifier_scorer import ClassifierScorer

        scorer: Scorer = ClassifierScorer(args.classifier)
    else:
        scorer = SCORERS[args.scorer]()
    text = await evaluate(scorer, load_dataset(args.dataset), args.test_fraction, args.concurrency)
    print(text)
    if args.output is not None:
        with args.output.open("a", encoding="utf-8") as f:
            f.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
