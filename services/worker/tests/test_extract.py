import ipaddress
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from worker.extract import (
    MAX_REDIRECTS,
    Extracted,
    Extractor,
    ExtractStatus,
    MemoryArticleStore,
    NoTitle,
    PageFetchError,
    build_article,
    canonical_url,
    content_hash,
    detect_language,
    extract_html,
    summary_hash,
)
from worker.fetch import FeedFetcher, MemoryFetchStore, RawItem, Source

PAGES = Path(__file__).parent / "fixtures" / "pages"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)

WIRE_URL = "https://news.example.com/politics/budget-bill?utm_source=rss&utm_medium=feed"
SYNDICATED_URL = "https://daily.example.org/national/budget-bill-clears-senate"
ROUTES = {
    WIRE_URL: "en_wire.html",
    SYNDICATED_URL: "en_wire_syndicated.html",
    "https://zeitung.example.de/politik/haushalt": "de_haushalt.html",
    "https://haber.example.com.tr/politika/butce": "tr_butce.html",
    "https://haber.example.com.tr/dunya/senato-butce": "tr_cross_canonical.html",
}


def source(id: str, language: str = "en", *, summary_only: bool = False) -> Source:
    return Source(
        id=id,
        feed_url=f"https://{id}.example/rss",
        country="US",
        language=language,
        summary_only=summary_only,
    )


def item(source: Source, url: str, title: str = "Headline", summary: str | None = None) -> RawItem:
    return RawItem(
        source_id=source.id,
        guid=url,
        url=url,
        title=title,
        summary=summary,
        language=source.language,
        country=source.country,
        published_at=NOW,
    )


def serve(request: httpx.Request) -> httpx.Response:
    name = ROUTES.get(str(request.url))
    if name is None:
        return httpx.Response(404)
    return httpx.Response(200, content=(PAGES / name).read_bytes())


#: Fake DNS: IP literals resolve to themselves, unlisted hosts to a public address.
DNS = {
    "internal.example": ["10.0.0.5"],
    "loopback.example": ["127.0.0.1"],
    # Several answers, one of them private: refused.
    "mixed.example": ["93.184.216.34", "192.168.1.10"],
}
PUBLIC_IP = "93.184.216.34"


async def fake_resolve(host: str, port: int) -> list[str]:
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        return [str(ip)]
    except ValueError:
        return DNS.get(host, [PUBLIC_IP])


def make_extractor(
    store: MemoryArticleStore,
    *,
    blocked: frozenset[str] = frozenset(),
    redirects: dict[str, str] | None = None,
) -> tuple[Extractor, list[httpx.Request], list[str]]:
    requests: list[httpx.Request] = []
    robots_checked: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        target = (redirects or {}).get(str(request.url))
        if target is not None:
            return httpx.Response(302, headers={"Location": target})
        return serve(request)

    async def allowed(url: str) -> bool:
        robots_checked.append(url)
        return url not in blocked

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    extractor = Extractor(client, store, allowed=allowed, resolve=fake_resolve)
    return extractor, requests, robots_checked


async def test_extracts_main_text_and_canonical_url() -> None:
    store = MemoryArticleStore()
    extractor, requests, _ = make_extractor(store)
    result = await extractor.extract_item(item(source("wire"), WIRE_URL), source("wire"))

    article = result.article
    assert result.status is ExtractStatus.NEW
    assert article.url == "https://news.example.com/politics/budget-bill"
    assert article.text is not None
    assert article.text.startswith("WASHINGTON (Wire)")
    assert "Most read" not in article.text
    assert "All rights reserved" not in article.text
    assert article.language == "en"
    assert requests[0].headers["user-agent"].startswith("UnbiasedBot/")


async def test_syndicated_copies_collapse_to_one_article() -> None:
    store = MemoryArticleStore()
    extractor, _, _ = make_extractor(store)
    wire, daily = source("wire"), source("daily")

    first = await extractor.extract_item(item(wire, WIRE_URL), wire)
    second = await extractor.extract_item(
        item(daily, SYNDICATED_URL, title="Budget bill clears Senate in late-night vote"), daily
    )

    assert first.status is ExtractStatus.NEW
    assert second.status is ExtractStatus.DUPLICATE
    assert second.article == first.article
    assert len(store.by_hash) == 1


async def test_same_canonical_url_is_a_duplicate() -> None:
    store = MemoryArticleStore()
    extractor, _, _ = make_extractor(store)
    wire = source("wire", summary_only=True)

    first = await extractor.extract_item(item(wire, WIRE_URL, summary="v1"), wire)
    again = await extractor.extract_item(
        item(wire, "https://NEWS.example.com/politics/budget-bill/#top", summary="v2"), wire
    )

    assert first.status is ExtractStatus.NEW
    assert again.status is ExtractStatus.DUPLICATE
    assert len(store.by_url) == 1


@pytest.mark.parametrize(
    ("url", "language"),
    [
        (WIRE_URL, "en"),
        ("https://zeitung.example.de/politik/haushalt", "de"),
        ("https://haber.example.com.tr/politika/butce", "tr"),
    ],
)
async def test_detects_language_of_page(url: str, language: str) -> None:
    # The feed claims an undetermined language; the result must come from the text.
    src = source("s", language="und")
    extractor, _, _ = make_extractor(MemoryArticleStore())
    result = await extractor.extract_item(item(src, url), src)

    assert result.article.text is not None
    assert result.article.language == language


@pytest.mark.parametrize(
    ("text", "language"),
    [
        ("Senate passes budget bill after an overnight session in Washington.", "en"),
        ("Der Bundestag hat am Freitag den Haushalt für das kommende Jahr beschlossen.", "de"),
        ("Meclis'te gelecek yılın bütçe görüşmeleri bugün başladı.", "tr"),
    ],
)
def test_detect_language_on_short_text(text: str, language: str) -> None:
    assert detect_language(text, fallback="und") == language


def test_detect_language_falls_back_when_unsure() -> None:
    assert detect_language("Merkel", fallback="DE") == "de"


async def test_summary_only_source_never_fetches_the_page() -> None:
    store = MemoryArticleStore()
    extractor, requests, _ = make_extractor(store)
    tr = source("tr", language="tr", summary_only=True)
    result = await extractor.extract_item(
        item(
            tr,
            "https://haber.example.com.tr/politika/butce",
            title="Meclis'te bütçe görüşmeleri başladı",
            summary="Genel Kurul'da görüşmeler gece yarısına kadar sürecek.",
        ),
        tr,
    )

    assert requests == []
    assert result.article.text is None
    assert result.article.summary == "Genel Kurul'da görüşmeler gece yarısına kadar sürecek."
    assert result.article.language == "tr"


async def test_robots_disallow_falls_back_to_summary() -> None:
    extractor, requests, _ = make_extractor(MemoryArticleStore(), blocked=frozenset({WIRE_URL}))
    result = await extractor.extract_item(item(source("wire"), WIRE_URL), source("wire"))

    assert requests == []
    assert result.article.text is None
    assert result.article.url == "https://news.example.com/politics/budget-bill"


async def test_missing_page_falls_back_to_summary() -> None:
    extractor, _, _ = make_extractor(MemoryArticleStore())
    gone = "https://news.example.com/gone"
    result = await extractor.extract_item(item(source("wire"), gone), source("wire"))

    assert result.status is ExtractStatus.NEW
    assert result.article.text is None


TR_PAGE = "https://haber.example.com.tr/politika/butce"
TR_SUMMARY = "Genel Kurul'da görüşmeler gece yarısına kadar sürecek."


def failing_extractor(
    failure: int | httpx.HTTPError, store: MemoryArticleStore, blocked: frozenset[str] = frozenset()
) -> Extractor:
    """Extractor whose page fetch returns status `failure` or raises it."""

    def handler(request: httpx.Request) -> httpx.Response:
        if isinstance(failure, httpx.HTTPError):
            raise failure
        return httpx.Response(failure)

    async def allowed(url: str) -> bool:
        return url not in blocked

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return Extractor(client, store, allowed=allowed, resolve=fake_resolve)


TRANSIENT_FAILURES = [
    503,
    500,
    429,
    408,
    httpx.ReadTimeout("timed out"),
    httpx.ConnectError("connection refused"),
]


@pytest.mark.parametrize("failure", TRANSIENT_FAILURES)
async def test_transient_page_failure_raises_and_stores_nothing(
    failure: int | httpx.HTTPError,
) -> None:
    store = MemoryArticleStore()
    tr = source("tr", language="tr")
    with pytest.raises(PageFetchError):
        await failing_extractor(failure, store).extract_item(
            item(tr, TR_PAGE, "Meclis'te bütçe görüşmeleri başladı", TR_SUMMARY), tr
        )
    assert store.by_url == {}


@pytest.mark.parametrize("failure", TRANSIENT_FAILURES)
async def test_transient_page_failure_falls_back_when_not_retrying(
    failure: int | httpx.HTTPError,
) -> None:
    tr = source("tr", language="tr")
    result = await failing_extractor(failure, MemoryArticleStore()).extract_item(
        item(tr, TR_PAGE, "Meclis'te bütçe görüşmeleri başladı", TR_SUMMARY),
        tr,
        retry_transient=False,
    )
    assert result.status is ExtractStatus.NEW
    assert result.article.text is None
    assert result.article.summary == TR_SUMMARY
    assert result.article.language == "tr"


@pytest.mark.parametrize(
    ("failure", "blocked"), [(404, False), (410, False), (403, False), (503, True)]
)
async def test_permanent_page_failure_keeps_the_summary(failure: int, blocked: bool) -> None:
    # A robots.txt block wins even over a server that would answer 503.
    tr = source("tr", language="tr")
    extractor = failing_extractor(
        failure, MemoryArticleStore(), frozenset({TR_PAGE}) if blocked else frozenset()
    )
    result = await extractor.extract_item(
        item(tr, TR_PAGE, "Meclis'te bütçe görüşmeleri başladı", TR_SUMMARY), tr
    )
    assert result.status is ExtractStatus.NEW
    assert result.article.text is None
    assert result.article.summary == TR_SUMMARY
    assert result.article.language == "tr"


def robots_extractor(
    robots: Callable[[httpx.Request], httpx.Response], store: MemoryArticleStore
) -> tuple[Extractor, list[str]]:
    """Extractor using the real `FeedFetcher.allowed`; robots.txt answers with `robots`."""
    requests: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(str(request.url))
        if request.url.path == "/robots.txt":
            return robots(request)
        return serve(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    fetcher = FeedFetcher(client, MemoryFetchStore(), resolve=fake_resolve)
    return Extractor(client, store, allowed=fetcher.allowed, resolve=fake_resolve), requests


def robots_timeout(request: httpx.Request) -> httpx.Response:
    raise httpx.ReadTimeout("timed out", request=request)


def robots_refused(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("connection refused", request=request)


ROBOTS_UNREACHABLE = [
    lambda r: httpx.Response(503),
    lambda r: httpx.Response(500),
    robots_timeout,
    robots_refused,
]


@pytest.mark.parametrize("robots", ROBOTS_UNREACHABLE)
async def test_unreachable_robots_raises_and_stores_nothing(
    robots: Callable[[httpx.Request], httpx.Response],
) -> None:
    store = MemoryArticleStore()
    extractor, requests = robots_extractor(robots, store)
    tr = source("tr", language="tr")
    with pytest.raises(PageFetchError, match="robots.txt"):
        await extractor.extract_item(
            item(tr, TR_PAGE, "Meclis'te bütçe görüşmeleri başladı", TR_SUMMARY), tr
        )
    assert store.by_url == {}
    # The page itself is not requested while robots.txt is unknown.
    assert requests == ["https://haber.example.com.tr/robots.txt"]


@pytest.mark.parametrize("robots", ROBOTS_UNREACHABLE)
async def test_unreachable_robots_keeps_the_summary_when_not_retrying(
    robots: Callable[[httpx.Request], httpx.Response],
) -> None:
    extractor, _ = robots_extractor(robots, MemoryArticleStore())
    tr = source("tr", language="tr")
    result = await extractor.extract_item(
        item(tr, TR_PAGE, "Meclis'te bütçe görüşmeleri başladı", TR_SUMMARY),
        tr,
        retry_transient=False,
    )
    assert result.status is ExtractStatus.NEW
    assert result.article.text is None
    assert result.article.summary == TR_SUMMARY
    assert result.article.language == "tr"


async def test_robots_disallow_keeps_the_turkish_summary_without_retry() -> None:
    extractor, requests = robots_extractor(
        lambda r: httpx.Response(200, text="User-agent: *\nDisallow: /politika/\n"),
        MemoryArticleStore(),
    )
    tr = source("tr", language="tr")
    result = await extractor.extract_item(
        item(tr, TR_PAGE, "Meclis'te bütçe görüşmeleri başladı", TR_SUMMARY), tr
    )
    assert requests == ["https://haber.example.com.tr/robots.txt"]
    assert result.status is ExtractStatus.NEW
    assert result.article.text is None
    assert result.article.summary == TR_SUMMARY


async def test_unreachable_robots_on_redirect_target_raises() -> None:
    requests: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(str(request.url))
        if request.url.path == "/robots.txt":
            return httpx.Response(503 if request.url.host == "haber.example.com.tr" else 404)
        if str(request.url) == SHORT:
            return httpx.Response(301, headers={"Location": TR_PAGE})
        return serve(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    fetcher = FeedFetcher(client, MemoryFetchStore(), resolve=fake_resolve)
    extractor = Extractor(
        client, MemoryArticleStore(), allowed=fetcher.allowed, resolve=fake_resolve
    )
    src = source("haber", "tr")
    with pytest.raises(PageFetchError):
        await extractor.extract_item(item(src, SHORT, summary="Bütçe özeti"), src)
    assert TR_PAGE not in requests


def test_canonical_url_normalisation() -> None:
    assert (
        canonical_url("HTTPS://Example.COM:443/a/b/?utm_source=x&b=2&a=1&fbclid=z#frag")
        == "https://example.com/a/b?a=1&b=2"
    )
    assert canonical_url("http://example.com:8080") == "http://example.com:8080/"


def test_canonical_url_keeps_ref() -> None:
    # Some sites use ?ref= to pick the content, so it must not be stripped.
    assert (
        canonical_url("https://haber.example.com.tr/yazar?ref=ayse-yilmaz&utm_source=rss")
        == "https://haber.example.com.tr/yazar?ref=ayse-yilmaz"
    )
    assert canonical_url("https://x.example/p?ref=1") != canonical_url("https://x.example/p?ref=2")


TR_URL = "https://haber.example.com.tr/politika/butce"


@pytest.mark.parametrize(
    ("claimed", "expected"),
    [
        # Same registrable domain (subdomains and multi-label suffixes included): used.
        (
            "https://www.example.com.tr/politika/butce-2027/",
            "https://www.example.com.tr/politika/butce-2027",
        ),
        ("https://haber.example.com.tr/p/123", "https://haber.example.com.tr/p/123"),
        # Another site, or a different domain under the same public suffix: ignored.
        ("https://news.example.com/politics/budget-bill", TR_URL),
        ("https://rakip.com.tr/politika/butce", TR_URL),
        ("https://com.tr/politika/butce", TR_URL),
    ],
)
def test_build_article_trusts_only_same_site_canonical(claimed: str, expected: str) -> None:
    src = source("tr", language="tr")
    page = Extracted(
        text="Meclis'te gelecek yılın bütçe görüşmeleri bugün başladı.",
        url=claimed,
        title=None,
        fetched_url=TR_URL,
    )
    assert build_article(item(src, TR_URL), page).url == expected


async def test_cross_site_canonical_does_not_make_a_duplicate() -> None:
    store = MemoryArticleStore()
    extractor, _, _ = make_extractor(store)
    wire, tr = source("wire"), source("tr", language="tr")
    tr_url = "https://haber.example.com.tr/dunya/senato-butce"

    first = await extractor.extract_item(item(wire, WIRE_URL), wire)
    second = await extractor.extract_item(item(tr, tr_url), tr)

    assert first.article.url == "https://news.example.com/politics/budget-bill"
    assert second.status is ExtractStatus.NEW
    assert second.article.url == tr_url
    assert second.article.language == "tr"
    assert len(store.by_url) == 2


def test_content_hash_ignores_case_and_whitespace() -> None:
    assert content_hash("Bütçe  görüşmeleri\nBAŞLADI") == content_hash("bütçe görüşmeleri başladı")
    assert content_hash("İSTANBUL") == content_hash("istanbul")
    assert content_hash("a") != content_hash("b")


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1/admin",
        "http://loopback.example/",
        "http://10.1.2.3/",
        "http://172.16.0.1/",
        "http://192.168.0.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/",
        "http://[fe80::1]/",
        "http://[::ffff:169.254.169.254]/",
        "http://internal.example/story",
        "http://mixed.example/story",
        "ftp://news.example.com/story",
        "file:///etc/passwd",
    ],
)
async def test_non_public_urls_are_not_fetched(url: str) -> None:
    extractor, requests, robots_checked = make_extractor(MemoryArticleStore())
    src = source("wire")
    result = await extractor.extract_item(
        item(src, url, title="Headline", summary="Feed summary"), src
    )

    assert requests == []
    # robots.txt lives on the same host, so it must not be looked up either.
    assert robots_checked == []
    assert result.status is ExtractStatus.NEW
    assert result.article.text is None
    assert result.article.title == "Headline"
    assert result.article.summary == "Feed summary"


SHORT = "https://short.example/abc"
HOP = "https://news.example.com/hop"


@pytest.mark.parametrize(
    ("redirects", "fetched"),
    [
        ({SHORT: "http://169.254.169.254/latest/meta-data/"}, [SHORT]),
        ({SHORT: "http://internal.example/admin"}, [SHORT]),
        ({SHORT: "http://mixed.example/admin"}, [SHORT]),
        ({SHORT: "gopher://news.example.com/"}, [SHORT]),
        # The internal address only shows up on the second hop.
        ({SHORT: HOP, HOP: "http://127.0.0.1:6379/"}, [SHORT, HOP]),
    ],
)
async def test_redirect_to_internal_address_is_refused(
    redirects: dict[str, str], fetched: list[str]
) -> None:
    extractor, requests, _ = make_extractor(MemoryArticleStore(), redirects=redirects)
    src = source("wire")
    result = await extractor.extract_item(item(src, SHORT, summary="Feed summary"), src)

    assert [str(r.url) for r in requests] == fetched
    assert result.article.text is None
    assert result.article.summary == "Feed summary"


async def test_public_redirect_is_followed() -> None:
    short = "https://short.example/x"
    extractor, requests, _ = make_extractor(MemoryArticleStore(), redirects={short: WIRE_URL})
    src = source("wire")
    result = await extractor.extract_item(item(src, short), src)

    assert [str(r.url) for r in requests] == [short, WIRE_URL]
    assert result.article.text is not None
    assert result.article.url == "https://news.example.com/politics/budget-bill"


async def test_redirect_loop_gives_up() -> None:
    a, b = "https://news.example.com/a", "https://news.example.com/b"
    extractor, requests, _ = make_extractor(MemoryArticleStore(), redirects={a: b, b: a})
    src = source("wire")
    result = await extractor.extract_item(item(src, a), src)

    assert len(requests) == MAX_REDIRECTS + 1
    assert result.article.text is None


TR_URL = "https://haber.example.com.tr/politika/butce"


async def test_cross_host_redirect_disallowed_by_robots_is_refused() -> None:
    extractor, requests, robots_checked = make_extractor(
        MemoryArticleStore(), blocked=frozenset({TR_URL}), redirects={SHORT: TR_URL}
    )
    src = source("haber", "tr")
    result = await extractor.extract_item(item(src, SHORT, summary="Bütçe özeti"), src)

    assert robots_checked == [SHORT, TR_URL]
    assert [str(r.url) for r in requests] == [SHORT]
    assert result.article.text is None
    assert result.article.summary == "Bütçe özeti"


async def test_cross_host_redirect_allowed_by_robots_is_followed() -> None:
    extractor, requests, robots_checked = make_extractor(
        MemoryArticleStore(), redirects={SHORT: TR_URL}
    )
    src = source("haber", "tr")
    result = await extractor.extract_item(item(src, SHORT), src)

    assert robots_checked == [SHORT, TR_URL]
    assert [str(r.url) for r in requests] == [SHORT, TR_URL]
    assert result.article.text is not None
    assert result.article.language == "tr"


async def test_same_host_redirect_does_not_recheck_robots() -> None:
    old = "https://haber.example.com.tr/eski/butce"
    extractor, requests, robots_checked = make_extractor(
        MemoryArticleStore(), redirects={old: TR_URL}
    )
    src = source("haber", "tr")
    result = await extractor.extract_item(item(src, old), src)

    assert robots_checked == [old]
    assert [str(r.url) for r in requests] == [old, TR_URL]
    assert result.article.text is not None


async def test_cross_host_redirect_reads_the_target_hosts_robots_txt() -> None:
    # End to end with the real robots.txt logic from `FeedFetcher`.
    requests: list[str] = []
    robots = {"haber.example.com.tr": "User-agent: *\nDisallow: /politika/\n"}

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(str(request.url))
        if request.url.path == "/robots.txt":
            body = robots.get(request.url.host)
            return httpx.Response(200, text=body) if body else httpx.Response(404)
        if str(request.url) == SHORT:
            return httpx.Response(301, headers={"Location": TR_URL})
        return serve(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    fetcher = FeedFetcher(client, MemoryFetchStore(), resolve=fake_resolve)
    extractor = Extractor(
        client, MemoryArticleStore(), allowed=fetcher.allowed, resolve=fake_resolve
    )
    src = source("haber", "tr")
    result = await extractor.extract_item(item(src, SHORT, summary="Bütçe özeti"), src)

    assert requests == [
        "https://short.example/robots.txt",
        SHORT,
        "https://haber.example.com.tr/robots.txt",
    ]
    assert result.article.text is None


def test_extract_html_drops_repeated_headline() -> None:
    extracted = extract_html((PAGES / "tr_butce.html").read_bytes(), "https://x.example/")
    assert extracted is not None
    assert extracted.title == "Meclis'te bütçe görüşmeleri başladı"
    assert extracted.text.startswith("Türkiye Büyük Millet Meclisi")


TR_BUTCE = "https://haber.example.com.tr/politika/butce"
TR_TITLE = "Meclis'te bütçe görüşmeleri başladı"
TR_BLURB = "Genel Kurul'da görüşmeler gece yarısına kadar sürecek."


async def test_same_title_and_summary_from_two_sources_are_two_articles() -> None:
    # Without text, a matching headline and blurb do not show it is the same page.
    store = MemoryArticleStore()
    extractor, _, _ = make_extractor(store)
    a = source("a", "tr", summary_only=True)
    b = source("b", "tr", summary_only=True)

    first = await extractor.extract_item(item(a, TR_BUTCE, TR_TITLE, TR_BLURB), a)
    second = await extractor.extract_item(
        item(b, "https://gazete.example.com.tr/butce", TR_TITLE, TR_BLURB), b
    )

    assert (first.status, second.status) == (ExtractStatus.NEW, ExtractStatus.NEW)
    assert first.article.content_hash != second.article.content_hash
    assert len(store.by_url) == 2


def test_summary_hash_is_scoped_to_the_source_and_not_a_text_hash() -> None:
    a, b = source("a", "tr"), source("b", "tr")
    hashed = summary_hash(item(a, TR_BUTCE, TR_TITLE, TR_BLURB))
    assert hashed != summary_hash(item(b, TR_BUTCE, TR_TITLE, TR_BLURB))
    assert hashed == summary_hash(item(a, TR_BUTCE, TR_TITLE.upper(), TR_BLURB))
    assert summary_hash(item(a, TR_BUTCE, TR_TITLE)) != content_hash(TR_TITLE)


async def test_page_re_extracted_with_full_text_upgrades_the_article() -> None:
    store = MemoryArticleStore()
    src = source("haber", "tr")
    raw = item(src, TR_BUTCE, TR_TITLE, TR_BLURB)
    # First pass: robots.txt blocks the page, so only the summary is kept.
    blocked, _, _ = make_extractor(store, blocked=frozenset({TR_BUTCE}))
    first = await blocked.extract_item(raw, src)
    assert first.article.text is None

    extractor, _, _ = make_extractor(store)
    again = await extractor.extract_item(raw, src)

    assert again.status is ExtractStatus.DUPLICATE
    assert again.article.text is not None
    assert again.article.text.startswith("Türkiye Büyük Millet Meclisi")
    assert again.article.content_hash == content_hash(again.article.text)
    assert list(store.by_url.values()) == [again.article]
    assert list(store.by_hash.values()) == [again.article]


TR_PAGE = "https://haber.example.com.tr/politika/butce"


async def test_untitled_item_takes_the_title_from_its_page() -> None:
    # A plain-sitemap entry has no title (#589); the page supplies it before storing.
    store = MemoryArticleStore()
    extractor, _, _ = make_extractor(store)
    anka = source("anka", "tr")
    result = await extractor.extract_item(item(anka, TR_PAGE, title=""), anka)

    assert result.status is ExtractStatus.NEW
    assert result.article.title == "Meclis'te bütçe görüşmeleri başladı"
    assert result.article.text is not None
    assert result.article.language == "tr"


async def test_feed_title_is_kept_over_the_page_title() -> None:
    store = MemoryArticleStore()
    extractor, _, _ = make_extractor(store)
    tr = source("tr", "tr")
    result = await extractor.extract_item(item(tr, TR_PAGE, title="Bütçe"), tr)

    assert result.article.title == "Bütçe"


@pytest.mark.parametrize(
    ("url", "summary_only"),
    [
        # The page is gone: nothing to take a title from.
        ("https://haber.example.com.tr/haber/silinmis", False),
        # Summary-only sources never fetch pages, so there is no title either.
        (TR_PAGE, True),
    ],
    ids=["page-404", "summary-only"],
)
async def test_untitled_item_without_a_page_title_is_not_stored(
    url: str, summary_only: bool
) -> None:
    store = MemoryArticleStore()
    extractor, requests, _ = make_extractor(store)
    anka = source("anka", "tr", summary_only=summary_only)

    with pytest.raises(NoTitle):
        await extractor.extract_item(item(anka, url, title=""), anka)
    assert store.by_url == {}
    if summary_only:
        assert requests == []
