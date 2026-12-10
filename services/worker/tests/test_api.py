import asyncio
import json
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest
from fake_llm import FakeClient, fake_scorer
from fastapi.testclient import TestClient

from worker import __version__
from worker.api import app, band, get_flagger, get_scorer, utf16_offset
from worker.config import get_settings
from worker.flags import DummyFlagger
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
    app.dependency_overrides[get_scorer] = lambda: scorer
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
    app.dependency_overrides[get_scorer] = lambda: scorer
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
    app.dependency_overrides[get_scorer] = lambda: scorer
    try:
        response = TestClient(app).post("/score", json={"text": " ".join([ENGLISH] * 72)})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 200
    assert response.json()["words"] >= 1000
    assert peak == len(AXIS_IDS)


def test_unusable_model_answer_is_502() -> None:
    scorer = fake_scorer(FakeClient(stop_reason="refusal"))
    app.dependency_overrides[get_scorer] = lambda: scorer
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
