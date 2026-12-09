"""The compose files must run the arq job runner, or no feed is ever fetched (#342)."""

from pathlib import Path
from typing import Any

import pytest
import yaml

REPO = Path(__file__).resolve().parents[3]
RUNNER = ["arq", "worker.jobs.WorkerSettings"]
COMPOSE_FILES = [REPO / "infra" / "prod" / "compose.yml", REPO / "infra" / "docker-compose.yml"]


def services(path: Path) -> dict[str, Any]:
    loaded: dict[str, Any] = yaml.safe_load(path.read_text())["services"]
    return loaded


@pytest.mark.parametrize("path", COMPOSE_FILES, ids=lambda p: p.parent.name)
def test_a_service_runs_the_job_runner(path: Path) -> None:
    runners = [s for s in services(path).values() if s.get("command") == RUNNER]
    assert len(runners) == 1, f"{path} must run exactly one arq job runner"
    runner = runners[0]
    env = runner["environment"]
    assert "DATABASE_URL" in env and "REDIS_URL" in env
    # The embed job downloads BGE-M3; keep it in the cache volume across restarts.
    assert any(v.startswith("hf-cache:") for v in runner["volumes"])
    # The image's health check calls the HTTP server, which the runner doesn't start.
    assert runner["healthcheck"] == {"disable": True}


def test_prod_job_runner_uses_the_worker_image() -> None:
    svc = services(COMPOSE_FILES[0])
    assert svc["jobs"]["image"] == svc["worker"]["image"]
