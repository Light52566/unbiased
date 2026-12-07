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

Env vars: `REDIS_URL`, `DATABASE_URL` (see `/.env.example`).
