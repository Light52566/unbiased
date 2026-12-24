"""Gemini rubric scorer (#490) with a mocked HTTP transport; the live test is marked `llm`.

The Turkish and German fixtures are made-up articles; anchors come from tests/fixtures/anchors.
"""

import json
import os
import re
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from fake_llm import ANCHORS, PRICING, FakeClient, fake_scorer
from test_score_step import MemoryScoreStore, tr_article

from worker.blend import blend_version
from worker.budget import BudgetExhausted, DailyBudget, MemorySpendLedger, Usage
from worker.config import Settings
from worker.gemini_scorer import (
    BASE_VERSION,
    GeminiRubricScorer,
    build_gemini_scorer,
    parse_response,
)
from worker.jobs import build_scorers
from worker.llm_scorer import RUBRICS_DIR, LLMScoreError, MemoryCache, wrap_article
from worker.prior import SourcePriorScorer
from worker.score_step import SCORE_RETRY_DELAY, blend_versions, score_pending
from worker.scoring import AXIS_IDS, ScorerRegistry, check_score

NOW = datetime(2026, 12, 11, 9, 0, tzinfo=UTC)
TR_TEXT = (
    "Hükümet asgari ücrete yüzde 30 zam yaptı. Muhalefet artışın enflasyon karşısında "
    "yetersiz kaldığını söyledi."
)
DE_TEXT = "Die Regierung plant einen Mietendeckel. Vermieter warnen vor weniger Neubau."


def article_in(request: dict[str, Any]) -> str:
    user = request["contents"][0]["parts"][0]["text"]
    match = re.search(r"<(article-[0-9a-f]{16})>\n(.*)\n</\1>", user, re.S)
    assert match is not None
    return match.group(2)


def first_sentence_answer(request: dict[str, Any]) -> dict[str, Any]:
    first = re.split(r"(?<=[.!?])\s", article_in(request), maxsplit=1)[0]
    answer = {"score": 0.3, "confidence": 0.6, "evidence": [first], "rationale": "Test."}
    return gemini_reply(json.dumps(answer))


def gemini_reply(text: str, finish: str = "STOP", **extra: Any) -> dict[str, Any]:
    return {
        "candidates": [
            {
                "content": {
                    "role": "model",
                    "parts": [{"text": "thinking...", "thought": True}, {"text": text}],
                },
                "finishReason": finish,
            }
        ],
        "usageMetadata": {
            "promptTokenCount": 1000,
            "candidatesTokenCount": 150,
            "thoughtsTokenCount": 50,
        },
        **extra,
    }


class FakeGemini:
    """An httpx transport answering `generateContent` like the Gemini API."""

    def __init__(
        self,
        reply: Callable[[dict[str, Any]], dict[str, Any]] = first_sentence_answer,
        status: int = 200,
    ) -> None:
        self.reply = reply
        self.status = status
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.status != 200:
            return httpx.Response(self.status, json={"error": {"code": self.status}})
        return httpx.Response(200, json=self.reply(json.loads(request.content)))

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self))


def gemini_scorer(fake: FakeGemini | None = None, **kwargs: Any) -> GeminiRubricScorer:
    kwargs.setdefault("model", "gemini-test")
    kwargs.setdefault("pricing", PRICING)
    kwargs.setdefault("anchors_dir", ANCHORS)
    return GeminiRubricScorer((fake or FakeGemini()).client(), api_key="g-key", **kwargs)


@pytest.mark.parametrize(("language", "country", "text"), [("tr", "TR", TR_TEXT),
                                                           ("de", "DE", DE_TEXT)])  # fmt: skip
async def test_scores_with_rubric_anchors_and_json_schema(
    language: str, country: str, text: str
) -> None:
    fake = FakeGemini()
    scorer = gemini_scorer(fake)
    result = await scorer.score(text, language=language, country=country, axis="economic")

    check_score(result, text=text, axis="economic", scorer_version=scorer.version)
    assert (result.score, result.confidence) == (0.3, 0.6)
    assert [s.start for s in result.evidence] == [0]

    (request,) = fake.requests
    assert str(request.url).endswith("/v1beta/models/gemini-test:generateContent")
    assert request.headers["x-goog-api-key"] == "g-key"
    assert "g-key" not in str(request.url)
    body = json.loads(request.content)
    assert (RUBRICS_DIR / "economic.md").read_text() in body["systemInstruction"]["parts"][0][
        "text"
    ]
    config = body["generationConfig"]
    assert config["responseMimeType"] == "application/json"
    assert config["responseJsonSchema"]["required"] == ["score", "confidence", "evidence",
                                                        "rationale", "categories"]  # fmt: skip
    assert config["thinkingConfig"] == {"thinkingLevel": "MINIMAL"}
    user = body["contents"][0]["parts"][0]["text"]
    assert f"Article language: {language}\nArticle country: {country}" in user
    assert wrap_article(text) in user


def test_version_is_its_own_and_follows_the_model() -> None:
    gemini = gemini_scorer()
    assert gemini.version.startswith(f"{BASE_VERSION}+")
    assert gemini_scorer(model="gemini-other").version != gemini.version
    # Same model name under the Claude scorer is still another version.
    assert fake_scorer(model="gemini-test").version != gemini.version


def test_thought_parts_are_skipped_and_thinking_tokens_bill_as_output() -> None:
    response = parse_response(gemini_reply('{"a": 1}'))
    assert response.text == '{"a": 1}'
    assert (response.input_tokens, response.output_tokens, response.failure) == (1000, 200, None)


@pytest.mark.parametrize(
    ("reply", "failure"),
    [
        ({"candidates": []}, "no candidates"),
        ({"usageMetadata": {}}, "no candidates"),
        ({"promptFeedback": {}, "candidates": []}, "no candidates"),
        ({"promptFeedback": {"blockReason": "OTHER"}}, "prompt blocked (OTHER)"),
        (gemini_reply("{}", promptFeedback={"blockReason": "SAFETY"}), "prompt blocked (SAFETY)"),
    ],
)
def test_missing_candidates_are_not_reported_as_a_block(
    reply: dict[str, Any], failure: str
) -> None:
    response = parse_response(reply)
    assert (response.text, response.failure) == ("", failure)


async def test_call_cost_goes_to_the_daily_budget() -> None:
    ledger = MemorySpendLedger()
    budget = DailyBudget(ledger, 1.0, now=lambda: NOW)
    await gemini_scorer(budget=budget).score(TR_TEXT, language="tr", country="TR",
                                             axis="social")  # fmt: skip
    assert ledger.days == {NOW.date(): pytest.approx(PRICING.cost(1000, 200))}


async def test_no_request_once_the_budget_is_spent() -> None:
    ledger = MemorySpendLedger()
    ledger.days[NOW.date()] = 1.0
    fake = FakeGemini()
    scorer = gemini_scorer(fake, budget=DailyBudget(ledger, 1.0, now=lambda: NOW))
    with pytest.raises(BudgetExhausted):
        await scorer.score(TR_TEXT, language="tr", country="TR", axis="social")
    assert fake.requests == []


@pytest.mark.parametrize(
    "reply",
    [
        gemini_reply('{"score": 0.1}', finish="SAFETY"),
        gemini_reply('{"score": 0.1', finish="MAX_TOKENS"),
        gemini_reply("not json"),
        {"promptFeedback": {"blockReason": "PROHIBITED_CONTENT"}, "usageMetadata": {}},
        {"candidates": []},
    ],
)
async def test_unusable_answers_raise_and_are_not_cached(reply: dict[str, Any]) -> None:
    cache = MemoryCache()
    scorer = gemini_scorer(FakeGemini(lambda _: reply), cache=cache)
    with pytest.raises(LLMScoreError):
        await scorer.score(TR_TEXT, language="tr", country="TR", axis="economic")
    assert cache.data == {}


async def test_http_errors_raise() -> None:
    scorer = gemini_scorer(FakeGemini(status=429))
    with pytest.raises(httpx.HTTPStatusError):
        await scorer.score(TR_TEXT, language="tr", country="TR", axis="economic")


async def test_score_step_blends_claude_and_gemini() -> None:
    registry = ScorerRegistry()
    claude, gemini = fake_scorer(FakeClient()), gemini_scorer()
    registry.enable(claude)
    registry.enable(gemini)
    store = MemoryScoreStore([tr_article("a")])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert result.scored == len(AXIS_IDS)
    versions = blend_versions(SourcePriorScorer(), registry)
    for axis in AXIS_IDS:
        assert ("a", axis, claude.version) in store.rows
        assert ("a", axis, gemini.version) in store.rows
        assert ("a", axis, versions[axis]) in store.rows


def test_build_scorers_enables_both_families_under_one_budget() -> None:
    settings = Settings(anthropic_api_key="sk-test", gemini_api_key="g-test",
                        llm_daily_budget_usd=1.0)  # fmt: skip
    registry = build_scorers(settings)
    for axis in AXIS_IDS:
        claude, gemini = registry.enabled(axis)
        assert claude.version.startswith("llm-rubric@")
        assert gemini.version.startswith(f"{BASE_VERSION}+")
        # One ledger; Gemini's cap is its share of it (#523).
        assert claude._budget.ledger is gemini._budget.ledger  # type: ignore[attr-defined]


def test_gemini_alone_and_empty_key() -> None:
    only = build_scorers(Settings(anthropic_api_key=None, gemini_api_key="g-test"))
    assert [s.version.split("+")[0] for s in only.enabled("economic")] == [BASE_VERSION]
    assert Settings(gemini_api_key="").gemini_api_key is None
    with pytest.raises(ValueError, match="GEMINI_API_KEY"):
        build_gemini_scorer(Settings(gemini_api_key=None))


def test_defaults_to_flash_lite(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("GEMINI_MODEL", "GEMINI_INPUT_USD_PER_MTOK", "GEMINI_OUTPUT_USD_PER_MTOK"):
        monkeypatch.delenv(name, raising=False)
    s = Settings()
    assert s.gemini_model == "gemini-3.5-flash-lite"
    assert (s.gemini_input_usd_per_mtok, s.gemini_output_usd_per_mtok) == (0.30, 2.50)


@pytest.mark.llm
async def test_live_scores_a_turkish_article() -> None:
    if not os.environ.get("GEMINI_API_KEY"):
        pytest.skip("GEMINI_API_KEY not set")
    scorer = build_gemini_scorer(Settings())
    result = await scorer.score(TR_TEXT, language="tr", country="TR", axis="government_alignment")
    check_score(result, text=TR_TEXT, axis="government_alignment", scorer_version=scorer.version)
    assert result.evidence


async def test_claude_blend_stands_while_gemini_fails_then_full_blend_follows() -> None:
    """#500: one failing provider must not leave articles unscored."""
    claude = fake_scorer(FakeClient())
    failing = FakeGemini(status=500)
    registry = ScorerRegistry()
    registry.enable(claude)
    registry.enable(gemini_scorer(failing))
    prior = SourcePriorScorer()
    store = MemoryScoreStore([tr_article("a")])

    result = await score_pending(store, prior, registry, now=NOW, limit=10)
    assert (result.scored, result.failed, result.partial) == (0, len(AXIS_IDS), len(AXIS_IDS))
    full = blend_versions(prior, registry)
    fallback = blend_version([prior.version, claude.version])
    for axis in AXIS_IDS:
        assert ("a", axis, fallback) in store.rows
        assert ("a", axis, full[axis]) not in store.rows
        # The full blend is retried with back-off.
        assert store.attempts[("a", axis, full[axis])][0] == 1

    # Gemini recovers: the retry stores the full blend next to the fallback one.
    failing.status = 200
    later = NOW + SCORE_RETRY_DELAY
    result = await score_pending(store, prior, registry, now=later, limit=10)
    assert (result.scored, result.partial) == (len(AXIS_IDS), 0)
    for axis in AXIS_IDS:
        assert ("a", axis, full[axis]) in store.rows
        assert ("a", axis, fallback) in store.rows  # never overwritten


async def test_no_blend_when_every_text_scorer_fails() -> None:
    registry = ScorerRegistry()
    registry.enable(fake_scorer(FakeClient(lambda _: "not json")))
    registry.enable(gemini_scorer(FakeGemini(status=500)))
    store = MemoryScoreStore([tr_article("a")])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.scored, result.failed, result.partial) == (0, len(AXIS_IDS), 0)
    assert store.rows == {}


async def test_gemini_stops_at_its_budget_share_and_claude_blends_stand() -> None:
    """#523: Gemini may use only GEMINI_BUDGET_SHARE of the cap; Claude keeps the rest."""
    from worker.budget import secondary_budget

    ledger = MemorySpendLedger()
    settings = Settings(llm_daily_budget_usd=1.0, gemini_budget_share=0.5)
    gemini_budget = secondary_budget(settings, ledger)
    assert gemini_budget.limit_usd == 1.0 and gemini_budget.share == 0.5
    gemini_budget._now = lambda: NOW
    # Gemini's own spend is past its share; the day's total is under the cap.
    await ledger.add(NOW.date(), 0.6, Usage(settings.gemini_model, 1, 1))

    claude = fake_scorer(FakeClient(), budget=DailyBudget(ledger, 1.0, now=lambda: NOW))
    fake = FakeGemini()
    registry = ScorerRegistry()
    registry.enable(claude)
    registry.enable(gemini_scorer(fake, budget=gemini_budget))
    prior = SourcePriorScorer()
    store = MemoryScoreStore([tr_article("a")])

    result = await score_pending(store, prior, registry, now=NOW, limit=10)
    assert fake.requests == []
    n = len(AXIS_IDS)
    assert (result.scored, result.partial, result.over_budget) == (0, n, n)
    assert result.failed == 0
    fallback = blend_version([prior.version, claude.version])
    full = blend_versions(prior, registry)
    for axis in AXIS_IDS:
        assert ("a", axis, fallback) in store.rows
        # Over budget is not a failed attempt: the full blend is simply tried again.
        assert ("a", axis, full[axis]) not in store.attempts


async def test_nothing_is_stored_when_the_whole_cap_is_spent() -> None:
    ledger = MemorySpendLedger()
    ledger.days[NOW.date()] = 1.0
    budget = DailyBudget(ledger, 1.0, now=lambda: NOW)
    registry = ScorerRegistry()
    registry.enable(fake_scorer(FakeClient(), budget=budget))
    registry.enable(gemini_scorer(budget=DailyBudget(ledger, 0.5, now=lambda: NOW)))
    store = MemoryScoreStore([tr_article("a")])
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW, limit=10)
    assert (result.scored, result.partial, result.over_budget) == (0, 0, len(AXIS_IDS))
    assert store.rows == {}


def test_build_scorers_caps_gemini_at_its_share() -> None:
    settings = Settings(anthropic_api_key="sk", gemini_api_key="g", llm_daily_budget_usd=2.0,
                        gemini_budget_share=0.25)  # fmt: skip
    claude, gemini = build_scorers(settings).enabled("economic")
    assert claude._budget.limit_usd == 2.0  # type: ignore[attr-defined]
    assert gemini._budget.limit_usd == 2.0  # type: ignore[attr-defined]
    assert gemini._budget.share == 0.25  # type: ignore[attr-defined]
    assert claude._budget.share == 0.75  # type: ignore[attr-defined]
    # Each share is counted on that family's own spend (#583).
    assert gemini._budget.model == settings.gemini_model  # type: ignore[attr-defined]
    assert claude._budget.model == settings.llm_model  # type: ignore[attr-defined]
    assert claude._budget.ledger is gemini._budget.ledger  # type: ignore[attr-defined]


def test_build_scorers_gives_a_single_family_the_whole_cap() -> None:
    settings = Settings(gemini_api_key="g", llm_daily_budget_usd=2.0, gemini_budget_share=0.25)
    (gemini,) = build_scorers(settings).enabled("economic")
    assert gemini._budget.share == 1.0  # type: ignore[attr-defined]
    assert gemini._budget.model is None  # type: ignore[attr-defined]
