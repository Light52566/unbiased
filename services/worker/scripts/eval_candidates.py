"""Collect candidate articles for the silver evaluation set (data/eval/README.md).

Reads `data/eval/outlets.yaml`, fetches each outlet's feeds and writes one JSONL row per
article: headline plus lead, cut to about `--max-words` words, with the article URL. The
excerpt is short on purpose: the dataset lives in a public repository, so it quotes the
headline and lead of each article and links to the rest instead of copying it.

    uv run python scripts/eval_candidates.py --per-outlet 25 --out /tmp/candidates.jsonl

When a feed gives no usable summary, the article page is fetched (only where robots.txt
allows it) and the lead is taken from the extracted text. The output holds candidates,
not labels: a labeller picks and labels rows from it (docs/eval-annotation-guide.md).
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import logging
import re
import sys
import xml.etree.ElementTree as ET
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from itertools import chain, zip_longest
from pathlib import Path
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

import httpx
import yaml

from worker import sitemap
from worker.extract import extract_html, normalise_text
from worker.fetch import USER_AGENT, RawItem, Source, parse_feed

log = logging.getLogger("eval_candidates")

OUTLETS = Path(__file__).resolve().parents[3] / "data" / "eval" / "outlets.yaml"
#: A feed summary shorter than this is not a lead: fetch the page instead.
MIN_SUMMARY_WORDS = 25
DEFAULT_MAX_WORDS = 120
#: Some section feeds are stale for months; older items are skipped.
DEFAULT_MAX_AGE_DAYS = 60
TIMEOUT = 20.0

_TAG = re.compile(r"<[^>]+>")
_SENTENCE_END = re.compile(r"(?<=[.!?…»\"”])\s+")


@dataclass(frozen=True)
class Outlet:
    id: str
    name: str
    country: str
    language: str
    kind: str
    #: RSS/Atom feeds, Google News sitemaps, or plain sitemaps (with `article_path`).
    feeds: tuple[str, ...]
    #: For an outlet with neither feed nor news sitemap: a plain sitemap's URLs that contain
    #: this string are articles; their headline comes from the page.
    article_path: str | None = None


@dataclass(frozen=True)
class Candidate:
    id: str
    outlet: str
    country: str
    language: str
    url: str
    title: str
    published: str
    text: str
    #: Where the lead came from: the feed's summary or the extracted article page.
    lead_from: str


def load_outlets(path: Path = OUTLETS) -> list[Outlet]:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    outlets = [
        Outlet(
            id=o["id"],
            name=o["name"],
            country=str(o["country"]).upper(),
            language=o["language"],
            kind=o["kind"],
            feeds=tuple(o["feeds"]),
            article_path=o.get("article_path"),
        )
        for o in data["outlets"]
    ]
    ids = [o.id for o in outlets]
    if len(ids) != len(set(ids)):
        raise ValueError(f"{path}: duplicate outlet ids")
    return outlets


def plain_text(fragment: str | None) -> str:
    """Text of an HTML fragment (a feed summary), with whitespace collapsed."""
    if not fragment:
        return ""
    return re.sub(r"\s+", " ", html.unescape(_TAG.sub(" ", fragment))).strip()


def make_excerpt(title: str, lead: str, max_words: int = DEFAULT_MAX_WORDS) -> str:
    """Headline, a blank line, then whole sentences of the lead up to `max_words` words.

    The headline counts towards the limit. A lead that repeats the headline is dropped. If
    the first sentence alone is over the limit it is cut at a word and ends with "…".
    """
    title = plain_text(title)
    lead = plain_text(lead)
    if normalise_text(lead).startswith(normalise_text(title)):
        lead = lead[len(title) :].lstrip(" .:-–—")
    budget = max_words - len(title.split())
    kept: list[str] = []
    used = 0
    for sentence in _SENTENCE_END.split(lead):
        n = len(sentence.split())
        if used + n > budget:
            if not kept and budget > 0:
                kept.append(" ".join(sentence.split()[:budget]) + " …")
            break
        kept.append(sentence)
        used += n
    body = " ".join(kept).strip()
    return f"{title}\n\n{body}" if body else title


def candidate_id(outlet: str, url: str) -> str:
    return f"{outlet}-{hashlib.sha256(url.encode()).hexdigest()[:8]}"


def plain_sitemap_items(body: bytes, outlet: Outlet) -> list[RawItem]:
    """Article URLs of a plain sitemap (no `news:news`), newest first, without headlines."""
    if outlet.article_path is None or b"<!ENTITY" in body.upper():
        return []
    root = ET.fromstring(body)
    items = []
    for url in root.iter(f"{sitemap.SM}url"):
        loc = url.findtext(f"{sitemap.SM}loc", "").strip()
        published = sitemap._date(url.findtext(f"{sitemap.SM}lastmod", "").strip())
        if outlet.article_path in loc and published:
            items.append(
                RawItem(outlet.id, loc, loc, "", None, outlet.language, outlet.country, published)
            )
    return sorted(items, key=lambda i: i.published_at, reverse=True)


def feed_items(body: bytes, outlet: Outlet, now: datetime) -> list[RawItem]:
    """Items of an RSS/Atom feed, a Google News sitemap or (see `Outlet`) a plain sitemap."""
    if not sitemap.is_sitemap(body):
        source = Source(outlet.id, "", outlet.country, outlet.language)
        return parse_feed(body, source, now)
    entries = sitemap.parse_sitemap(body).entries
    if not entries:
        return plain_sitemap_items(body, outlet)
    return [
        RawItem(
            outlet.id,
            e.url,
            e.url,
            e.title,
            None,
            e.language or outlet.language,
            outlet.country,
            e.published_at or now,
        )
        for e in entries
    ]


def interleave(feeds: Iterable[list[RawItem]]) -> list[RawItem]:
    """Items of several feeds in turn (first of each, then second of each, ...)."""
    return [i for i in chain.from_iterable(zip_longest(*feeds)) if i is not None]


def dedupe(items: Iterable[RawItem], limit: int) -> list[RawItem]:
    """The first `limit` items with distinct URLs and distinct headlines."""
    seen_urls: set[str] = set()
    seen_titles: set[str] = set()
    out: list[RawItem] = []
    for item in items:
        title = normalise_text(item.title) or item.url
        if item.url in seen_urls or title in seen_titles:
            continue
        seen_urls.add(item.url)
        seen_titles.add(title)
        out.append(item)
        if len(out) == limit:
            break
    return out


class Collector:
    def __init__(self, client: httpx.Client) -> None:
        self.client = client
        self._robots: dict[str, RobotFileParser] = {}

    def allowed(self, url: str) -> bool:
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        if origin not in self._robots:
            parser = RobotFileParser()
            try:
                response = self.client.get(f"{origin}/robots.txt")
                parser.parse(response.text.splitlines() if response.status_code == 200 else [])
            except httpx.HTTPError:
                parser.parse([])
            self._robots[origin] = parser
        return self._robots[origin].can_fetch(USER_AGENT, url)

    def items(self, outlet: Outlet, max_age: timedelta) -> list[RawItem]:
        """Recent items of all the outlet's feeds, taken from each feed in turn."""
        now = datetime.now(UTC)
        feeds: list[list[RawItem]] = []
        for feed in outlet.feeds:
            try:
                response = self.client.get(feed)
                response.raise_for_status()
                items = feed_items(response.content, outlet, now)
            except (httpx.HTTPError, ValueError, ET.ParseError) as exc:
                log.warning("%s: feed %s failed: %s", outlet.id, feed, exc)
                continue
            feeds.append([i for i in items if now - i.published_at <= max_age])
        return interleave(feeds)

    def lead(self, item: RawItem) -> tuple[str, str, str | None]:
        """(lead, where it came from, the page's headline when the page was read)."""
        summary = plain_text(item.summary)
        if len(summary.split()) >= MIN_SUMMARY_WORDS or not self.allowed(item.url):
            return summary, "feed", None
        try:
            response = self.client.get(item.url)
            response.raise_for_status()
        except httpx.HTTPError as exc:
            log.warning("page %s failed: %s", item.url, exc)
            return summary, "feed", None
        page = extract_html(response.content, str(response.url))
        return (page.text, "page", page.title) if page else (summary, "feed", None)

    def collect(
        self,
        outlet: Outlet,
        per_outlet: int,
        max_words: int = DEFAULT_MAX_WORDS,
        max_age: timedelta = timedelta(days=DEFAULT_MAX_AGE_DAYS),
    ) -> list[Candidate]:
        out = []
        for item in dedupe(self.items(outlet, max_age), per_outlet):
            lead, lead_from, page_title = self.lead(item)
            title = plain_text(item.title or page_title)
            if not title:
                continue
            out.append(
                Candidate(
                    id=candidate_id(outlet.id, item.url),
                    outlet=outlet.id,
                    country=outlet.country,
                    language=outlet.language,
                    url=item.url,
                    title=title,
                    published=item.published_at.isoformat(),
                    text=make_excerpt(title, lead, max_words),
                    lead_from=lead_from,
                )
            )
        return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--outlets", type=Path, default=OUTLETS)
    parser.add_argument("--only", nargs="*", help="outlet ids to collect (default: all)")
    parser.add_argument("--per-outlet", type=int, default=25)
    parser.add_argument("--max-words", type=int, default=DEFAULT_MAX_WORDS)
    parser.add_argument("--max-age-days", type=int, default=DEFAULT_MAX_AGE_DAYS)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    outlets = [o for o in load_outlets(args.outlets) if not args.only or o.id in args.only]
    headers = {"User-Agent": USER_AGENT}
    with (
        httpx.Client(headers=headers, timeout=TIMEOUT, follow_redirects=True) as client,
        args.out.open("a", encoding="utf-8") as out,
    ):
        collector = Collector(client)
        for outlet in outlets:
            rows = collector.collect(
                outlet, args.per_outlet, args.max_words, timedelta(days=args.max_age_days)
            )
            for row in rows:
                out.write(json.dumps(asdict(row), ensure_ascii=False) + "\n")
            log.info("%s: %d candidates", outlet.id, len(rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())
