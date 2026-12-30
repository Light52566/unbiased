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

Inline requests are limited to about 20 MB per batch (#938). When the inline body would be
larger than INLINE_LIMIT, the requests are uploaded as a JSONL file (one `{key, request}`
per line) through the Files API and the batch is sent by `inputConfig.fileName`. Such a
batch answers in a JSONL `responsesFile`, which `results` downloads. The batch keeps the
same display name and custom ids, so collecting and reconciling are unchanged. A refused
upload is a 4xx like a refused batch, so the pairs stay pending; an upload that failed
otherwise leaves the batch `submitting`, and the reconcile releases it (no batch exists).

The uploaded request file is deleted through the Files API (#941) once the batch's results
are stored (`cleanup`), or right away when the provider refuses the batch (4xx). A failed
delete is only logged: the provider expires files after about 48 hours anyway. A stale batch
the reconcile releases keeps its file until then, since the file name was never saved.
"""

import json
import logging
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
UPLOAD_URL: Final = "https://generativelanguage.googleapis.com/upload/v1beta/files"
DOWNLOAD_URL: Final = "https://generativelanguage.googleapis.com/download/v1beta/{file}:download"
#: Largest inline batch body sent; above it the requests go as a file. The provider's cap is
#: about 20 MB, so this leaves room for the envelope and for how it counts bytes.
INLINE_LIMIT = 10_000_000
#: Batch states after which a batch never changes again.
ENDED: Final = frozenset(
    f"BATCH_STATE_{s}" for s in ("SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED")
)
#: Most pages of the provider's batch list read when a stale batch is reconciled.
LIST_PAGES = 10
#: A short structured answer needs little reasoning; minimal keeps cost and latency down.
THINKING_LEVEL: Final = "MINIMAL"
TIMEOUT = httpx.Timeout(60.0, connect=10.0)

log = logging.getLogger(__name__)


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
        """Send `requests` ({custom_id, params}) as one batch named after their token:
        inline, or as an uploaded JSONL file when the inline body would pass INLINE_LIMIT."""
        token = requests[0]["custom_id"].rsplit("_", 1)[0]
        inline = [{"request": r["params"], "metadata": {"key": r["custom_id"]}} for r in requests]
        batch: dict[str, Any] = {
            "displayName": token,
            "inputConfig": {"requests": {"requests": inline}},
        }
        content = json.dumps({"batch": batch}).encode()
        file = None
        if len(content) > INLINE_LIMIT:
            lines = [json.dumps({"key": r["custom_id"], "request": r["params"]}) for r in requests]
            file = await self._upload(token, "".join(line + "\n" for line in lines).encode())
            batch["inputConfig"] = {"fileName": file}
            content = json.dumps({"batch": batch}).encode()
        response = await self._client.post(
            BATCH_URL.format(model=quote(self._model, safe="")),
            content=content,
            headers={**self._headers, "Content-Type": "application/json"},
        )
        if file and response.is_client_error:
            await self._delete(file)  # refused: no batch will ever read it
        response.raise_for_status()
        return SimpleNamespace(id=response.json()["name"])

    async def cleanup(self, batch_id: str) -> None:
        """Delete the uploaded request file of a collected batch, if it was sent by file.
        Never raises: a failure is logged and the file expires on its own."""
        try:
            file = input_file(await self._get(batch_id))
        except Exception:
            log.warning("reading batch %s for its request file failed", batch_id, exc_info=True)
            return
        if file:
            await self._delete(file)

    async def _delete(self, file: str) -> None:
        """Delete a `files/...` file; log a failure instead of raising."""
        try:
            response = await self._client.delete(API_ROOT + file, headers=self._headers)
            response.raise_for_status()
        except Exception:
            log.warning("deleting request file %s failed; it expires anyway", file, exc_info=True)

    async def _upload(self, name: str, data: bytes) -> str:
        """Upload `data` as a JSONL file (resumable protocol); return its `files/...` name."""
        start = await self._client.post(
            UPLOAD_URL,
            json={"file": {"displayName": name}},
            headers={
                **self._headers,
                "X-Goog-Upload-Protocol": "resumable",
                "X-Goog-Upload-Command": "start",
                "X-Goog-Upload-Header-Content-Length": str(len(data)),
                "X-Goog-Upload-Header-Content-Type": "application/jsonl",
            },
        )
        start.raise_for_status()
        done = await self._client.post(
            start.headers["x-goog-upload-url"],
            content=data,
            headers={
                **self._headers,
                "X-Goog-Upload-Offset": "0",
                "X-Goog-Upload-Command": "upload, finalize",
            },
        )
        done.raise_for_status()
        file: str = done.json()["file"]["name"]
        return file

    async def _download(self, file: str) -> list[dict[str, Any]]:
        """The JSONL answers file of an ended batch, one dict per line."""
        response = await self._client.get(
            DOWNLOAD_URL.format(file=file), params={"alt": "media"}, headers=self._headers
        )
        response.raise_for_status()
        # Split the bytes: `str.splitlines` also breaks on U+2028, U+2029 and U+0085,
        # which JSON allows unescaped inside strings.
        return [json.loads(line) for line in response.content.splitlines() if line.strip()]

    async def retrieve(self, batch_id: str) -> SimpleNamespace:
        return SimpleNamespace(processing_status=status(await self._get(batch_id)))

    async def results(self, batch_id: str) -> AsyncIterator[SimpleNamespace]:
        """One entry per answered request, shaped like a Message Batches result."""
        operation = await self._get(batch_id)
        file = responses_file(operation)
        items = await self._download(file) if file else inlined(operation)

        async def entries() -> AsyncIterator[SimpleNamespace]:
            for item in items:
                # Inline answers carry the key in `metadata`, file answers at the top.
                custom_id = (item.get("metadata") or {}).get("key") or item.get("key")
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


def responses_file(operation: dict[str, Any]) -> str | None:
    """The answers file of an ended batch sent by file input, None for an inline one."""
    metadata = operation.get("metadata") or {}
    for output in (operation.get("response"), metadata.get("output")):
        if file := (output or {}).get("responsesFile"):
            return str(file)
    return None


def input_file(operation: dict[str, Any]) -> str | None:
    """The uploaded request file of a batch sent by file input, None for an inline one."""
    config = (operation.get("metadata") or {}).get("inputConfig") or {}
    file = config.get("fileName")
    return str(file) if file else None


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
