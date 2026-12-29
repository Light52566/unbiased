"""Gemini Batch API for custom sources (#911), with a fake provider and Turkish articles."""

import json
from datetime import datetime, timedelta
from typing import Any

import httpx
import pytest
from fake_llm import ANCHORS, PRICING, FakeClient, fake_scorer
from psycopg_pool import AsyncConnectionPool
from test_batch_step import FakeBatches, MemoryBatchStore
from test_gemini_scorer import first_sentence_answer
from test_score_step import NOW, add_tr_article, custom_article

from worker.batch_step import BatchAnswers, refused, run_batches
from worker.budget import DailyBudget, MemorySpendLedger
from worker.config import Settings
from worker.gemini_scorer import GeminiRubricScorer, created_at
from worker.jobs import batch_scorers, build_scorers
from worker.llm_scorer import LLMRubricScorer, MemoryCache
from worker.prior import SourcePriorScorer
from worker.score_step import blend_versions, score_pending, score_text
from worker.scoring import AXIS_IDS, ScorerRegistry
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
        if done and state == "SUCCEEDED":
            answers = []
            for r in batch["inputConfig"]["requests"]["requests"]:
                key = r["metadata"]["key"]
                reply = (
                    {"promptFeedback": {"blockReason": "SAFETY"}}
                    if key in self.blocked or not r["request"]
                    else first_sentence_answer(r["request"])
                )
                answers.append({"response": reply, "metadata": {"key": key}})
            op["response"] = {"inlinedResponses": {"inlinedResponses": answers}}
        return op

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1beta/")
        if path.endswith(":generateContent"):
            self.live.append(request)
            return httpx.Response(200, json=first_sentence_answer(json.loads(request.content)))
        if path.endswith(":batchGenerateContent"):
            batch = json.loads(request.content)["batch"]
            # Nanosecond fractions, as the provider sends them.
            batch["at"] = self.now.strftime("%Y-%m-%dT%H:%M:%S.%f") + "123Z"
            self.created.append(batch)
            return httpx.Response(200, json=self.operation(len(self.created)))
        if path == "batches":
            # Oldest first: the adapter must sort.
            ops = [self.operation(n) for n in range(1, len(self.created) + 1)]
            return httpx.Response(200, json={"operations": ops})
        return httpx.Response(200, json=self.operation(int(path.rsplit("/", 1)[1])))

    def requests(self, n: int) -> list[dict[str, Any]]:
        requests: list[dict[str, Any]] = self.created[n - 1]["inputConfig"]["requests"]["requests"]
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
