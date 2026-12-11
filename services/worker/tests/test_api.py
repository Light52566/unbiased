import asyncio
import json
from collections.abc import Iterator
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from fake_llm import FakeClient, fake_scorer, registry_of
from fastapi.testclient import TestClient
from test_gemini_scorer import FakeGemini, gemini_reply, gemini_scorer
from test_score_step import MemoryScoreStore

from worker import __version__
from worker.api import app, band, get_flagger, get_scorers, utf16_offset
from worker.blend import blend_version
from worker.budget import DailyBudget, MemorySpendLedger
from worker.config import get_settings
from worker.flags import DummyFlagger
from worker.prior import SourceContext, SourcePriorScorer
from worker.score_step import PendingArticle, blend_versions, score_pending, score_text
from worker.scoring import AXIS_IDS

#: Made-up Turkish snippet (the fixture anchors know fictitious TR parties).
TURKISH = (
    "Hükümet asgari ücrete yüzde 30 zam yaptı. Muhalefet artışın enflasyon karşısında "
    "yetersiz kaldığını söyledi. Ekonomistler ise zammın kira ve gıda fiyatlarındaki "
    "yükselişin gerisinde kaldığını, emeklilerin de benzer bir artış beklediğini belirtti."
)
ENGLISH = "The council voted to raise bus fares. Riders said the increase hurts the poor."


@pytest.fixture(autouse=True)
def dummy_flagger() -> Iterator[None]:
    """Flags are tested in test_flags.py; never let these tests reach a real LLM flagger."""
    app.dependency_overrides[get_flagger] = DummyFlagger
    yield
    app.dependency_overrides.clear()


@pytest.fixture
def fake() -> Iterator[FakeClient]:
    client = FakeClient()
    scorer = fake_scorer(client)
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    yield client
    app.dependency_overrides.clear()


def test_health_returns_ok() -> None:
    client = TestClient(app)
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "version": __version__}


def test_scores_turkish_snippet_on_every_axis_with_spans(fake: FakeClient) -> None:
    response = TestClient(app).post("/score", json={"text": TURKISH, "country": "tr"})

    assert response.status_code == 200
    body = response.json()
    assert (body["language"], body["country"]) == ("tr", "TR")
    assert [s["axis"] for s in body["scores"]] == list(AXIS_IDS)
    first = "Hükümet asgari ücrete yüzde 30 zam yaptı."
    for s in body["scores"]:
        assert (s["score"], s["confidence"], s["calibrated"]) == (-0.4, 0.7, False)
        assert s["low"] < s["score"] < s["high"]
        # Only the quote found in the text survives, with offsets into the snippet.
        assert s["evidence"] == [{"start": 0, "end": len(first), "quote": first}]
    # Language was detected (not sent) and passed to the model with the country anchors.
    assert len(fake.messages.calls) == len(AXIS_IDS)
    user = fake.messages.calls[0]["messages"][0]["content"]
    assert "Article language: tr\nArticle country: TR" in user


def test_span_offsets_are_utf16_code_units_after_an_emoji() -> None:
    # The emoji is one Python code point but two UTF-16 units, as JavaScript counts them.
    text = "Fiyatlar 🚀 uçtu 😀. Hükümet vergileri düşürmeli."
    quote = "Hükümet vergileri düşürmeli."

    def reply(request: dict[str, Any]) -> str:
        return json.dumps({"score": 0.3, "confidence": 0.6, "evidence": [quote], "rationale": ""})

    scorer = fake_scorer(FakeClient(reply))
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    try:
        response = TestClient(app).post("/score", json={"text": text, "country": "TR"})
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200
    utf16_start = text.index(quote) + 2  # one extra unit per emoji before the quote
    for s in response.json()["scores"]:
        assert s["evidence"] == [
            {"start": utf16_start, "end": utf16_start + len(quote), "quote": quote}
        ]


def test_utf16_offset_counts_astral_characters_twice() -> None:
    assert utf16_offset("a😀b", 0) == 0
    assert utf16_offset("a😀b", 2) == 3
    assert utf16_offset("a😀b", 3) == 4
    assert utf16_offset("çğış", 4) == 4  # BMP letters are one unit each


def test_detected_language_beats_the_hint_and_country_defaults_to_unknown(
    fake: FakeClient,
) -> None:
    response = TestClient(app).post("/score", json={"text": TURKISH, "language": "en"})
    assert response.status_code == 200
    assert (response.json()["language"], response.json()["country"]) == ("tr", "ZZ")


def test_short_text_gets_a_wider_band() -> None:
    long_low, long_high = band(0.0, 0.5, words=1000)
    short_low, short_high = band(0.0, 0.5, words=10)
    assert short_high - short_low > long_high - long_low
    assert band(0.0, 0.5, words=150) == band(0.0, 0.5, words=1000)
    # Clamped to the axis.
    low, high = band(0.95, 0.0, words=0)
    assert (round(low, 9), high) == (-0.05, 1.0)


async def test_axes_are_scored_concurrently() -> None:
    """Three axes in parallel keep 1,000 words within the 10 s target."""
    in_flight = peak = 0

    class SlowMessages:
        async def create(self, **_: Any) -> SimpleNamespace:
            nonlocal in_flight, peak
            in_flight += 1
            peak = max(peak, in_flight)
            await asyncio.sleep(0.05)
            in_flight -= 1
            text = json.dumps({"score": 0, "confidence": 1, "evidence": [], "rationale": ""})
            return SimpleNamespace(
                content=[SimpleNamespace(type="text", text=text)],
                usage=SimpleNamespace(input_tokens=1, output_tokens=1),
                stop_reason="end_turn",
            )

    scorer = fake_scorer(SimpleNamespace(messages=SlowMessages()))  # type: ignore[arg-type]
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    try:
        response = TestClient(app).post("/score", json={"text": " ".join([ENGLISH] * 72)})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 200
    assert response.json()["words"] >= 1000
    assert peak == len(AXIS_IDS)


def test_unusable_model_answer_is_502() -> None:
    scorer = fake_scorer(FakeClient(stop_reason="refusal"))
    app.dependency_overrides[get_scorers] = lambda: registry_of(scorer)
    try:
        response = TestClient(app).post("/score", json={"text": ENGLISH})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 502


@pytest.mark.parametrize(
    "body",
    [{}, {"text": ""}, {"text": "   "}, {"text": "x" * 20_001}, {"text": "a", "country": "USA"}],
)
def test_invalid_requests_are_422(fake: FakeClient, body: dict[str, Any]) -> None:
    assert TestClient(app).post("/score", json=body).status_code == 422
    assert fake.messages.calls == []


def test_no_api_key_is_503(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "")
    monkeypatch.setenv("GEMINI_API_KEY", "")
    monkeypatch.delenv("SCORER", raising=False)
    get_settings.cache_clear()
    try:
        response = TestClient(app).post("/score", json={"text": ENGLISH})
    finally:
        get_settings.cache_clear()
    assert response.status_code == 503
    assert "ANTHROPIC_API_KEY" in response.json()["detail"]


def test_dummy_scorer_answers_without_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "")
    monkeypatch.setenv("SCORER", "dummy")
    get_settings.cache_clear()
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH, "country": "TR"})
    finally:
        get_settings.cache_clear()
    assert response.status_code == 200
    scores = response.json()["scores"]
    assert sorted(s["axis"] for s in scores) == sorted(AXIS_IDS)
    assert {s["scorer_version"] for s in scores} == {"dummy@1.0.0"}
    first = "Hükümet asgari ücrete yüzde 30 zam yaptı."
    assert all(s["evidence"][0]["quote"] == first for s in scores)


#: An outlet the prior knows nothing about: its neutral prior (confidence 0) drops out of
#: the article blend, so the text scorers alone decide it, as they do for a snippet.
UNRATED_TR = SourceContext(country="TR", language="tr", kind="newspaper")


def test_snippet_with_both_scorers_equals_the_article_blend_of_the_same_text() -> None:
    claude, gemini = fake_scorer(), gemini_scorer()
    registry = registry_of(claude, gemini)
    article = PendingArticle("a", "Asgari ücret", None, TURKISH, "tr", "TR", UNRATED_TR, AXIS_IDS)
    store = MemoryScoreStore([article])
    now = datetime.now(UTC)
    asyncio.run(score_pending(store, SourcePriorScorer(), registry, now=now, limit=10))
    article_versions = blend_versions(SourcePriorScorer(), registry)

    app.dependency_overrides[get_scorers] = lambda: registry
    try:
        text = score_text(article)
        response = TestClient(app).post("/score", json={"text": text, "country": "TR"})
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200
    assert response.json()["language"] == "tr"
    snippet_version = blend_version([claude.version, gemini.version])
    for s in response.json()["scores"]:
        blended = store.rows[("a", s["axis"], article_versions[s["axis"]])]
        assert (s["score"], s["confidence"]) == pytest.approx((blended.score, blended.confidence))
        assert s["evidence"] == [
            {"start": e.start, "end": e.end, "quote": e.quote} for e in blended.evidence
        ]
        # Both scorers count: the blend sits between Claude (-0.4) and Gemini (0.3).
        assert -0.4 < s["score"] < 0.3
        # A new version naming both scorers, not the Claude scorer's own.
        assert s["scorer_version"] == snippet_version != claude.version


@pytest.mark.parametrize("spent", ["claude", "gemini"])
def test_budget_spent_in_either_scorer_is_503(spent: str) -> None:
    ledger = MemorySpendLedger()
    ledger.days[datetime.now(UTC).date()] = 1.0
    budget = DailyBudget(ledger, 1.0)
    claude = fake_scorer(FakeClient(), budget=budget if spent == "claude" else None)
    gemini = gemini_scorer(budget=budget if spent == "gemini" else None)
    app.dependency_overrides[get_scorers] = lambda: registry_of(claude, gemini)
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH, "country": "TR"})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "llm_budget_exhausted"


def test_one_scorer_failing_blends_the_one_that_answered() -> None:
    claude, gemini = fake_scorer(FakeClient(stop_reason="refusal")), gemini_scorer()
    app.dependency_overrides[get_scorers] = lambda: registry_of(claude, gemini)
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH, "country": "TR"})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 200
    for s in response.json()["scores"]:
        assert (s["score"], s["confidence"]) == pytest.approx((0.3, 0.6))
        assert s["scorer_version"] == blend_version([gemini.version])


def test_both_scorers_failing_is_502() -> None:
    claude = fake_scorer(FakeClient(stop_reason="refusal"))
    gemini = gemini_scorer(FakeGemini(lambda _: gemini_reply("not json")))
    app.dependency_overrides[get_scorers] = lambda: registry_of(claude, gemini)
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 502
