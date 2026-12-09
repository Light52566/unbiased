"""Check that every feed in a curated source list returns items.

Run from services/worker:

    uv run python -m worker.feedcheck ../../data/sources/us.yaml

Each non-null `feed_url` is fetched once through the worker's own `FeedFetcher`
(UnbiasedBot user agent, robots.txt, feedparser), so a feed passes only if the
worker could actually ingest it. Prints one line per source and exits 1 if any
feed fails or has no items.
"""

import asyncio
import sys
from dataclasses import dataclass
from pathlib import Path

import httpx
import yaml

from worker.fetch import FeedFetcher, FetchStatus, MemoryFetchStore, Source
from worker.netguard import Resolver, system_resolver

HTTP_TIMEOUT = httpx.Timeout(20.0, connect=10.0)


@dataclass(frozen=True)
class FeedCheck:
    name: str
    feed_url: str | None
    status: FetchStatus | None
    items: int
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.feed_url is None or (self.status is FetchStatus.OK and self.items > 0)


def load_sources(path: Path) -> list[dict[str, object]]:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    return list(data["sources"])


async def check_feeds(
    entries: list[dict[str, object]],
    client: httpx.AsyncClient,
    resolve: Resolver = system_resolver,
) -> list[FeedCheck]:
    """Fetch every entry's feed once; entries with `feed_url: null` are skipped."""
    sources = [
        Source(
            id=str(i),
            feed_url=str(e["feed_url"]),
            country=str(e["country"]),
            language=str(e["language"]),
        )
        for i, e in enumerate(entries)
        if e.get("feed_url")
    ]
    fetcher = FeedFetcher(client, MemoryFetchStore(), resolve=resolve)
    results = {r.source_id: r for r in await fetcher.fetch_due(sources)}
    checks = []
    for i, e in enumerate(entries):
        name, url = str(e["name"]), e.get("feed_url")
        if not url:
            checks.append(FeedCheck(name, None, None, 0))
            continue
        r = results[str(i)]
        checks.append(FeedCheck(name, str(url), r.status, r.new_items, r.state.last_error))
    return checks


def report(checks: list[FeedCheck]) -> str:
    lines = []
    for c in checks:
        if c.feed_url is None:
            lines.append(f"SKIP   -  {c.name} (no feed)")
            continue
        label = "OK" if c.ok else "FAIL"
        detail = f"{c.status}" + (f": {c.error}" if c.error else "")
        lines.append(f"{label:<4} {c.items:>4}  {c.name}  {c.feed_url}  [{detail}]")
    failed = sum(not c.ok for c in checks)
    checked = sum(c.feed_url is not None for c in checks)
    lines.append(f"{checked - failed}/{checked} feeds returned items")
    return "\n".join(lines)


async def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print("usage: python -m worker.feedcheck <data/sources/xx.yaml>", file=sys.stderr)
        return 2
    entries = load_sources(Path(argv[0]))
    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT, follow_redirects=True) as client:
        checks = await check_feeds(entries, client)
    print(report(checks))
    return 0 if all(c.ok for c in checks) else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
