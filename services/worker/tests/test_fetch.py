import asyncio
import ipaddress
from collections.abc import Callable, Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest

from worker.fetch import (
    MAX_BACKOFF,
    MAX_ERROR_LENGTH,
    FeedFetcher,
    FetchState,
    FetchStatus,
    MemoryFetchStore,
    RawItem,
    RobotsUnreachable,
    Source,
    _error_summary,
    backoff,
    clamp_published,
)

FEEDS = Path(__file__).parent / "fixtures" / "feeds"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)

EN = Source(id="en", feed_url="https://news.example.com/rss.xml", country="US", language="en")
TR = Source(id="tr", feed_url="https://haber.example.com.tr/atom.xml", country="TR", language="tr")

#: Fake DNS: IP literals resolve to themselves, unlisted hosts to a public address.
DNS = {"ic.example.com.tr": ["10.0.0.5"]}
PUBLIC_IP = "93.184.216.34"


async def fake_resolve(host: str, port: int) -> list[str]:
    try:
        return [str(ipaddress.ip_address(host.strip("[]")))]
    except ValueError:
        return DNS.get(host, [PUBLIC_IP])


Handler = Callable[[httpx.Request], httpx.Response]


class Server:
    """Replays recorded responses by URL and records every request."""

    def __init__(self, routes: dict[str, Handler]) -> None:
        self.routes = routes
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        handler = self.routes.get(str(request.url))
        if handler is None:
            return httpx.Response(404)
        return handler(request)

    def feed_requests(self) -> list[httpx.Request]:
        return [r for r in self.requests if not r.url.path.endswith("/robots.txt")]


def feed(name: str, etag: str = '"v1"') -> Handler:
    body = (FEEDS / name).read_bytes()

    def handle(request: httpx.Request) -> httpx.Response:
        if request.headers.get("if-none-match") == etag:
            return httpx.Response(304)
        return httpx.Response(
            200,
            content=body,
            headers={"ETag": etag, "Last-Modified": "Mon, 07 Dec 2026 19:00:00 GMT"},
        )

    return handle


def status(code: int) -> Handler:
    return lambda request: httpx.Response(code)


def timeout(request: httpx.Request) -> httpx.Response:
    raise httpx.ReadTimeout("timed out", request=request)


def make_fetcher(server: Server, store: MemoryFetchStore, clock: list[datetime]) -> FeedFetcher:
    client = httpx.AsyncClient(transport=httpx.MockTransport(server))
    return FeedFetcher(client, store, clock=lambda: clock[0], resolve=fake_resolve)


async def test_new_items_from_english_rss() -> None:
    server, store = Server({EN.feed_url: feed("en_rss.xml")}), MemoryFetchStore()
    result = await make_fetcher(server, store, [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.OK
    assert result.new_items == 2
    item = store.items[("en", "example-1001")]
    assert item.title == "Senate passes budget bill after overnight session"
    assert item.url == "https://news.example.com/politics/budget-bill"
    assert (item.language, item.country) == ("en-us", "US")
    assert item.published_at == datetime(2026, 12, 7, 18, 30, tzinfo=UTC)
    assert result.state.etag == '"v1"'
    assert result.state.next_fetch_at == NOW + timedelta(minutes=30)
    assert server.feed_requests()[0].headers["user-agent"].startswith("UnbiasedBot/")


async def test_new_items_from_turkish_atom() -> None:
    server, store = Server({TR.feed_url: feed("tr_atom.xml")}), MemoryFetchStore()
    result = await make_fetcher(server, store, [NOW]).fetch_source(TR)

    assert result.status is FetchStatus.OK
    assert result.new_items == 2
    item = store.items[("tr", "urn:example:haber:2001")]
    assert item.title == "Meclis'te bütçe görüşmeleri başladı"
    assert item.summary == "Genel Kurul'da görüşmeler gece yarısına kadar sürecek."
    assert (item.language, item.country) == ("tr", "TR")
    assert item.published_at == datetime(2026, 12, 7, 16, 0, tzinfo=UTC)


async def test_future_dated_items_are_dated_at_the_fetch() -> None:
    # Fetched at 16:00 Istanbul time (13:00 UTC): the feed's 19:00 item is in the future.
    fetched = datetime(2026, 12, 7, 13, 0, tzinfo=UTC)
    server, store = Server({TR.feed_url: feed("tr_atom.xml")}), MemoryFetchStore()
    result = await make_fetcher(server, store, [fetched]).fetch_source(TR)

    assert result.new_items == 2
    future = store.items[("tr", "urn:example:haber:2001")]
    assert future.title == "Meclis'te bütçe görüşmeleri başladı"
    assert future.published_at == fetched
    past = store.items[("tr", "urn:example:haber:2002")]
    assert past.published_at == datetime(2026, 12, 7, 11, 0, tzinfo=UTC)


def test_clamp_published_keeps_past_and_exact_dates() -> None:
    def item(guid: str, published_at: datetime) -> RawItem:
        return RawItem(
            source_id="tr",
            guid=guid,
            url=f"https://haber.example.com.tr/{guid}",
            title="Ekonomi gündemi",
            summary=None,
            language="tr",
            country="TR",
            published_at=published_at,
        )

    past, exact, future = NOW - timedelta(days=2), NOW, NOW + timedelta(hours=5)
    items = [item("a", past), item("b", exact), item("c", future)]
    assert [i.published_at for i in clamp_published(items, NOW)] == [past, NOW, NOW]


@pytest.mark.parametrize(("source", "name"), [(EN, "en_rss.xml"), (TR, "tr_atom.xml")])
async def test_unchanged_feed_uses_conditional_get(source: Source, name: str) -> None:
    server, store, clock = Server({source.feed_url: feed(name)}), MemoryFetchStore(), [NOW]
    fetcher = make_fetcher(server, store, clock)
    await fetcher.fetch_source(source)

    clock[0] = NOW + timedelta(hours=1)
    result = await fetcher.fetch_source(source)

    second = server.feed_requests()[1]
    assert second.headers["if-none-match"] == '"v1"'
    assert second.headers["if-modified-since"] == "Mon, 07 Dec 2026 19:00:00 GMT"
    assert result.status is FetchStatus.NOT_MODIFIED
    assert result.new_items == 0
    assert result.state.etag == '"v1"'
    assert len(store.items) == 2


async def test_same_items_are_not_stored_twice() -> None:
    # A server without ETag support re-sends the full feed every time.
    body = (FEEDS / "en_rss.xml").read_bytes()
    server = Server({EN.feed_url: lambda r: httpx.Response(200, content=body)})
    store = MemoryFetchStore()
    fetcher = make_fetcher(server, store, [NOW])
    await fetcher.fetch_source(EN)
    result = await fetcher.fetch_source(EN)

    assert result.status is FetchStatus.OK
    assert result.new_items == 0
    assert len(store.items) == 2


@pytest.mark.parametrize("source", [EN, TR])
async def test_404_records_error_and_backs_off(source: Source) -> None:
    server, store = Server({source.feed_url: status(404)}), MemoryFetchStore()
    store.states[source.id] = FetchState(etag='"old"')
    result = await make_fetcher(server, store, [NOW]).fetch_source(source)

    assert result.status is FetchStatus.HTTP_ERROR
    assert result.state.last_http_status == 404
    assert result.state.last_error == "HTTP 404"
    assert result.state.consecutive_failures == 1
    assert result.state.next_fetch_at == NOW + timedelta(minutes=60)
    assert result.state.etag == '"old"'
    assert store.states[source.id] == result.state
    assert store.items == {}


@pytest.mark.parametrize("source", [EN, TR])
async def test_timeout_records_error_and_backs_off(source: Source) -> None:
    server, store, clock = Server({source.feed_url: timeout}), MemoryFetchStore(), [NOW]
    fetcher = make_fetcher(server, store, clock)
    await fetcher.fetch_source(source)
    clock[0] = NOW + timedelta(hours=1)
    result = await fetcher.fetch_source(source)

    assert result.status is FetchStatus.TIMEOUT
    assert result.state.last_http_status is None
    assert "ReadTimeout" in (result.state.last_error or "")
    assert result.state.consecutive_failures == 2
    assert result.state.next_fetch_at == clock[0] + timedelta(minutes=120)


async def test_success_after_failures_resets_backoff() -> None:
    server, store = Server({EN.feed_url: feed("en_rss.xml")}), MemoryFetchStore()
    store.states["en"] = FetchState(consecutive_failures=5, last_status=FetchStatus.TIMEOUT)
    result = await make_fetcher(server, store, [NOW]).fetch_source(EN)

    assert result.state.consecutive_failures == 0
    assert result.state.last_error is None
    assert result.state.next_fetch_at == NOW + timedelta(minutes=30)


async def test_robots_disallow_blocks_the_feed_request() -> None:
    server = Server(
        {
            "https://news.example.com/robots.txt": lambda r: httpx.Response(
                200, text="User-agent: UnbiasedBot\nDisallow: /rss.xml\n"
            ),
            EN.feed_url: feed("en_rss.xml"),
        }
    )
    store = MemoryFetchStore()
    result = await make_fetcher(server, store, [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.BLOCKED_BY_ROBOTS
    assert server.feed_requests() == []
    assert store.items == {}


async def test_robots_disallow_for_other_bots_does_not_block() -> None:
    server = Server(
        {
            "https://news.example.com/robots.txt": lambda r: httpx.Response(
                200, text="User-agent: OtherBot\nDisallow: /\n"
            ),
            EN.feed_url: feed("en_rss.xml"),
        }
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)
    assert result.status is FetchStatus.OK


async def test_robots_server_error_blocks_and_backs_off() -> None:
    server = Server(
        {"https://news.example.com/robots.txt": status(503), EN.feed_url: feed("en_rss.xml")}
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.ROBOTS_UNAVAILABLE
    assert result.state.consecutive_failures == 1
    assert server.feed_requests() == []


async def test_allowed_checks_article_urls() -> None:
    server = Server(
        {
            "https://news.example.com/robots.txt": lambda r: httpx.Response(
                200, text="User-agent: *\nDisallow: /premium/\n"
            ),
            "https://down.example.com/robots.txt": status(503),
        }
    )
    fetcher = make_fetcher(server, MemoryFetchStore(), [NOW])

    assert await fetcher.allowed("https://news.example.com/politics/budget-bill")
    assert not await fetcher.allowed("https://news.example.com/premium/story")
    with pytest.raises(RobotsUnreachable):
        await fetcher.allowed("https://down.example.com/story")


@pytest.mark.parametrize("failure", [status(503), status(500), timeout])
async def test_allowed_raises_and_retries_when_turkish_robots_is_unreachable(
    failure: Handler,
) -> None:
    # Unreachable is not "disallowed": the caller retries, and nothing is cached.
    robots_url = "https://haber.example.com.tr/robots.txt"
    server = Server({robots_url: failure})
    fetcher = make_fetcher(server, MemoryFetchStore(), [NOW])

    with pytest.raises(RobotsUnreachable):
        await fetcher.allowed("https://haber.example.com.tr/ekonomi/butce")

    server.routes[robots_url] = robots("User-agent: *\nDisallow: /gizli/\n")
    assert await fetcher.allowed("https://haber.example.com.tr/ekonomi/butce")
    assert not await fetcher.allowed("https://haber.example.com.tr/gizli/haber")


async def test_robots_is_cached_per_origin() -> None:
    server = Server({EN.feed_url: feed("en_rss.xml")})
    fetcher = make_fetcher(server, MemoryFetchStore(), [NOW])
    await fetcher.fetch_source(EN)
    await fetcher.fetch_source(EN)
    robots = [r for r in server.requests if r.url.path == "/robots.txt"]
    assert len(robots) == 1


async def test_non_feed_body_is_a_parse_error() -> None:
    server = Server({EN.feed_url: lambda r: httpx.Response(200, text="<html>oops")})
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)
    assert result.status is FetchStatus.PARSE_ERROR
    assert result.state.consecutive_failures == 1


async def test_fetch_due_skips_sources_not_yet_due() -> None:
    server = Server({EN.feed_url: feed("en_rss.xml"), TR.feed_url: feed("tr_atom.xml")})
    store = MemoryFetchStore()
    store.states["tr"] = FetchState(next_fetch_at=NOW + timedelta(minutes=5))
    results = await make_fetcher(server, store, [NOW]).fetch_due([EN, TR])
    assert [r.source_id for r in results] == ["en"]


async def test_fetch_due_runs_a_bounded_number_of_fetches_at_once() -> None:
    sources = [replace(EN, id=f"s{i}", feed_url=f"https://s{i}.example.com/rss") for i in range(6)]
    body = (FEEDS / "en_rss.xml").read_bytes()
    in_flight, peak = 0, 0

    async def slow_feed(request: httpx.Request) -> httpx.Response:
        nonlocal in_flight, peak
        if request.url.path == "/robots.txt":
            return httpx.Response(404)
        in_flight += 1
        peak = max(peak, in_flight)
        await asyncio.sleep(0.01)
        in_flight -= 1
        return httpx.Response(200, content=body)

    client = httpx.AsyncClient(transport=httpx.MockTransport(slow_feed))
    fetcher = FeedFetcher(
        client, MemoryFetchStore(), clock=lambda: NOW, max_concurrency=3, resolve=fake_resolve
    )
    results = await fetcher.fetch_due(sources)

    assert [r.source_id for r in results] == [s.id for s in sources]
    assert all(r.status is FetchStatus.OK for r in results)
    assert peak == 3


class FailingStore(MemoryFetchStore):
    """Raises an unexpected (non-HTTP) error for one source, like a lost DB connection."""

    def __init__(
        self, failing_id: str, method: str, message: str = "database connection lost"
    ) -> None:
        super().__init__()
        self.failing_id, self.method, self.message = failing_id, method, message

    async def add_items(self, items: Sequence[RawItem]) -> int:
        if self.method == "add_items" and any(i.source_id == self.failing_id for i in items):
            raise RuntimeError(self.message)
        return await super().add_items(items)

    async def get_state(self, source_id: str) -> FetchState | None:
        if self.method == "get_state" and source_id == self.failing_id:
            raise RuntimeError(self.message)
        return await super().get_state(source_id)

    async def save_state(self, source_id: str, state: FetchState) -> None:
        if self.method == "save_state" and source_id == self.failing_id:
            raise RuntimeError(self.message)
        await super().save_state(source_id, state)


def two_feeds() -> Server:
    return Server({EN.feed_url: feed("en_rss.xml"), TR.feed_url: feed("tr_atom.xml")})


async def test_fetch_due_isolates_an_unexpected_error_in_one_source(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = FailingStore("tr", "add_items")
    store.states["tr"] = FetchState(etag='"old"', consecutive_failures=1)
    results = await make_fetcher(two_feeds(), store, [NOW]).fetch_due([TR, EN])

    by_id = {r.source_id: r for r in results}
    assert [r.source_id for r in results] == ["tr", "en"]
    assert by_id["en"].status is FetchStatus.OK
    assert by_id["en"].new_items == 2
    assert store.states["en"] == by_id["en"].state

    failed = by_id["tr"]
    assert failed.status is FetchStatus.UNEXPECTED_ERROR
    assert failed.new_items == 0
    assert "database connection lost" in (failed.state.last_error or "")
    assert failed.state.consecutive_failures == 2
    assert failed.state.next_fetch_at == NOW + timedelta(minutes=120)
    assert failed.state.etag == '"old"'
    assert store.states["tr"] == failed.state
    assert "source tr" in caplog.text
    assert "database connection lost" in caplog.text


async def test_fetch_due_survives_a_failure_to_save_state(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = FailingStore("tr", "save_state")
    results = await make_fetcher(two_feeds(), store, [NOW]).fetch_due([EN, TR])

    by_id = {r.source_id: r for r in results}
    assert by_id["en"].status is FetchStatus.OK
    assert store.states["en"] == by_id["en"].state
    assert by_id["tr"].status is FetchStatus.UNEXPECTED_ERROR
    assert by_id["tr"].state.consecutive_failures == 1
    assert "tr" not in store.states
    assert "could not record failure" in caplog.text


async def test_fetch_due_keeps_existing_state_when_get_state_fails(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # get_state fails but the store is back by the time the failure would be saved:
    # saving a state built from scratch would wipe the real ETag and failure count.
    store = FailingStore("tr", "get_state")
    existing = FetchState(etag='"old"', last_modified="Sun, 06 Dec 2026", consecutive_failures=3)
    store.states["tr"] = existing
    results = await make_fetcher(two_feeds(), store, [NOW]).fetch_due([TR, EN])

    by_id = {r.source_id: r for r in results}
    assert [r.source_id for r in results] == ["tr", "en"]
    assert by_id["en"].status is FetchStatus.OK
    assert store.states["en"] == by_id["en"].state
    assert by_id["tr"].status is FetchStatus.UNEXPECTED_ERROR
    assert store.states["tr"] == existing
    assert "could not load fetch state of source tr" in caplog.text
    assert "database connection lost" in caplog.text


async def test_fetch_due_says_why_when_get_state_fails() -> None:
    # The returned state is not the source's real state: it carries the reason so a
    # reader (e.g. feedcheck) does not mistake it for a fresh state. Nothing is saved.
    dsn = "postgresql://worker:s3cr3t-pw@db.internal:5432/unbiased"
    store = FailingStore("tr", "get_state", f"connection to {dsn} lost")
    results = await make_fetcher(two_feeds(), store, [NOW]).fetch_due([TR])

    failed = results[0]
    assert failed.status is FetchStatus.UNEXPECTED_ERROR
    assert failed.state.last_error == (
        "could not load fetch state: RuntimeError: "
        "connection to postgresql://***@db.internal:5432/unbiased lost"
    )
    assert failed.state.last_status is None
    assert failed.state.consecutive_failures == 0
    assert "tr" not in store.states


async def test_fetch_due_records_failure_of_a_new_source() -> None:
    # A new source has no state yet; an unexpected error still starts its backoff.
    store = FailingStore("tr", "add_items")
    results = await make_fetcher(two_feeds(), store, [NOW]).fetch_due([TR])

    assert results[0].status is FetchStatus.UNEXPECTED_ERROR
    assert store.states["tr"].consecutive_failures == 1


async def test_unexpected_error_stores_type_and_a_redacted_truncated_message(
    caplog: pytest.LogCaptureFixture,
) -> None:
    dsn = "postgresql://worker:s3cr3t-pw@db.internal:5432/unbiased"
    message = f"could not connect to {dsn}; parameters: " + "x" * 2000
    store = FailingStore("tr", "add_items", message)
    results = await make_fetcher(two_feeds(), store, [NOW]).fetch_due([TR])

    last_error = results[0].state.last_error or ""
    assert last_error.startswith("RuntimeError: could not connect to postgresql://***@db")
    assert "s3cr3t-pw" not in last_error
    assert dsn not in last_error
    assert len(last_error) <= MAX_ERROR_LENGTH
    assert last_error.endswith("…")
    assert store.states["tr"].last_error == last_error
    # The full traceback, message included, is still logged.
    assert "Traceback" in caplog.text
    assert message in caplog.text


def test_error_summary_redacts_a_password_containing_at() -> None:
    error = RuntimeError("could not connect to postgresql://u:p@ss@host/db; retrying")
    summary = _error_summary(error)

    assert summary == "RuntimeError: could not connect to postgresql://***@host/db; retrying"
    assert "p@ss" not in summary
    assert "ss@" not in summary


def test_max_concurrency_must_be_positive() -> None:
    with pytest.raises(ValueError, match="max_concurrency"):
        FeedFetcher(httpx.AsyncClient(), MemoryFetchStore(), max_concurrency=0)


@pytest.mark.parametrize(("minutes", "expected"), [(5, 15), (30, 30), (240, 60)])
def test_interval_is_clamped_to_15_to_60_minutes(minutes: int, expected: int) -> None:
    source = replace(EN, interval_minutes=minutes)
    assert source.interval == timedelta(minutes=expected)


def test_backoff_doubles_and_is_capped() -> None:
    interval = timedelta(minutes=30)
    assert backoff(interval, 1) == timedelta(minutes=60)
    assert backoff(interval, 3) == timedelta(minutes=240)
    assert backoff(interval, 50) == MAX_BACKOFF


def redirect(location: str, code: int = 301) -> Handler:
    return lambda request: httpx.Response(code, headers={"Location": location})


def robots(text: str) -> Handler:
    return lambda request: httpx.Response(200, text=text)


DISALLOW_BOT = "User-agent: UnbiasedBot\nDisallow: /\n"
TR_HTTP = replace(TR, feed_url="http://haber.example.com.tr/atom.xml")


def chain(prefix: str, suffix: str, length: int) -> dict[str, Handler]:
    """`length` redirects, each pointing at the next: prefix0suffix -> prefix1suffix -> ..."""
    return {f"{prefix}{i}{suffix}": redirect(f"{prefix}{i + 1}{suffix}") for i in range(length)}


async def test_redirected_robots_that_disallows_the_bot_blocks_the_feed() -> None:
    # Regression for #107: a 3xx robots.txt used to be read as "allow everything".
    server = Server(
        {
            "https://news.example.com/robots.txt": redirect("https://www.example.com/robots.txt"),
            "https://www.example.com/robots.txt": robots(DISALLOW_BOT),
            EN.feed_url: feed("en_rss.xml"),
        }
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.BLOCKED_BY_ROBOTS
    assert server.feed_requests() == []


async def test_robots_with_too_many_redirects_blocks_the_feed() -> None:
    server = Server(
        {
            **chain("https://news.example.com/r", "/robots.txt", 10),
            "https://news.example.com/robots.txt": redirect(
                "https://news.example.com/r0/robots.txt"
            ),
            EN.feed_url: feed("en_rss.xml"),
        }
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.ROBOTS_UNAVAILABLE
    # The first request plus five redirects, then it stops.
    assert len([r for r in server.requests if r.url.path.endswith("/robots.txt")]) == 6
    assert server.feed_requests() == []


async def test_robots_redirect_to_non_http_scheme_blocks_the_feed() -> None:
    server = Server(
        {
            "https://news.example.com/robots.txt": redirect("file:///etc/robots.txt"),
            EN.feed_url: feed("en_rss.xml"),
        }
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.ROBOTS_UNAVAILABLE
    assert server.feed_requests() == []


@pytest.mark.parametrize("source", [EN, TR])
async def test_robots_redirect_without_location_blocks_the_feed(source: Source) -> None:
    # A 3xx robots.txt with no Location must not be parsed as an empty (allow-all) file.
    origin = source.feed_url.rsplit("/", 1)[0]
    fixture = "tr_atom.xml" if source is TR else "en_rss.xml"
    server = Server({f"{origin}/robots.txt": status(302), source.feed_url: feed(fixture)})
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(source)

    assert result.status is FetchStatus.ROBOTS_UNAVAILABLE
    assert result.state.last_error == "robots.txt: HTTP 302"
    assert server.feed_requests() == []


async def test_turkish_feed_redirect_to_https_is_fetched_and_robots_checked_there() -> None:
    server = Server({TR_HTTP.feed_url: redirect(TR.feed_url), TR.feed_url: feed("tr_atom.xml")})
    store = MemoryFetchStore()
    result = await make_fetcher(server, store, [NOW]).fetch_source(TR_HTTP)

    assert result.status is FetchStatus.OK
    assert result.new_items == 2
    assert {i.language for i in store.items.values()} == {"tr"}
    robots_urls = [str(r.url) for r in server.requests if r.url.path == "/robots.txt"]
    assert robots_urls == [
        "http://haber.example.com.tr/robots.txt",
        "https://haber.example.com.tr/robots.txt",
    ]


@pytest.mark.parametrize("follow_redirects", [False, True])
async def test_feed_redirect_to_origin_that_disallows_the_bot_is_blocked(
    follow_redirects: bool,
) -> None:
    # Production shares one client with follow_redirects=True; the fetcher must not
    # let httpx follow feed redirects past robots.txt.
    target = "https://cdn.example.net/haber/atom.xml"
    server = Server(
        {
            TR_HTTP.feed_url: redirect(target, 302),
            "https://cdn.example.net/robots.txt": robots(DISALLOW_BOT),
            target: feed("tr_atom.xml"),
        }
    )
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(server), follow_redirects=follow_redirects
    )
    store = MemoryFetchStore()
    fetcher = FeedFetcher(client, store, clock=lambda: NOW, resolve=fake_resolve)
    result = await fetcher.fetch_source(TR_HTTP)

    assert result.status is FetchStatus.BLOCKED_BY_ROBOTS
    assert target not in [str(r.url) for r in server.requests]
    assert store.items == {}


@pytest.mark.parametrize(
    "target", ["file:///etc/passwd", "ftp://haber.example.com.tr/atom.xml", "gopher://x/"]
)
async def test_feed_redirect_to_non_http_scheme_is_rejected(target: str) -> None:
    server = Server({TR_HTTP.feed_url: redirect(target)})
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(TR_HTTP)

    assert result.status is FetchStatus.HTTP_ERROR
    assert "scheme" in (result.state.last_error or "")
    assert [str(r.url) for r in server.feed_requests()] == [TR_HTTP.feed_url]


async def test_feed_with_too_many_redirects_is_an_error() -> None:
    server = Server(
        {
            **chain("https://news.example.com/f", ".xml", 10),
            EN.feed_url: redirect("https://news.example.com/f0.xml"),
        }
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(EN)

    assert result.status is FetchStatus.HTTP_ERROR
    assert "redirects" in (result.state.last_error or "")
    assert len(server.feed_requests()) == 6


TR_NEW = "https://haber.example.com.tr/rss/atom.xml"


def moved_server(*hops: tuple[str, int], final: Handler | None = None) -> Server:
    """TR_HTTP redirects through `hops` (target, status); the last target serves `final`."""
    routes: dict[str, Handler] = {}
    url = TR_HTTP.feed_url
    for target, code in hops:
        routes[url] = redirect(target, code)
        url = target
    routes[url] = final or feed("tr_atom.xml")
    return Server(routes)


@pytest.mark.parametrize(
    "hops",
    [
        [(TR_NEW, 301)],
        [(TR_NEW, 308)],
        [(TR.feed_url, 301), (TR_NEW, 308)],
    ],
)
async def test_permanent_redirect_moves_the_turkish_feed(hops: list[tuple[str, int]]) -> None:
    server = moved_server(*hops)
    store = MemoryFetchStore(sources=[TR_HTTP])
    fetcher = make_fetcher(server, store, [NOW])

    result = await fetcher.fetch_source(TR_HTTP)

    assert (result.status, result.new_items, result.moved_to) == (FetchStatus.OK, 2, TR_NEW)
    assert {i.language for i in store.items.values()} == {"tr"}
    [source] = await store.list_sources()
    assert source == replace(TR_HTTP, feed_url=TR_NEW)

    # The next fetch goes straight to the new URL, with no redirect.
    server.requests.clear()
    again = await fetcher.fetch_source(source)
    assert again.status is FetchStatus.NOT_MODIFIED
    assert again.moved_to is None
    assert [str(r.url) for r in server.feed_requests()] == [TR_NEW]


@pytest.mark.parametrize(
    "hops",
    [
        [(TR_NEW, 302)],
        [(TR_NEW, 303)],
        [(TR_NEW, 307)],
        # Any temporary hop in the chain means the feed has not moved for good.
        [(TR.feed_url, 301), (TR_NEW, 302)],
        [(TR.feed_url, 307), (TR_NEW, 301)],
    ],
)
async def test_temporary_redirect_keeps_the_feed_url(hops: list[tuple[str, int]]) -> None:
    store = MemoryFetchStore(sources=[TR_HTTP])
    result = await make_fetcher(moved_server(*hops), store, [NOW]).fetch_source(TR_HTTP)

    assert (result.status, result.new_items, result.moved_to) == (FetchStatus.OK, 2, None)
    assert store.sources == [TR_HTTP]


def not_a_feed(request: httpx.Request) -> httpx.Response:
    # Unclosed, so feedparser reports it as malformed.
    return httpx.Response(200, text="<html>Sayfa taşındı")


@pytest.mark.parametrize(
    ("final", "expected"),
    [
        (status(404), FetchStatus.HTTP_ERROR),
        (status(503), FetchStatus.HTTP_ERROR),
        (not_a_feed, FetchStatus.PARSE_ERROR),
    ],
)
async def test_permanent_redirect_to_a_failing_url_keeps_the_feed_url(
    final: Handler, expected: FetchStatus
) -> None:
    store = MemoryFetchStore(sources=[TR_HTTP])
    server = moved_server((TR_NEW, 301), final=final)
    result = await make_fetcher(server, store, [NOW]).fetch_source(TR_HTTP)

    assert (result.status, result.moved_to) == (expected, None)
    assert store.sources == [TR_HTTP]


async def test_permanent_redirect_to_an_origin_that_disallows_the_bot_keeps_the_feed_url() -> None:
    target = "https://cdn.example.net/haber/atom.xml"
    server = moved_server((target, 301))
    server.routes["https://cdn.example.net/robots.txt"] = robots(DISALLOW_BOT)
    store = MemoryFetchStore(sources=[TR_HTTP])
    result = await make_fetcher(server, store, [NOW]).fetch_source(TR_HTTP)

    assert (result.status, result.moved_to) == (FetchStatus.BLOCKED_BY_ROBOTS, None)
    assert store.sources == [TR_HTTP]


async def test_permanent_redirect_to_a_feed_another_source_has_keeps_the_feed_url() -> None:
    # Feed URLs are unique (#152, #153): two sources must not end up polling one feed.
    other = replace(TR, id="tr-2", feed_url=TR_NEW)
    store = MemoryFetchStore(sources=[TR_HTTP, other])
    result = await make_fetcher(moved_server((TR_NEW, 301)), store, [NOW]).fetch_source(TR_HTTP)

    assert (result.status, result.moved_to) == (FetchStatus.OK, None)
    assert store.sources == [TR_HTTP, other]


async def test_failure_to_move_the_feed_does_not_fail_the_fetch() -> None:
    class BrokenMoveStore(MemoryFetchStore):
        async def move_feed(self, source_id: str, old_url: str, new_url: str) -> bool:
            raise RuntimeError("database down")

    store = BrokenMoveStore(sources=[TR_HTTP])
    result = await make_fetcher(moved_server((TR_NEW, 301)), store, [NOW]).fetch_source(TR_HTTP)

    assert (result.status, result.new_items, result.moved_to) == (FetchStatus.OK, 2, None)
    assert store.states[TR_HTTP.id] == result.state


@pytest.mark.parametrize("source", [EN, TR])
async def test_feed_redirect_without_location_is_an_error(source: Source) -> None:
    server = Server({source.feed_url: status(302)})
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(source)

    assert result.status is FetchStatus.HTTP_ERROR
    assert result.state.last_http_status == 302
    assert result.state.last_error == "HTTP 302"
    assert [str(r.url) for r in server.feed_requests()] == [source.feed_url]


METADATA = "http://169.254.169.254/latest/meta-data/"


@pytest.mark.parametrize(
    "target", [METADATA, "http://ic.example.com.tr/atom.xml", "http://[::ffff:10.0.0.1]/rss"]
)
async def test_turkish_feed_redirect_to_a_private_address_is_not_requested(target: str) -> None:
    server = Server({TR_HTTP.feed_url: redirect(target), target: feed("tr_atom.xml")})
    store = MemoryFetchStore()
    result = await make_fetcher(server, store, [NOW]).fetch_source(TR_HTTP)

    assert result.status is FetchStatus.NETWORK_ERROR
    assert result.state.last_error is not None
    assert result.state.last_error.startswith("blocked: ")
    assert result.state.consecutive_failures == 1
    assert (result.new_items, result.moved_to) == (0, None)
    # Neither the target nor its robots.txt is contacted.
    target_host = httpx.URL(target).host
    assert all(r.url.host != target_host for r in server.requests)
    assert store.items == {}


async def test_feed_on_a_private_address_is_not_requested() -> None:
    source = replace(TR, feed_url="https://ic.example.com.tr/atom.xml")
    server = Server({source.feed_url: feed("tr_atom.xml")})
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(source)

    assert result.status is FetchStatus.NETWORK_ERROR
    assert server.requests == []


async def test_robots_redirect_to_a_private_address_blocks_the_turkish_feed() -> None:
    server = Server(
        {
            "https://haber.example.com.tr/robots.txt": redirect(METADATA + "robots.txt"),
            METADATA + "robots.txt": robots("User-agent: *\nAllow: /\n"),
            TR.feed_url: feed("tr_atom.xml"),
        }
    )
    result = await make_fetcher(server, MemoryFetchStore(), [NOW]).fetch_source(TR)

    assert result.status is FetchStatus.ROBOTS_UNAVAILABLE
    assert result.state.last_error is not None
    assert "169.254.169.254" in result.state.last_error
    assert all(r.url.host != "169.254.169.254" for r in server.requests)
    assert server.feed_requests() == []


async def test_allowed_is_false_when_robots_redirects_to_a_private_address() -> None:
    # Extractor asks `allowed` about article hosts: their robots.txt is guarded too.
    server = Server({"https://haber.example.com.tr/robots.txt": redirect(METADATA + "robots.txt")})
    fetcher = make_fetcher(server, MemoryFetchStore(), [NOW])

    assert not await fetcher.allowed("https://haber.example.com.tr/ekonomi/butce")
    assert all(r.url.host != "169.254.169.254" for r in server.requests)
