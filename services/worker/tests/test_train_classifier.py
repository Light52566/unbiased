"""training/train_classifier.py: data, split, loss and metrics on CPU (#646).

No model is downloaded: a stub backend stands in for torch/transformers.
"""

import importlib.util
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import pytest

from worker import eval as worker_eval
from worker.scoring import AXIS_IDS

SCRIPT = Path(__file__).parents[1] / "training" / "train_classifier.py"
_spec = importlib.util.spec_from_file_location("train_classifier", SCRIPT)
assert _spec and _spec.loader
tc = importlib.util.module_from_spec(_spec)
sys.modules["train_classifier"] = tc
_spec.loader.exec_module(tc)


def line(id_: str, outlet: str, language: str, labels: dict[str, Any], **extra: Any) -> str:
    row = {"id": id_, "text": f"metin {id_}", "language": language, "country": "TR"}
    return json.dumps(row | {"outlet": outlet, "labels": labels} | extra, ensure_ascii=False)


ROWS = [
    line(
        "t1",
        "o1",
        "tr",
        {"economic": -0.5, "social": None, "government_alignment": 0.4},
        weights={"economic": 0.8, "social": None, "government_alignment": 0.5},
    ),
    line("t2", "o1", "tr", {"economic": 0.2}),
    line("e1", "o2", "en", {"economic": 0.6, "social": -0.1}),
    line("e2", "o3", "en", {"economic": -0.3, "social": 0.3}),
    line("e3", "o4", "en", {"economic": 0.0, "social": 0.5}),
    line("none", "o4", "en", {"economic": None}),
]


@pytest.fixture
def data(tmp_path: Path) -> Path:
    path = tmp_path / "train.jsonl"
    path.write_text("\n".join(ROWS) + "\n\n", encoding="utf-8")
    return path


def test_axes_match_the_worker() -> None:
    assert tc.AXES == AXIS_IDS


def test_load_builds_targets_masks_and_weights(data: Path) -> None:
    examples = {e.id: e for e in tc.load_examples(data)}
    assert "none" not in examples  # no labelled axis
    t1 = examples["t1"]
    assert t1.targets == (-0.5, 0.0, 0.4)
    assert t1.mask == (1.0, 0.0, 1.0)
    assert t1.weights == (0.8, 0.0, 0.5)
    # Eval-format rows without `weights` weigh 1.
    assert examples["e1"].weights == (1.0, 1.0, 0.0)
    assert {e.id for e in tc.load_examples(data, {"tr"})} == {"t1", "t2"}


def test_load_rejects_bad_rows(tmp_path: Path) -> None:
    bad = tmp_path / "bad.jsonl"
    bad.write_text(line("x", "o", "en", {"economic": 1.5}) + "\n")
    with pytest.raises(ValueError, match="bad.jsonl:1"):
        tc.load_examples(bad)


@pytest.mark.parametrize("fraction", [0.2, 0.5])
def test_split_matches_worker_eval(data: Path, fraction: float) -> None:
    examples = tc.load_examples(data)
    calibration, test = worker_eval.split_outlets(worker_eval.load_dataset(data), fraction)
    train_outlets, test_outlets = tc.split_outlets({e.outlet for e in examples}, fraction)
    assert (train_outlets, test_outlets) == (calibration, test)
    train, held_out = tc.split(examples, fraction)
    assert {e.outlet for e in train}.isdisjoint({e.outlet for e in held_out})


def test_masked_loss_skips_missing_axes() -> None:
    np = pytest.importorskip("numpy")
    pred = np.array([[0.0, 0.9, 0.0], [1.0, 0.0, 0.0]])
    target = np.array([[0.5, 0.0, 0.0], [0.0, 0.0, 0.0]])
    mask = np.array([[1.0, 0.0, 0.0], [1.0, 0.0, 0.0]])
    weight = np.array([[1.0, 0.0, 0.0], [3.0, 0.0, 0.0]])
    # The masked 0.9 error on `social` adds nothing: (1 * 0.25 + 3 * 1.0) / 4.
    assert tc.masked_loss(pred, target, mask, weight) == pytest.approx(0.8125)


def test_metrics_per_axis_and_language(data: Path) -> None:
    examples = tc.load_examples(data)
    preds = [list(e.targets) for e in examples]
    preds[0][0] += 0.5  # t1 economic off by 0.5
    m = tc.evaluate(examples, preds)
    eco = m["all"]["economic"]
    assert eco["n"] == 5 and eco["mae"] == pytest.approx(0.1)
    assert m["all"]["government_alignment"] == {"n": 1, "mae": 0.0, "spearman": None}
    assert m["all"]["social"]["spearman"] == pytest.approx(1.0)
    assert m["by_language"]["tr"]["economic"]["n"] == 2
    assert m["by_language"]["en"]["social"]["n"] == 3


def test_spearman_agrees_with_worker_eval() -> None:
    xs, ys = [0.1, 0.4, 0.4, -0.2, 0.9], [0.0, 0.3, 0.1, -0.5, 0.2]
    assert tc.spearman(xs, ys) == pytest.approx(worker_eval.spearman(xs, ys))


class StubBackend:
    def __init__(self) -> None:
        self.trained_on: list[str] = []

    def fit(self, train: Sequence[Any], config: Any) -> None:
        self.trained_on = [e.id for e in train]

    def predict(self, texts: Sequence[str]) -> list[list[float]]:
        return [[0.0, 0.0, 0.0] for _ in texts]

    def export(self, out_dir: Path) -> None:
        (out_dir / "model.onnx").write_bytes(b"stub")


def test_run_trains_on_train_outlets_and_writes_model_json(data: Path, tmp_path: Path) -> None:
    out = tmp_path / "model"
    backend = StubBackend()
    config = tc.Config(encoder="berturk", test_fraction=0.5)
    card = tc.run(data, out, config, backend)
    saved = json.loads((out / "model.json").read_text(encoding="utf-8"))
    assert saved == card
    assert (out / "model.onnx").exists()
    assert card["version"].startswith("encoder-classifier@")
    assert card["encoder"] == "dbmdz/bert-base-turkish-cased"
    assert card["axes"] == list(AXIS_IDS)
    assert card["languages"] == ["en", "tr"]
    test_outlets = set(card["test_outlets"])
    examples = tc.load_examples(data)
    assert not test_outlets & {e.outlet for e in examples if e.id in backend.trained_on}
    assert card["n_train"] + card["n_test"] == len(examples)
    assert set(card["metrics"]["all"]) == set(AXIS_IDS)
    # Same data and settings, same version; other settings, a new one.
    assert tc.run(data, out, config, StubBackend())["version"] == card["version"]
    other = tc.Config(encoder="berturk", test_fraction=0.5, epochs=4)
    assert tc.run(data, out, other, StubBackend())["version"] != card["version"]
