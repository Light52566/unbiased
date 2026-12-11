"""Compare a multilingual NER model with the entity heuristic of the event merge (#511).

spaCy is not a worker dependency; run this with it added for the one run:

    uv run --with spacy --with "xx_ent_wiki_sm @ https://github.com/explosion/\
spacy-models/releases/download/xx_ent_wiki_sm-3.8.0/xx_ent_wiki_sm-3.8.0-py3-none-any.whl" \
        python scripts/ner_compare.py [sample.json]

It prints, for the heuristic and for NER entities (whole names, and per-word stems as the
heuristic does):
- AMI and false-merge pairs after cluster + merge (`worker.event_eval.evaluate`) at the
  configured thresholds, at the strict cluster threshold, and with looser merge
  thresholds where the entity check has to do more of the work;
- the entity check on its own: for every pair of stories, does it pass
  (>= EVENT_MERGE_MIN_SHARED_ENTITIES shared), split by same/cross language;
- extraction runtime.
"""

import asyncio
import itertools
import json
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import spacy  # type: ignore[import-not-found]

from worker.config import Settings
from worker.event_eval import SAMPLE, STRICT_CLUSTER_THRESHOLD, evaluate
from worker.merge import MIN_WORD_LENGTH, STEM_LENGTH, _fold, article_entities

Extractor = Callable[[str, str | None], frozenset[str]]


def ner_extractors(nlp: Any) -> dict[str, Extractor]:
    def ents(text: str) -> list[str]:
        return [e.text for e in nlp(text).ents] if text else []

    def whole(title: str, summary: str | None) -> frozenset[str]:
        return frozenset(_fold(e) for e in ents(title) + ents(summary or ""))

    def stems(title: str, summary: str | None) -> frozenset[str]:
        return frozenset(
            _fold(w)[:STEM_LENGTH]
            for e in ents(title) + ents(summary or "")
            for w in e.split()
            if len(w) >= MIN_WORD_LENGTH
        )

    return {"ner-whole": whole, "ner-stem": stems}


def cached(fn: Extractor) -> Extractor:
    memo: dict[tuple[str, str | None], frozenset[str]] = {}

    def wrapped(title: str, summary: str | None) -> frozenset[str]:
        key = (title, summary)
        if key not in memo:
            memo[key] = fn(title, summary)
        return memo[key]

    return wrapped


def gate_table(stories: list[dict[str, Any]], fn: Extractor, min_shared: int) -> str:
    """Pairs passing the entity check, split by gold and language."""
    ents = {s["key"]: fn(s["title"], s["summary"]) for s in stories}
    counts = {k: [0, 0] for k in ("same-event", "diff-event")}
    cross = {k: [0, 0] for k in ("same-event", "diff-event")}
    for a, b in itertools.combinations(stories, 2):
        kind = "same-event" if a["event"] == b["event"] else "diff-event"
        passed = len(ents[a["key"]] & ents[b["key"]]) >= min_shared
        table = cross if a["language"] != b["language"] else counts
        table[kind][0] += passed
        table[kind][1] += 1
    return (
        f"same-lang same-event {counts['same-event'][0]}/{counts['same-event'][1]}"
        f"  diff-event {counts['diff-event'][0]}/{counts['diff-event'][1]}"
        f" | cross-lang same-event {cross['same-event'][0]}/{cross['same-event'][1]}"
        f"  diff-event {cross['diff-event'][0]}/{cross['diff-event'][1]}"
    )


async def main(sample: dict[str, Any]) -> None:
    stories = sample["stories"]
    settings = Settings()
    min_shared = settings.event_merge_min_shared_entities

    t = time.perf_counter()
    nlp = spacy.load("xx_ent_wiki_sm")
    print(f"spaCy {spacy.__version__} xx_ent_wiki_sm load: {time.perf_counter() - t:.2f}s")

    raw = {"heuristic": article_entities, **ner_extractors(nlp)}
    for name, fn in raw.items():
        t = time.perf_counter()
        for _ in range(5):
            for s in stories:
                fn(s["title"], s["summary"])
        ms = (time.perf_counter() - t) / (5 * len(stories)) * 1000
        print(f"{name:10s} extraction: {ms:.3f} ms/article")
    extractors = {k: cached(v) for k, v in raw.items()}

    print("\nentities per story (heuristic | ner-whole):")
    for s in stories:
        h = sorted(extractors["heuristic"](s["title"], s["summary"]))
        n = sorted(extractors["ner-whole"](s["title"], s["summary"]))
        print(f"  {s['key']:16s} {h} | {n}")

    print(f"\nentity check alone (pairs with >= {min_shared} shared entities):")
    for name, fn in extractors.items():
        print(f"  {name:10s} {gate_table(stories, fn, min_shared)}")

    print("\ncluster thr  merge thr | " + " | ".join(f"{n:>24s}" for n in extractors))
    print(" " * 22 + "| " + " | ".join(f"{'events  AMI    false':>24s}" for _ in extractors))
    runs = [
        (settings.cluster_similarity_threshold, settings.event_merge_threshold),
        (STRICT_CLUSTER_THRESHOLD, settings.event_merge_threshold),
        *((STRICT_CLUSTER_THRESHOLD, m) for m in (0.65, 0.60, 0.55, 0.50, 0.45, 0.40)),
    ]
    for cluster_thr, merge_thr in runs:
        cells = []
        for fn in extractors.values():
            r = await evaluate(
                sample,
                cluster_threshold=cluster_thr,
                merge_threshold=merge_thr,
                min_shared=min_shared,
                entities=fn,
            )
            cells.append(f"{r.merged_events:6d}  {r.merged_ami:.3f}  {r.false_merge_pairs:5d}")
        print(f"{cluster_thr:11.2f}  {merge_thr:9.2f} | " + " | ".join(f"{c:>24s}" for c in cells))


if __name__ == "__main__":
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else SAMPLE
    asyncio.run(main(json.loads(path.read_text())))
