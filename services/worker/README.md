# Unbiased worker

Python service that fetches, extracts, embeds, scores and clusters articles.

```sh
uv sync --dev
uv run uvicorn worker.api:app --reload      # HTTP: GET /health
uv run arq worker.jobs.WorkerSettings       # job runner (needs Redis)
uv run ruff check . && uv run ruff format --check . && uv run mypy .
uv run pytest -m "not llm"                  # tests that call paid LLM APIs are marked `llm`
```

Env vars: `REDIS_URL`, `DATABASE_URL` (see `/.env.example`).
