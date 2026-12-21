"""Export LLM-scored articles as a training set for the cheap classifiers (#57, #58).

Reads the LLM judges' component scores (`llm-rubric@…`, `gemini-rubric@…`) from
`article_scores`, averages them per article and axis, weighted by each judge's
confidence, and writes JSONL in the evaluation dataset format (docs/eval-dataset.md)
with one extra field, `weights`: the summed judge confidence per axis, which the
training script uses as a per-axis sample weight.

    uv run python scripts/export_training_set.py --out /tmp/train.jsonl
    uv run python scripts/export_training_set.py --languages tr --out /tmp/train-tr.jsonl

The text is exactly what the scorers read (`worker.score_step.score_text`). `outlet` is
the source's web host (`aa.com.tr`), so the training script can hold out whole outlets
and rows labelled elsewhere (in-thread files) name the same outlet the same way. Rows
whose id is in an `--exclude` file (eval-set JSONL, one object per line with `id`) are
skipped so a human evaluation set never leaks into training. That match is by article id
only: other articles from the same outlets are still exported. To hold those outlets out
too, pass the eval set to `--exclude-outlets`, which drops every article whose outlet is
named in an `outlet` field there. The output holds publisher
text: upload it to Kaggle only as a **private** dataset (docs/classifier-training.md).
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from collections import defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import psycopg

from worker.config import Settings
from worker.gemini_scorer import BASE_VERSION as GEMINI_BASE
from worker.llm_scorer import BASE_VERSION as CLAUDE_BASE
from worker.scoring import AXIS_IDS, AxisId

log = logging.getLogger("export_training_set")

#: Scorer families whose scores are labels: "llm-rubric", "gemini-rubric".
LLM_FAMILIES = tuple(base.split("@")[0] for base in (CLAUDE_BASE, GEMINI_BASE))

QUERY = """
SELECT a.id::text, a.title, a.summary, a.text, a.language, a.country, a.source_id::text,
       src.url, s.axis_id, s.scorer_version, s.value, s.confidence
FROM article_scores s JOIN articles a ON a.id = s.article_id
JOIN sources src ON src.id = a.source_id
WHERE split_part(s.scorer_version, '@', 1) = ANY(%s) AND s.confidence > 0
ORDER BY a.id, s.axis_id, s.scorer_version
"""


@dataclass(frozen=True)
class ScoreRow:
    article_id: str
    title: str
    summary: str | None
    text: str | None
    language: str
    country: str
    source_id: str
    source_url: str | None
    axis: str
    scorer_version: str
    value: float
    confidence: float


def outlet_key(url: str | None, fallback: str) -> str:
    """The outlet's web host without "www.", e.g. "aa.com.tr": the same key the in-thread
    labelled files use, so one outlet never lands on both sides of the held-out split."""
    host = urlsplit(url or "").hostname or ""
    host = host.lower().removeprefix("www.")
    return host or fallback


def primary_language(tag: str) -> str:
    """Primary subtag of a BCP 47 tag, lower case: "en-US" -> "en"."""
    return tag.strip().replace("_", "-").split("-")[0].lower()


def article_text(title: str, summary: str | None, text: str | None) -> str:
    """Same as `worker.score_step.score_text`: title, then body (or summary)."""
    body = text or summary or ""
    return f"{title.strip()}\n\n{body.strip()}".strip()


def aggregate(
    rows: Iterable[ScoreRow],
    *,
    languages: frozenset[str] | None = None,
    min_confidence: float = 0.0,
    exclude: frozenset[str] = frozenset(),
    exclude_outlets: frozenset[str] = frozenset(),
) -> Iterator[dict[str, object]]:
    """One training row per article, from its LLM score rows (any order).

    Each axis label is the confidence-weighted mean of the judges' scores; its weight is
    their summed confidence. An axis whose summed confidence is below `min_confidence`
    is left out; an article with no axis left is skipped. Axes outside AXIS_IDS are ignored.
    Articles whose id is in `exclude` or whose outlet is in `exclude_outlets` are skipped.
    """
    by_article: dict[str, list[ScoreRow]] = defaultdict(list)
    for r in rows:
        by_article[r.article_id].append(r)
    for article_id in sorted(by_article):
        group = by_article[article_id]
        first = group[0]
        language = primary_language(first.language)
        outlet = outlet_key(first.source_url, first.source_id)
        if article_id in exclude or outlet in exclude_outlets:
            continue
        if languages is not None and language not in languages:
            continue
        sums: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
        for r in group:
            if r.axis in AXIS_IDS:
                sums[r.axis][0] += r.value * r.confidence
                sums[r.axis][1] += r.confidence
        labels: dict[AxisId, float] = {}
        weights: dict[AxisId, float] = {}
        for axis in AXIS_IDS:
            total, weight = sums.get(axis, (0.0, 0.0))
            if weight > 0 and weight >= min_confidence:
                labels[axis] = round(max(-1.0, min(1.0, total / weight)), 4)
                weights[axis] = round(weight, 4)
        if not labels:
            continue
        yield {
            "id": article_id,
            "text": article_text(first.title, first.summary, first.text),
            "language": language,
            "country": first.country.upper(),
            "outlet": outlet,
            "labels": labels,
            "weights": weights,
        }


def load_exclude(paths: Iterable[Path]) -> frozenset[str]:
    ids: set[str] = set()
    for path in paths:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                ids.add(str(json.loads(line)["id"]))
    return frozenset(ids)


def load_exclude_outlets(paths: Iterable[Path]) -> frozenset[str]:
    """Outlets named in eval-set JSONL files, normalised like `outlet_key` (lower case,
    no "www."), so "www.AA.com.tr" in an eval set holds out "aa.com.tr"."""
    outlets: set[str] = set()
    for path in paths:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                outlet = str(json.loads(line)["outlet"]).strip().lower().removeprefix("www.")
                if outlet:
                    outlets.add(outlet)
    return frozenset(outlets)


def fetch_rows(database_url: str) -> Iterator[ScoreRow]:
    with psycopg.connect(database_url) as conn, conn.cursor(name="export") as cur:
        cur.execute(QUERY, (list(LLM_FAMILIES),))
        for rec in cur:
            yield ScoreRow(*rec)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--languages", nargs="*", help="BCP 47 codes to keep (default: all)")
    parser.add_argument("--min-confidence", type=float, default=0.0)
    parser.add_argument("--exclude", type=Path, nargs="*", default=[], help="eval-set JSONL")
    parser.add_argument(
        "--exclude-outlets",
        type=Path,
        nargs="*",
        default=[],
        help="eval-set JSONL: drop every article from the outlets it names",
    )
    parser.add_argument("--database-url", default=None, help="default: DATABASE_URL")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    url = args.database_url or Settings().database_url
    languages = frozenset(primary_language(x) for x in args.languages) if args.languages else None
    counts: dict[str, int] = defaultdict(int)
    with args.out.open("w", encoding="utf-8") as out:
        for row in aggregate(
            fetch_rows(url),
            languages=languages,
            min_confidence=args.min_confidence,
            exclude=load_exclude(args.exclude),
            exclude_outlets=load_exclude_outlets(args.exclude_outlets),
        ):
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
            counts[str(row["language"])] += 1
    for language, n in sorted(counts.items()):
        log.info("%s: %d articles", language, n)
    log.info("wrote %d articles to %s", sum(counts.values()), args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
