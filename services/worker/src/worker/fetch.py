"""Fetch step: poll each source's RSS/Atom feed and keep the raw items.

- A `feed_url` may also be a Google News sitemap or sitemap index, for outlets with
  no public feed (AP, Reuters; #131). See `worker.sitemap`. Child sitemaps listed
  in an index must be on the index's host and pass robots.txt and the
  private-address guard (`worker.netguard`) on every hop. A child that fails is
  skipped and listed in `FetchResult.skipped_sitemaps`; the others are still read.
  The skipped children are also kept in `FetchState.skipped_sitemaps` (#282) until the
  next fetch that reads the feed body replaces them; one that reads every child
  clears them. A 304 or a failed request leaves them as they were.
- A successful response body (feed, sitemap or child sitemap) is read as a stream and
  dropped once it passes `MAX_BODY_BYTES`, decoded, before anything parses it (#258).
- A source with an `article_path` has a plain sitemap as its `feed_url` (#589): every
  page of the site, no titles, often above `MAX_BODY_BYTES`. Its body is parsed while it
  streams (`sitemap.PlainSitemapReader`), keeping `<url>` entries under that path whose
  `lastmod` is within `PLAIN_SITEMAP_WINDOW`, newest first, at most
  `sitemap.MAX_PLAIN_ENTRIES`. Reading stops once those are found, after a run of old
  entries, or at `MAX_PLAIN_SITEMAP_BYTES` decoded; the body is never kept whole.
  Items get an empty title; the extract step takes it from the article page.

- Titles and summaries are stored as plain text (`worker.clean`, #480): feeds put
  HTML, entities, link footers and the headline itself in their descriptions.

- Each source is polled every 15 to 60 minutes (its `interval_minutes`, clamped).
- Requests are conditional (ETag / Last-Modified), so unchanged feeds cost a 304.
- Errors back off exponentially, capped at `MAX_BACKOFF`.
- robots.txt is checked before every feed request (cached per origin for a day).
  Following RFC 9309, a 4xx robots.txt allows everything and an unreachable one
  (5xx, timeout) blocks the fetch. For article pages `FeedFetcher.allowed` raises
  `RobotsUnreachable` in that case, so the extractor retries instead of giving up.
- Redirects are followed by hand, up to `MAX_REDIRECTS` hops and only to http(s)
  URLs. robots.txt redirects are followed as RFC 9309 asks; more hops, or a bad
  target, block the fetch like an unreachable robots.txt. Each feed redirect hop is
  checked against the robots.txt of its own origin before it is requested.
- Every request, on every redirect hop, first goes through
  `netguard.check_public_url`. A feed hop to a non-public address is not requested
  and is recorded as a network error; a robots.txt hop to one counts as an
  unreachable robots.txt, so the fetch is blocked. The worker's client
  (`jobs.guarded_client`) checks again at connect time and connects only to the
  addresses it checked; a `BlockedURL` from there is handled the same way, so a
  host that rebinds to an internal address after the first check is not contacted.
- A feed that only moved permanently (every hop a 301 or 308) and then answered
  successfully gets its `feed_url` updated to the final URL, unless another source
  already polls that URL. Temporary redirects (302, 303, 307) leave it alone.

Storage is behind the `FetchStore` protocol: `MemoryFetchStore` for tests,
`worker.store.PostgresFetchStore` in production.
"""

import asyncio
import calendar
import logging
import re
import uuid
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from typing import Any, Protocol
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

import feedparser
import httpx

from worker import __version__, sitemap
from worker.clean import clean_summary, clean_title
from worker.encoding import repair_utf8
from worker.netguard import BlockedURL, Resolver, check_public_url, system_resolver

log = logging.getLogger(__name__)

USER_AGENT = f"UnbiasedBot/{__version__} (+https://github.com/Light52566/unbiased)"
MIN_INTERVAL = timedelta(minutes=15)
MAX_INTERVAL = timedelta(minutes=60)
MAX_BACKOFF = timedelta(hours=6)
ROBOTS_TTL = timedelta(hours=24)
#: Redirect hops followed for robots.txt (RFC 9309 asks for at least five) and feeds.
MAX_REDIRECTS = 5
REDIRECT_SCHEMES = frozenset({"http", "https"})
#: Redirects that mean the feed has moved for good.
PERMANENT_REDIRECTS = frozenset({301, 308})
#: How many feeds `fetch_due` requests at once.
DEFAULT_CONCURRENCY = 8
#: Largest decoded response body read. News sitemaps hold at most 1,000 URLs and feeds
#: are smaller still; the general sitemap limit is 50 MB.
MAX_BODY_BYTES = 10 * 1024 * 1024
#: Decoded bytes of a plain sitemap read at most (the sitemap protocol's own limit).
#: Only parsed entries are kept, not the body.
MAX_PLAIN_SITEMAP_BYTES = 50 * 1024 * 1024
#: How far back a plain sitemap's `lastmod` may be for the page to be fetched; matches
#: `score_step.SCORE_WINDOW`, as older articles are not scored anyway.
PLAIN_SITEMAP_WINDOW = timedelta(days=2)
#: Response headers that describe the wire body, not the decoded one we keep.
_WIRE_HEADERS = frozenset({"content-encoding", "content-length", "transfer-encoding"})
#: Longest `last_error` stored for an unexpected error; the full traceback is only logged.
MAX_ERROR_LENGTH = 200
#: The user:password part of a URL or DSN (`scheme://user:pw@host`). Greedy up to the
#: last `@` before the next `/` or whitespace, so an unencoded `@` in the password is
#: covered too; over-redacting prose is the safer failure.
_URL_CREDENTIALS = re.compile(r"(?<=://)[^\s/]+@")


def _error_summary(error: Exception) -> str:
    """`Type: message` with URL credentials redacted, cut to `MAX_ERROR_LENGTH`.

    Unexpected errors can come from the database driver, whose messages may hold a
    connection string or SQL parameters; this is what is safe to store.
    """
    message = _URL_CREDENTIALS.sub("***@", " ".join(str(error).split()))
    summary = f"{type(error).__name__}: {message}" if message else type(error).__name__
    if len(summary) > MAX_ERROR_LENGTH:
        summary = summary[: MAX_ERROR_LENGTH - 1] + "…"
    return summary


@dataclass(frozen=True)
class Source:
    id: str
    feed_url: str
    #: ISO 3166-1 alpha-2, upper case.
    country: str
    #: BCP 47 tag of the source's main language; used when the feed does not say.
    language: str
    interval_minutes: int = 30
    #: Store only the feed's title and summary, never the article's full text
    #: (for publishers that do not allow full-text storage).
    summary_only: bool = False
    #: Set when `feed_url` is a plain sitemap: only URLs containing it are articles.
    article_path: str | None = None

    @property
    def interval(self) -> timedelta:
        return min(max(timedelta(minutes=self.interval_minutes), MIN_INTERVAL), MAX_INTERVAL)


@dataclass(frozen=True)
class RawItem:
    source_id: str
    #: Feed-provided id (falls back to the link); unique per source.
    guid: str
    url: str
    title: str
    summary: str | None
    language: str
    country: str
    published_at: datetime
    #: Extract attempts that already failed transiently (see `FetchStore.defer_extract`).
    extract_attempts: int = 0
    #: The feed's categories (RSS `<category>`, Atom `<category term>`), as given.
    categories: tuple[str, ...] = ()


class FetchStatus(StrEnum):
    OK = "ok"
    NOT_MODIFIED = "not_modified"
    HTTP_ERROR = "http_error"
    TIMEOUT = "timeout"
    NETWORK_ERROR = "network_error"
    PARSE_ERROR = "parse_error"
    BLOCKED_BY_ROBOTS = "blocked_by_robots"
    ROBOTS_UNAVAILABLE = "robots_unavailable"
    #: Anything else that went wrong (a store error, a bug); logged with its traceback.
    UNEXPECTED_ERROR = "unexpected_error"


@dataclass(frozen=True)
class SkippedSitemap:
    """A child sitemap of an index that a fetch could not read, and why."""

    url: str
    reason: str

    def __str__(self) -> str:
        return f"{self.url}: {self.reason}"


@dataclass(frozen=True)
class FetchState:
    """Fetch status of one source, kept between runs."""

    etag: str | None = None
    last_modified: str | None = None
    last_fetched_at: datetime | None = None
    next_fetch_at: datetime | None = None
    last_status: FetchStatus | None = None
    last_http_status: int | None = None
    last_error: str | None = None
    consecutive_failures: int = 0
    #: Children skipped by the last fetch that read the feed body; empty if it read all.
    skipped_sitemaps: tuple[SkippedSitemap, ...] = ()


@dataclass(frozen=True)
class FetchResult:
    source_id: str
    status: FetchStatus
    new_items: int
    state: FetchState
    #: The source's new `feed_url` when this fetch found it had moved permanently.
    moved_to: str | None = None
    #: Child sitemaps of an index that were skipped, as "<url>: <reason>".
    skipped_sitemaps: tuple[str, ...] = ()


class FetchStore(Protocol):
    async def list_sources(self) -> list[Source]:
        """Every source that has a feed to poll."""
        ...

    async def get_state(self, source_id: str) -> FetchState | None: ...

    async def save_state(self, source_id: str, state: FetchState) -> None: ...

    async def add_items(self, items: Sequence[RawItem]) -> int:
        """Store items not seen before (by source and guid); return how many were new."""
        ...

    async def pending_items(
        self, limit: int, *, published_after: datetime | None = None
    ) -> list[tuple[RawItem, Source]]:
        """Up to `limit` items not yet extracted and not deferred, with their source.

        Sources take turns (one item each, then a second each, ...), so one big feed
        cannot fill the whole batch. Within a source, and within a turn, the newest
        items come first: by `published_at`, then fetch time (#606). Items published
        before `published_after` are marked extracted, with no article, and left out."""
        ...

    async def move_feed(self, source_id: str, old_url: str, new_url: str) -> bool:
        """Change the source's `feed_url` from `old_url` to `new_url`; whether it changed.

        Nothing changes when another source already has `new_url` (feed URLs are
        unique, #152) or the source's `feed_url` is no longer `old_url`.
        """
        ...

    async def mark_extracted(self, item: RawItem) -> None: ...

    async def defer_extract(self, item: RawItem, delay: timedelta) -> None:
        """Count a failed extract attempt and leave the item out of `pending_items`
        until `delay` has passed."""
        ...


#: (published_at, fetched_at, row id): what `MemoryFetchStore.pending_items` sorts by.
type _Order = tuple[datetime, datetime, str]


@dataclass
class MemoryFetchStore:
    sources: list[Source] = field(default_factory=list)
    states: dict[str, FetchState] = field(default_factory=dict)
    items: dict[tuple[str, str], RawItem] = field(default_factory=dict)
    extracted: set[tuple[str, str]] = field(default_factory=set)
    #: (failed attempts, next attempt time) per deferred item.
    deferred: dict[tuple[str, str], tuple[int, datetime]] = field(default_factory=dict)
    #: (fetch time, row id) per item, like `raw_items.fetched_at` and `raw_items.id`.
    fetched: dict[tuple[str, str], tuple[datetime, str]] = field(default_factory=dict)

    async def pending_items(
        self, limit: int, *, published_after: datetime | None = None
    ) -> list[tuple[RawItem, Source]]:
        # Same order as `PostgresFetchStore.pending_items` (#348, #606): each source's
        # queue newest first by (published_at, fetched_at) with id ascending on ties,
        # then turn by turn, in the same order within a turn.
        by_id = {s.id: s for s in self.sources}
        now = datetime.now(UTC)

        def newest_first[T](rows: list[tuple[_Order, T]]) -> list[T]:
            rows = sorted(rows, key=lambda r: r[0][2])  # id ascending on ties (stable)
            return [r[1] for r in sorted(rows, key=lambda r: r[0][:2], reverse=True)]

        per_source: dict[str, list[tuple[_Order, RawItem]]] = {}
        for key, item in self.items.items():
            if key in self.extracted or item.source_id not in by_id:
                continue
            if published_after is not None and item.published_at < published_after:
                self.extracted.add(key)
                continue
            attempts, due = self.deferred.get(key, (0, now))
            if due <= now:
                fetched_at, id_ = self.fetched.get(key, (now, ""))
                per_source.setdefault(item.source_id, []).append(
                    ((item.published_at, fetched_at, id_), replace(item, extract_attempts=attempts))
                )
        queues = [newest_first([(o, (o, i)) for o, i in q]) for q in per_source.values()]
        ranked = newest_first(
            [(order, (turn, item)) for q in queues for turn, (order, item) in enumerate(q)]
        )
        ranked.sort(key=lambda r: r[0])  # by turn; stable, so newest first within a turn
        return [(item, by_id[item.source_id]) for _, item in ranked[:limit]]

    async def mark_extracted(self, item: RawItem) -> None:
        self.extracted.add((item.source_id, item.guid))

    async def defer_extract(self, item: RawItem, delay: timedelta) -> None:
        key = (item.source_id, item.guid)
        attempts, _ = self.deferred.get(key, (0, None))
        self.deferred[key] = (attempts + 1, datetime.now(UTC) + delay)

    async def list_sources(self) -> list[Source]:
        return list(self.sources)

    async def move_feed(self, source_id: str, old_url: str, new_url: str) -> bool:
        if any(s.feed_url == new_url for s in self.sources):
            return False
        for i, s in enumerate(self.sources):
            if s.id == source_id and s.feed_url == old_url:
                self.sources[i] = replace(s, feed_url=new_url)
                return True
        return False

    async def get_state(self, source_id: str) -> FetchState | None:
        return self.states.get(source_id)

    async def save_state(self, source_id: str, state: FetchState) -> None:
        self.states[source_id] = state

    async def add_items(self, items: Sequence[RawItem]) -> int:
        new = 0
        fetched_at = datetime.now(UTC)  # one time per call, like `now()` in Postgres
        for item in items:
            key = (item.source_id, item.guid)
            if key not in self.items:
                self.items[key] = item
                self.fetched[key] = (fetched_at, str(uuid.uuid4()))
                new += 1
        return new


def backoff(interval: timedelta, failures: int) -> timedelta:
    """Delay before the next attempt after `failures` consecutive failures."""
    return min(interval * (1 << min(failures, 16)), MAX_BACKOFF)


def _next_state(
    source: Source,
    state: FetchState,
    now: datetime,
    status: FetchStatus,
    http_status: int | None,
    error: str | None,
) -> FetchState:
    """`state` after a fetch that ended with `status`; failures back off."""
    succeeded = status in (FetchStatus.OK, FetchStatus.NOT_MODIFIED)
    failures = 0 if succeeded else state.consecutive_failures + 1
    delay = source.interval if succeeded else backoff(source.interval, failures)
    return replace(
        state,
        last_fetched_at=now,
        next_fetch_at=now + delay,
        last_status=status,
        last_http_status=http_status,
        last_error=error,
        consecutive_failures=failures,
    )


def _timestamp(parsed: Any) -> datetime | None:
    return datetime.fromtimestamp(calendar.timegm(parsed), UTC) if parsed else None


def clamp_published(items: Sequence[RawItem], fetched_at: datetime) -> list[RawItem]:
    """Date items that claim a time after `fetched_at` at `fetched_at` instead.

    Some feeds send wrong future dates; newest-first queues would otherwise always put those
    items ahead of the source's real stories (#612). Past dates are kept as they are.
    """
    clamped = []
    for item in items:
        if item.published_at > fetched_at:
            log.info(
                "item %s of source %s dated %s, after its fetch at %s: dated at the fetch",
                item.url,
                item.source_id,
                item.published_at.isoformat(),
                fetched_at.isoformat(),
            )
            item = replace(item, published_at=fetched_at)
        clamped.append(item)
    return clamped


def parse_feed(body: bytes, source: Source, now: datetime) -> list[RawItem]:
    """Turn an RSS or Atom document into raw items. Raises ValueError if it is not a feed."""
    parsed = feedparser.parse(repair_utf8(body))
    if parsed.bozo and not parsed.entries:
        raise ValueError(f"not a feed: {parsed.get('bozo_exception')}")
    feed_language = parsed.feed.get("language") or source.language
    items = []
    for entry in parsed.entries:
        url = entry.get("link")
        title = clean_title(entry.get("title") or "")
        if not url or not title:
            continue
        published = _timestamp(entry.get("published_parsed") or entry.get("updated_parsed"))
        items.append(
            RawItem(
                source_id=source.id,
                guid=entry.get("id") or url,
                url=url,
                title=title,
                summary=clean_summary(entry.get("summary"), title),
                language=entry.get("language") or feed_language,
                country=source.country,
                published_at=published or now,
                categories=_categories(entry),
            )
        )
    return items


def _categories(entry: Any) -> tuple[str, ...]:
    """Category names of a feed entry, without blanks or repeats, in feed order."""
    terms = ((tag.get("term") or "").strip() for tag in entry.get("tags") or ())
    return tuple(dict.fromkeys(t for t in terms if t))


def _plain_items(
    entries: Sequence[sitemap.SitemapEntry], source: Source, now: datetime
) -> list[RawItem]:
    """Raw items of plain-sitemap entries; the title is usually empty (see extract)."""
    return [
        RawItem(
            source_id=source.id,
            guid=e.url,
            url=e.url,
            title=clean_title(e.title),
            summary=None,
            language=source.language,
            country=source.country,
            # The reader keeps only dated entries; `now` is a type-level fallback.
            published_at=e.published_at or now,
        )
        for e in entries
    ]


class _RobotsUnavailable(Exception):
    pass


class RobotsUnreachable(_RobotsUnavailable):
    """robots.txt could not be loaded for a reason that may pass on retry: a 5xx
    response, a timeout or a network error. Not cached, so the next check asks again."""


class _BadRedirect(Exception):
    pass


class _TooLarge(ValueError):
    pass


class _NoChildSitemaps(ValueError):
    """Every child sitemap of an index was skipped."""

    def __init__(self, skipped: Sequence[SkippedSitemap]) -> None:
        super().__init__(f"no child sitemap could be read; first: {skipped[0]}")
        self.skipped = tuple(skipped)


#: A child sitemap that fails with one of these is skipped; the others are still read.
_CHILD_SITEMAP_ERRORS = (
    BlockedURL,
    _RobotsUnavailable,
    _BadRedirect,
    httpx.HTTPError,
    httpx.InvalidURL,
    ValueError,
)


def _redirect_target(response: httpx.Response) -> str | None:
    """Absolute URL `response` redirects to, or None if it is not a redirect."""
    if not response.has_redirect_location:
        return None
    target = response.url.join(response.headers["location"])
    if target.scheme not in REDIRECT_SCHEMES:
        raise _BadRedirect(f"redirect to scheme not allowed: {target.scheme!r}")
    return str(target)


class FeedFetcher:
    def __init__(
        self,
        client: httpx.AsyncClient,
        store: FetchStore,
        *,
        user_agent: str = USER_AGENT,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        max_concurrency: int = DEFAULT_CONCURRENCY,
        resolve: Resolver = system_resolver,
        max_body_bytes: int = MAX_BODY_BYTES,
        max_plain_sitemap_bytes: int = MAX_PLAIN_SITEMAP_BYTES,
    ) -> None:
        """`resolve` looks up host addresses for the public-address check (see `netguard`)."""
        if max_concurrency < 1:
            raise ValueError("max_concurrency must be at least 1")
        if max_body_bytes < 1 or max_plain_sitemap_bytes < 1:
            raise ValueError("body limits must be at least 1")
        self.max_body_bytes = max_body_bytes
        self.max_plain_sitemap_bytes = max_plain_sitemap_bytes
        self.client = client
        self.store = store
        self.user_agent = user_agent
        self.clock = clock
        self.max_concurrency = max_concurrency
        self.resolve = resolve
        self._robots: dict[str, tuple[datetime, RobotFileParser]] = {}

    async def fetch_due(self, sources: Iterable[Source]) -> list[FetchResult]:
        """Fetch every source whose next fetch time has come.

        Up to `max_concurrency` sources are fetched at once, so one slow feed does not
        hold up the rest. Results keep the order of `sources`.
        """
        limit = asyncio.Semaphore(self.max_concurrency)

        async def fetch_if_due(source: Source) -> FetchResult | None:
            async with limit:
                try:
                    state = await self.store.get_state(source.id)
                except Exception as e:
                    # Without the real state a failure cannot be recorded: saving one
                    # built from scratch would wipe its ETag and failure count. The
                    # unsaved state returned says why, so it is not mistaken for a new one.
                    log.exception("could not load fetch state of source %s", source.id)
                    error = f"could not load fetch state: {_error_summary(e)}"
                    return FetchResult(
                        source.id,
                        FetchStatus.UNEXPECTED_ERROR,
                        0,
                        FetchState(last_error=error),
                    )
                try:
                    if state and state.next_fetch_at and state.next_fetch_at > self.clock():
                        return None
                    return await self.fetch_source(source, state)
                except Exception as e:
                    # An unexpected error (a store error, a bug) in one source must not
                    # lose the other sources' results.
                    log.exception("fetch of source %s failed unexpectedly", source.id)
                    return await self._record_unexpected_error(source, state, e)

        results = await asyncio.gather(*(fetch_if_due(s) for s in sources))
        return [r for r in results if r is not None]

    async def fetch_source(self, source: Source, state: FetchState | None = None) -> FetchResult:
        state = state or await self.store.get_state(source.id) or FetchState()
        now = self.clock()
        status, http_status, error, new_items = FetchStatus.OK, None, None, 0
        moved_to: str | None = None
        skipped: tuple[SkippedSitemap, ...] = ()
        plain = (
            sitemap.PlainSitemapReader(source.article_path, now - PLAIN_SITEMAP_WINDOW)
            if source.article_path
            else None
        )
        try:
            response, moved_to = await self._get_feed(
                source.feed_url, self._headers(state), now, plain
            )
            if response is None:
                status = FetchStatus.BLOCKED_BY_ROBOTS
            else:
                http_status = response.status_code
                if response.status_code == 304:
                    status = FetchStatus.NOT_MODIFIED
                elif response.is_success:
                    if plain is None:
                        items, skipped = await self._parse(response, source, now)
                    else:
                        items, skipped = _plain_items(plain.close(), source, now), ()
                    new_items = await self.store.add_items(clamp_published(items, now))
                    state = replace(
                        state,
                        etag=response.headers.get("etag"),
                        last_modified=response.headers.get("last-modified"),
                        skipped_sitemaps=skipped,
                    )
                else:
                    status, error = FetchStatus.HTTP_ERROR, f"HTTP {response.status_code}"
        except _RobotsUnavailable as e:
            status, error = FetchStatus.ROBOTS_UNAVAILABLE, str(e)
        except _BadRedirect as e:
            status, error = FetchStatus.HTTP_ERROR, str(e)
        except BlockedURL as e:
            log.warning("not fetching feed of source %s: %s", source.id, e)
            status, error = FetchStatus.NETWORK_ERROR, f"blocked: {e}"
        except httpx.TimeoutException as e:
            status, error = FetchStatus.TIMEOUT, repr(e)
        except httpx.HTTPError as e:
            status, error = FetchStatus.NETWORK_ERROR, repr(e)
        except _NoChildSitemaps as e:
            status, error, skipped = FetchStatus.PARSE_ERROR, str(e), e.skipped
            state = replace(state, skipped_sitemaps=skipped)
        except ValueError as e:
            status, error = FetchStatus.PARSE_ERROR, str(e)

        state = _next_state(source, state, now, status, http_status, error)
        await self.store.save_state(source.id, state)
        if moved_to and status in (FetchStatus.OK, FetchStatus.NOT_MODIFIED):
            moved_to = await self._move_feed(source, moved_to)
        else:
            moved_to = None
        skipped_text = tuple(str(s) for s in skipped)
        return FetchResult(source.id, status, new_items, state, moved_to, skipped_text)

    async def _parse(
        self, response: httpx.Response, source: Source, now: datetime
    ) -> tuple[list[RawItem], tuple[SkippedSitemap, ...]]:
        """Items of a feed, news sitemap or sitemap index (whose children are fetched),
        and the child sitemaps skipped."""
        if not sitemap.is_sitemap(response.content):
            return parse_feed(response.content, source, now), ()
        parsed = sitemap.parse_sitemap(response.content)
        entries, errors = list(parsed.entries), list[SkippedSitemap]()
        for child in parsed.children:
            try:
                entries.extend(await self._child_sitemap(child, response.url, now))
            except _CHILD_SITEMAP_ERRORS as e:
                log.warning("child sitemap %s of source %s skipped: %s", child, source.id, e)
                errors.append(SkippedSitemap(child, str(e)))
        if parsed.children and len(errors) == len(parsed.children):
            raise _NoChildSitemaps(errors)
        items = [
            RawItem(
                source_id=source.id,
                guid=e.url,
                url=e.url,
                title=clean_title(e.title),
                summary=None,
                language=e.language or source.language,
                country=source.country,
                published_at=e.published_at or now,
            )
            for e in entries
        ]
        return items, tuple(errors)

    async def _child_sitemap(
        self, url: str, index_url: httpx.URL, now: datetime
    ) -> list[sitemap.SitemapEntry]:
        """Entries of one sitemap listed in an index; nested indexes are not followed."""
        if httpx.URL(url).host != index_url.host:
            raise BlockedURL(f"not on the index's host {index_url.host!r}")
        headers = {"User-Agent": self.user_agent}
        response, _ = await self._get_feed(url, headers, now)
        if response is None:
            raise BlockedURL("disallowed by robots.txt")
        response.raise_for_status()
        return sitemap.parse_sitemap(response.content).entries

    async def _move_feed(self, source: Source, new_url: str) -> str | None:
        """Point `source` at `new_url`; the new URL, or None if it was not moved."""
        try:
            moved = await self.store.move_feed(source.id, source.feed_url, new_url)
        except Exception:
            # The feed itself was fetched fine; the move is retried on the next fetch.
            log.exception("could not move feed of source %s to %s", source.id, new_url)
            return None
        if not moved:
            log.info("feed of source %s moved to %s, already in use", source.id, new_url)
            return None
        log.info("feed of source %s moved permanently to %s", source.id, new_url)
        return new_url

    async def _record_unexpected_error(
        self, source: Source, state: FetchState | None, error: Exception
    ) -> FetchResult:
        """Count an unexpected error as a failure so the source backs off; save if we can."""
        status = FetchStatus.UNEXPECTED_ERROR
        # The caller logs the full traceback; only a short, redacted summary is stored.
        summary = _error_summary(error)
        state = _next_state(source, state or FetchState(), self.clock(), status, None, summary)
        try:
            await self.store.save_state(source.id, state)
        except Exception:
            log.exception("could not record failure of source %s", source.id)
        return FetchResult(source.id, status, 0, state)

    async def _get_feed(
        self,
        url: str,
        headers: dict[str, str],
        now: datetime,
        plain: sitemap.PlainSitemapReader | None = None,
    ) -> tuple[httpx.Response | None, str | None]:
        """GET a feed, following redirects; no response if robots.txt disallows any hop.

        With `plain`, a successful body is fed to it as it streams instead of being
        kept: the response returned then has an empty body.

        Raises `BlockedURL`, before anything is requested from it, for a hop whose
        host has a non-public address.

        Also returns the final URL when every hop was a permanent redirect (the feed
        has moved), else None.
        """
        moved_to, permanent = None, True
        for _ in range(MAX_REDIRECTS + 1):
            # Before robots.txt too: loading it is a request to the same host.
            await check_public_url(url, self.resolve)
            if not await self._allowed(url, now):
                return None, None
            # The shared client may follow redirects itself; that would skip robots.txt.
            response = await self._get(url, headers, plain)
            target = _redirect_target(response)
            if target is None:
                return response, moved_to
            permanent = permanent and response.status_code in PERMANENT_REDIRECTS
            moved_to = target if permanent else None
            url = target
        raise _BadRedirect(f"more than {MAX_REDIRECTS} redirects")

    async def _get(
        self,
        url: str,
        headers: dict[str, str],
        plain: sitemap.PlainSitemapReader | None = None,
    ) -> httpx.Response:
        """GET `url` without following redirects, reading at most `max_body_bytes`.

        Only a successful body is read; others are not needed. Raises `_TooLarge`
        once the decoded body passes the cap, so a gzip bomb counts at full size.
        With `plain`, the body goes to it instead (see `_read_plain`).
        """
        request = self.client.build_request("GET", url, headers=headers)
        response = await self.client.send(request, stream=True, follow_redirects=False)
        try:
            body = b""
            if response.is_success and plain is not None:
                await self._read_plain(response, plain)
            elif response.is_success:
                body = await self._read_capped(response)
        finally:
            await response.aclose()
        kept = [(k, v) for k, v in response.headers.multi_items() if k not in _WIRE_HEADERS]
        return httpx.Response(response.status_code, headers=kept, content=body, request=request)

    async def _read_capped(self, response: httpx.Response) -> bytes:
        too_large = _TooLarge(f"response larger than {self.max_body_bytes} bytes")
        declared = response.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > self.max_body_bytes:
            raise too_large
        body = bytearray()
        async for chunk in response.aiter_bytes():
            body += chunk
            if len(body) > self.max_body_bytes:
                raise too_large
        return bytes(body)

    async def _read_plain(
        self, response: httpx.Response, plain: sitemap.PlainSitemapReader
    ) -> None:
        """Feed a plain sitemap to `plain` until it is done or `max_plain_sitemap_bytes`
        decoded bytes were read; the rest of the body is never downloaded."""
        read = 0
        async for chunk in response.aiter_bytes():
            room = self.max_plain_sitemap_bytes - read
            plain.feed(chunk[:room])
            read += len(chunk)
            if plain.done:
                return
            if read >= self.max_plain_sitemap_bytes:
                log.info("plain sitemap %s cut at %d bytes", response.url, read)
                return

    def _headers(self, state: FetchState) -> dict[str, str]:
        headers = {"User-Agent": self.user_agent}
        if state.etag:
            headers["If-None-Match"] = state.etag
        if state.last_modified:
            headers["If-Modified-Since"] = state.last_modified
        return headers

    async def allowed(self, url: str) -> bool:
        """Whether robots.txt lets us fetch `url`.

        Raises `RobotsUnreachable` when robots.txt could not be loaded for a reason
        that may pass (5xx, timeout, network error), so the caller can retry. Other
        unusable robots.txt answers (too many redirects, a non-public address) are
        treated as a disallow.
        """
        try:
            return await self._allowed(url, self.clock())
        except RobotsUnreachable:
            raise
        except _RobotsUnavailable:
            return False

    async def _allowed(self, url: str, now: datetime) -> bool:
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        cached = self._robots.get(origin)
        if cached is None or cached[0] <= now:
            cached = (now + ROBOTS_TTL, await self._load_robots(origin))
            self._robots[origin] = cached
        return cached[1].can_fetch(self.user_agent, url)

    async def _load_robots(self, origin: str) -> RobotFileParser:
        parser = RobotFileParser()
        url = f"{origin}/robots.txt"
        for _ in range(MAX_REDIRECTS + 1):
            try:
                await check_public_url(url, self.resolve)
                response = await self.client.get(
                    url, headers={"User-Agent": self.user_agent}, follow_redirects=False
                )
                target = _redirect_target(response)
            except BlockedURL as e:
                raise _RobotsUnavailable(f"robots.txt: {e}") from e
            except httpx.TransportError as e:
                raise RobotsUnreachable(f"robots.txt: {e!r}") from e
            except httpx.HTTPError as e:
                raise _RobotsUnavailable(f"robots.txt: {e!r}") from e
            except _BadRedirect as e:
                raise _RobotsUnavailable(f"robots.txt: {e}") from e
            if target is None:
                break
            url = target
        else:
            raise _RobotsUnavailable(f"robots.txt: more than {MAX_REDIRECTS} redirects")
        if response.status_code >= 500:
            raise RobotsUnreachable(f"robots.txt: HTTP {response.status_code}")
        # A 3xx without a usable Location is not a robots.txt we can read.
        if response.is_redirect:
            raise _RobotsUnavailable(f"robots.txt: HTTP {response.status_code}")
        # RFC 9309: a 4xx robots.txt (usually 404) means no restrictions.
        parser.parse(response.text.splitlines() if response.is_success else [])
        return parser
