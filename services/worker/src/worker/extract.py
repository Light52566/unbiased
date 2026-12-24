"""Extract step: turn a raw feed item into an article, and drop duplicates.

- Full text is extracted with trafilatura, but only when the source allows it
  (`Source.summary_only` is false) and robots.txt lets us fetch the page.
  Otherwise the article keeps just the feed's title and summary. Pages are only
  fetched from public addresses, checked on every redirect hop (see `netguard`).
  A redirect to another origin (scheme, host, port) is also checked against that
  origin's robots.txt; hops within one origin are not re-checked.
  A timeout, network error, 5xx or 429 raises `PageFetchError` instead, so the
  item can be retried rather than stored without text. So does a robots.txt that
  cannot be reached (5xx, timeout, network error); only an explicit disallow keeps
  the summary straight away.
- An item with no title (plain-sitemap sources, #589) takes the page's title, so no
  article is stored or scored untitled. If the page gives none either (or is not
  fetched: a summary-only source), `NoTitle` is raised and the item is dropped.
- Language is detected from the text with py3langid. Short or ambiguous text falls
  back to the language the feed declared.
- The URL is canonicalised (the page's `<link rel="canonical">` when present and on
  the same registrable domain as the fetched page, then lower-cased host, no
  fragment, no tracking parameters). A page cannot claim another outlet's URL.
- Duplicates collapse to one article: same canonical URL, or same content hash.
  With full text, the hash is taken over normalised body text, so a syndicated wire
  story published by several outlets is stored once. Without text, the hash covers
  source, title and summary (`summary_hash`): a headline and blurb are too short to
  show that two outlets ran the same page. When full text later arrives for a
  text-less article (same source, and same URL or same summary hash), that article is
  upgraded in place rather than stored again. See docs/decisions/0001-article-dedupe.md.

Storage is behind the `ArticleStore` protocol; `MemoryArticleStore` is used in tests.
"""

import hashlib
import logging
import re
import unicodedata
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from datetime import datetime
from enum import StrEnum
from functools import cache
from typing import Protocol
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
import trafilatura
from courlan import extract_domain
from py3langid.langid import MODEL_FILE, LanguageIdentifier
from trafilatura.settings import Document

from worker.clean import clean_title
from worker.encoding import repair_utf8
from worker.fetch import USER_AGENT, RawItem, RobotsUnreachable, Source
from worker.netguard import BlockedURL, Resolver, check_public_url, system_resolver

log = logging.getLogger(__name__)

#: Article pages may redirect this many times; each hop gets the public-address check.
MAX_REDIRECTS = 5

#: Below this probability the detected language is ignored in favour of the feed's.
MIN_LANGUAGE_CONFIDENCE = 0.8

#: Query parameters dropped from URLs. `ref` is deliberately kept: some sites use it
#: to identify content, so dropping it could merge distinct pages.
TRACKING_PARAMS = frozenset(
    {"fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid", "igshid", "ocid", "cmpid"}
)
_TRACKING_PREFIXES = ("utm_", "at_")


@dataclass(frozen=True)
class Article:
    source_id: str
    #: Canonical URL (see `canonical_url`).
    url: str
    title: str
    summary: str | None
    #: Full text; None when the source is summary-only or the page could not be used.
    text: str | None
    #: BCP 47 tag, lower case.
    language: str
    country: str
    published_at: datetime
    #: sha256 of the normalised body text, or `summary_hash` when there is no text.
    content_hash: str
    #: Topic (UNSCORED_TOPICS, e.g. "sports") whose stories are stored but never scored;
    #: None = scored as usual (#846).
    unscored_topic: str | None = None


class ExtractStatus(StrEnum):
    NEW = "new"
    DUPLICATE = "duplicate"
    #: Dropped by the off-topic filter (`worker.topics`); no article is stored.
    OFF_TOPIC = "off_topic"


@dataclass(frozen=True)
class ExtractResult:
    status: ExtractStatus
    #: The stored article: the new one, or the one this item duplicates.
    article: Article


class ArticleStore(Protocol):
    async def add(self, article: Article) -> Article | None:
        """Store `article` unless one with the same URL or content hash exists.

        If `article` has text and its source already has a text-less article with the
        same URL or the same `summary_hash`, that article is upgraded in place: it gets
        the text, content hash and language. This is skipped when another article
        already has that text, which then counts as the duplicate.

        Returns the existing (possibly upgraded) article when it is a duplicate, else None.
        """
        ...


@dataclass
class MemoryArticleStore:
    by_url: dict[str, Article] = field(default_factory=dict)
    by_hash: dict[str, Article] = field(default_factory=dict)
    #: Ids of summary-only sources; their articles are never upgraded with text,
    #: as in `PostgresArticleStore`.
    summary_only_sources: set[str] = field(default_factory=set)

    async def add(self, article: Article) -> Article | None:
        if article.text is not None and article.content_hash not in self.by_hash:
            upgraded = self._upgrade(article)
            if upgraded:
                return upgraded
        existing = self.by_url.get(article.url) or self.by_hash.get(article.content_hash)
        if existing:
            return existing
        self.by_url[article.url] = article
        self.by_hash[article.content_hash] = article
        return None

    def _upgrade(self, article: Article) -> Article | None:
        """Give `article`'s text to its source's stored text-less copy, if there is one."""
        if article.source_id in self.summary_only_sources:
            return None
        for old in (self.by_url.get(article.url), self.by_hash.get(summary_hash(article))):
            if old and old.text is None and old.source_id == article.source_id:
                new = replace(
                    old,
                    text=article.text,
                    content_hash=article.content_hash,
                    language=article.language,
                )
                del self.by_hash[old.content_hash]
                self.by_url[old.url] = self.by_hash[new.content_hash] = new
                return new
        return None


def canonical_url(url: str) -> str:
    """Normalise a URL so the same page always has the same string."""
    parts = urlsplit(url.strip())
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    port = parts.port
    if port and (scheme, port) not in (("http", 80), ("https", 443)):
        host = f"{host}:{port}"
    path = parts.path or "/"
    if len(path) > 1:
        path = path.rstrip("/")
    query = urlencode(
        sorted(
            (k, v)
            for k, v in parse_qsl(parts.query, keep_blank_values=True)
            if k.lower() not in TRACKING_PARAMS and not k.lower().startswith(_TRACKING_PREFIXES)
        )
    )
    return urlunsplit((scheme, host, path, query, ""))


def normalise_text(text: str) -> str:
    """Case-, width- and whitespace-insensitive form of `text`, used for hashing."""
    text = unicodedata.normalize("NFKC", text).casefold()
    # Case folding is not locale aware: Turkish "I" folds to "i" rather than "ı", and
    # "İ" folds to "i" + combining dot. Fold all of them to plain "i".
    text = text.replace("ı", "i").replace("̇", "")
    return re.sub(r"\s+", " ", text).strip()


def content_hash(text: str) -> str:
    return hashlib.sha256(normalise_text(text).encode()).hexdigest()


def summary_hash(article: Article | RawItem) -> str:
    """Content hash of an article without text: its source, title and summary.

    Scoped to the source, so two outlets with the same headline and blurb stay two
    articles, and prefixed so it cannot equal the hash of a body text.
    """
    return summary_hash_of(article.source_id, article.title, article.summary)


def summary_hash_of(source_id: str, title: str, summary: str | None) -> str:
    """`summary_hash` from its parts."""
    return content_hash("summary-only\n" + "\n".join((source_id, title, summary or "")))


@cache
def _identifier() -> LanguageIdentifier:
    return LanguageIdentifier.from_model_file(MODEL_FILE, norm_probs=True)


def detect_language(text: str, fallback: str) -> str:
    """Language of `text` (ISO 639-1), or `fallback` when detection is not confident."""
    language, probability = _identifier().classify(text)
    return str(language) if probability >= MIN_LANGUAGE_CONFIDENCE else fallback.lower()


@dataclass(frozen=True)
class Extracted:
    text: str
    #: The page's own canonical URL, if it declares one. Untrusted: see `build_article`.
    url: str | None
    title: str | None
    #: The URL the page was actually fetched from (after redirects).
    fetched_url: str


def extract_html(html: str | bytes, url: str) -> Extracted | None:
    """Main text and metadata of an article page; None if no article text was found."""
    if isinstance(html, bytes):
        html = repair_utf8(html)
    doc = trafilatura.bare_extraction(html, url=url, with_metadata=True)
    if not isinstance(doc, Document) or not doc.text:
        return None
    text: str = doc.text
    title: str | None = doc.title
    # trafilatura keeps the headline as the first line; outlets often rewrite
    # headlines on syndicated stories, so leave it out of the body.
    first, _, rest = text.partition("\n")
    if title and rest and normalise_text(first) == normalise_text(title):
        text = rest
    return Extracted(text=text, url=doc.url, title=title, fetched_url=url)


def same_site(a: str, b: str) -> bool:
    """Whether two URLs share a registrable domain (eTLD+1, per the Public Suffix List)."""
    domain = extract_domain(a)
    return domain is not None and domain == extract_domain(b)


def build_article(item: RawItem, page: Extracted | None) -> Article:
    """Combine a feed item with what was extracted from its page (if anything)."""
    text = page.text if page else None
    # Trust the page's canonical URL only on its own site, so a page cannot claim
    # another outlet's URL and be dropped as its duplicate.
    claimed = page.url if page else None
    if page is None or claimed is None or not same_site(claimed, page.fetched_url):
        claimed = None
    url = canonical_url(claimed or item.url)
    return Article(
        source_id=item.source_id,
        url=url,
        title=item.title,
        summary=item.summary,
        text=text,
        language=detect_language(text or f"{item.title}. {item.summary or ''}", item.language),
        country=item.country,
        published_at=item.published_at,
        content_hash=content_hash(text) if text else summary_hash(item),
    )


class PageFetchError(Exception):
    """The article page could not be fetched for a reason that may pass on retry:
    a timeout or network error, or a 408, 425, 429 or 5xx response, for the page or
    for its robots.txt."""


class NoTitle(Exception):
    """The item has no title and its page gave none, so no article can be stored.
    Not retried: the caller drops the item."""


#: 4xx statuses that mean "try again later" rather than "this page is gone".
_TRANSIENT_4XX = frozenset({408, 425, 429})


def is_transient_status(status: int) -> bool:
    return status >= 500 or status in _TRANSIENT_4XX


def _origin(url: str) -> tuple[str, str]:
    """Scheme and lower-cased host[:port] of `url`: the scope of one robots.txt."""
    parts = urlsplit(url)
    return parts.scheme.lower(), parts.netloc.lower()


class Extractor:
    def __init__(
        self,
        client: httpx.AsyncClient,
        store: ArticleStore,
        *,
        allowed: Callable[[str], Awaitable[bool]],
        user_agent: str = USER_AGENT,
        resolve: Resolver = system_resolver,
    ) -> None:
        """`allowed` says whether robots.txt lets us fetch a URL (see `FeedFetcher.allowed`);
        it may raise `RobotsUnreachable`, which is retried like a transient page failure.

        `resolve` looks up host addresses for the public-address check (see `netguard`).
        """
        self.client = client
        self.store = store
        self.allowed = allowed
        self.user_agent = user_agent
        self.resolve = resolve

    async def extract_item(
        self,
        item: RawItem,
        source: Source,
        *,
        retry_transient: bool = True,
        unscored_topic: str | None = None,
    ) -> ExtractResult:
        """Store the article for `item`, with full text when the page can be used.

        A permanent page failure (robots.txt block, 404, no article text) keeps the
        feed's title and summary. A transient one (see `PageFetchError`) raises, so the
        caller can retry later, unless `retry_transient` is false: then it falls back
        to the summary as well. A new article is stored with `unscored_topic`, which keeps
        it out of the score step (#846).
        """
        page = None
        if not source.summary_only:
            try:
                page = await self._page(item.url)
            except PageFetchError as exc:
                if retry_transient:
                    raise
                log.warning("giving up on page %s, keeping the summary: %s", item.url, exc)
        if not item.title:
            # A plain-sitemap entry (#589): the page's title, or no article at all.
            title = clean_title(page.title or "") if page else ""
            if not title:
                raise NoTitle(f"no title for {item.url} in the feed or on the page")
            item = replace(item, title=title)
        article = replace(build_article(item, page), unscored_topic=unscored_topic)
        existing = await self.store.add(article)
        if existing:
            return ExtractResult(ExtractStatus.DUPLICATE, existing)
        return ExtractResult(ExtractStatus.NEW, article)

    async def _robots_allow(self, url: str) -> bool:
        """`allowed`, with an unreachable robots.txt turned into a retryable failure."""
        try:
            return await self.allowed(url)
        except RobotsUnreachable as exc:
            raise PageFetchError(f"{exc} for {url}") from exc

    async def _page(self, url: str) -> Extracted | None:
        # Feed URLs are untrusted: check the address before anything is fetched from
        # the host, including its robots.txt, and again on every redirect hop.
        try:
            await check_public_url(url, self.resolve)
        except BlockedURL as exc:
            log.warning("not fetching %s: %s", url, exc)
            return None
        if not await self._robots_allow(url):
            return None
        checked_origin = _origin(url)
        for hop in range(MAX_REDIRECTS + 1):
            if hop:
                try:
                    await check_public_url(url, self.resolve)
                except BlockedURL as exc:
                    log.warning("not following redirect to %s: %s", url, exc)
                    return None
                # robots.txt is per origin: a hop to another one needs its own check.
                if _origin(url) != checked_origin:
                    if not await self._robots_allow(url):
                        log.info("not following redirect to %s: disallowed by robots.txt", url)
                        return None
                    checked_origin = _origin(url)
            try:
                response = await self.client.get(
                    url, headers={"User-Agent": self.user_agent}, follow_redirects=False
                )
            except BlockedURL as exc:
                # The connection-time check (GuardedTransport) saw a different answer.
                log.warning("not fetching %s: %s", url, exc)
                return None
            except httpx.TransportError as exc:
                raise PageFetchError(f"{type(exc).__name__} fetching {url}") from exc
            except httpx.HTTPError:
                return None
            if response.next_request is None:
                break
            url = str(response.next_request.url)
        else:
            return None
        if is_transient_status(response.status_code):
            raise PageFetchError(f"HTTP {response.status_code} from {url}")
        if not response.is_success:
            return None
        return extract_html(response.content, str(response.url))
