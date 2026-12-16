# Unbiased worker

Python service that fetches, extracts, embeds, scores and clusters articles.

```sh
uv sync --dev
uv run uvicorn worker.api:app --reload      # HTTP: GET /health, POST /score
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

Embed step (`worker.embed`): the `embed_articles` cron job embeds the title and lead (feed
summary, else the start of the body) of up to `EMBED_BATCH` articles with BGE-M3 (1024 dims,
normalised, pinned revision) into `articles.embedding`, and stores the model version in
`articles.embedding_model`; articles embedded by another version are re-embedded.
An article whose vector is bad or whose embed raises is skipped and its
`articles.embed_attempts` bumped; after `MAX_EMBED_ATTEMPTS` (3) `embed_failed_at` is set and
it is no longer pending. To retry it with a full `MAX_EMBED_ATTEMPTS`, clear the marker and the
count together, with `PostgresEmbedStore.retry_embeds(ids)` or
`UPDATE articles SET embed_failed_at = NULL, embed_attempts = 0 WHERE embed_failed_at IS NOT NULL`
(add `AND id = ...` for one article); clearing only `embed_failed_at` leaves the count at the
limit, so the next failure gives up again. The job result reports `failed` and
`gave_up` counts, and each give-up is logged at ERROR with the article id, for alerting.
`PostgresEmbedStore.similar_articles` returns the nearest articles by cosine similarity,
comparing only vectors of the same version. The model needs the `embed` dependency group
(`uv sync --dev --group embed`, CPU torch); without it the job does nothing. The similar-story
tests use stored real vectors (`tests/make_embedding_fixture.py` regenerates them).

Cluster step (`worker.cluster`): the `cluster_articles` cron job takes up to `CLUSTER_BATCH`
embedded articles that are in no event and were published at most `CLUSTER_WINDOW` (7 days)
ago, oldest first; older articles are never clustered, since an event they opened would be
pruned the next night. It puts each one in the open event whose
centroid is nearest by cosine similarity, if that similarity is at least
`CLUSTER_SIMILARITY_THRESHOLD` (default 0.70); otherwise the article opens a new event. An event
is open to articles published up to `CLUSTER_WINDOW` (7 days) after it was last seen. The job
keeps `events.centroid` (the mean member vector, compared only within one `embedding_model`),
`article_count`, `first_seen_at` and `last_seen_at` up to date, and stores
`event_articles.similarity`. An article belongs to at most one event (a unique index), so
re-runs never attach it twice. The tests use the stored BGE-M3 vectors: the same rate hike in
English, Turkish and German scores 0.76 to 0.85, and the nearest unrelated story about 0.61.

Event merge (`worker.merge`): the `merge_open_events` cron job runs nightly at 03:31 UTC. It
merges two open events of the same embedding model when their centroids reach
`EVENT_MERGE_THRESHOLD` (default 0.70) and their articles share at least
`EVENT_MERGE_MIN_SHARED_ENTITIES` (default 2) named entities: acronyms, numbers, and
capitalised words that do not start a sentence, accent-folded and cut to 4-character stems so
that Türkiye/Turkey/Türk and İzmir/Izmir match. The event with more articles is kept and
takes the other's articles; its centroid becomes the article-weighted mean.

Event prune (`worker.prune`): the `delete_quiet_events` cron job runs nightly at 03:36 UTC,
after the merge. It deletes events last seen more than `CLUSTER_WINDOW` (7 days) ago, with
their `event_articles` rows and the redirects of events merged into them (so GET /events/{id}
answers 404). Articles and scores stay; a freed article is older than the window, so it is not clustered
again. The same job deletes `fetch_outcomes` rows (fetches per UTC day, source and status,
counted with every fetch-state save) older than 90 days. The job summary
is `{"deleted": n, "fetch_outcomes_deleted": m}`.

Clustering quality: `uv run python -m worker.event_eval` prints the adjusted mutual information
(AMI) of the cluster step, and of the cluster step plus the merge, on the labelled sample
`tests/fixtures/embeddings/events_sample.json` (27 stories in en, tr and de, 9 gold events). It
runs at `CLUSTER_SIMILARITY_THRESHOLD` and at a strict 0.80, which splits events, so the merge
has something to repair.

Scorer contract (`worker.scoring`): a `Scorer` has a `version` and the `axes` it supports, and
`await scorer.score(text, language=..., country=..., axis=...)` returns a `ScoreResult`: score
-1..1, confidence 0..1, evidence spans (`quote == text[start:end]`), `scorer_version` and a
`calibrated` flag. `check_score` enforces this; `ScorerRegistry` holds the scorers enabled per
axis. `DummyScorer` is a deterministic stand-in. Set `SCORER=dummy` to have the `score_articles`
job and `POST /score` use it instead of the LLM, so the pipeline runs without an API key (its
scores mean nothing and are stored as `dummy@1.0.0`). Every scorer listed in `SCORERS` in
`tests/test_scoring.py` runs the contract suite (en, tr and de fixtures); add new scorers there.

Evaluation (`worker.eval`): `uv run python -m worker.eval --dataset <file.jsonl> --scorer dummy|llm`
scores a labelled set and prints a markdown table of MAE, calibrated MAE, Spearman and coverage
per axis, language and country on outlets held out from calibration. Format and metrics:
`docs/eval-dataset.md`.

Source prior (`worker.prior`): `SourcePriorScorer.prior(source, axis=..., article_kind=..., now=...)`
scores the outlet rather than the text, so it is not in `SCORERS`, but its results pass
`check_score`. It uses known MBFC/AllSides `prior_ratings` labels that name the axis. Without them
it falls back to the median of the outlet's calibrated scores from the last 90 days (at least 10
scores). Otherwise it returns a neutral prior (score 0, confidence 0). Opinion halves the confidence.
Wire copy and `news_agency` sources get no prior (confidence 0). A "least biased" (MBFC) or
"center" (AllSides) rating maps to score 0.0 with the rating confidence 0.6: the outlet is rated
centrist, which is not the same as the neutral prior (score 0, confidence 0, nothing known).
`now` and every `published_at` in `recent_scores` must be timezone-aware (UTC); a naive value
raises `ValueError`. The label positions in `LABEL_SCORES` are hand-picked; changing them requires
a `scorer_version` bump.

LLM rubric scorer (`worker.llm_scorer`): `build_llm_scorer()` scores with `LLM_MODEL` (default
`claude-haiku-5-5`, at low effort) using the axis rubric in `docs/rubrics/` and the country's anchors. The
model answers in structured JSON with verbatim quotes; quotes not found in the text are dropped.
Its `version` hashes the model, every rubric and every anchors file, so any change gives a new
`scorer_version`. Responses are cached by input hash + version (in the jobs worker on Redis
for 3 days, `worker.response_cache`, so a restart does not pay for them again; if Redis is
down the API is called instead); each call logs tokens and cost
(`LLM_*_USD_PER_MTOK`), and a country without an anchors file logs a warning once. Results are
uncalibrated. Unit tests use a fake client (`tests/fake_llm.py`); the live test needs
`ANTHROPIC_API_KEY` and runs with `uv run pytest -m llm`.

Model cache: BGE-M3 (~2 GB) downloads into the Hugging Face cache (`HF_HOME`) on the first embed
run. The image sets `HF_HOME=/home/worker/.cache/huggingface`, and `infra/docker-compose.yml`
mounts the named volume `hf-cache` there, so restarts and rebuilds reuse the model instead of
downloading it again. Clear it with `docker volume rm unbiased_hf-cache`. Outside Docker the
default cache (`~/.cache/huggingface`) is used unless you set `HF_HOME`.

Env vars: `REDIS_URL`, `DATABASE_URL`, optional `HF_HOME`, `SCORER`, and for the LLM scorer
`ANTHROPIC_API_KEY`, `LLM_MODEL`, `LLM_INPUT_USD_PER_MTOK`, `LLM_OUTPUT_USD_PER_MTOK`
(see `/.env.example`).

Postgres tests: tests that need Postgres are skipped when `DATABASE_URL` is unset. When it is
set, `tests/conftest.py` creates a throwaway database on that server, applies the Drizzle
migrations and drops it afterwards, so the role in `DATABASE_URL` needs the `CREATEDB`
privilege (CI's role has it). If a local role lacks it, grant it as a superuser with
`ALTER ROLE <role> CREATEDB;`.
