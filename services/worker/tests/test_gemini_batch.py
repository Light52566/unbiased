"""Gemini Batch API for custom sources (#911), with a fake provider and Turkish articles.

The live test against the real Batch API (#937) is marked `llm`; see its docstring.
"""

import asyncio
import json
import logging
import os
import secrets
import time
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

import httpx
import pytest
from fake_llm import ANCHORS, PRICING, FakeClient, fake_scorer
from psycopg_pool import AsyncConnectionPool
from test_batch_step import FakeBatches, MemoryBatchStore
from test_gemini_scorer import first_sentence_answer
from test_score_step import NOW, add_tr_article, custom_article

from worker import gemini_scorer
from worker.batch_step import BatchAnswers, refused, run_batches
from worker.budget import DailyBudget, MemorySpendLedger, batch_only
from worker.config import Settings
from worker.gemini_scorer import (
    API_ROOT,
    TIMEOUT,
    GeminiRubricScorer,
    build_gemini_scorer,
    created_at,
    responses_file,
)
from worker.jobs import batch_scorers, build_scorers
from worker.llm_scorer import LLMRubricScorer, MemoryCache
from worker.prior import SourcePriorScorer
from worker.score_step import blend_versions, score_pending, score_text
from worker.scoring import AXIS_IDS, AxisId, ScorerRegistry, check_score
from worker.store import PostgresBatchStore

EVERY = timedelta(hours=6)
#: 1000 input and 200 output tokens per answer: 0.006 USD live, 0.003 at half price.
BATCH_USD = 0.003


class FakeGeminiBatches:
    """An httpx transport answering the Gemini Batch API; keeps batches across restarts."""

    def __init__(self) -> None:
        self.created: list[dict[str, Any]] = []
        self.ended: set[str] = set()
        #: Request keys answered with a blocked prompt instead of an answer.
        self.blocked: set[str] = set()
        #: Batches that ended in another state (FAILED, EXPIRED) without inline answers.
        self.states: dict[str, str] = {}
        self.live: list[httpx.Request] = []
        self.now = NOW
        #: Files API: uploaded and answer files by name, and resumable uploads started.
        self.files: dict[str, bytes] = {}
        self.uploads: dict[str, dict[str, Any]] = {}
        #: Bytes of each `batchGenerateContent` body, in order.
        self.bodies: list[int] = []
        self.refuse_upload = False
        #: Files deleted through the Files API, in order (#941).
        self.deleted: list[str] = []
        self.refuse_batch = False
        self.fail_delete = False
        #: Answer for each request; answer files are written with `ensure_ascii=False`.
        self.answer = first_sentence_answer

    def operation(self, n: int) -> dict[str, Any]:
        name = f"batches/{n}"
        batch = self.created[n - 1]
        done = name in self.ended
        state = self.states.get(name, "SUCCEEDED" if done else "RUNNING")
        op: dict[str, Any] = {
            "name": name,
            "metadata": {
                "state": f"BATCH_STATE_{state}",
                "createTime": batch["at"],
                "displayName": batch["displayName"],
            },
            "done": done,
        }
        if file := batch["inputConfig"].get("fileName"):
            op["metadata"]["inputConfig"] = {"fileName": file}
        if done and state == "SUCCEEDED":
            by_file = "fileName" in batch["inputConfig"]
            answers = []
            for r in self.requests(n):
                key = r["metadata"]["key"]
                reply = (
                    {"promptFeedback": {"blockReason": "SAFETY"}}
                    if key in self.blocked or not r["request"]
                    else self.answer(r["request"])
                )
                answers.append({"response": reply, "key": key} if by_file else
                               {"response": reply, "metadata": {"key": key}})  # fmt: skip
            if by_file:
                out = f"files/batch-{n}-out"
                self.files[out] = "".join(
                    json.dumps(a, ensure_ascii=False) + "\n" for a in answers
                ).encode()
                op["response"] = {"responsesFile": out}
            else:
                op["response"] = {"inlinedResponses": {"inlinedResponses": answers}}
        return op

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/upload/v1beta/files":
            if self.refuse_upload:
                return httpx.Response(400, json={"error": {"message": "file too large"}})
            assert request.headers["x-goog-upload-command"] == "start"
            upload = f"https://upload.test/{len(self.uploads)}"
            self.uploads[upload] = {
                "length": int(request.headers["x-goog-upload-header-content-length"]),
                "type": request.headers["x-goog-upload-header-content-type"],
            }
            return httpx.Response(200, headers={"x-goog-upload-url": upload})
        if request.url.host == "upload.test":
            started = self.uploads[str(request.url)]
            assert request.headers["x-goog-upload-command"] == "upload, finalize"
            assert len(request.content) == started["length"]
            name = f"files/in-{len(self.files)}"
            self.files[name] = request.content
            return httpx.Response(200, json={"file": {"name": name}})
        if request.url.path.startswith("/download/v1beta/"):
            assert request.url.params["alt"] == "media"
            name = request.url.path.removeprefix("/download/v1beta/").removesuffix(":download")
            return httpx.Response(200, content=self.files[name])
        path = request.url.path.removeprefix("/v1beta/")
        if request.method == "DELETE":
            assert path.startswith("files/") and request.headers["x-goog-api-key"] == "g-key"
            if self.fail_delete:
                return httpx.Response(503, json={"error": {"message": "unavailable"}})
            del self.files[path]
            self.deleted.append(path)
            return httpx.Response(200, json={})
        if path.endswith(":generateContent"):
            self.live.append(request)
            return httpx.Response(200, json=first_sentence_answer(json.loads(request.content)))
        if path.endswith(":batchGenerateContent"):
            self.bodies.append(len(request.content))
            batch = json.loads(request.content)["batch"]
            if file := batch["inputConfig"].get("fileName"):
                assert file in self.files, "the batch names a file that was never uploaded"
            if self.refuse_batch:
                return httpx.Response(400, json={"error": {"message": "invalid batch"}})
            # Nanosecond fractions, as the provider sends them.
            batch["at"] = self.now.strftime("%Y-%m-%dT%H:%M:%S.%f") + "123Z"
            # Kept with the batch, so its request file can be deleted (#941).
            batch["sent"] = self.read_requests(batch["inputConfig"])
            self.created.append(batch)
            return httpx.Response(200, json=self.operation(len(self.created)))
        if path == "batches":
            # Oldest first: the adapter must sort.
            ops = [self.operation(n) for n in range(1, len(self.created) + 1)]
            return httpx.Response(200, json={"operations": ops})
        return httpx.Response(200, json=self.operation(int(path.rsplit("/", 1)[1])))

    def requests(self, n: int) -> list[dict[str, Any]]:
        """The requests of batch `n`, in the inline shape even when sent as a file."""
        batch = self.created[n - 1]
        sent: list[dict[str, Any]] = batch.get("sent") or self.read_requests(batch["inputConfig"])
        return sent

    def read_requests(self, config: dict[str, Any]) -> list[dict[str, Any]]:
        if file := config.get("fileName"):
            lines = [json.loads(line) for line in self.files[file].splitlines()]
            return [{"request": r["request"], "metadata": {"key": r["key"]}} for r in lines]
        requests: list[dict[str, Any]] = config["requests"]["requests"]
        return requests


def worker(
    fake: FakeGeminiBatches, store: Any, ledger: MemorySpendLedger
) -> tuple[GeminiRubricScorer, ScorerRegistry]:
    """A freshly started worker: new scorer and an empty in-memory response cache."""
    budget = DailyBudget(ledger, None, now=lambda: NOW)
    client = httpx.AsyncClient(transport=httpx.MockTransport(fake))
    scorer = GeminiRubricScorer(
        client,
        api_key="g-key",
        model="gemini-test",
        pricing=PRICING,
        cache=BatchAnswers(MemoryCache(), store),
        budget=budget,
        anchors_dir=ANCHORS,
    )
    registry = ScorerRegistry()
    registry.enable(scorer)
    return scorer, registry


async def run(
    store: Any, fake: FakeGeminiBatches, ledger: MemorySpendLedger, now: datetime, **kw: Any
) -> Any:
    fake.now = now
    scorer, registry = worker(fake, store, ledger)
    return await run_batches(
        store, scorer, SourcePriorScorer(), registry, now=now, every=EVERY, discount=0.5, **kw
    )


async def test_gemini_batches_custom_articles_once_and_charges_once() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()

    first = await run(store, fake, ledger, NOW, custom_cap=30)
    assert first.submitted == len(AXIS_IDS)
    (batch,) = fake.created
    assert "requests" in batch["inputConfig"] and fake.files == {}  # small: sent inline
    token = batch["displayName"]
    requests = fake.requests(1)
    assert all(r["metadata"]["key"].startswith(f"{token}_") for r in requests)
    # The request is the live `generateContent` body: same prompt, version and cache key.
    scorer, _ = worker(fake, store, ledger)
    user = requests[0]["request"]["contents"][0]["parts"][0]["text"]
    assert "Merkez Bankası" in user and "Article language: tr" in user
    text = score_text(custom_article("own-1", "own"))
    assert requests[0]["request"] == scorer.batch_params(
        text, language="tr", country="TR", axis=AXIS_IDS[0]
    )

    # The worker restarts while the batch runs; nothing is sent again, even when due.
    restarted = await run(store, fake, ledger, NOW + EVERY)
    assert restarted.submitted == 0 and len(fake.created) == 1

    fake.ended.add("batches/1")
    done = await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.collected, done.answered, done.failed) == (1, len(AXIS_IDS), 0)
    again = await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=30))
    assert again.collected == 0  # collected (and charged) once

    day = (NOW + EVERY).date()
    assert ledger.days[day] == pytest.approx(BATCH_USD * len(AXIS_IDS))
    assert ledger.usage[(day, "gemini-test")] == (1, 3000, 600)
    calls, tokens_in, tokens_out, usd = ledger.source_usage[(day, "own")]
    assert (calls, tokens_in, tokens_out) == (1, 3000, 600)
    assert usd == pytest.approx(0.009)

    # The score step scores the article from the stored answers, never live.
    scorer, registry = worker(fake, store, ledger)
    result = await score_pending(
        store, SourcePriorScorer(), registry, now=NOW + timedelta(hours=7), limit=10,
        batched=[scorer.version],
    )  # fmt: skip
    assert (result.articles, result.scored) == (1, len(AXIS_IDS))
    assert fake.live == []
    versions = blend_versions(SourcePriorScorer(), registry)
    blended = store.rows[("own-1", "economic", versions["economic"])]
    assert blended.basis == "llm" and blended.evidence[0].quote.startswith("Merkez Bankası")


async def test_a_blocked_answer_is_errored_and_not_charged() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    await run(store, fake, ledger, NOW)
    fake.blocked.add(fake.requests(1)[0]["metadata"]["key"])
    fake.ended.add("batches/1")
    done = await run(store, fake, ledger, NOW + EVERY, max_attempts=1)
    assert (done.answered, done.failed, done.submitted) == (len(AXIS_IDS) - 1, 1, 0)
    assert ledger.days[(NOW + EVERY).date()] == pytest.approx(BATCH_USD * (len(AXIS_IDS) - 1))
    assert len(store.attempts) == 1  # the blocked pair used its attempt


@pytest.mark.parametrize("state", ["FAILED", "EXPIRED"])
async def test_a_batch_that_ends_without_answers_is_sent_again(state: str) -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    await run(store, fake, ledger, NOW, max_attempts=1)
    fake.ended.add("batches/1")
    fake.states["batches/1"] = state

    done = await run(store, fake, ledger, NOW + EVERY, max_attempts=1)
    # Like an expired Claude batch: every pair is pending again, uses no attempt, costs nothing.
    assert (done.collected, done.answered, done.failed) == (1, 0, len(AXIS_IDS))
    assert done.submitted == len(AXIS_IDS) and len(fake.created) == 2
    assert [r["request"] for r in fake.requests(2)] == [r["request"] for r in fake.requests(1)]
    assert store.attempts == {}
    assert ledger.days.get((NOW + EVERY).date(), 0) == 0


async def test_a_crash_after_create_is_found_in_the_list_and_never_sent_twice(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("worker.batch_step.SAVE_DELAY", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    # An older ended batch of another run must not match.
    fake.now = NOW - timedelta(minutes=5)
    fake.created.append({"displayName": "other", "at": "2026-12-11T08:55:00Z",
                         "inputConfig": {"requests": {"requests": [
                             {"request": {}, "metadata": {"key": "other_0"}}]}}})  # fmt: skip
    fake.ended.add("batches/1")
    submitted = store.submitted

    async def crash_on_save(batch_id: str, provider_id: str) -> None:
        raise ConnectionError("database gone")

    monkeypatch.setattr(store, "submitted", crash_on_save)
    await run(store, fake, ledger, NOW)
    monkeypatch.setattr(store, "submitted", submitted)
    assert len(fake.created) == 2

    held = await run(store, fake, ledger, NOW + EVERY)  # stale, but still running
    assert (held.held, held.released, held.submitted) == (1, 0, 0)
    fake.ended.add("batches/2")
    done = await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.adopted, done.collected, done.answered) == (1, 1, len(AXIS_IDS))
    assert len(fake.created) == 2
    assert ledger.days[(NOW + EVERY).date()] == pytest.approx(BATCH_USD * len(AXIS_IDS))


#: Long Turkish article text: about 1.1 MB, so a few articles pass the inline limit.
LONG_TR_TEXT = "Merkez Bankası politika faizini yüzde 50'de sabit tuttu. " * 20_000
#: Gemini's cap on an inline batch body.
PROVIDER_INLINE_CAP = 20_000_000


async def test_long_articles_go_by_file_and_are_scored_once() -> None:
    articles = [
        replace(custom_article(f"own-{i}", "own", f"Uzun haber {i}"), text=LONG_TR_TEXT)
        for i in range(6)
    ]
    ledger = MemorySpendLedger()
    store = MemoryBatchStore(articles, ledger)
    fake = FakeGeminiBatches()

    first = await run(store, fake, ledger, NOW)
    assert first.submitted == 6 * len(AXIS_IDS)
    # Inline these would be well over the limit; the batch body only names the file.
    inline = sum(len(json.dumps(r)) for r in fake.requests(1))
    assert inline > gemini_scorer.INLINE_LIMIT
    (batch,) = fake.created
    assert set(batch["inputConfig"]) == {"fileName"}
    assert fake.bodies[0] < PROVIDER_INLINE_CAP and gemini_scorer.INLINE_LIMIT < PROVIDER_INLINE_CAP
    (upload,) = fake.uploads.values()
    assert upload["type"] == "application/jsonl"
    # Each line is a live `generateContent` body under its custom id.
    token = batch["displayName"]
    scorer, _ = worker(fake, store, ledger)
    requests = fake.requests(1)
    assert all(r["metadata"]["key"].startswith(f"{token}_") for r in requests)
    expected = [
        scorer.batch_params(score_text(a), language="tr", country="TR", axis=axis)
        for a in articles
        for axis in AXIS_IDS
    ]
    assert sorted(map(json.dumps, (r["request"] for r in requests))) == sorted(
        map(json.dumps, expected)
    )

    # A restart while it runs sends nothing again.
    assert (await run(store, fake, ledger, NOW + EVERY)).submitted == 0
    assert len(fake.created) == 1 and len(fake.uploads) == 1

    fake.ended.add("batches/1")
    done = await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.collected, done.answered, done.failed) == (1, 6 * len(AXIS_IDS), 0)
    assert (await run(store, fake, ledger, NOW + 2 * EVERY)).collected == 0
    day = (NOW + EVERY).date()
    assert ledger.days[day] == pytest.approx(BATCH_USD * 6 * len(AXIS_IDS))

    scorer, registry = worker(fake, store, ledger)
    result = await score_pending(
        store, SourcePriorScorer(), registry, now=NOW + timedelta(hours=7), limit=10,
        batched=[scorer.version],
    )  # fmt: skip
    assert (result.articles, result.scored) == (6, 6 * len(AXIS_IDS))
    assert fake.live == []
    versions = blend_versions(SourcePriorScorer(), registry)
    blended = store.rows[("own-3", "social", versions["social"])]
    assert blended.basis == "llm" and blended.evidence[0].quote.startswith("Uzun haber 3")


async def test_a_blocked_answer_in_a_file_batch_is_errored(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    await run(store, fake, ledger, NOW)
    fake.blocked.add(fake.requests(1)[0]["metadata"]["key"])
    fake.ended.add("batches/1")
    done = await run(store, fake, ledger, NOW + EVERY, max_attempts=1)
    assert (done.answered, done.failed) == (len(AXIS_IDS) - 1, 1)
    assert len(store.attempts) == 1


async def test_a_refused_upload_leaves_the_pairs_pending(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    fake.refuse_upload = True
    assert (await run(store, fake, ledger, NOW)).submitted == 0
    assert fake.created == [] and store.batches == {}  # released: nothing held
    fake.refuse_upload = False
    assert (await run(store, fake, ledger, NOW + timedelta(minutes=5))).submitted == len(AXIS_IDS)
    assert len(fake.created) == 1


async def test_the_request_file_is_deleted_once_the_results_are_stored(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    await run(store, fake, ledger, NOW)
    (request_file,) = fake.files
    assert (await run(store, fake, ledger, NOW + EVERY / 2)).collected == 0
    assert fake.deleted == []  # still running: the provider needs the file

    finish = store.finish
    order: list[str] = []

    async def finish_then_note(*args: Any, **kw: Any) -> Any:
        assert fake.deleted == [], "deleted before the results were stored"
        order.append("stored")
        return await finish(*args, **kw)

    monkeypatch.setattr(store, "finish", finish_then_note)
    fake.ended.add("batches/1")
    done = await run(store, fake, ledger, NOW + EVERY)
    assert (done.collected, done.answered) == (1, len(AXIS_IDS))
    assert order == ["stored"] and fake.deleted == [request_file]
    assert request_file not in fake.files


async def test_a_failed_delete_is_logged_and_does_not_fail_the_step(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    await run(store, fake, ledger, NOW)
    (request_file,) = fake.files
    fake.ended.add("batches/1")
    fake.fail_delete = True
    with caplog.at_level(logging.WARNING, logger="worker.gemini_scorer"):
        done = await run(store, fake, ledger, NOW + EVERY)
    assert (done.collected, done.answered, done.failed) == (1, len(AXIS_IDS), 0)
    assert ledger.days[(NOW + EVERY).date()] == pytest.approx(BATCH_USD * len(AXIS_IDS))
    assert request_file in fake.files and fake.deleted == []
    assert any(request_file in r.getMessage() for r in caplog.records)
    # Not collected again just because the delete failed.
    fake.fail_delete = False
    assert (await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=15))).collected == 0


async def test_a_refused_file_batch_deletes_its_request_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    fake.refuse_batch = True
    assert (await run(store, fake, ledger, NOW)).submitted == 0
    assert store.batches == {}  # released, as before
    assert len(fake.uploads) == 1 and fake.files == {} and len(fake.deleted) == 1


async def test_an_inline_batch_deletes_no_file() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    await run(store, fake, ledger, NOW)
    fake.ended.add("batches/1")
    assert (await run(store, fake, ledger, NOW + EVERY)).collected == 1
    assert fake.deleted == []


async def test_a_crash_after_a_file_batch_is_adopted_from_its_answer_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    monkeypatch.setattr("worker.batch_step.SAVE_DELAY", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    submitted = store.submitted

    async def crash_on_save(batch_id: str, provider_id: str) -> None:
        raise ConnectionError("database gone")

    monkeypatch.setattr(store, "submitted", crash_on_save)
    await run(store, fake, ledger, NOW)
    monkeypatch.setattr(store, "submitted", submitted)
    assert len(fake.created) == 1

    held = await run(store, fake, ledger, NOW + EVERY)  # stale, but still running
    assert (held.held, held.released, held.submitted) == (1, 0, 0)
    fake.ended.add("batches/1")
    done = await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.adopted, done.collected, done.answered) == (1, 1, len(AXIS_IDS))
    assert len(fake.created) == 1 and len(fake.uploads) == 1


def unescaped_answer(request: dict[str, Any]) -> dict[str, Any]:
    """`first_sentence_answer` with the answer JSON written without escaping non-ASCII."""
    reply = first_sentence_answer(request)
    part = reply["candidates"][0]["content"]["parts"][-1]
    part["text"] = json.dumps(json.loads(part["text"]), ensure_ascii=False)
    return reply


async def test_a_line_separator_inside_an_answer_does_not_split_its_line(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # U+2028 may appear unescaped in a JSON string; only "\n" ends a JSONL line.
    monkeypatch.setattr(gemini_scorer, "INLINE_LIMIT", 0)
    ledger = MemorySpendLedger()
    article = custom_article("own-1", "own", "Yerel meclis kararı açıklandı")
    store = MemoryBatchStore([article], ledger)
    fake = FakeGeminiBatches()
    fake.answer = unescaped_answer
    await run(store, fake, ledger, NOW)
    fake.ended.add("batches/1")
    fake.operation(1)
    assert " ".encode() in fake.files["files/batch-1-out"]  # raw, not escaped

    done = await run(store, fake, ledger, NOW + EVERY)
    assert (done.collected, done.answered, done.failed) == (1, len(AXIS_IDS), 0)
    scorer, registry = worker(fake, store, ledger)
    result = await score_pending(
        store, SourcePriorScorer(), registry, now=NOW + timedelta(hours=7), limit=10,
        batched=[scorer.version],
    )  # fmt: skip
    assert result.scored == len(AXIS_IDS) and fake.live == []
    versions = blend_versions(SourcePriorScorer(), registry)
    blended = store.rows[("own-1", "economic", versions["economic"])]
    assert blended.evidence[0].quote.startswith("Yerel meclis kararı")


def test_responses_file_is_read_from_the_response_or_metadata() -> None:
    assert responses_file({"response": {"responsesFile": "files/a"}}) == "files/a"
    assert responses_file({"metadata": {"output": {"responsesFile": "files/b"}}}) == "files/b"
    inline = {"response": {"inlinedResponses": {"inlinedResponses": [{"key": "x"}]}}}
    assert responses_file(inline) is None


async def test_claude_and_gemini_keep_their_batches_apart() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    fake = FakeGeminiBatches()
    claude_client = FakeClient()
    claude_client.messages.batches = FakeBatches()  # type: ignore[attr-defined]
    claude_batches: FakeBatches = claude_client.messages.batches  # type: ignore[attr-defined]

    def start() -> tuple[LLMRubricScorer, GeminiRubricScorer, ScorerRegistry]:
        budget = DailyBudget(ledger, None, now=lambda: NOW)
        claude = fake_scorer(claude_client, cache=BatchAnswers(MemoryCache(), store),
                             budget=budget)  # fmt: skip
        gemini, _ = worker(fake, store, ledger)
        registry = ScorerRegistry()
        registry.enable(claude)
        registry.enable(gemini)
        return claude, gemini, registry

    async def both(now: datetime) -> list[Any]:
        claude, gemini, registry = start()
        return [
            await run_batches(
                store, s, SourcePriorScorer(), registry, now=now, every=EVERY, discount=0.5
            )  # fmt: skip
            for s in (claude, gemini)
        ]

    sent = await both(NOW)
    assert [r.submitted for r in sent] == [len(AXIS_IDS), len(AXIS_IDS)]
    assert len(claude_batches.created) == len(fake.created) == 1

    # Only Claude's batch ended: Gemini's run neither collects nor resends anything.
    claude_batches.ended.add("msgbatch_1")
    claude_done, gemini_done = await both(NOW + timedelta(hours=1))
    assert (claude_done.collected, gemini_done.collected, gemini_done.submitted) == (1, 0, 0)

    # The Claude blend stands while Gemini's answers are pending; nothing is called live.
    claude, gemini, registry = start()
    result = await score_pending(store, SourcePriorScorer(), registry, now=NOW + EVERY,
                                 limit=10, batched=[claude.version, gemini.version])  # fmt: skip
    assert (result.partial, result.over_budget) == (len(AXIS_IDS), len(AXIS_IDS))
    assert claude_client.messages.calls == [] and fake.live == []


def test_batch_scorers_are_both_families() -> None:
    settings = Settings(anthropic_api_key="sk", gemini_api_key="g", custom_batch_hours=6)
    scorers = batch_scorers(settings, build_scorers(settings))
    assert [s.version.split("@")[0] for s in scorers] == ["llm-rubric", "gemini-rubric"]
    assert batch_scorers(settings.model_copy(update={"custom_batch_hours": 0}),
                         build_scorers(settings)) == []  # fmt: skip


def test_an_httpx_4xx_is_a_refusal() -> None:
    request = httpx.Request("POST", "https://example.test")
    for code, expected in ((400, True), (429, True), (503, False)):
        error = httpx.HTTPStatusError("x", request=request, response=httpx.Response(code))
        assert refused(error) is expected
    assert not refused(httpx.ConnectTimeout("slow"))


def test_created_at_reads_nanoseconds_and_defaults_to_the_future() -> None:
    op = {"metadata": {"createTime": "2026-12-11T09:00:00.123456789Z"}}
    assert created_at(op).isoformat() == "2026-12-11T09:00:00.123456+00:00"
    assert created_at({}).year == 9999


async def test_postgres_gemini_batch_survives_a_restart(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    ledger = MemorySpendLedger()
    await add_tr_article(pg_pool, NOW - timedelta(minutes=5))
    fake = FakeGeminiBatches()
    sent = await run(PostgresBatchStore(pg_pool), fake, ledger, NOW)
    assert sent.submitted == len(AXIS_IDS)
    again = await run(PostgresBatchStore(pg_pool), fake, ledger, NOW + EVERY)
    assert again.submitted == 0 and len(fake.created) == 1
    fake.ended.add("batches/1")
    store = PostgresBatchStore(pg_pool)
    done = await run(store, fake, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.collected, done.answered) == (1, len(AXIS_IDS))
    assert (await run(store, fake, ledger, NOW + 2 * EVERY)).collected == 0
    async with pg_pool.connection() as conn:
        cur = await conn.execute("SELECT model, calls, usd::float8 FROM llm_usage")
        assert [tuple(r) for r in await cur.fetchall()] == [
            ("gemini-test", 1, pytest.approx(BATCH_USD * len(AXIS_IDS)))
        ]
        cur = await conn.execute("SELECT model, provider_id, status FROM llm_batches")
        assert [tuple(r) for r in await cur.fetchall()] == [("gemini-test", "batches/1", "ended")]


#: Longest wait for the live batch to end. Gemini targets 24 hours for a batch; a one-request
#: batch usually ends in minutes, so the test gives up (and cancels the batch) after this.
LIVE_BATCH_TIMEOUT_S = float(os.environ.get("GEMINI_BATCH_TIMEOUT_S", "900"))
LIVE_POLL_S = 15.0


@pytest.mark.llm
async def test_live_gemini_batch_create_retrieve_results_and_list() -> None:
    """One Turkish custom article on one axis through the real Gemini Batch API (#937).

    Checks the wire format the fake assumes: `metadata.key` echoed on the answer,
    `inlinedResponses`, `BATCH_STATE_*` / `done`, and the `operations` list. Run with:

        cd services/worker && GEMINI_API_KEY=... uv run pytest -m llm \\
            tests/test_gemini_batch.py::test_live_gemini_batch_create_retrieve_results_and_list

    GEMINI_BATCH_TIMEOUT_S (default 900) caps the polling.
    """
    settings = Settings()
    api_key = settings.gemini_api_key
    if not api_key:
        pytest.skip("GEMINI_API_KEY not set")
    axis: AxisId = "economic"
    text = score_text(custom_article("live-1", "live"))
    kw: dict[str, Any] = {"language": "tr", "country": "TR", "axis": axis}
    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        cache = MemoryCache()
        scorer = build_gemini_scorer(settings, cache=cache, client=client)
        batches = scorer.batches
        custom_id = f"live-{secrets.token_hex(6)}_0"
        params = scorer.batch_params(text, **kw)

        batch = await batches.create(requests=[{"custom_id": custom_id, "params": params}])
        assert batch.id.startswith("batches/")
        ended = False
        try:
            deadline = time.monotonic() + LIVE_BATCH_TIMEOUT_S
            while not ended:
                ended = (await batches.retrieve(batch.id)).processing_status == "ended"
                if not ended and time.monotonic() > deadline:
                    pytest.fail(f"{batch.id} not ended after {LIVE_BATCH_TIMEOUT_S:.0f}s")
                if not ended:
                    await asyncio.sleep(LIVE_POLL_S)
        finally:
            if not ended:  # do not leave a billed batch running
                cancel = await client.post(
                    f"{API_ROOT}{batch.id}:cancel", headers={"x-goog-api-key": api_key}
                )
                if cancel.is_error:
                    logging.getLogger(__name__).warning(
                        "cancel of %s failed (%s): %s; it may still be billed",
                        batch.id,
                        cancel.status_code,
                        cancel.text,
                    )

        entries = [e async for e in await batches.results(batch.id)]
        assert [e.custom_id for e in entries] == [custom_id]  # metadata.key echoed
        (entry,) = entries
        assert entry.result.type == "succeeded", "the answer was blocked or stopped early"
        message = entry.result.message
        assert message.usage.input_tokens > 0 and message.usage.output_tokens > 0
        answer = "".join(b.text for b in message.content if b.type == "text")

        # The answer parses as a score: stored under its cache key, it scores with no call.
        await cache.set(scorer.cache_key(text, **kw), answer)
        only = batch_only.set(True)
        try:
            result = await scorer.score(text, **kw)
        finally:
            batch_only.reset(only)
        check_score(result, text=text, axis=axis, scorer_version=scorer.version)

        listed = {b.id: b async for b in batches.list(limit=50)}
        assert batch.id in listed, "the new batch is missing from the operations list"
        assert listed[batch.id].processing_status == "ended"
        assert listed[batch.id].created_at.year != 9999  # createTime was read
