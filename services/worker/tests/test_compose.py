"""Guards that both compose files run the arq job runner (#342).

Without it `fetch_feeds` and `embed_articles` never run and the feed stays empty.
"""

from pathlib import Path
from typing import Any

import pytest
import yaml

from worker.jobs import WorkerSettings

INFRA = Path(__file__).resolve().parents[3] / "infra"
COMPOSE_FILES = [INFRA / "prod" / "compose.yml", INFRA / "docker-compose.yml"]
HF_CACHE = "hf-cache:/home/worker/.cache/huggingface"


def _services(path: Path) -> dict[str, Any]:
    services: dict[str, Any] = yaml.safe_load(path.read_text(encoding="utf-8"))["services"]
    return services


@pytest.mark.parametrize("path", COMPOSE_FILES, ids=lambda p: p.relative_to(INFRA).as_posix())
def test_compose_runs_the_job_runner(path: Path) -> None:
    services = _services(path)
    assert "jobs" in services, f"{path.name} has no `jobs` service running the arq job runner"
    jobs, worker = services["jobs"], services["worker"]

    target = f"{WorkerSettings.__module__}.{WorkerSettings.__qualname__}"
    assert jobs["command"] == ["arq", target]
    # Same image (or build) as the HTTP worker.
    assert jobs.get("image") == worker.get("image")
    assert jobs.get("build") == worker.get("build")
    assert {"DATABASE_URL", "REDIS_URL"} <= set(jobs["environment"])
    assert jobs["environment"]["DATABASE_URL"] == worker["environment"]["DATABASE_URL"]
    assert HF_CACHE in jobs["volumes"]
    # The image's health check polls :8000/health, which the job runner doesn't serve.
    assert jobs["healthcheck"] == {"disable": True}
    assert jobs.get("profiles") == worker.get("profiles")
