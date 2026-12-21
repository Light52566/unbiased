"""scripts/export_training_set.py and training/train_classifier.py (no DB, no model).

The training script runs standalone on Kaggle, so its data and metric helpers are
tested here without torch: the model code itself is GPU-only.
"""

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType

import pytest

from worker.eval import Row
from worker.eval import split_outlets as eval_split
from worker.prior import SourceContext
from worker.score_step import PendingArticle, score_text

ROOT = Path(__file__).parents[1]


def _load(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


ex = _load("export_training_set", ROOT / "scripts" / "export_training_set.py")
tc = _load("train_classifier", ROOT / "training" / "train_classifier.py")


def score_row(article: str, axis: str, version: str, value: float, conf: float, **kw):  # type: ignore[no-untyped-def]
    base = {
        "title": "Merkez Bankası faizi sabit tuttu",
        "summary": "Özet",
        "text": "Kurul enflasyonun düştüğünü söyledi.",
        "language": "TR",
        "country": "tr",
        "source_id": "src-a",
        "source_url": "https://www.aa.com.tr/tr",
    }
    base.update(kw)
    return ex.ScoreRow(
        article, axis=axis, scorer_version=version, value=value, confidence=conf, **base
    )


def test_aggregate_weights_judges_by_confidence_and_skips_missing_axes() -> None:
    rows = [
        score_row("a1", "economic", "llm-rubric@1.2.0+x", 0.6, 0.9),
        score_row("a1", "economic", "gemini-rubric@1.0.0+y", 0.0, 0.3),
        score_row("a1", "government_alignment", "llm-rubric@1.2.0+x", -0.4, 0.5),
    ]
    [out] = list(ex.aggregate(rows))
    assert out["labels"] == {"economic": 0.45, "government_alignment": -0.4}
    assert out["weights"] == {"economic": 1.2, "government_alignment": 0.5}
    assert "social" not in out["labels"]  # never scored: no label, not a zero
    assert (out["language"], out["country"], out["outlet"]) == ("tr", "TR", "aa.com.tr")


def test_aggregate_text_matches_what_scorers_read() -> None:
    [out] = list(ex.aggregate([score_row("a1", "social", "llm-rubric@1", 0.1, 1.0, text=None)]))
    source = SourceContext(country="TR", language="tr", kind=None, prior_ratings=())
    article = PendingArticle(
        "a1", "Merkez Bankası faizi sabit tuttu", "Özet", None, "tr", "TR", source, ("social",)
    )
    assert out["text"] == score_text(article)


def test_aggregate_filters() -> None:
    rows = [
        score_row("a1", "economic", "llm-rubric@1", 0.2, 0.4),
        score_row("a2", "economic", "llm-rubric@1", 0.2, 0.9, language="en", country="US"),
        score_row("a3", "economic", "llm-rubric@1", 0.2, 0.9),
        score_row("a4", "unknown_axis", "llm-rubric@1", 0.2, 0.9),
    ]
    out = list(
        ex.aggregate(
            rows, languages=frozenset({"tr"}), min_confidence=0.5, exclude=frozenset({"a3"})
        )
    )
    assert out == []  # a1 too unsure, a2 English, a3 in an eval set, a4 no known axis
    assert [r["id"] for r in ex.aggregate(rows)] == ["a1", "a2", "a3"]


def test_exclude_outlets_drops_every_article_from_eval_set_outlets(tmp_path: Path) -> None:
    eval_set = tmp_path / "eval-tr.jsonl"
    eval_set.write_text(
        json.dumps({"id": "e1", "outlet": "www.AA.com.tr", "labels": {}}) + "\n\n",
        encoding="utf-8",
    )
    outlets = ex.load_exclude_outlets([eval_set])
    assert outlets == frozenset({"aa.com.tr"})
    rows = [
        score_row("a1", "economic", "llm-rubric@1", 0.2, 0.9),  # aa.com.tr, not in eval by id
        score_row("a2", "economic", "llm-rubric@1", 0.2, 0.9, source_url="https://sozcu.com.tr"),
    ]
    # --exclude alone (by id) keeps a1: same outlet as the eval set, different article.
    assert [r["id"] for r in ex.aggregate(rows, exclude=ex.load_exclude([eval_set]))] == [
        "a1",
        "a2",
    ]
    assert [r["id"] for r in ex.aggregate(rows, exclude_outlets=outlets)] == ["a2"]


def test_exported_rows_load_as_an_eval_dataset(tmp_path: Path) -> None:
    from worker.eval import load_dataset

    path = tmp_path / "train.jsonl"
    rows = [score_row("a1", "economic", "llm-rubric@1", 0.3, 1.0)]
    path.write_text("".join(json.dumps(r) + "\n" for r in ex.aggregate(rows)))
    [row] = load_dataset(path)
    assert row.labels == {"economic": 0.3}


def test_llm_families_cover_both_judges() -> None:
    assert set(ex.LLM_FAMILIES) == {"llm-rubric", "gemini-rubric"}


def test_training_split_matches_eval_split() -> None:
    outlets = {f"outlet-{i}" for i in range(17)}
    rows = [Row(o, "t", "en", "US", o, {}) for o in outlets]
    for fraction in (0.2, 0.5):
        assert tc.split_outlets(outlets, fraction) == eval_split(rows, fraction)


def test_targets_mask_missing_axes() -> None:
    labels, weights = tc.targets(
        {"labels": {"social": -0.5, "economic": None}, "weights": {"social": 1.5}}
    )
    assert labels == [0.0, -0.5, 0.0]
    assert weights == [0.0, 1.5, 0.0]
    assert tc.AXES == ("economic", "social", "government_alignment")


def test_metrics_per_axis_with_baseline() -> None:
    rows = [{"labels": {"economic": g}} for g in (-0.5, 0.0, 0.5, 1.0)]
    preds = [[g + 0.1, 0.0, 0.0] for g in (-0.5, 0.0, 0.5, 1.0)]
    report = tc.metrics(preds, rows, {"economic": 0.0, "social": 0.0, "government_alignment": 0.0})
    assert report["economic"]["n"] == 4
    assert report["economic"]["mae"] == pytest.approx(0.1)
    assert report["economic"]["spearman"] == pytest.approx(1.0)
    assert report["economic"]["baseline_mae"] == pytest.approx(0.5)
    assert report["social"] == {"n": 0, "mae": None, "spearman": None, "baseline_mae": None}


def test_spearman_handles_ties_and_constants() -> None:
    assert tc.spearman([1, 2, 2, 3], [1, 2, 2, 3]) == pytest.approx(1.0)
    assert tc.spearman([1, 1, 1], [1, 2, 3]) is None
    assert tc.spearman([1, 2], [2, 1]) is None


def test_load_rows_filters_languages(tmp_path: Path) -> None:
    path = tmp_path / "d.jsonl"
    path.write_text('{"language": "TR", "labels": {}}\n\n{"language": "en", "labels": {}}\n')
    assert len(tc.load_rows(path, ["tr"])) == 1
    assert len(tc.load_rows(path)) == 2


def test_regional_tags_merge_into_the_primary_language(tmp_path: Path) -> None:
    rows = [score_row("a1", "economic", "llm-rubric@1", 0.2, 0.9, language="en-US", country="US")]
    [out] = list(ex.aggregate(rows, languages=frozenset({"en"})))
    assert out["language"] == "en"
    path = tmp_path / "d.jsonl"
    path.write_text('{"language": "it-IT", "labels": {}}\n{"language": "it", "labels": {}}\n')
    loaded = tc.load_rows(path, ["it"])
    assert [r["language"] for r in loaded] == ["it", "it"]
    assert ex.primary_language("pt_BR") == tc.primary_language("pt_BR") == "pt"


def test_outlet_key_is_the_host_and_falls_back_to_the_source_id() -> None:
    assert ex.outlet_key("https://www.Sozcu.com.tr/", "id-1") == "sozcu.com.tr"
    assert ex.outlet_key("https://tvn24.pl/najnowsze.xml", "id-2") == "tvn24.pl"
    assert ex.outlet_key(None, "id-3") == "id-3"


def test_training_reads_a_directory_of_files_once_per_id(tmp_path: Path) -> None:
    (tmp_path / "train.jsonl").write_text(
        '{"id": "a", "language": "tr", "labels": {}}\n{"id": "b", "language": "en", "labels": {}}\n'
    )
    (tmp_path / "inthread-all.jsonl").write_text(
        '{"id": "b", "language": "en", "labels": {}}\n{"id": "c", "language": "de", "labels": {}}\n'
    )
    (tmp_path / "train_classifier.py").write_text("# not data")
    rows = tc.load_rows([tmp_path])
    assert sorted(r["id"] for r in rows) == ["a", "b", "c"]
    assert tc.file_digest([tmp_path]) == tc.file_digest(sorted(tmp_path.glob("*.jsonl")))
    (tmp_path / "empty").mkdir()
    with pytest.raises(SystemExit, match="no .jsonl files"):
        tc.data_files([tmp_path / "empty"])
