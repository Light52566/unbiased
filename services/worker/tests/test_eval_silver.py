"""data/eval/silver-v1.jsonl: the model-labelled (silver) evaluation set.

Checks that the file loads with the eval harness and keeps the promises its README makes.
"""

import json
from collections import defaultdict
from pathlib import Path
from typing import Any

import pytest
import yaml

from worker import eval as ev
from worker.scoring import AXIS_IDS

REPO = Path(__file__).resolve().parents[3]
SILVER = REPO / "data" / "eval" / "silver-v1.jsonl"
OUTLETS = REPO / "data" / "eval" / "outlets.yaml"
# Belgium is covered only through Politico Europe, the one Brussels outlet in the list.
SINGLE_OUTLET_COUNTRIES = {"BE"}
MAX_EXCERPT_WORDS = 125


@pytest.fixture(scope="module")
def raw() -> list[dict[str, Any]]:
    lines = SILVER.read_text(encoding="utf-8").splitlines()
    return [json.loads(line) for line in lines if line.strip()]


def test_loads_with_eval_harness() -> None:
    rows = ev.load_dataset(SILVER)
    assert len(rows) >= 250
    assert len({r.id for r in rows}) == len(rows)
    for axis in AXIS_IDS:
        assert sum(axis in r.labels for r in rows) >= 50, axis
    assert all(r.labels for r in rows), "every row labels at least one axis"


def test_covers_launch_countries_with_several_outlets() -> None:
    outlets: dict[str, set[str]] = defaultdict(set)
    for r in ev.load_dataset(SILVER):
        outlets[r.country].add(r.outlet)
    assert set(outlets) == {"BE", "DE", "ES", "FR", "IT", "PL", "TR"}
    for country, names in outlets.items():
        if country not in SINGLE_OUTLET_COUNTRIES:
            assert len(names) >= 2, country


def test_rows_match_the_outlet_list(raw: list[dict[str, Any]]) -> None:
    listed = {o["id"]: o for o in yaml.safe_load(OUTLETS.read_text(encoding="utf-8"))["outlets"]}
    for row in raw:
        outlet = listed[row["outlet"]]
        assert row["country"] == outlet["country"], row["id"]
        assert row["language"] == outlet["language"], row["id"]


def test_rows_are_marked_silver_with_rationale(raw: list[dict[str, Any]]) -> None:
    for row in raw:
        assert row["set"] == "silver-v1"
        assert row["labeller"]["kind"] == "model"
        assert row["labeller"]["model"]
        assert row["label_confidence"] in {"high", "medium", "low"}
        assert len(row["rationale"].split()) >= 5, row["id"]
        assert row["url"].startswith("https://"), row["id"]


def test_only_excerpts_are_stored(raw: list[dict[str, Any]]) -> None:
    # Headline and lead only: full article text stays with the publisher.
    for row in raw:
        assert len(row["text"].split()) <= MAX_EXCERPT_WORDS, row["id"]
