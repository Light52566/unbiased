"""Loaded-language and framing flags (#31); the live test is marked `llm`."""

import json
import logging
import os
from typing import Any, cast

import pytest
from anthropic import AsyncAnthropic
from fake_llm import PRICING, FakeClient, article, registry_of
from fastapi.testclient import TestClient

from worker.api import app, get_flagger, get_scorers
from worker.budget import BudgetExhausted, DailyBudget, MemorySpendLedger
from worker.config import get_settings
from worker.flags import FRAME_IDS, MAX_HIGHLIGHTS, DummyFlagger, LLMFlagger
from worker.llm_scorer import LLMScoreError, MemoryCache
from worker.scoring import DummyScorer

#: Made-up Turkish article with one loaded sentence.
TURKISH = (
    "Belediye meclisi otobüs ücretlerine yüzde 40 zam yaptı. "
    "Bu utanç verici karar dar gelirlileri bir kez daha ezdi! "
    "Zam önümüzdeki ay yürürlüğe girecek."
)
LOADED = "Bu utanç verici karar dar gelirlileri bir kez daha ezdi!"


def reply_with(loaded: list[str], frame: str = "economic") -> Any:
    return lambda _: json.dumps({"loaded": loaded, "frame": frame, "rationale": "Test."})


def fake_flagger(client: FakeClient, **kwargs: Any) -> LLMFlagger:
    return LLMFlagger(cast(AsyncAnthropic, client), model="claude-test", pricing=PRICING, **kwargs)


async def test_llm_flagger_returns_verbatim_spans_and_frame_for_turkish() -> None:
    client = FakeClient(reply_with([LOADED, "a sentence the article never contains"]))
    result = await fake_flagger(client).flag(TURKISH, language="tr", country="tr")

    assert result.frame == "economic"
    assert result.flagger_version.startswith("llm-flags@1.0.0+")
    (span,) = result.loaded
    assert TURKISH[span.start : span.end] == span.quote == LOADED

    (request,) = client.messages.calls
    assert article(request) == TURKISH
    assert "Article language: tr\nArticle country: TR" in request["messages"][0]["content"]
    schema = request["output_config"]["format"]["schema"]
    assert schema["properties"]["frame"]["enum"] == list(FRAME_IDS)


async def test_highlights_are_capped_and_in_text_order() -> None:
    sentences = [f"Cümle {i} korkunç!" for i in range(MAX_HIGHLIGHTS + 3)]
    text = " ".join(sentences)
    client = FakeClient(reply_with(list(reversed(sentences))))
    result = await fake_flagger(client).flag(text, language="tr", country="TR")
    assert len(result.loaded) == MAX_HIGHLIGHTS
    starts = [s.start for s in result.loaded]
    assert starts == sorted(starts)


async def test_version_depends_on_model() -> None:
    a = fake_flagger(FakeClient())
    b = LLMFlagger(cast(AsyncAnthropic, FakeClient()), model="other", pricing=PRICING)
    assert a.version != b.version


async def test_cache_hit_skips_the_api() -> None:
    client = FakeClient(reply_with([LOADED]))
    flagger = fake_flagger(client, cache=MemoryCache())
    first = await flagger.flag(TURKISH, language="tr", country="TR")
    second = await flagger.flag(TURKISH, language="tr", country="TR")
    assert first == second
    assert len(client.messages.calls) == 1


@pytest.mark.parametrize(
    ("reply", "stop_reason"),
    [
        ('{"loaded": [], "frame": "not-a-frame", "rationale": ""}', "end_turn"),
        ("not json", "end_turn"),
        ("", "refusal"),
    ],
)
async def test_unusable_answers_raise_and_are_not_cached(reply: str, stop_reason: str) -> None:
    cache = MemoryCache()
    flagger = fake_flagger(FakeClient(lambda _: reply, stop_reason), cache=cache)
    with pytest.raises(LLMScoreError):
        await flagger.flag(TURKISH, language="tr", country="TR")
    assert cache.data == {}


async def test_spent_budget_blocks_the_call() -> None:
    ledger = MemorySpendLedger()
    budget = DailyBudget(ledger, 0.0)
    client = FakeClient(reply_with([]))
    with pytest.raises(BudgetExhausted):
        await fake_flagger(client, budget=budget).flag(TURKISH, language="tr", country="TR")
    assert client.messages.calls == []


async def test_logs_and_records_cost(caplog: pytest.LogCaptureFixture) -> None:
    ledger = MemorySpendLedger()
    budget = DailyBudget(ledger, 1.0)
    with caplog.at_level(logging.INFO, logger="worker.flags"):
        await fake_flagger(FakeClient(reply_with([])), budget=budget).flag(
            TURKISH, language="tr", country="TR"
        )
    assert any("cost_usd=0.006000" in r.getMessage() for r in caplog.records)
    assert list(ledger.days.values()) == [pytest.approx(0.006)]


async def test_blank_text_does_not_call_the_api() -> None:
    client = FakeClient()
    result = await fake_flagger(client).flag("  \n", language="tr", country="TR")
    assert (result.loaded, result.frame) == ((), "other")
    assert client.messages.calls == []


async def test_dummy_flagger_is_deterministic_and_highlights_exclamations() -> None:
    flagger = DummyFlagger()
    result = await flagger.flag(TURKISH, language="tr", country="TR")
    assert result == await flagger.flag(TURKISH, language="tr", country="TR")
    assert [s.quote for s in result.loaded] == [LOADED]
    (span,) = result.loaded
    assert TURKISH[span.start : span.end] == LOADED
    assert result.frame in FRAME_IDS
    assert result.flagger_version == "dummy-flags@1.0.0"


def test_score_endpoint_returns_flags_as_utf16_spans() -> None:
    text = "Fiyatlar 🚀 uçtu. " + LOADED
    client = FakeClient(reply_with([LOADED], frame="quality_of_life"))
    flagger = fake_flagger(client)
    app.dependency_overrides[get_scorers] = lambda: registry_of(DummyScorer())
    app.dependency_overrides[get_flagger] = lambda: flagger
    try:
        response = TestClient(app).post("/score", json={"text": text, "country": "TR"})
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200
    flags = response.json()["flags"]
    start = text.index(LOADED) + 1  # the emoji is two UTF-16 units
    assert flags == {
        "loaded": [{"start": start, "end": start + len(LOADED), "quote": LOADED}],
        "frame": "quality_of_life",
        "flagger_version": flagger.version,
    }


def test_score_endpoint_flags_with_dummy_scorer_and_no_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "")
    monkeypatch.setenv("SCORER", "dummy")
    get_settings.cache_clear()
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH, "country": "TR"})
    finally:
        get_settings.cache_clear()
    assert response.status_code == 200
    flags = response.json()["flags"]
    assert flags["flagger_version"] == "dummy-flags@1.0.0"
    assert [s["quote"] for s in flags["loaded"]] == [LOADED]


def test_flagger_failure_is_502() -> None:
    flagger = fake_flagger(FakeClient(lambda _: "", "refusal"))
    app.dependency_overrides[get_scorers] = lambda: registry_of(DummyScorer())
    app.dependency_overrides[get_flagger] = lambda: flagger
    try:
        response = TestClient(app).post("/score", json={"text": TURKISH})
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 502


@pytest.mark.llm
async def test_live_flags_a_turkish_article() -> None:
    if not os.environ.get("ANTHROPIC_API_KEY"):
        pytest.skip("ANTHROPIC_API_KEY not set")
    flagger = LLMFlagger(AsyncAnthropic(), model=get_settings().llm_model, pricing=PRICING)
    result = await flagger.flag(TURKISH, language="tr", country="TR")
    assert result.frame in FRAME_IDS
    for span in result.loaded:
        assert TURKISH[span.start : span.end] == span.quote
