"""training/train_category.py: data, targets and metrics (no torch; the model is GPU-only).

Rows in Turkish, German and Spanish, as the in-thread category labels come (#848).
"""

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType

import pytest
import yaml

ROOT = Path(__file__).parents[1] / "training"


def _load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, ROOT / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # train_category imports train_classifier by name
    spec.loader.exec_module(module)
    return module


tc = _load("train_classifier")
cat = _load("train_category")


def write(path: Path, rows: list[dict[str, object]]) -> None:
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))


def test_ids_match_the_topic_taxonomy() -> None:
    taxonomy = yaml.safe_load(
        (ROOT.parents[2] / "data" / "topics" / "categories.yaml").read_text(encoding="utf-8")
    )
    assert set(cat.CATEGORIES) == set(taxonomy)
    assert len(cat.CATEGORIES) == len(set(cat.CATEGORIES))


def test_rows_without_outlet_or_language_stop_training(tmp_path: Path) -> None:
    write(
        tmp_path / "categories-all.jsonl",
        [
            {
                "id": "a",
                "text": "Galatasaray kazandı",
                "language": "tr",
                "outlet": "sabah.com.tr",
                "category": "sports",
            },  # fmt: skip
            {"id": "b", "text": "Wahl in Berlin", "outlet": "taz.de", "category": "politics"},
            {"id": "c", "text": "Elecciones", "language": "es", "category": "politics"},
        ],
    )
    rows = tc.load_rows([tmp_path], field="category")
    with pytest.raises(SystemExit, match="2 rows lack outlet or language, e.g. b, c"):
        cat.check_fields(rows)
    cat.check_fields(rows[:1])


def test_bias_and_category_files_share_a_dataset_and_ids(tmp_path: Path) -> None:
    write(
        tmp_path / "categories-all.jsonl",
        [
            {
                "id": "a",
                "text": "Galatasaray derbiyi kazandı",
                "language": "tr",
                "outlet": "sabah",
                "category": "sports",
            },  # fmt: skip
            {
                "id": "b",
                "text": "Merkez Bankası faizi sabit tuttu",
                "language": "tr",
                "outlet": "aa",
                "category": "economy",
                "category2": "politics",
            },  # fmt: skip
        ],
    )
    write(
        tmp_path / "inthread-all.jsonl",
        [
            {
                "id": "b",
                "text": "Merkez Bankası faizi sabit tuttu",
                "language": "tr",
                "outlet": "aa",
                "labels": {"economic": 0.1},
            }
        ],  # fmt: skip
    )
    # The category file sorts first, but its row b must not hide the labelled row b.
    bias = tc.load_rows([tmp_path])
    assert [(r["id"], r["labels"]) for r in bias] == [("b", {"economic": 0.1})]
    cats = tc.load_rows([tmp_path], field="category")
    assert [r["id"] for r in cats] == ["a", "b"]


def test_target_spreads_over_a_second_category() -> None:
    main_only = cat.target({"category": "sports"})
    assert main_only[cat.CATEGORIES.index("sports")] == 1.0 and sum(main_only) == 1.0
    both = cat.target({"category": "economy", "category2": "politics"})
    assert both[cat.CATEGORIES.index("economy")] == pytest.approx(0.7)
    assert both[cat.CATEGORIES.index("politics")] == pytest.approx(0.3)
    # A repeated or unknown second id counts as none.
    assert cat.target({"category": "health", "category2": "health"}) == cat.target(
        {"category": "health", "category2": "weather"}
    )
    assert cat.usable({"category": "economy"}) and not cat.usable({"category": "weather"})


def one_hot(c: str, p: float = 0.9, second: str | None = None) -> list[float]:
    probs = [0.0] * len(cat.CATEGORIES)
    probs[cat.CATEGORIES.index(c)] = p
    if second:
        probs[cat.CATEGORIES.index(second)] = 1 - p
    return probs


def test_metrics_report_accuracy_top2_baseline_and_cutoffs() -> None:
    rows = [
        {"category": "economy"},  # Ekonomi: right
        {"category": "politics"},  # Politik: second guess
        {"category": "sports"},  # Fußball: right, unsure
        {"category": "economy"},  # Economía: wrong
    ]
    probs = [
        one_hot("economy"),
        one_hot("economy", 0.6, second="politics"),
        one_hot("sports", 0.4),
        one_hot("world", 0.8),
    ]
    m = cat.category_metrics(probs, rows, cat.majority_category(rows))
    assert (m["n"], m["accuracy"], m["top2_hit"]) == (4, 0.5, 0.75)
    assert m["baseline_accuracy"] == 0.5  # always "economy"
    assert m["per_category"]["economy"] == {"n": 2, "precision": 0.5, "recall": 0.5}
    assert m["per_category"]["world"] == {"n": 0, "precision": 0.0, "recall": None}
    assert m["cutoffs"]["0.5"] == {"coverage": 0.75, "accuracy": pytest.approx(0.3333)}
    assert m["cutoffs"]["0.9"] == {"coverage": 0.25, "accuracy": 1.0}
    # F1: economy 0.5, politics 0, sports 1.0.
    assert m["macro_f1"] == pytest.approx(0.5)
    assert cat.category_metrics([], [], "economy") == {"n": 0}
