"""Google News sitemaps: the ingestion route for outlets with no RSS feed (#131).

A source's `feed_url` may point at a news sitemap (`<urlset>` whose `<url>` entries
carry `<news:news>`) or at a sitemap index (`<sitemapindex>`) listing news sitemaps.
The fetch step sniffs the body with `is_sitemap` and parses it here instead of with
feedparser. Child sitemap URLs come from the document, so the fetcher checks them
against robots.txt and the private-address guard before requesting them.
"""

import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import UTC, datetime

SM = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
NEWS = "{http://www.google.com/schemas/sitemap-news/0.9}"
#: Child sitemaps read from one index; news indexes list the newest first.
MAX_CHILD_SITEMAPS = 3
#: Largest sitemap body parsed. A news sitemap holds at most 1,000 URLs, well under
#: this; anything bigger is refused before the XML parser loads it.
MAX_SITEMAP_BYTES = 10 * 1024 * 1024


@dataclass(frozen=True)
class SitemapEntry:
    url: str
    title: str
    #: From `news:publication/news:language`; None when the sitemap does not say.
    language: str | None
    published_at: datetime | None


@dataclass(frozen=True)
class Sitemap:
    entries: list[SitemapEntry] = field(default_factory=list)
    #: Child sitemap URLs, when the document is a sitemap index.
    children: list[str] = field(default_factory=list)


class SitemapTooLarge(ValueError):
    """The sitemap body is over `MAX_SITEMAP_BYTES`."""


def is_sitemap(body: bytes) -> bool:
    """True when the body starts like a sitemap or sitemap index rather than a feed."""
    head = body[:2048].lower()
    return b"<urlset" in head or b"<sitemapindex" in head


def _text(element: ET.Element, path: str) -> str | None:
    found = element.find(path)
    text = (found.text or "").strip() if found is not None else ""
    return text or None


def _date(value: str | None) -> datetime | None:
    """W3C datetime ("2026-12-07", "2026-12-07T19:30:00Z", with offset) as aware UTC."""
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def parse_sitemap(body: bytes) -> Sitemap:
    """Parse a news sitemap or a sitemap index. Raises ValueError if it is neither.

    Entries without `news:news` or a `news:title` are skipped: a plain sitemap lists
    every page on the site, not news, and an item needs a title.
    Raises `SitemapTooLarge` for a body over `MAX_SITEMAP_BYTES`.
    """
    if len(body) > MAX_SITEMAP_BYTES:
        raise SitemapTooLarge(f"sitemap is {len(body)} bytes, over {MAX_SITEMAP_BYTES}")
    # The stdlib parser never fetches external entities; refusing internal ones too
    # rules out entity-expansion bombs in an untrusted document.
    if b"<!ENTITY" in body.upper():
        raise ValueError("sitemap declares XML entities")
    try:
        root = ET.fromstring(body)
    except ET.ParseError as e:
        raise ValueError(f"not a sitemap: {e}") from e
    if root.tag == f"{SM}sitemapindex":
        locs = (_text(s, f"{SM}loc") for s in root.iter(f"{SM}sitemap"))
        return Sitemap(children=[loc for loc in locs if loc][:MAX_CHILD_SITEMAPS])
    if root.tag != f"{SM}urlset":
        raise ValueError(f"not a sitemap: root element {root.tag!r}")
    entries = []
    for url in root.iter(f"{SM}url"):
        loc, news = _text(url, f"{SM}loc"), url.find(f"{NEWS}news")
        title = _text(news, f"{NEWS}title") if news is not None else None
        if not loc or news is None or not title:
            continue
        published = _text(news, f"{NEWS}publication_date") or _text(url, f"{SM}lastmod")
        language = _text(news, f"{NEWS}publication/{NEWS}language")
        entries.append(SitemapEntry(loc, title, language, _date(published)))
    return Sitemap(entries=entries)
