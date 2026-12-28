"""Gemini rubric scorer: the second LLM family next to Claude (#490).

Same prompt, rubrics, anchors, evidence quotes, cache, versioning and daily budget as
`LLMRubricScorer`; only the API call differs. It calls the Gemini `generateContent` REST
endpoint over httpx with a JSON-schema answer and minimal thinking. Gemini bills thinking
tokens as output, so they count toward the logged cost and the daily budget.

An answer is unusable (raises `LLMScoreError`) when the prompt is blocked, there is no
candidate, or the candidate stopped for any reason other than STOP (safety, recitation,
max tokens, ...).

Articles of custom sources go through the Gemini Batch API (#911), like Claude's (#888):
`batch_params` is the live `generateContent` body, so prompts, `version` and cache keys are
the same. `GeminiBatches` gives `batchGenerateContent` (inline requests) the interface
`worker.batch_step` uses for Claude's Message Batches. Each request carries its custom id as
`metadata.key`, which the provider echoes on its answer. An answer that is unusable (blocked,
stopped early) counts as an errored request, so it uses a scoring attempt.
"""

import re
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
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
API_ROOT: Final = "https://generativelanguage.googleapis.com/v1beta/"
API_URL: Final = API_ROOT + "models/{model}:generateContent"
BATCH_URL: Final = API_ROOT + "models/{model}:batchGenerateContent"
#: Batch states after which a batch never changes again.
ENDED: Final = frozenset(
    f"BATCH_STATE_{s}" for s in ("SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED")
)
#: Most pages of the provider's batch list read when a stale batch is reconciled.
LIST_PAGES = 10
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

    @property
    def batches(self) -> "GeminiBatches":
        return GeminiBatches(self._client, api_key=self._api_key, model=self._model)

    def _params(self, system: str, user: str) -> dict[str, Any]:
        """The `generateContent` body; also the `request` of a Batch API request (#911)."""
        return {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": {
                "responseMimeType": "application/json",
                "responseJsonSchema": OUTPUT_SCHEMA,
                "maxOutputTokens": MAX_TOKENS,
                "thinkingConfig": {"thinkingLevel": THINKING_LEVEL},
            },
        }

    async def _request(self, system: str, user: str) -> LLMResponse:
        response = await self._client.post(
            API_URL.format(model=quote(self._model, safe="")),
            json=self._params(system, user),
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


class GeminiBatches:
    """The Gemini Batch API with the interface of Claude's `messages.batches` that
    `worker.batch_step` calls: `create`, `retrieve`, `results` and `list` (newest first)."""

    def __init__(self, client: httpx.AsyncClient, *, api_key: str, model: str) -> None:
        self._client = client
        self._headers = {"x-goog-api-key": api_key}
        self._model = model

    async def _get(self, path: str, **params: Any) -> dict[str, Any]:
        response = await self._client.get(API_ROOT + path, params=params, headers=self._headers)
        response.raise_for_status()
        data: dict[str, Any] = response.json()
        return data

    async def create(self, *, requests: list[dict[str, Any]]) -> SimpleNamespace:
        """Send `requests` ({custom_id, params}) as one batch named after their token."""
        token = requests[0]["custom_id"].rsplit("_", 1)[0]
        inline = [{"request": r["params"], "metadata": {"key": r["custom_id"]}} for r in requests]
        batch = {"displayName": token, "inputConfig": {"requests": {"requests": inline}}}
        response = await self._client.post(
            BATCH_URL.format(model=quote(self._model, safe="")),
            json={"batch": batch},
            headers=self._headers,
        )
        response.raise_for_status()
        return SimpleNamespace(id=response.json()["name"])

    async def retrieve(self, batch_id: str) -> SimpleNamespace:
        return SimpleNamespace(processing_status=status(await self._get(batch_id)))

    async def results(self, batch_id: str) -> AsyncIterator[SimpleNamespace]:
        """One entry per answered request, shaped like a Message Batches result."""
        operation = await self._get(batch_id)

        async def entries() -> AsyncIterator[SimpleNamespace]:
            for item in inlined(operation):
                custom_id = (item.get("metadata") or {}).get("key")
                answer = item.get("response")
                parsed = parse_response(answer) if answer and "error" not in item else None
                if parsed is None or parsed.failure is not None:
                    errored = SimpleNamespace(type="errored")
                    yield SimpleNamespace(custom_id=custom_id, result=errored)
                    continue
                usage = SimpleNamespace(
                    input_tokens=parsed.input_tokens, output_tokens=parsed.output_tokens
                )
                text = SimpleNamespace(type="text", text=parsed.text)
                message = SimpleNamespace(content=[text], usage=usage)
                result = SimpleNamespace(type="succeeded", message=message)
                yield SimpleNamespace(custom_id=custom_id, result=result)

        return entries()

    async def list(self, *, limit: int) -> AsyncIterator[SimpleNamespace]:
        """The project's batches, newest first (up to LIST_PAGES pages of `limit`)."""
        operations: list[dict[str, Any]] = []
        page: dict[str, Any] = {"pageSize": limit}
        for _ in range(LIST_PAGES):
            data = await self._get("batches", **page)
            operations += data.get("operations") or []
            if not (token := data.get("nextPageToken")):
                break
            page["pageToken"] = token
        batches = [
            SimpleNamespace(id=op["name"], created_at=created_at(op), processing_status=status(op))
            for op in operations
        ]
        for batch in sorted(batches, key=lambda b: b.created_at, reverse=True):
            yield batch


def status(operation: dict[str, Any]) -> str:
    """`ended` or `in_progress`, as Message Batches name them."""
    state = (operation.get("metadata") or {}).get("state")
    return "ended" if operation.get("done") or state in ENDED else "in_progress"


def inlined(operation: dict[str, Any]) -> list[dict[str, Any]]:
    """The inline answers of an ended batch operation (none when it failed or expired)."""
    metadata = operation.get("metadata") or {}
    for output in (operation.get("response"), metadata.get("output")):
        answers = (output or {}).get("inlinedResponses")
        if isinstance(answers, dict):
            answers = answers.get("inlinedResponses")
        if answers:
            return list(answers)
    return []


#: Fraction digits past the sixth, which `datetime.fromisoformat` cannot read.
_NANOS = re.compile(r"(\.\d{6})\d+")


def created_at(operation: dict[str, Any]) -> datetime:
    """When the batch was created; the far future when unknown, so it is never skipped."""
    raw = (operation.get("metadata") or {}).get("createTime")
    if not raw:
        return datetime.max.replace(tzinfo=UTC)
    return datetime.fromisoformat(_NANOS.sub(r"\1", raw).replace("Z", "+00:00"))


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
