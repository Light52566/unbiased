"""Google News sitemaps: the ingestion route for outlets with no RSS feed (#131).

A source's `feed_url` may point at a news sitemap (`<urlset>` whose `<url>` entries
carry `<news:news>`) or at a sitemap index (`<sitemapindex>`) listing news sitemaps.
The fetch step sniffs the body with `is_sitemap` and parses it here instead of with
feedparser. Child sitemap URLs come from the document, so the fetcher checks them
against robots.txt and the private-address guard before requesting them.

A source with an `article_path` reads a plain sitemap instead (#589): see
`PlainSitemapReader`.
"""

import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import UTC, datetime

from worker.encoding import repair_utf8

SM = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
NEWS = "{http://www.google.com/schemas/sitemap-news/0.9}"
#: Child sitemaps read from one index; news indexes list the newest first.
MAX_CHILD_SITEMAPS = 3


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
    """
    # The stdlib parser never fetches external entities; refusing internal ones too
    # rules out entity-expansion bombs in an untrusted document.
    if b"<!ENTITY" in body.upper():
        raise ValueError("sitemap declares XML entities")
    try:
        root = ET.fromstring(repair_utf8(body))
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


#: Newest plain-sitemap entries kept per fetch.
MAX_PLAIN_ENTRIES = 200
#: Reading stops after this many `<url>` entries in a row older than the window: the
#: sitemap is newest first, so nothing recent follows.
STALE_RUN = 100
#: Longest `<!ENTITY` marker; chunk overlap needed to spot one split between chunks.
_ENTITY = b"<!ENTITY"


class PlainSitemapReader:
    """Reads a plain sitemap (`<urlset>` with only `<loc>`/`<lastmod>`) incrementally.

    Used for sources with an `article_path` (#589): sites with no feed and no news
    sitemap list every page in one large sitemap, newest first. Fed the body chunk by
    chunk, it keeps `<url>` entries whose `loc` contains `article_path` and whose
    `lastmod` is at or after `since`, and says it is `done` once it has `max_entries`
    of them or has seen `STALE_RUN` entries in a row older than `since`. Parsed
    elements are dropped as it goes, so memory stays small however big the body is.

    Entries carry no title (`""`) unless the `<url>` has a `news:title`; the extract
    step takes the title from the article page.
    """

    def __init__(
        self, article_path: str, since: datetime, max_entries: int = MAX_PLAIN_ENTRIES
    ) -> None:
        if not article_path:
            raise ValueError("article_path must not be empty")
        self.article_path = article_path
        self.since = since
        self.max_entries = max_entries
        self.done = False
        self._entries: list[SitemapEntry] = []
        self._stale = 0
        self._tail = b""
        self._root: ET.Element | None = None
        self._parser: ET.XMLPullParser[ET.Element] = ET.XMLPullParser(events=("start", "end"))

    def feed(self, chunk: bytes) -> None:
        """Parse the next chunk of the body. Raises ValueError for a document that is
        not a sitemap, declares entities, or breaks before its root element."""
        if self.done:
            return
        # Checked across chunk boundaries; refuses entity-expansion bombs as
        # `parse_sitemap` does.
        if _ENTITY in (self._tail + chunk).upper():
            raise ValueError("sitemap declares XML entities")
        self._tail = (self._tail + chunk)[-(len(_ENTITY) - 1) :]
        try:
            self._parser.feed(chunk)
            self._drain()
        except ET.ParseError as e:
            self._stop_on_error(e)

    def close(self) -> list[SitemapEntry]:
        """Finish reading; the kept entries, newest first, at most `max_entries`.

        A body cut off after the root element (a truncated download, or reading
        stopped early) keeps the entries parsed so far.
        """
        if not self.done:
            try:
                self._parser.close()
                self._drain()
            except ET.ParseError as e:
                self._stop_on_error(e)
        if self._root is None:
            raise ValueError("not a sitemap: empty body")
        self.done = True
        newest = sorted(self._entries, key=lambda e: e.published_at or self.since, reverse=True)
        return newest[: self.max_entries]

    def _stop_on_error(self, error: ET.ParseError) -> None:
        if self._root is None:
            raise ValueError(f"not a sitemap: {error}") from error
        self.done = True

    def _drain(self) -> None:
        for parsed in self._parser.read_events():
            # Only "start" and "end" events were asked for: both carry an Element.
            event, element = parsed[0], parsed[-1]
            assert isinstance(element, ET.Element)
            if self._root is None:
                if element.tag != f"{SM}urlset":
                    raise ValueError(f"not a plain sitemap: root element {element.tag!r}")
                self._root = element
            if event != "end" or element.tag != f"{SM}url":
                continue
            self._entry(element)
            # Drop parsed entries so a large sitemap is never held in memory.
            self._root.clear()
            if self.done:
                return

    def _entry(self, url: ET.Element) -> None:
        loc = _text(url, f"{SM}loc")
        published = _date(_text(url, f"{SM}lastmod"))
        if published is not None and published < self.since:
            self._stale += 1
            self.done = self._stale >= STALE_RUN
            return
        if published is not None:
            self._stale = 0
        if not loc or published is None or self.article_path not in loc:
            return
        news = url.find(f"{NEWS}news")
        title = (_text(news, f"{NEWS}title") if news is not None else None) or ""
        self._entries.append(SitemapEntry(loc, title, None, published))
        self.done = len(self._entries) >= self.max_entries
