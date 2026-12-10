"""The worker image builds from the repo root, so only the root .dockerignore applies (#369)."""

from pathlib import Path

REPO = Path(__file__).resolve().parents[3]


def test_no_unused_worker_dockerignore() -> None:
    # Docker reads <context>/.dockerignore; a file next to the Dockerfile is silently ignored.
    assert not (REPO / "services" / "worker" / ".dockerignore").exists()


def test_root_dockerignore_keeps_worker_caches_out_of_the_context() -> None:
    patterns = set((REPO / ".dockerignore").read_text().split())
    expected = {
        "**/.venv",
        "**/__pycache__",
        "**/.pytest_cache",
        "**/.mypy_cache",
        "**/.ruff_cache",
        "services/worker/tests",
    }
    assert expected <= patterns
