"""Export LLM component scores as a training set for the encoder classifier (#646).

Reads the LLM judges' component rows (`llm-rubric@*`, `gemini-rubric@*`) from
`article_scores` and writes one JSONL row per article in the evaluation dataset format
(docs/eval-dataset.md), plus a `weights` field:

    uv run python scripts/export_training_set.py --out /tmp/train.jsonl \\
        --languages en tr --min-confidence 0.3 --exclude ../../data/eval/silver-v1.jsonl

- `text` is exactly what the scorers read (`worker.score_step.score_text`).
- `outlet` is the source id, so training can hold out whole outlets.
- `labels[axis]` is the confidence-weighted mean of the judges' scores; `weights[axis]` is
  their mean confidence, in (0, 1]. An axis no judge scored is `null` in both.
- Per judge (the part of the version before `@`) only the newest row of an article and
  axis counts, so a rescore does not count the same judge twice.

The output holds publisher text: share it only as a private dataset
(docs/classifier-training.md).
"""

from __future__ import annotations

import argparse
import itertools
import json
import logging
import sys
from collections.abc import Collection, Iterable, Iterator
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from worker.prior import SourceContext
from worker.score_step import PendingArticle, score_text
from worker.scoring import AXIS_IDS

log = logging.getLogger("export_training_set")

#: Version prefixes of the LLM judges whose scores are the training targets.
COMPONENT_PREFIXES = ("llm-rubric@", "gemini-rubric@")

QUERY = (
    "SELECT a.id::text, a.url, a.title, a.summary, a.text, a.language, a.country,"
    " a.source_id::text, x.axis_id, x.scorer_version, x.value, x.confidence, x.created_at"
    " FROM article_scores x JOIN articles a ON a.id = x.article_id"
    " WHERE x.confidence > 0 AND ({prefixes}){languages}"
    " ORDER BY a.id"
)


@dataclass(frozen=True)
class ScoreRow:
    """One component score joined with its article."""

    article_id: str
    url: str
    title: str
    summary: str | None
    text: str | None
    language: str
    country: str
    source_id: str
    axis: str
    scorer_version: str
    value: float
    confidence: float
    created_at: datetime


def is_component(version: str) -> bool:
    return version.startswith(COMPONENT_PREFIXES)


def judge(version: str) -> str:
    """The judge a version belongs to: `llm-rubric@1.2.0+abc` -> `llm-rubric`."""
    return version.split("@", 1)[0]


def article_text(row: ScoreRow) -> str:
    source = SourceContext(country=row.country, language=row.language)
    pending = PendingArticle(
        row.article_id, row.title, row.summary, row.text, row.language, row.country, source, ()
    )
    return score_text(pending)


def aggregate(rows: Iterable[ScoreRow], min_confidence: float = 0.0) -> dict[str, Any] | None:
    """The training row of one article's score rows, or None when no axis is left."""
    rows = list(rows)
    if not rows:
        return None
    newest: dict[tuple[str, str], ScoreRow] = {}
    for r in rows:
        if r.axis not in AXIS_IDS or not is_component(r.scorer_version):
            continue
        if r.confidence <= 0 or r.confidence < min_confidence:
            continue
        key = (r.axis, judge(r.scorer_version))
        if key not in newest or r.created_at > newest[key].created_at:
            newest[key] = r
    labels: dict[str, float | None] = dict.fromkeys(AXIS_IDS)
    weights: dict[str, float | None] = dict.fromkeys(AXIS_IDS)
    for axis in AXIS_IDS:
        parts = [r for (a, _), r in newest.items() if a == axis]
        if not parts:
            continue
        total = sum(r.confidence for r in parts)
        mean = sum(r.value * r.confidence for r in parts) / total
        labels[axis] = round(min(1.0, max(-1.0, mean)), 4)
        weights[axis] = round(total / len(parts), 4)
    if all(v is None for v in labels.values()):
        return None
    first = rows[0]
    return {
        "id": first.article_id,
        "text": article_text(first),
        "language": first.language,
        "country": first.country.upper(),
        "outlet": first.source_id,
        "url": first.url,
        "labels": labels,
        "weights": weights,
    }


def load_excluded(paths: Iterable[Path]) -> set[str]:
    """Ids and URLs to leave out: JSONL rows (their `id` and `url`) or one id per line."""
    out: set[str] = set()
    for path in paths:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            if line.startswith("{"):
                row = json.loads(line)
                out.update(str(row[k]) for k in ("id", "url") if row.get(k))
            else:
                out.add(line)
    return out


def export(
    rows: Iterable[ScoreRow],
    *,
    languages: set[str] | None = None,
    min_confidence: float = 0.0,
    exclude: Collection[str] = (),
) -> Iterator[dict[str, Any]]:
    """Training rows of score rows sorted by article id."""
    for article_id, group in itertools.groupby(rows, key=lambda r: r.article_id):
        items = list(group)
        if article_id in exclude or items[0].url in exclude:
            continue
        if languages and items[0].language not in languages:
            continue
        row = aggregate(items, min_confidence)
        if row is not None:
            yield row


def fetch_rows(database_url: str, languages: list[str] | None) -> Iterator[ScoreRow]:
    import psycopg

    prefixes = " OR ".join("x.scorer_version LIKE %s" for _ in COMPONENT_PREFIXES)
    params: list[Any] = [p + "%" for p in COMPONENT_PREFIXES]
    lang_sql = ""
    if languages:
        lang_sql = " AND a.language = ANY(%s)"
        params.append(languages)
    sql = QUERY.format(prefixes=prefixes, languages=lang_sql)
    with psycopg.connect(database_url) as conn, conn.cursor(name="training_export") as cur:
        cur.execute(sql, params)
        for rec in cur:
            yield ScoreRow(*rec)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--languages", nargs="*", help="only these languages (default: all)")
    parser.add_argument("--min-confidence", type=float, default=0.0)
    parser.add_argument(
        "--exclude",
        type=Path,
        nargs="*",
        default=[],
        help="eval sets (JSONL) or id lists whose articles are left out, matched on id or url",
    )
    parser.add_argument("--database-url", help="default: DATABASE_URL from the worker settings")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    if args.database_url is None:
        from worker.config import get_settings

        args.database_url = get_settings().database_url
    languages = set(args.languages) if args.languages else None
    rows = export(
        fetch_rows(args.database_url, args.languages),
        languages=languages,
        min_confidence=args.min_confidence,
        exclude=load_excluded(args.exclude),
    )
    n = 0
    with args.out.open("w", encoding="utf-8") as out:
        for row in rows:
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
            n += 1
    log.info("wrote %d articles to %s", n, args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
