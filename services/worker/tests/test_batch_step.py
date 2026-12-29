"""Batch API for custom sources (#888), with a fake provider and Turkish articles."""

from collections.abc import AsyncIterator, Sequence
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from fake_llm import FakeClient, fake_scorer, first_sentence_reply
from psycopg_pool import AsyncConnectionPool
from test_score_step import NOW, MemoryScoreStore, add_tr_article, custom_article, tr_article

from worker.batch_step import (
    BatchAnswer,
    BatchAnswers,
    BatchItem,
    BatchSpend,
    run_batches,
)
from worker.budget import DailyBudget, LLMControl, MemorySpendLedger
from worker.llm_scorer import LLMRubricScorer, MemoryCache
from worker.prior import SourcePriorScorer
from worker.score_step import blend_versions, score_pending, score_text
from worker.scoring import AXIS_IDS, AxisId, ScorerRegistry
from worker.store import PostgresBatchStore

EVERY = timedelta(hours=6)
#: The fake model bills 1000 input and 200 output tokens per answer: 0.006 USD live.
BATCH_USD = 0.003


class FakeBatches:
    """The provider's Batch API: keeps every batch across worker restarts."""

    def __init__(self) -> None:
        self.created: list[list[dict[str, Any]]] = []
        self.created_at: list[datetime] = []
        self.ended: set[str] = set()
        #: (batch, request index) the provider lets expire instead of answering.
        self.expire: set[tuple[str, int]] = set()
        #: Request indexes the provider answers with an error in every batch (#908).
        self.error: set[int] = set()
        #: The provider's clock; `run` sets it.
        self.now = NOW

    async def create(self, *, requests: list[dict[str, Any]]) -> SimpleNamespace:
        self.created.append(requests)
        self.created_at.append(self.now)
        return SimpleNamespace(id=f"msgbatch_{len(self.created)}")

    def status(self, batch_id: str) -> str:
        return "ended" if batch_id in self.ended else "in_progress"

    async def retrieve(self, batch_id: str) -> SimpleNamespace:
        return SimpleNamespace(processing_status=self.status(batch_id))

    async def list(self, *, limit: int) -> AsyncIterator[SimpleNamespace]:
        for n in range(len(self.created), 0, -1):  # newest first
            batch_id = f"msgbatch_{n}"
            yield SimpleNamespace(
                id=batch_id,
                created_at=self.created_at[n - 1],
                processing_status=self.status(batch_id),
            )

    async def results(self, batch_id: str) -> AsyncIterator[SimpleNamespace]:
        requests = self.created[int(batch_id.rsplit("_", 1)[1]) - 1]

        async def entries() -> AsyncIterator[SimpleNamespace]:
            for n, r in enumerate(requests):
                if (batch_id, n) in self.expire:
                    yield SimpleNamespace(
                        custom_id=r["custom_id"], result=SimpleNamespace(type="expired")
                    )
                    continue
                if n in self.error:
                    yield SimpleNamespace(
                        custom_id=r["custom_id"], result=SimpleNamespace(type="errored")
                    )
                    continue
                message = SimpleNamespace(
                    content=[SimpleNamespace(type="text", text=first_sentence_reply(r["params"]))],
                    usage=SimpleNamespace(input_tokens=1000, output_tokens=200),
                )
                result = SimpleNamespace(type="succeeded", message=message)
                yield SimpleNamespace(custom_id=r["custom_id"], result=result)

        return entries()


class MemoryBatchStore(MemoryScoreStore):
    """`BatchStore` in memory; `batch_state` (from `MemoryScoreStore`) keeps live requests."""

    def __init__(self, articles: Sequence[Any], ledger: MemorySpendLedger) -> None:
        super().__init__(articles)
        self.ledger = ledger
        self.batches: dict[str, dict[str, Any]] = {}
        self.items: dict[str, list[BatchItem]] = {}
        self.answers: dict[str, str] = {}
        self.claims = 0

    async def last_submitted_at(self, model: str) -> datetime | None:
        return max((b["at"] for b in self.batches.values() if b["model"] == model), default=None)

    async def stale_batches(self, model: str, *, before: datetime) -> list[tuple[str, datetime]]:
        return [
            (k, b["at"])
            for k, b in self.batches.items()
            if b["model"] == model and b["status"] == "submitting" and b["at"] < before
        ]

    async def open_batches(self, model: str) -> list[tuple[str, str]]:
        return [
            (k, b["provider"])
            for k, b in self.batches.items()
            if b["model"] == model and b["status"] == "in_progress"
        ]

    async def claim(
        self, model: str, items: Sequence[BatchItem], *, now: datetime
    ) -> tuple[str, list[BatchItem]]:
        self.claims += 1
        batch_id = f"b{self.claims}"
        taken = [i for i in items if self.batch_state.get(pair(i), "failed") == "failed"]
        for i in taken:
            self.batch_state[pair(i)] = "submitted"
        self.batches[batch_id] = {
            "status": "submitting", "at": now, "provider": None, "model": model
        }  # fmt: skip
        self.items[batch_id] = taken
        return batch_id, taken

    async def submitted(self, batch_id: str, provider_id: str) -> None:
        self.batches[batch_id].update(status="in_progress", provider=provider_id)

    async def release(self, batch_id: str) -> None:
        if self.batches[batch_id]["status"] != "submitting":
            return
        del self.batches[batch_id]
        for i in self.items.pop(batch_id):
            del self.batch_state[(i.article_id, i.axis, i.scorer_version)]

    async def batch_items(self, batch_id: str) -> list[BatchItem]:
        return list(self.items[batch_id])

    async def finish(
        self,
        batch_id: str,
        answers: Sequence[BatchAnswer],
        spend: BatchSpend,
        errored: Sequence[tuple[str, AxisId, str]] = (),
        *,
        now: datetime,
        delay: timedelta,
    ) -> bool:
        if self.batches[batch_id]["status"] != "in_progress":
            return False
        self.batches[batch_id]["status"] = "ended"
        day = now.astimezone(UTC).date()
        await self.record_score_failures(errored, now=now, delay=delay)
        texts = {a.custom_id: a.text for a in answers}
        for i in self.items[batch_id]:
            answered = i.custom_id in texts
            self.batch_state[(i.article_id, i.axis, i.scorer_version)] = (
                "answered" if answered else "failed"
            )
            if answered:
                self.answers[i.cache_key] = texts[i.custom_id]
        if answers:
            await self.ledger.add(day, spend.usd, spend.usage)
            for source, (tokens_in, tokens_out, usd) in spend.by_source.items():
                calls, ins, outs, total = self.ledger.source_usage.get(
                    (day, source), (0, 0, 0, 0.0)
                )
                self.ledger.source_usage[(day, source)] = (
                    calls + 1,
                    ins + tokens_in,
                    outs + tokens_out,
                    total + usd,
                )
        return True

    async def batch_answer(self, cache_key: str) -> str | None:
        return self.answers.get(cache_key)


def pair(item: BatchItem) -> tuple[str, str, str]:
    return (item.article_id, item.axis, item.scorer_version)


def worker(
    client: FakeClient, store: Any, ledger: MemorySpendLedger
) -> tuple[LLMRubricScorer, ScorerRegistry]:
    """A freshly started worker: new scorer and an empty in-memory response cache."""
    budget = DailyBudget(ledger, None, now=lambda: NOW)
    scorer = fake_scorer(client, cache=BatchAnswers(MemoryCache(), store), budget=budget)
    registry = ScorerRegistry()
    registry.enable(scorer)
    return scorer, registry


def batch_client() -> FakeClient:
    client = FakeClient()
    client.messages.batches = FakeBatches()  # type: ignore[attr-defined]
    return client


async def run(
    store: Any, client: FakeClient, ledger: MemorySpendLedger, now: datetime, **kw: Any
) -> Any:
    client.messages.batches.now = now  # type: ignore[attr-defined]
    scorer, registry = worker(client, store, ledger)
    return await run_batches(
        store, scorer, SourcePriorScorer(), registry, now=now, every=EVERY, discount=0.5, **kw
    )


async def test_custom_articles_are_batched_once_and_scored_from_the_answers() -> None:
    ledger = MemorySpendLedger()
    own = custom_article("own-1", "own")
    curated = tr_article("cur-1", "Meclis bütçeyi kabul etti")
    store = MemoryBatchStore([own, curated], ledger)
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]

    first = await run(store, client, ledger, NOW, custom_cap=30)
    # Only the custom article is sent, one request per axis; it takes its daily place.
    assert first.submitted == len(AXIS_IDS)
    assert all(
        "Merkez Bankası" in r["params"]["messages"][0]["content"] for r in batches.created[0]
    )
    assert store.score_day == {"own-1": NOW.date()}

    # The worker restarts while the batch runs; nothing is sent again, even when due.
    restarted = await run(store, client, ledger, NOW + EVERY)
    assert restarted.submitted == 0 and len(batches.created) == 1

    batches.ended.add("msgbatch_1")
    done = await run(store, client, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.collected, done.answered, done.failed) == (1, len(AXIS_IDS), 0)
    again = await run(store, client, ledger, NOW + EVERY + timedelta(minutes=30))
    assert again.collected == 0  # an ended batch is collected (and charged) once

    # Spend and usage are recorded once, for the whole batch, at the batch price, on the
    # UTC day it was collected.
    day = (NOW + EVERY).date()
    assert ledger.days[day] == pytest.approx(BATCH_USD * len(AXIS_IDS))
    assert ledger.usage[(day, "claude-test")] == (1, 3000, 600)
    calls, tokens_in, tokens_out, usd = ledger.source_usage[(day, "own")]
    assert (calls, tokens_in, tokens_out) == (1, 3000, 600)
    assert usd == pytest.approx(0.009)

    # The score step scores the custom article from the stored answers, never live.
    scorer, registry = worker(client, store, ledger)
    result = await score_pending(
        store,
        SourcePriorScorer(),
        registry,
        now=NOW + timedelta(hours=7),
        limit=10,
        batched=[scorer.version],
    )
    assert result.articles == 2 and result.scored == 2 * len(AXIS_IDS)
    assert len(client.messages.calls) == len(AXIS_IDS)  # the curated article only
    versions = blend_versions(SourcePriorScorer(), registry)
    blended = store.rows[("own-1", "economic", versions["economic"])]
    assert blended.basis == "llm" and blended.evidence[0].quote.startswith("Merkez Bankası")


async def test_custom_articles_wait_for_their_batch() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    scorer, registry = worker(batch_client(), store, ledger)
    result = await score_pending(
        store, SourcePriorScorer(), registry, now=NOW, limit=10, batched=[scorer.version]
    )
    assert result.articles == 0


async def test_expired_requests_are_pending_again() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    await run(store, client, ledger, NOW)
    batches.expire.add(("msgbatch_1", 0))
    batches.ended.add("msgbatch_1")

    done = await run(store, client, ledger, NOW + EVERY)
    assert (done.answered, done.failed) == (len(AXIS_IDS) - 1, 1)
    # Only the expired pair is sent in the next batch.
    assert done.submitted == 1
    assert batches.created[1][0]["params"] == batches.created[0][0]["params"]
    spent = ledger.days[(NOW + EVERY).date()]
    assert spent == pytest.approx(BATCH_USD * (len(AXIS_IDS) - 1))


async def test_expired_requests_do_not_use_an_attempt() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    now = NOW
    for n in range(1, 4):  # more expiries than max_attempts
        await run(store, client, ledger, now, max_attempts=1)
        batches.expire.add((f"msgbatch_{n}", 0))
        batches.ended.add(f"msgbatch_{n}")
        now += EVERY
    done = await run(store, client, ledger, now, max_attempts=1)
    assert (done.failed, done.submitted) == (1, 1)  # still sent again
    assert store.attempts == {}


async def test_an_always_failing_request_is_sent_at_most_max_attempts_times() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    batches.error.add(0)  # the first request of every batch errors (e.g. too large)
    max_attempts, now = 3, NOW
    for _ in range(max_attempts + 3):
        await run(store, client, ledger, now, max_attempts=max_attempts)
        batches.ended.update(f"msgbatch_{n}" for n in range(1, len(batches.created) + 1))
        now += EVERY  # past the retry delay
    failing = batches.created[0][0]["params"]
    sent = [r for b in batches.created for r in b if r["params"] == failing]
    assert len(sent) == max_attempts
    _, registry = worker(client, store, ledger)
    version = blend_versions(SourcePriorScorer(), registry)[AXIS_IDS[0]]
    assert store.attempts[("own-1", AXIS_IDS[0], version)][0] == max_attempts


async def test_no_batch_while_custom_sources_are_paused() -> None:
    ledger = MemorySpendLedger()
    ledger.llm_control = LLMControl(daily_budget_usd=1.0)
    ledger.days[NOW.date()] = 0.95
    paused = DailyBudget(ledger, None, tier="custom_sources", pause_share=0.9, now=lambda: NOW)
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()
    result = await run(store, client, ledger, NOW, budget=paused)
    assert result.submitted == 0
    assert client.messages.batches.created == []  # type: ignore[attr-defined]


class Refused(Exception):
    status_code = 400


async def test_a_refused_batch_leaves_its_articles_pending() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()

    async def refuse(**_: Any) -> Any:
        raise Refused("invalid request")

    client.messages.batches.create = refuse  # type: ignore[attr-defined]
    assert (await run(store, client, ledger, NOW)).submitted == 0
    assert store.batches == {} and store.batch_state == {}


@pytest.mark.parametrize("crash", ["save", "timeout"])
async def test_a_crash_right_after_create_never_sends_twice(
    crash: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The provider takes the batch, then saving its id fails (the worker dies) or the
    # create call times out. The batch stays `submitting` with its pairs held.
    monkeypatch.setattr("worker.batch_step.SAVE_DELAY", 0)
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    create, submitted = batches.create, store.submitted

    async def create_then_time_out(**kw: Any) -> Any:
        await create(**kw)
        raise TimeoutError

    async def crash_on_save(batch_id: str, provider_id: str) -> None:
        raise ConnectionError("database gone")

    if crash == "save":
        monkeypatch.setattr(store, "submitted", crash_on_save)
    else:
        monkeypatch.setattr(batches, "create", create_then_time_out)
    await run(store, client, ledger, NOW)
    monkeypatch.setattr(store, "submitted", submitted)
    monkeypatch.setattr(batches, "create", create)
    assert len(batches.created) == 1 and store.batches["b1"]["status"] == "submitting"

    # Stale and due, but the provider's batch is still running: held, nothing sent.
    held = await run(store, client, ledger, NOW + EVERY)
    assert (held.held, held.released, held.submitted) == (1, 0, 0)
    assert len(batches.created) == 1

    # Once it ended, its token matches: adopted and collected, never sent again.
    batches.ended.add("msgbatch_1")
    done = await run(store, client, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.adopted, done.collected, done.answered) == (1, 1, len(AXIS_IDS))
    assert len(batches.created) == 1
    assert ledger.days[(NOW + EVERY).date()] == pytest.approx(BATCH_USD * len(AXIS_IDS))


async def test_a_stale_batch_the_provider_never_took_is_released() -> None:
    ledger = MemorySpendLedger()
    store = MemoryBatchStore([custom_article("own-1", "own")], ledger)
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    create = batches.create

    async def time_out(**_: Any) -> Any:
        raise TimeoutError

    batches.create = time_out  # type: ignore[method-assign]
    await run(store, client, ledger, NOW)
    # An older ended batch of another run does not match its token.
    batches.create = create  # type: ignore[method-assign]
    await create(requests=[{"custom_id": "other_0", "params": {}}])
    batches.created_at[0] = NOW - timedelta(minutes=1)
    batches.expire.add(("msgbatch_1", 0))
    batches.ended.add("msgbatch_1")

    assert (await run(store, client, ledger, NOW + timedelta(minutes=30))).released == 0
    again = await run(store, client, ledger, NOW + EVERY)
    assert (again.released, again.submitted) == (1, len(AXIS_IDS))
    assert len(batches.created) == 2


async def test_postgres_batch_survives_a_restart(pg_pool: AsyncConnectionPool[Any]) -> None:
    ledger = MemorySpendLedger()
    article = await add_tr_article(pg_pool, NOW - timedelta(minutes=5))
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]

    sent = await run(PostgresBatchStore(pg_pool), client, ledger, NOW, custom_cap=30)
    assert sent.submitted == len(AXIS_IDS)
    # A new process: new store object, scorer and cache; nothing is sent twice.
    again = await run(PostgresBatchStore(pg_pool), client, ledger, NOW + EVERY)
    assert again.submitted == 0 and len(batches.created) == 1

    batches.ended.add("msgbatch_1")
    batches.expire.add(("msgbatch_1", 1))
    store = PostgresBatchStore(pg_pool)
    done = await run(store, client, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.collected, done.answered, done.failed, done.submitted) == (
        1,
        len(AXIS_IDS) - 1,
        1,
        1,
    )
    assert (await run(store, client, ledger, NOW + 2 * EVERY)).collected == 0

    async with pg_pool.connection() as conn:
        cur = await conn.execute("SELECT calls, input_tokens, usd::float8 FROM llm_usage")
        assert [tuple(r) for r in await cur.fetchall()] == [(1, 2000, pytest.approx(2 * BATCH_USD))]
        cur = await conn.execute("SELECT calls, usd::float8 FROM custom_source_usage")
        assert [tuple(r) for r in await cur.fetchall()] == [(1, pytest.approx(2 * BATCH_USD))]

    scorer, registry = worker(client, store, ledger)
    picked = await store.pending_scores(
        blend_versions(SourcePriorScorer(), registry),
        fetched_after=NOW - timedelta(days=2),
        now=NOW + EVERY,
        max_attempts=4,
        limit=10,
        batched=[scorer.version],
    )
    assert [a.id for a in picked] == [article]
    result = await score_pending(
        store, SourcePriorScorer(), registry, now=NOW + EVERY, limit=10, batched=[scorer.version]
    )
    # Two axes from stored answers; the axis whose request expired waits for its batch.
    assert (result.scored, result.over_budget) == (len(AXIS_IDS) - 1, 1)
    assert client.messages.calls == []


async def test_postgres_errored_request_uses_an_attempt(
    pg_pool: AsyncConnectionPool[Any],
) -> None:
    ledger = MemorySpendLedger()
    article = await add_tr_article(pg_pool, NOW - timedelta(minutes=5))
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    batches.error.add(0)
    store = PostgresBatchStore(pg_pool)
    await run(store, client, ledger, NOW, max_attempts=1)
    batches.ended.add("msgbatch_1")
    done = await run(store, client, ledger, NOW + EVERY, max_attempts=1)
    # The errored pair used its only attempt: collected but not sent again.
    assert (done.failed, done.submitted) == (1, 0)
    _, registry = worker(client, store, ledger)
    version = blend_versions(SourcePriorScorer(), registry)[AXIS_IDS[0]]
    async with pg_pool.connection() as conn:
        cur = await conn.execute(
            "SELECT article_id::text, axis_id, scorer_version, attempts FROM article_score_attempts"
        )
        assert [tuple(r) for r in await cur.fetchall()] == [(article, AXIS_IDS[0], version, 1)]


async def test_postgres_crash_after_create_is_adopted(
    pg_pool: AsyncConnectionPool[Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("worker.batch_step.SAVE_DELAY", 0)
    ledger = MemorySpendLedger()
    await add_tr_article(pg_pool, NOW - timedelta(minutes=5))
    client = batch_client()
    batches: FakeBatches = client.messages.batches  # type: ignore[attr-defined]
    crashed = PostgresBatchStore(pg_pool)

    async def crash_on_save(batch_id: str, provider_id: str) -> None:
        raise ConnectionError("database gone")

    monkeypatch.setattr(crashed, "submitted", crash_on_save)
    await run(crashed, client, ledger, NOW)

    store = PostgresBatchStore(pg_pool)  # a new process
    held = await run(store, client, ledger, NOW + EVERY)
    assert (held.held, held.submitted, len(batches.created)) == (1, 0, 1)
    batches.ended.add("msgbatch_1")
    done = await run(store, client, ledger, NOW + EVERY + timedelta(minutes=15))
    assert (done.adopted, done.collected, done.answered) == (1, 1, len(AXIS_IDS))
    assert len(batches.created) == 1
    async with pg_pool.connection() as conn:
        cur = await conn.execute("SELECT provider_id, status FROM llm_batches")
        assert [tuple(r) for r in await cur.fetchall()] == [("msgbatch_1", "ended")]


async def test_a_batch_request_is_the_live_request() -> None:
    # Same prompt, so the same scorer_version and cache key hold for batch answers.
    client = FakeClient()
    scorer = fake_scorer(client)
    text = score_text(tr_article())
    await scorer.score(text, language="tr", country="tr", axis="economic")
    assert (
        scorer.batch_params(text, language="tr", country="tr", axis="economic")
        == client.messages.calls[0]
    )
