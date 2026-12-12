"""scripts/export_training_set.py: LLM component scores -> training JSONL (#646).

Score rows are a fixture; nothing touches the database.
"""

import importlib.util
import json
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from worker.eval import load_dataset

SCRIPT = Path(__file__).parents[1] / "scripts" / "export_training_set.py"
_spec = importlib.util.spec_from_file_location("export_training_set", SCRIPT)
assert _spec and _spec.loader
ets = importlib.util.module_from_spec(_spec)
sys.modules["export_training_set"] = ets
_spec.loader.exec_module(ets)

T0 = datetime(2026, 12, 1, tzinfo=UTC)
T1 = datetime(2026, 12, 2, tzinfo=UTC)

TR = {
    "article_id": "a1",
    "url": "https://haber.example/asgari-ucret",
    "title": "Asgari ücrete yüzde 30 zam ",
    "summary": "Kısa özet",
    "text": "Hükümet asgari ücrete yüzde 30 zam yaptı. Sendikalar zammı yetersiz buldu.",
    "language": "tr",
    "country": "tr",
    "source_id": "src-tr",
}
EN = {
    "article_id": "b2",
    "url": "https://news.example/tax",
    "title": "Senate passes tax cut",
    "summary": "The bill lowers the top rate.",
    "text": None,
    "language": "en",
    "country": "US",
    "source_id": "src-us",
}


def row(
    article: dict[str, Any], axis: str, version: str, value: float, conf: float, at: datetime = T0
) -> Any:
    return ets.ScoreRow(
        **article, axis=axis, scorer_version=version, value=value, confidence=conf, created_at=at
    )


FIXTURE = [
    # Turkish article: two judges on economic, one on government alignment, social missing.
    row(TR, "economic", "llm-rubric@1.2.0+aaa", -0.4, 0.8),
    row(TR, "economic", "gemini-rubric@1.0.0+bbb", 0.2, 0.4),
    row(TR, "government_alignment", "llm-rubric@1.2.0+aaa", -0.6, 0.9),
    # Not an LLM component: ignored.
    row(TR, "social", "blend@1.1.0+ccc", 0.5, 0.9),
    row(TR, "social", "source-prior@1.0.0", 0.5, 0.9),
    # English article: an older llm-rubric version is replaced by the newer row.
    row(EN, "economic", "llm-rubric@1.1.0+old", -0.9, 0.9, T0),
    row(EN, "economic", "llm-rubric@1.2.0+new", 0.5, 0.5, T1),
    row(EN, "social", "llm-rubric@1.2.0+new", 0.1, 0.2, T1),
    row(EN, "government_alignment", "llm-rubric@1.2.0+new", 0.0, 0.0, T1),
]


def exported(**kw: Any) -> dict[str, dict[str, Any]]:
    return {r["id"]: r for r in ets.export(FIXTURE, **kw)}


def test_confidence_weighted_mean_per_axis_with_missing_axis() -> None:
    tr = exported()["a1"]
    # (-0.4 * 0.8 + 0.2 * 0.4) / 1.2 = -0.2
    assert tr["labels"] == {"economic": -0.2, "social": None, "government_alignment": -0.6}
    assert tr["weights"] == {"economic": 0.6, "social": None, "government_alignment": 0.9}
    assert tr["language"] == "tr" and tr["country"] == "TR" and tr["outlet"] == "src-tr"


def test_text_is_what_the_scorers_read() -> None:
    rows = exported()
    assert rows["a1"]["text"] == (
        "Asgari ücrete yüzde 30 zam\n\nHükümet asgari ücrete yüzde 30 zam yaptı. "
        "Sendikalar zammı yetersiz buldu."
    )
    assert rows["b2"]["text"] == "Senate passes tax cut\n\nThe bill lowers the top rate."


def test_newest_row_per_judge_counts_and_zero_confidence_is_dropped() -> None:
    en = exported()["b2"]
    assert en["labels"] == {"economic": 0.5, "social": 0.1, "government_alignment": None}


def test_filters_language_confidence_and_excluded_ids() -> None:
    assert set(exported(languages={"tr"})) == {"a1"}
    high = exported(min_confidence=0.5)
    assert high["a1"]["labels"]["economic"] == -0.4
    assert high["b2"]["labels"]["social"] is None
    assert set(exported(exclude={"a1"})) == {"b2"}
    assert set(exported(exclude={"https://news.example/tax"})) == {"a1"}
    assert exported(min_confidence=0.95) == {}


def test_excluded_ids_come_from_eval_sets_or_id_lists(tmp_path: Path) -> None:
    jsonl = tmp_path / "eval.jsonl"
    jsonl.write_text(json.dumps({"id": "x-1", "url": "https://e/1", "text": "t"}) + "\n\n")
    ids = tmp_path / "ids.txt"
    ids.write_text("a1\n b2 \n")
    assert ets.load_excluded([jsonl, ids]) == {"x-1", "https://e/1", "a1", "b2"}


def test_output_loads_as_an_eval_dataset(tmp_path: Path) -> None:
    path = tmp_path / "train.jsonl"
    path.write_text(
        "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in ets.export(FIXTURE)),
        encoding="utf-8",
    )
    rows = {r.id: r for r in load_dataset(path)}
    assert rows["a1"].labels == {"economic": -0.2, "government_alignment": -0.6}
    assert rows["a1"].outlet == "src-tr"


@pytest.mark.parametrize(
    ("version", "expected"),
    [("llm-rubric@1.2.0+a", True), ("gemini-rubric@1.0.0", True), ("blend@1.1.0", False)],
)
def test_is_component(version: str, expected: bool) -> None:
    assert ets.is_component(version) is expected
