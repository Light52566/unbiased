"""worker.classifier_scorer with a tiny generated ONNX model and word-level tokenizer.

The model's scores are tanh(mean token id * w) per axis, so different texts give
different scores without any real weights.
"""

import json
from pathlib import Path

import onnx
import pytest
from onnx import TensorProto, helper
from tokenizers import Tokenizer, models, normalizers, pre_tokenizers

from worker.classifier_scorer import (
    ClassifierModelError,
    ClassifierScorer,
    confidence_from_mae,
)
from worker.eval import main as eval_main
from worker.scoring import check_score

VOCAB = {"[UNK]": 0, "merkez": 1, "bankası": 2, "faizi": 3, "sabit": 4, "tuttu": 5, "the": 6}
WEIGHTS = [0.3, -0.2, 0.1]
TR = "Merkez Bankası faizi sabit tuttu"


def write_model(d: Path, **meta_overrides: object) -> Path:
    d.mkdir(parents=True, exist_ok=True)
    ids = helper.make_tensor_value_info("input_ids", TensorProto.INT64, ["batch", "seq"])
    mask = helper.make_tensor_value_info("attention_mask", TensorProto.INT64, ["batch", "seq"])
    out = helper.make_tensor_value_info("scores", TensorProto.FLOAT, ["batch", 3])
    w = helper.make_tensor("w", TensorProto.FLOAT, [1, 3], WEIGHTS)
    nodes = [
        helper.make_node("Cast", ["input_ids"], ["idf"], to=TensorProto.FLOAT),
        helper.make_node("Cast", ["attention_mask"], ["mf"], to=TensorProto.FLOAT),
        helper.make_node("Mul", ["idf", "mf"], ["masked"]),
        helper.make_node("ReduceMean", ["masked"], ["mean"], keepdims=1),  # [batch, 1]
        helper.make_node("Mul", ["mean", "w"], ["raw"]),
        helper.make_node("Tanh", ["raw"], ["scores"]),
    ]
    graph = helper.make_graph(nodes, "tiny", [ids, mask], [out], initializer=[w])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    onnx.save(model, str(d / "model.onnx"))

    tok = Tokenizer(models.WordLevel(VOCAB, unk_token="[UNK]"))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    tok.normalizer = normalizers.Lowercase()
    tok.save(str(d / "tokenizer.json"))

    meta = {
        "name": "berturk",
        "axes": ["economic", "social", "government_alignment"],
        "languages": ["tr"],
        "max_length": 4,
        "test_metrics": {
            "economic": {"n": 50, "mae": 0.15, "baseline_mae": 0.3},
            "social": {"n": 50, "mae": 0.4, "baseline_mae": 0.3},  # worse than the mean
            "government_alignment": {"n": 50, "mae": 0.2, "baseline_mae": 0.35},
        },
    }
    meta.update(meta_overrides)
    (d / "model.json").write_text(json.dumps(meta))
    return d


@pytest.fixture
def scorer(tmp_path: Path) -> ClassifierScorer:
    return ClassifierScorer(write_model(tmp_path / "m"))


def test_offers_only_axes_that_beat_the_baseline(scorer: ClassifierScorer) -> None:
    assert scorer.axes == {"economic", "government_alignment"}
    assert scorer.version.startswith("clf-berturk@1.0.0+")


async def test_scores_turkish_text_within_the_contract(scorer: ClassifierScorer) -> None:
    r = await scorer.score(TR, language="tr", country="TR", axis="economic")
    check_score(r, text=TR, axis="economic", scorer_version=scorer.version)
    # max_length 4 keeps "merkez bankası faizi sabit": mean id 2.5
    assert r.score == pytest.approx(0.6351, abs=1e-3)  # tanh(2.5 * 0.3)
    assert r.confidence == pytest.approx(0.7)
    assert r.evidence == () and r.calibrated is False
    g = await scorer.score(TR, language="tr-TR", country="TR", axis="government_alignment")
    assert g.score == pytest.approx(0.2449, abs=1e-3)  # tanh(2.5 * 0.1)


async def test_untrained_language_is_not_scored(scorer: ClassifierScorer) -> None:
    r = await scorer.score("the the", language="en", country="US", axis="economic")
    check_score(r, text="the the", axis="economic", scorer_version=scorer.version)
    assert (r.score, r.confidence) == (0.0, 0.0)


async def test_axis_without_skill_raises(scorer: ClassifierScorer) -> None:
    with pytest.raises(ValueError, match="does not score"):
        await scorer.score(TR, language="tr", country="TR", axis="social")


async def test_runs_the_model_once_per_text(scorer: ClassifierScorer) -> None:
    calls = 0
    predict = scorer._predict

    def counting(text: str) -> list[float]:
        nonlocal calls
        calls += 1
        return predict(text)

    scorer._predict = counting  # type: ignore[method-assign]
    for axis in ("economic", "government_alignment"):
        await scorer.score(TR, language="tr", country="TR", axis=axis)
    assert calls == 1


def test_version_changes_with_the_model(tmp_path: Path) -> None:
    a = ClassifierScorer(write_model(tmp_path / "a"))
    b = ClassifierScorer(write_model(tmp_path / "b", max_length=8))
    assert a.version != b.version
    assert a.version == ClassifierScorer(write_model(tmp_path / "c")).version


def test_bad_model_dirs(tmp_path: Path) -> None:
    d = write_model(tmp_path / "m")
    (d / "tokenizer.json").unlink()
    with pytest.raises(ClassifierModelError, match="tokenizer.json"):
        ClassifierScorer(d)
    bad = write_model(tmp_path / "bad")
    (bad / "model.json").write_text("{}")
    with pytest.raises(ClassifierModelError, match="model.json"):
        ClassifierScorer(bad)


def test_confidence_from_mae_bounds() -> None:
    assert confidence_from_mae(0.0) == 0.9
    assert confidence_from_mae(0.6) == 0.05
    assert confidence_from_mae(0.25) == pytest.approx(0.5)


async def test_eval_cli_scores_with_a_model_dir(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    rows = [
        {
            "text": TR,
            "language": "tr",
            "country": "TR",
            "outlet": f"o{i}",
            "labels": {"economic": 0.5},
        }
        for i in range(4)
    ]
    data = tmp_path / "d.jsonl"
    data.write_text("".join(json.dumps(r) + "\n" for r in rows))
    model = write_model(tmp_path / "m")
    assert await eval_main(["--dataset", str(data), "--classifier", str(model)]) == 0
    assert "clf-berturk@1.0.0+" in capsys.readouterr().out
