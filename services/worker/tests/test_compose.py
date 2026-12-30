"""The compose files must run the arq job runner, or no feed is ever fetched (#342)."""

from pathlib import Path
from typing import Any

import pytest
import yaml

from worker.jobs import WorkerSettings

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


def test_runner_command_targets_worker_settings() -> None:
    assert RUNNER[1] == f"{WorkerSettings.__module__}.{WorkerSettings.__qualname__}"


@pytest.mark.parametrize("path", COMPOSE_FILES, ids=lambda p: p.parent.name)
def test_jobs_matches_the_http_worker(path: Path) -> None:
    svc = services(path)
    jobs, worker = svc["jobs"], svc["worker"]
    # Same image (or build), database and profile as the HTTP worker.
    assert jobs.get("image") == worker.get("image")
    assert jobs.get("build") == worker.get("build")
    assert jobs["environment"]["DATABASE_URL"] == worker["environment"]["DATABASE_URL"]
    assert jobs.get("profiles") == worker.get("profiles")


def test_worker_image_carries_rubrics_and_anchors() -> None:
    """The scorer reads both folders; the image is built from the repo root (#366)."""
    dockerfile = (REPO / "services" / "worker" / "Dockerfile").read_text()
    assert "COPY docs/rubrics /app/rubrics" in dockerfile
    assert "COPY data/anchors /app/anchors" in dockerfile
    assert "RUBRICS_DIR=/app/rubrics" in dockerfile and "ANCHORS_DIR=/app/anchors" in dockerfile
    # The off-topic filter's terms (#605).
    assert "COPY data/topics /app/topics" in dockerfile and "TOPICS_DIR=/app/topics" in dockerfile
    for svc in ("worker", "jobs"):
        build = services(COMPOSE_FILES[1])[svc]["build"]
        assert build == {"context": "..", "dockerfile": "services/worker/Dockerfile"}
    deploy = yaml.safe_load((REPO / ".github" / "workflows" / "deploy.yml").read_text())
    images = [
        i for job in deploy["jobs"].values()
        for i in job.get("strategy", {}).get("matrix", {}).get("include", [])
        if i.get("name") == "worker"
    ]  # fmt: skip
    assert images and all(i["context"] == "." for i in images)


def test_data_dir_prefers_the_environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from worker.config import REPO_ROOT, data_dir

    monkeypatch.delenv("RUBRICS_DIR", raising=False)
    assert data_dir("RUBRICS_DIR", "docs/rubrics") == REPO_ROOT / "docs" / "rubrics"
    assert (REPO_ROOT / "docs" / "rubrics" / "economic.md").is_file()
    monkeypatch.setenv("RUBRICS_DIR", str(tmp_path))
    assert data_dir("RUBRICS_DIR", "docs/rubrics") == tmp_path


def test_eval_workflow_offers_every_scorer() -> None:
    from worker.config import REPO_ROOT
    from worker.eval import SCORERS

    workflow = yaml.safe_load((REPO_ROOT / ".github/workflows/eval.yml").read_text())
    inputs = workflow[True]["workflow_dispatch"]["inputs"]  # PyYAML reads `on:` as True
    assert sorted(inputs["scorer"]["options"]) == sorted(SCORERS)
    assert (REPO_ROOT / "services/worker" / inputs["dataset"]["default"]).is_file()
    assert set(workflow[True]) == {"workflow_dispatch"}  # never on push: llm runs are paid


def test_prod_job_runner_reaches_the_api_for_the_sentry_check_in() -> None:
    # The cron check-in asks the API's /health/ready over the compose network (#960).
    svc = services(COMPOSE_FILES[0])
    assert svc["jobs"]["environment"]["API_INTERNAL_URL"] == "http://api:3000"
    assert "api" in svc
