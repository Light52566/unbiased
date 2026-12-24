"""worker.category_classifier with a tiny generated ONNX model (#850).

The model's probabilities are softmax(mean token id * w): Turkish words the vocabulary
knows lean to economy and politics; unknown words (German here) give a flat, unsure answer.
"""

import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import onnx
import pytest
from onnx import TensorProto, helper
from psycopg_pool import AsyncConnectionPool
from tokenizers import Tokenizer, models, normalizers, pre_tokenizers

from worker.categorise import EVENT_ASSIGNER, Assignment, categories_file
from worker.category_classifier import (
    CategoryCandidate,
    CategoryModel,
    ClassifyResult,
    candidate_text,
    classify_categories,
    load_category_model,
    pick_threshold,
)
from worker.classifier_scorer import ClassifierModelError
from worker.store import PostgresClassifierCategoryStore
from worker.topics import load_topics

CATEGORIES = [
    "politics", "world", "economy", "science-tech", "health",
    "environment", "sports", "arts-culture", "crime-justice", "society",
]  # fmt: skip
VOCAB = {"[UNK]": 0, "merkez": 1, "bankası": 2, "faizi": 3, "sabit": 4, "tuttu": 5}
TR = "Merkez Bankası faizi sabit tuttu"
NOW = datetime(2026, 12, 24, 12, 0, tzinfo=UTC)


def weights() -> list[float]:
    w = [0.0] * len(CATEGORIES)
    w[CATEGORIES.index("economy")] = 2.0
    w[CATEGORIES.index("politics")] = 1.7
    return w


def write_model(d: Path, **meta_overrides: object) -> Path:
    d.mkdir(parents=True, exist_ok=True)
    ids = helper.make_tensor_value_info("input_ids", TensorProto.INT64, ["batch", "seq"])
    mask = helper.make_tensor_value_info("attention_mask", TensorProto.INT64, ["batch", "seq"])
    out = helper.make_tensor_value_info("probs", TensorProto.FLOAT, ["batch", len(CATEGORIES)])
    w = helper.make_tensor("w", TensorProto.FLOAT, [1, len(CATEGORIES)], weights())
    nodes = [
        helper.make_node("Cast", ["input_ids"], ["idf"], to=TensorProto.FLOAT),
        helper.make_node("Cast", ["attention_mask"], ["mf"], to=TensorProto.FLOAT),
        helper.make_node("Mul", ["idf", "mf"], ["masked"]),
        helper.make_node("ReduceMean", ["masked"], ["mean"], keepdims=1),
        helper.make_node("Mul", ["mean", "w"], ["logits"]),
        helper.make_node("Softmax", ["logits"], ["probs"], axis=-1),
    ]
    graph = helper.make_graph(nodes, "tiny", [ids, mask], [out], initializer=[w])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    onnx.save(model, str(d / "model.onnx"))
    tok = Tokenizer(models.WordLevel(VOCAB, unk_token="[UNK]"))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    tok.normalizer = normalizers.Lowercase()
    tok.save(str(d / "tokenizer.json"))
    meta: dict[str, object] = {
        "name": "xlmr",
        "task": "category",
        "categories": CATEGORIES,
        "languages": ["tr", "de"],
        "max_length": 4,
        "test_metrics": {
            "cutoffs": {
                "0.3": {"coverage": 0.9, "accuracy": 0.7},
                "0.5": {"coverage": 0.7, "accuracy": 0.82},
                "0.7": {"coverage": 0.4, "accuracy": 0.93},
            }
        },
    }
    meta.update(meta_overrides)
    (d / "model.json").write_text(json.dumps(meta))
    return d


@pytest.fixture
def model(tmp_path: Path) -> CategoryModel:
    return CategoryModel(write_model(tmp_path / "cat"), min_accuracy=0.8)


def test_threshold_is_the_lowest_cut_off_accurate_enough() -> None:
    cutoffs: dict[str, dict[str, float | None]] = {
        "0.3": {"accuracy": 0.7},
        "0.5": {"accuracy": 0.82},
        "0.9": {"accuracy": None},
    }
    assert pick_threshold(cutoffs, 0.8) == 0.5
    assert pick_threshold(cutoffs, 0.6) == 0.3
    assert pick_threshold(cutoffs, 0.95) is None


def test_turkish_story_gets_a_main_and_a_second_category(model: CategoryModel) -> None:
    # max_length 4: "merkez bankası faizi sabit", mean id 2.5 -> economy 0.655, politics 0.309
    rows = model.assign(TR)
    assert [(a.topic_id, a.assigned_by) for a in rows] == [
        ("economy", model.version),
        ("politics", model.version),
    ]
    assert [a.confidence for a in rows] == pytest.approx([0.655, 0.309], abs=1e-3)
    assert model.version.startswith("topic-classifier@1.0.0+")


def test_sports_needs_a_higher_bar(model: CategoryModel, monkeypatch: pytest.MonkeyPatch) -> None:
    probs = [0.0] * len(CATEGORIES)
    probs[CATEGORIES.index("sports")] = 0.7  # above the 0.5 threshold, below the sports bar
    probs[CATEGORIES.index("economy")] = 0.3
    monkeypatch.setattr(model, "probabilities", lambda text: probs)
    assert model.assign("Galatasaray derbiyi kazandı") == []
    probs[CATEGORIES.index("sports")], probs[CATEGORIES.index("economy")] = 0.85, 0.15
    assert [a.topic_id for a in model.assign("Galatasaray derbiyi kazandı")] == ["sports"]
    probs[CATEGORIES.index("sports")], probs[CATEGORIES.index("economy")] = 0.3, 0.7
    assert [a.topic_id for a in model.assign("Kulübün borcu")] == ["economy"]  # no sports 2nd


def test_unsure_story_gets_nothing(model: CategoryModel) -> None:
    assert model.assign("Die Zentralbank hält die Zinsen") == []  # flat: 0.1 each
    assert model.assign("  ") == []


def test_model_that_is_never_accurate_enough_is_not_loaded(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    d = write_model(tmp_path / "cat")
    assert load_category_model(str(d), min_accuracy=0.95) is None
    assert "at no cut-off" in caplog.text
    assert load_category_model("", min_accuracy=0.8) is None
    assert load_category_model(str(tmp_path / "missing"), min_accuracy=0.8) is None
    loaded = load_category_model(f" {d} ", min_accuracy=0.8)
    assert loaded is not None and loaded.threshold == 0.5


def test_bad_model_dirs(tmp_path: Path) -> None:
    d = write_model(tmp_path / "cat")
    (d / "model.json").write_text('{"name": "x"}')
    with pytest.raises(ClassifierModelError, match="model.json"):
        CategoryModel(d, min_accuracy=0.8)


class MemoryStore:
    def __init__(self, candidates: list[CategoryCandidate]) -> None:
        self.candidates = candidates
        self.written: dict[str, list[Assignment]] = {}
        self.skipped: list[set[str]] = []

    async def classifier_candidates(
        self, *, since: datetime, fetched_before: datetime, skip: Any, limit: int
    ) -> list[CategoryCandidate]:
        self.skipped.append(set(skip))
        return [c for c in self.candidates if c.id not in skip][:limit]

    async def add_classifier_categories(self, rows: Any) -> None:
        self.written.update(rows)


async def test_classify_tags_sure_stories_and_remembers_unsure_ones(model: CategoryModel) -> None:
    store = MemoryStore(
        [
            CategoryCandidate("tr", "Merkez Bankası", "faizi sabit tuttu", "tr"),
            CategoryCandidate("de", "Die Zentralbank", "hält die Zinsen", "de"),
            CategoryCandidate("pl", "Bank centralny", None, "pl"),  # not a model language
        ]
    )
    assert await classify_categories(store, model, now=NOW) == ClassifyResult(3, 1)
    assert [a.topic_id for a in store.written["tr"]] == ["economy", "politics"]
    assert await classify_categories(store, model, now=NOW) == ClassifyResult(1, 1)
    assert store.skipped[-1] == {"de", "pl"}


def test_candidate_text_is_title_and_lead() -> None:
    assert candidate_text(CategoryCandidate("a", "Başlık", "Özet", "tr")) == "Başlık\n\nÖzet"
    assert candidate_text(CategoryCandidate("a", "Başlık", None, "tr")) == "Başlık"


async def test_postgres_candidates_and_writes(pg_pool: AsyncConnectionPool[Any]) -> None:
    source = str(uuid.uuid4())
    keys = ("bare", "event", "section", "scored", "fresh", "old")
    ids = {k: str(uuid.uuid4()) for k in keys}
    async with pg_pool.connection() as conn:
        await conn.execute("DELETE FROM topics")
        for topic in load_topics(categories_file()):
            await conn.execute(
                'INSERT INTO topics (id, name) VALUES (%s, \'{"en": "x"}\')', [topic]
            )
        await conn.execute(
            "INSERT INTO sources (id, name, url, country, language)"
            " VALUES (%s, 'Haber', 'https://haber.example.com.tr/', 'TR', 'tr')",
            [source],
        )
        for key in keys:
            published = NOW - timedelta(days=30) if key == "old" else NOW - timedelta(hours=3)
            fetched = NOW - timedelta(minutes=5) if key == "fresh" else published
            await conn.execute(
                "INSERT INTO articles (id, source_id, url, title, summary, language, country,"
                " published_at, fetched_at, content_hash)"
                " VALUES (%s, %s, %s, %s, 'Özet', 'tr', 'TR', %s, %s, %s)",
                (ids[key], source, f"https://haber.example.com.tr/{key}", key, published,
                 fetched, key),
            )  # fmt: skip
        await conn.execute(
            "INSERT INTO article_topics (article_id, topic_id, assigned_by, confidence) VALUES"
            " (%s, 'economy', %s, 0.6), (%s, 'sports', 'topic-section@1.0.0', NULL)",
            (ids["event"], EVENT_ASSIGNER, ids["section"]),
        )
        await conn.execute(
            "INSERT INTO bias_axes (id, name, description, negative_pole, positive_pole)"
            " VALUES ('economic', '{}', '{}', '{}', '{}') ON CONFLICT DO NOTHING"
        )
        await conn.execute(
            "INSERT INTO article_scores (article_id, axis_id, scorer_version, value, confidence)"
            " VALUES (%s, 'economic', 'llm-rubric@1.2.0+abc', 0.1, 0.7)",
            [ids["scored"]],
        )
    store = PostgresClassifierCategoryStore(pg_pool)
    found = await store.classifier_candidates(
        since=NOW - timedelta(days=14), fetched_before=NOW - timedelta(hours=1), skip=set(),
        limit=10,
    )  # fmt: skip
    assert sorted(c.title for c in found) == ["bare", "event"]
    assert found[0].summary == "Özet" and found[0].language == "tr"
    skipped = await store.classifier_candidates(
        since=NOW - timedelta(days=14), fetched_before=NOW - timedelta(hours=1),
        skip={ids["bare"]}, limit=10,
    )  # fmt: skip
    assert [c.title for c in skipped] == ["event"]

    clf = "topic-classifier@1.0.0+abc"
    await store.add_classifier_categories(
        {
            ids["event"]: [Assignment("economy", clf, 0.7), Assignment("politics", clf, 0.3)],
            ids["section"]: [Assignment("sports", clf, 0.9)],
            ids["bare"]: [Assignment("weather", clf, 0.9)],  # not a topic: skipped
        }
    )
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT a.title, t.topic_id, t.assigned_by FROM article_topics t"
            " JOIN articles a ON a.id = t.article_id WHERE a.source_id = %s ORDER BY 1, 2",
            [source],
        )
        assert await cur.fetchall() == [
            ("event", "economy", clf),  # replaced the event row
            ("event", "politics", clf),
            ("section", "sports", "topic-section@1.0.0"),  # another assigner's row is kept
        ]
