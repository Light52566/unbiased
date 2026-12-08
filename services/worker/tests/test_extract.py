from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest

from worker.extract import (
    Extractor,
    ExtractStatus,
    MemoryArticleStore,
    canonical_url,
    content_hash,
    detect_language,
    extract_html,
)
from worker.fetch import RawItem, Source

PAGES = Path(__file__).parent / "fixtures" / "pages"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)

WIRE_URL = "https://news.example.com/politics/budget-bill?utm_source=rss&utm_medium=feed"
SYNDICATED_URL = "https://daily.example.org/national/budget-bill-clears-senate"
ROUTES = {
    WIRE_URL: "en_wire.html",
    SYNDICATED_URL: "en_wire_syndicated.html",
    "https://zeitung.example.de/politik/haushalt": "de_haushalt.html",
    "https://haber.example.com.tr/politika/butce": "tr_butce.html",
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


def make_extractor(
    store: MemoryArticleStore, *, blocked: frozenset[str] = frozenset()
) -> tuple[Extractor, list[httpx.Request]]:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return serve(request)

    async def allowed(url: str) -> bool:
        return url not in blocked

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return Extractor(client, store, allowed=allowed), requests


async def test_extracts_main_text_and_canonical_url() -> None:
    store = MemoryArticleStore()
    extractor, requests = make_extractor(store)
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
    extractor, _ = make_extractor(store)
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
    extractor, _ = make_extractor(store)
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
    extractor, _ = make_extractor(MemoryArticleStore())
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
    extractor, requests = make_extractor(store)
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
    extractor, requests = make_extractor(MemoryArticleStore(), blocked=frozenset({WIRE_URL}))
    result = await extractor.extract_item(item(source("wire"), WIRE_URL), source("wire"))

    assert requests == []
    assert result.article.text is None
    assert result.article.url == "https://news.example.com/politics/budget-bill"


async def test_missing_page_falls_back_to_summary() -> None:
    extractor, _ = make_extractor(MemoryArticleStore())
    gone = "https://news.example.com/gone"
    result = await extractor.extract_item(item(source("wire"), gone), source("wire"))

    assert result.status is ExtractStatus.NEW
    assert result.article.text is None


def test_canonical_url_normalisation() -> None:
    assert (
        canonical_url("HTTPS://Example.COM:443/a/b/?utm_source=x&b=2&a=1&fbclid=z#frag")
        == "https://example.com/a/b?a=1&b=2"
    )
    assert canonical_url("http://example.com:8080") == "http://example.com:8080/"


def test_content_hash_ignores_case_and_whitespace() -> None:
    assert content_hash("Bütçe  görüşmeleri\nBAŞLADI") == content_hash("bütçe görüşmeleri başladı")
    assert content_hash("İSTANBUL") == content_hash("istanbul")
    assert content_hash("a") != content_hash("b")


def test_extract_html_drops_repeated_headline() -> None:
    extracted = extract_html((PAGES / "tr_butce.html").read_bytes(), "https://x.example/")
    assert extracted is not None
    assert extracted.title == "Meclis'te bütçe görüşmeleri başladı"
    assert extracted.text.startswith("Türkiye Büyük Millet Meclisi")
