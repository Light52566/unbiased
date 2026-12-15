# Worker image. The default command serves the FastAPI app on :8000.
# Run the job runner from the same image with: arq worker.jobs.WorkerSettings
# Build from the repo root (docker build -f services/worker/Dockerfile .), because the
# image also carries the scoring rubrics (docs/rubrics) and country anchors (data/anchors).
FROM python:3.12-slim AS build
COPY --from=ghcr.io/astral-sh/uv:0.5 /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
COPY services/worker/pyproject.toml services/worker/uv.lock ./
# The `embed` group adds CPU torch and sentence-transformers; BGE-M3 itself downloads
# into the Hugging Face cache on the first embed run.
RUN uv sync --frozen --no-dev --group embed --no-install-project
COPY services/worker/README.md ./
COPY services/worker/src ./src
RUN uv sync --frozen --no-dev --group embed --no-editable

FROM python:3.12-slim
RUN useradd --create-home --uid 10001 worker
# Hugging Face cache (BGE-M3, ~2 GB). Created here and owned by `worker` so a named volume
# mounted on it (infra/docker-compose.yml) starts writable and keeps the model across restarts.
ENV HF_HOME=/home/worker/.cache/huggingface
RUN mkdir -p "$HF_HOME" && chown -R worker:worker /home/worker/.cache
WORKDIR /app
COPY --from=build --chown=worker:worker /app/.venv /app/.venv
# Read by worker.config.data_dir (#366): outside a source checkout the repo paths don't exist.
COPY docs/rubrics /app/rubrics
COPY data/anchors /app/anchors
COPY data/topics /app/topics
ENV RUBRICS_DIR=/app/rubrics ANCHORS_DIR=/app/anchors TOPICS_DIR=/app/topics
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1
# The git sha (deploy.yml passes it): the release and `commit` tag of error-tracking events.
ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}
USER worker
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health')"]
CMD ["uvicorn", "worker.api:app", "--host", "0.0.0.0", "--port", "8000"]
