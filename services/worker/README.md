# Unbiased worker

Python service that fetches, extracts, embeds, scores and clusters articles.

```sh
uv sync --dev
uv run uvicorn worker.api:app --reload      # HTTP: GET /health
uv run arq worker.jobs.WorkerSettings       # job runner (needs Redis)
uv run ruff check . && uv run ruff format --check . && uv run mypy .
uv run pytest -m "not llm"                  # tests that call paid LLM APIs are marked `llm`
```

Fetch step (`worker.fetch`): `FeedFetcher` polls each source's RSS/Atom feed every 15 to 60
minutes with ETag/Last-Modified, checks robots.txt (user agent `UnbiasedBot`), backs off on
errors and hands raw items and per-source fetch status to a `FetchStore`.

Extract step (`worker.extract`): `Extractor` turns a raw item into an `Article`. It pulls the
full text with trafilatura only when the source is not `summary_only` and robots.txt allows the
page; otherwise it keeps the feed's title and summary. Language is detected with py3langid
(falling back to the feed's language when unsure), the URL is canonicalised, and an
`ArticleStore` drops duplicates by canonical URL or content hash (syndicated copies collapse).

Feed check (`worker.feedcheck`): `uv run python -m worker.feedcheck ../../data/sources/us.yaml`
fetches every non-null `feed_url` in a source list once through `FeedFetcher` and prints the item
count per outlet; it exits 1 if any feed fails, is blocked by robots.txt or has no items.

The `fetch_feeds` cron job (`worker.jobs`) fetches due feeds, then extracts up to
`EXTRACT_BATCH` raw items not yet extracted into `articles` (`worker.store.PostgresArticleStore`,
which also never stores text for `summary_only` sources).

Env vars: `REDIS_URL`, `DATABASE_URL` (see `/.env.example`).
