"""HTTP surface of the worker.

`POST /score` scores a pasted snippet on every axis with the LLM rubric scorer. Unlike
stored articles it gets no source prior: the snippet has no known outlet. The language is
detected from the text (the caller's `language` is only a fallback), and each score comes
with a band that is wider for low confidence and for short text. With no
`ANTHROPIC_API_KEY` configured the endpoint answers 503.
"""

import asyncio
import re
from functools import lru_cache
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field

from worker import __version__
from worker.config import get_settings
from worker.extract import detect_language
from worker.llm_scorer import LLMRubricScorer, LLMScoreError, build_llm_scorer
from worker.scoring import AXIS_IDS, AXIS_MAX, AXIS_MIN, AxisId, ScoreResult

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


class ScoreResponse(BaseModel):
    language: str
    country: str
    words: int
    scores: list[AxisScore]


@app.get("/health")
def health() -> Health:
    return Health(status="ok", version=__version__)


@lru_cache
def _configured_scorer() -> LLMRubricScorer:
    # No response cache: snippets are arbitrary user text and should not pile up in memory.
    return build_llm_scorer()


def get_scorer() -> LLMRubricScorer | None:
    """The LLM scorer, or None when no ANTHROPIC_API_KEY is configured."""
    if not get_settings().anthropic_api_key:
        return None
    return _configured_scorer()


def count_words(text: str) -> int:
    return len(re.findall(r"\w+", text))


def band(score: float, confidence: float, words: int) -> tuple[float, float]:
    """Low and high end of the band around `score`, clamped to the axis."""
    shortness = max(0.0, (SHORT_TEXT_WORDS - words) / SHORT_TEXT_WORDS)
    half = BASE_HALF_WIDTH * (1.0 - confidence) * (1.0 + shortness)
    return max(AXIS_MIN, score - half), min(AXIS_MAX, score + half)


def _axis_score(result: ScoreResult, words: int) -> AxisScore:
    low, high = band(result.score, result.confidence, words)
    return AxisScore(
        axis=result.axis,
        score=result.score,
        confidence=result.confidence,
        low=low,
        high=high,
        evidence=[Span(start=s.start, end=s.end, quote=s.quote) for s in result.evidence],
        scorer_version=result.scorer_version,
        calibrated=result.calibrated,
    )


@app.post(
    "/score",
    responses={
        502: {"description": "The model gave no usable answer"},
        503: {"description": "No LLM API key"},
    },
)
async def score(
    request: ScoreRequest,
    scorer: Annotated[LLMRubricScorer | None, Depends(get_scorer)],
) -> ScoreResponse:
    if scorer is None:
        raise HTTPException(503, "Scoring is unavailable: no ANTHROPIC_API_KEY is configured")
    text = request.text
    if not text.strip():
        raise HTTPException(422, "text is blank")
    language = detect_language(text, fallback=request.language or UNKNOWN_LANGUAGE)
    country = (request.country or UNKNOWN_COUNTRY).upper()
    words = count_words(text)
    try:
        results = await asyncio.gather(
            *(
                scorer.score(text, language=language, country=country, axis=axis)
                for axis in AXIS_IDS
            )
        )
    except LLMScoreError as e:
        raise HTTPException(502, "The scorer gave no usable answer; try again") from e
    return ScoreResponse(
        language=language,
        country=country,
        words=words,
        scores=[_axis_score(r, words) for r in results],
    )
