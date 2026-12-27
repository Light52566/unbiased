"""HTTP surface of the worker.

`POST /score` scores a pasted snippet on every axis with every enabled LLM rubric scorer
(Claude with `ANTHROPIC_API_KEY`, Gemini with `GEMINI_API_KEY`) and blends them like the
score step (`worker.score_step.blend_axis`, #493). Unlike stored articles it gets no source
prior: the snippet has no known outlet. With one scorer its result is returned as is; with
several the blended score carries the blend version naming them. If one scorer fails and
another answers, the answers are blended under the version of that smaller set (as in #500).
The language is detected from the text (the caller's `language` is only a fallback), and
each score comes with a band that is wider for low confidence and for short text. With no
LLM API key configured the endpoint answers 503, and so it does (with detail code
`llm_budget_exhausted`) once LLM_DAILY_BUDGET_USD is spent for the current UTC day by
any scorer, with detail code `llm_disabled` while LLM scoring is switched off on the
admin dashboard, or with detail code `llm_rate_limited` when Claude's rate limit is reached.
With SCORER=dummy it scores with the placeholder `DummyScorer` instead, key or not.
The response also carries loaded-language highlights and a frame tag (`worker.flags`), which
are separate from the axis scores.
"""

import asyncio
import re
from functools import lru_cache
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, HTTPException
from psycopg_pool import AsyncConnectionPool
from pydantic import BaseModel, Field

from worker import __version__
from worker.blend import blend_version
from worker.budget import BudgetExhausted, LLMDisabled, PostgresSpendLedger, daily_budget
from worker.config import get_settings
from worker.extract import detect_language
from worker.flags import DummyFlagger, Flagger, FlagResult, FrameId, LLMFlagger, build_llm_flagger
from worker.gemini_scorer import build_gemini_scorer
from worker.llm_scorer import LLMScoreError, build_llm_scorer
from worker.monitoring import init_monitoring
from worker.rate_limit import RateLimited
from worker.score_step import blend_axis
from worker.scoring import (
    AXIS_IDS,
    AXIS_MAX,
    AXIS_MIN,
    AxisId,
    DummyScorer,
    EvidenceSpan,
    ScoreResult,
    ScorerRegistry,
)

# Error tracking (Sentry's FastAPI integration), set up before the app; off without SENTRY_DSN.
init_monitoring("worker-http")
app = FastAPI(title="Unbiased worker", version=__version__)

#: Longest snippet accepted (about 3,000 words); the target is 1,000 words in under 10 s.
MAX_SNIPPET_CHARS = 20_000
#: Below this many words the band is widened, up to twice its width for a single word.
SHORT_TEXT_WORDS = 150
#: Half-width of the band at zero confidence on a text of at least SHORT_TEXT_WORDS words.
BASE_HALF_WIDTH = 0.5
#: Country used for the anchors when the caller sends none (ISO "unknown" code).
UNKNOWN_COUNTRY = "ZZ"
UNKNOWN_LANGUAGE = "und"


class Health(BaseModel):
    status: Literal["ok"]
    version: str


class ScoreRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_SNIPPET_CHARS)
    #: ISO 3166-1 alpha-2 country whose scale anchors the score; unknown when omitted.
    country: str | None = Field(default=None, pattern=r"^[A-Za-z]{2}$")
    #: Fallback (ISO 639-1) when the language cannot be detected confidently.
    language: str | None = Field(default=None, pattern=r"^[A-Za-z]{2,3}$")


class Span(BaseModel):
    """An evidence span. Offsets are UTF-16 code units, so `text.slice(start, end) == quote`
    holds in JavaScript (#375)."""

    start: int
    end: int
    quote: str


class AxisScore(BaseModel):
    axis: AxisId
    score: float
    confidence: float
    #: Range the score plausibly falls in; wider for low confidence and short text.
    low: float
    high: float
    evidence: list[Span]
    scorer_version: str
    calibrated: bool
    #: Spread of the LLM judges' scores when two or more answered, else null. Above the
    #: blend threshold it has already lowered `confidence` and widened the band (#30).
    disagreement: float | None = None


class Flags(BaseModel):
    """Non-ideological indicators (#31); never part of an axis score."""

    #: Loaded-language highlights, in text order; same UTF-16 offsets as evidence.
    loaded: list[Span]
    #: Dominant frame (Media Frames Corpus codebook).
    frame: FrameId
    flagger_version: str


class ScoreResponse(BaseModel):
    language: str
    country: str
    words: int
    scores: list[AxisScore]
    #: Null when no flagger is configured.
    flags: Flags | None = None


@app.get("/health")
def health() -> Health:
    return Health(status="ok", version=__version__)


@lru_cache
def _spend_pool() -> AsyncConnectionPool[Any]:
    """Pool for the shared `llm_spend` ledger, opened on first use."""
    return AsyncConnectionPool(get_settings().database_url, min_size=1, max_size=4, open=False)


@lru_cache
def _configured_scorers() -> ScorerRegistry:
    # No response cache: snippets are arbitrary user text and should not pile up in memory.
    # One daily budget for both scorers, kept in the score_articles job's ledger.
    settings = get_settings()
    budget = daily_budget(settings, PostgresSpendLedger(_spend_pool()), purpose="snippet")
    registry = ScorerRegistry()
    if settings.anthropic_api_key:
        registry.enable(build_llm_scorer(settings, budget=budget))
    if settings.gemini_api_key:
        registry.enable(build_gemini_scorer(settings, budget=budget))
    return registry


async def get_scorers() -> ScorerRegistry | None:
    """The dummy scorer when SCORER=dummy, else every LLM scorer with an API key, or
    None when neither ANTHROPIC_API_KEY nor GEMINI_API_KEY is configured."""
    settings = get_settings()
    if settings.scorer == "dummy":
        registry = ScorerRegistry()
        registry.enable(DummyScorer())
        return registry
    if not (settings.anthropic_api_key or settings.gemini_api_key):
        return None
    # The budget reads llm_control (the dashboard's switch and budget) before every call.
    await _spend_pool().open()  # a no-op once open
    return _configured_scorers()


@lru_cache
def _configured_flagger() -> LLMFlagger:
    budget = daily_budget(get_settings(), PostgresSpendLedger(_spend_pool()), purpose="snippet")
    return build_llm_flagger(budget=budget)


async def get_flagger() -> Flagger | None:
    """The dummy flagger when SCORER=dummy, else the LLM flagger, or None when no
    ANTHROPIC_API_KEY is configured."""
    settings = get_settings()
    if settings.scorer == "dummy":
        return DummyFlagger()
    if not settings.anthropic_api_key:
        return None
    await _spend_pool().open()
    return _configured_flagger()


def count_words(text: str) -> int:
    return len(re.findall(r"\w+", text))


def band(score: float, confidence: float, words: int) -> tuple[float, float]:
    """Low and high end of the band around `score`, clamped to the axis."""
    shortness = max(0.0, (SHORT_TEXT_WORDS - words) / SHORT_TEXT_WORDS)
    half = BASE_HALF_WIDTH * (1.0 - confidence) * (1.0 + shortness)
    return max(AXIS_MIN, score - half), min(AXIS_MAX, score + half)


def utf16_offset(text: str, offset: int) -> int:
    """UTF-16 code-unit offset of a Python code-point offset into `text`.

    Characters outside the BMP (emoji, some CJK) are one code point but two UTF-16 units.
    This is the one place spans are converted for clients (#375).
    """
    return len(text[:offset].encode("utf-16-le")) // 2


def _spans(spans: tuple[EvidenceSpan, ...], text: str) -> list[Span]:
    return [
        Span(start=utf16_offset(text, s.start), end=utf16_offset(text, s.end), quote=s.quote)
        for s in spans
    ]


def _flags(result: FlagResult, text: str) -> Flags:
    return Flags(
        loaded=_spans(result.loaded, text),
        frame=result.frame,
        flagger_version=result.flagger_version,
    )


def _axis_score(result: ScoreResult, text: str, words: int) -> AxisScore:
    low, high = band(result.score, result.confidence, words)
    return AxisScore(
        axis=result.axis,
        score=result.score,
        confidence=result.confidence,
        low=low,
        high=high,
        evidence=_spans(result.evidence, text),
        scorer_version=result.scorer_version,
        calibrated=result.calibrated,
        disagreement=result.disagreement,
    )


@app.post(
    "/score",
    responses={
        502: {"description": "The model gave no usable answer"},
        503: {
            "description": "No LLM API key, today's LLM budget is spent "
            "(detail.code `llm_budget_exhausted`), LLM scoring is switched off "
            "(detail.code `llm_disabled`), or the LLM's rate limit is reached "
            "(detail.code `llm_rate_limited`)"
        },
    },
)
async def score(
    request: ScoreRequest,
    scorers: Annotated[ScorerRegistry | None, Depends(get_scorers)],
    flagger: Annotated[Flagger | None, Depends(get_flagger)],
) -> ScoreResponse:
    if scorers is None:
        raise HTTPException(
            503, "Scoring is unavailable: no ANTHROPIC_API_KEY or GEMINI_API_KEY is configured"
        )
    text = request.text
    if not text.strip():
        raise HTTPException(422, "text is blank")
    language = detect_language(text, fallback=request.language or UNKNOWN_LANGUAGE)
    country = (request.country or UNKNOWN_COUNTRY).upper()
    words = count_words(text)
    try:
        results, flag_result = await asyncio.gather(
            asyncio.gather(
                *(
                    _score_axis(scorers, text, language=language, country=country, axis=axis)
                    for axis in AXIS_IDS
                )
            ),
            _flag(flagger, text, language=language, country=country),
        )
    except LLMScoreError as e:
        raise HTTPException(502, "The scorer gave no usable answer; try again") from e
    except LLMDisabled as e:
        detail = {"code": e.code, "message": "LLM scoring is switched off; try again later"}
        raise HTTPException(503, detail) from e
    except RateLimited as e:
        detail = {"code": e.code, "message": "The scorer is busy; try again shortly"}
        raise HTTPException(503, detail) from e
    except BudgetExhausted as e:
        detail = {"code": e.code, "message": "Today's LLM scoring budget is spent; try tomorrow"}
        raise HTTPException(503, detail) from e
    return ScoreResponse(
        language=language,
        country=country,
        words=words,
        scores=[_axis_score(r, text, words) for r in results],
        flags=None if flag_result is None else _flags(flag_result, text),
    )


async def _score_axis(
    scorers: ScorerRegistry, text: str, *, language: str, country: str, axis: AxisId
) -> ScoreResult:
    """Every scorer enabled on `axis`, run concurrently and blended like the score step.

    BudgetExhausted from any scorer propagates (503). A scorer that gives no usable answer
    (LLMScoreError) is left out if another answered, else its error propagates (502).
    """
    enabled = scorers.enabled(axis)
    outcomes = await asyncio.gather(
        *(s.score(text, language=language, country=country, axis=axis) for s in enabled),
        return_exceptions=True,
    )
    errors = [o for o in outcomes if isinstance(o, BaseException)]
    for error in errors:
        if not isinstance(error, LLMScoreError):
            raise error  # e.g. BudgetExhausted: never hidden behind another scorer's answer
    results = [o for o in outcomes if isinstance(o, ScoreResult)]
    if not results:
        raise errors[0]
    if len(enabled) == 1:
        return results[0]
    return blend_axis(axis, results, blend_version([r.scorer_version for r in results]))


async def _flag(
    flagger: Flagger | None, text: str, *, language: str, country: str
) -> FlagResult | None:
    if flagger is None:
        return None
    return await flagger.flag(text, language=language, country=country)
