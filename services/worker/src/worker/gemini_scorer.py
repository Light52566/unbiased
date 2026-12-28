"""Gemini rubric scorer: the second LLM family next to Claude (#490).

Same prompt, rubrics, anchors, evidence quotes, cache, versioning and daily budget as
`LLMRubricScorer`; only the API call differs. It calls the Gemini `generateContent` REST
endpoint over httpx with a JSON-schema answer and minimal thinking. Gemini bills thinking
tokens as output, so they count toward the logged cost and the daily budget.

An answer is unusable (raises `LLMScoreError`) when the prompt is blocked, there is no
candidate, or the candidate stopped for any reason other than STOP (safety, recitation,
max tokens, ...).
"""

from pathlib import Path
from typing import Any, Final
from urllib.parse import quote

import httpx

from worker.anchors import ANCHORS_DIR
from worker.budget import DailyBudget
from worker.config import Settings, get_settings
from worker.llm_scorer import (
    MAX_TOKENS,
    OUTPUT_SCHEMA,
    RUBRICS_DIR,
    LLMResponse,
    LLMRubricScorer,
    Pricing,
    ResponseCache,
)

#: Bump on any change to the request or response handling below.
BASE_VERSION = "gemini-rubric@1.1.0"
API_URL: Final = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
#: A short structured answer needs little reasoning; minimal keeps cost and latency down.
THINKING_LEVEL: Final = "MINIMAL"
TIMEOUT = httpx.Timeout(60.0, connect=10.0)


class GeminiRubricScorer(LLMRubricScorer):
    base_version = BASE_VERSION

    def __init__(
        self,
        client: httpx.AsyncClient,
        *,
        api_key: str,
        model: str,
        pricing: Pricing,
        cache: ResponseCache | None = None,
        rubrics_dir: Path = RUBRICS_DIR,
        anchors_dir: Path = ANCHORS_DIR,
        budget: DailyBudget | None = None,
    ) -> None:
        super().__init__(
            client,
            model=model,
            pricing=pricing,
            cache=cache,
            rubrics_dir=rubrics_dir,
            anchors_dir=anchors_dir,
            budget=budget,
        )
        self._api_key = api_key

    #: Only the Claude scorer has a batch path (#888); Gemini keeps scoring in real time.
    batchable = False

    async def _request(self, system: str, user: str) -> LLMResponse:
        body = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": {
                "responseMimeType": "application/json",
                "responseJsonSchema": OUTPUT_SCHEMA,
                "maxOutputTokens": MAX_TOKENS,
                "thinkingConfig": {"thinkingLevel": THINKING_LEVEL},
            },
        }
        response = await self._client.post(
            API_URL.format(model=quote(self._model, safe="")),
            json=body,
            headers={"x-goog-api-key": self._api_key},
        )
        response.raise_for_status()
        return parse_response(response.json())


def parse_response(data: dict[str, Any]) -> LLMResponse:
    """Text, billed tokens and failure reason of a `generateContent` response."""
    usage = data.get("usageMetadata") or {}
    input_tokens = int(usage.get("promptTokenCount") or 0)
    output_tokens = int(usage.get("candidatesTokenCount") or 0) + int(
        usage.get("thoughtsTokenCount") or 0
    )
    block = (data.get("promptFeedback") or {}).get("blockReason")
    candidates = data.get("candidates") or []
    if block:
        return LLMResponse("", input_tokens, output_tokens, f"prompt blocked ({block})")
    if not candidates:
        return LLMResponse("", input_tokens, output_tokens, "no candidates")
    candidate = candidates[0]
    parts = (candidate.get("content") or {}).get("parts") or []
    text = "".join(p.get("text", "") for p in parts if not p.get("thought"))
    finish = candidate.get("finishReason")
    failure = None if finish == "STOP" else f"finishReason {finish}"
    return LLMResponse(text, input_tokens, output_tokens, failure)


def build_gemini_scorer(
    settings: Settings | None = None,
    cache: ResponseCache | None = None,
    budget: DailyBudget | None = None,
    client: httpx.AsyncClient | None = None,
) -> GeminiRubricScorer:
    """The Gemini scorer configured from env vars (GEMINI_API_KEY, GEMINI_MODEL, prices)."""
    s = settings or get_settings()
    if not s.gemini_api_key:
        raise ValueError("GEMINI_API_KEY is not set")
    pricing = Pricing(s.gemini_input_usd_per_mtok, s.gemini_output_usd_per_mtok)
    return GeminiRubricScorer(
        client or httpx.AsyncClient(timeout=TIMEOUT),
        api_key=s.gemini_api_key,
        model=s.gemini_model,
        pricing=pricing,
        cache=cache,
        budget=budget,
    )
