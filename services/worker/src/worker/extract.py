"""Extract step: turn a raw feed item into an article, and drop duplicates.

- Full text is extracted with trafilatura, but only when the source allows it
  (`Source.summary_only` is false) and robots.txt lets us fetch the page.
  Otherwise the article keeps just the feed's title and summary. Pages are only
  fetched from public addresses, checked on every redirect hop (see `netguard`).
- Language is detected from the text with py3langid. Short or ambiguous text falls
  back to the language the feed declared.
- The URL is canonicalised (the page's `<link rel="canonical">` when present, then
  lower-cased host, no fragment, no tracking parameters).
- Duplicates collapse to one article: same canonical URL, or same content hash.
  The hash is taken over normalised body text, so a syndicated wire story published
  by several outlets is stored once.

Storage is behind the `ArticleStore` protocol; `MemoryArticleStore` is used in tests.
"""

import hashlib
import logging
import re
import unicodedata
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from functools import cache
from typing import Protocol
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
import trafilatura
from py3langid.langid import MODEL_FILE, LanguageIdentifier
from trafilatura.settings import Document

from worker.fetch import USER_AGENT, RawItem, Source
from worker.netguard import BlockedURL, Resolver, check_public_url, system_resolver

log = logging.getLogger(__name__)

#: Article pages may redirect this many times; each hop gets the public-address check.
MAX_REDIRECTS = 5

#: Below this probability the detected language is ignored in favour of the feed's.
MIN_LANGUAGE_CONFIDENCE = 0.8

TRACKING_PARAMS = frozenset(
    {"fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid", "igshid", "ref", "ocid", "cmpid"}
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
    #: sha256 of the normalised body text (or of title + summary when there is no text).
    content_hash: str


class ExtractStatus(StrEnum):
    NEW = "new"
    DUPLICATE = "duplicate"


@dataclass(frozen=True)
class ExtractResult:
    status: ExtractStatus
    #: The stored article: the new one, or the one this item duplicates.
    article: Article


class ArticleStore(Protocol):
    async def add(self, article: Article) -> Article | None:
        """Store `article` unless one with the same URL or content hash exists.

        Returns the existing article when it is a duplicate, else None.
        """
        ...


@dataclass
class MemoryArticleStore:
    by_url: dict[str, Article] = field(default_factory=dict)
    by_hash: dict[str, Article] = field(default_factory=dict)

    async def add(self, article: Article) -> Article | None:
        existing = self.by_url.get(article.url) or self.by_hash.get(article.content_hash)
        if existing:
            return existing
        self.by_url[article.url] = article
        self.by_hash[article.content_hash] = article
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
    #: The page's own canonical URL, if it declares one.
    url: str | None
    title: str | None


def extract_html(html: str | bytes, url: str) -> Extracted | None:
    """Main text and metadata of an article page; None if no article text was found."""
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
    return Extracted(text=text, url=doc.url, title=title)


def build_article(item: RawItem, page: Extracted | None) -> Article:
    """Combine a feed item with what was extracted from its page (if anything)."""
    text = page.text if page else None
    url = canonical_url((page.url if page else None) or item.url)
    fingerprint = text or f"{item.title}\n{item.summary or ''}"
    return Article(
        source_id=item.source_id,
        url=url,
        title=item.title,
        summary=item.summary,
        text=text,
        language=detect_language(text or f"{item.title}. {item.summary or ''}", item.language),
        country=item.country,
        published_at=item.published_at,
        content_hash=content_hash(fingerprint),
    )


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
        """`allowed` says whether robots.txt lets us fetch a URL (see `FeedFetcher.allowed`).

        `resolve` looks up host addresses for the public-address check (see `netguard`).
        """
        self.client = client
        self.store = store
        self.allowed = allowed
        self.user_agent = user_agent
        self.resolve = resolve

    async def extract_item(self, item: RawItem, source: Source) -> ExtractResult:
        page = None if source.summary_only else await self._page(item.url)
        article = build_article(item, page)
        existing = await self.store.add(article)
        if existing:
            return ExtractResult(ExtractStatus.DUPLICATE, existing)
        return ExtractResult(ExtractStatus.NEW, article)

    async def _page(self, url: str) -> Extracted | None:
        # Feed URLs are untrusted: check the address before anything is fetched from
        # the host, including its robots.txt, and again on every redirect hop.
        try:
            await check_public_url(url, self.resolve)
        except BlockedURL as exc:
            log.warning("not fetching %s: %s", url, exc)
            return None
        if not await self.allowed(url):
            return None
        for hop in range(MAX_REDIRECTS + 1):
            if hop:
                try:
                    await check_public_url(url, self.resolve)
                except BlockedURL as exc:
                    log.warning("not following redirect to %s: %s", url, exc)
                    return None
            try:
                response = await self.client.get(
                    url, headers={"User-Agent": self.user_agent}, follow_redirects=False
                )
            except httpx.HTTPError:
                return None
            if response.next_request is None:
                break
            url = str(response.next_request.url)
        else:
            return None
        if not response.is_success:
            return None
        return extract_html(response.content, str(response.url))
