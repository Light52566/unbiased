"""Error tracking: an induced error reaches Sentry with release and commit tags (#59)."""

from typing import Any

import pytest
import sentry_sdk
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sentry_sdk.envelope import Envelope
from sentry_sdk.transport import Transport

from worker import __version__
from worker.monitoring import init_monitoring, release


class CaptureTransport(Transport):
    """Keeps the events Sentry would have sent."""

    def __init__(self, options: dict[str, Any] | None = None) -> None:
        super().__init__(options)
        self.events: list[dict[str, Any]] = []

    def capture_envelope(self, envelope: Envelope) -> None:
        for item in envelope.items:
            if item.type == "event" and item.payload.json is not None:
                self.events.append(item.payload.json)


@pytest.fixture(autouse=True)
def _close_sentry() -> Any:
    yield
    sentry_sdk.get_client().close()


def test_off_without_dsn() -> None:
    assert init_monitoring("worker-http", env={}) is False
    assert init_monitoring("worker-http", env={"SENTRY_DSN": "  "}) is False
    assert not sentry_sdk.get_client().is_active()


def test_release_prefers_app_version() -> None:
    assert release({"APP_VERSION": "0123abcd"}) == "0123abcd"
    assert release({}) == __version__


def test_induced_error_is_reported_with_release_and_commit() -> None:
    transport = CaptureTransport()
    env = {
        "SENTRY_DSN": "https://public@o0.ingest.sentry.io/0",
        "APP_VERSION": "0123abcd",
        "SENTRY_ENVIRONMENT": "test",
    }
    assert init_monitoring("worker-http", env=env, transport=transport)

    app = FastAPI()

    @app.get("/boom")
    def boom(text: str) -> None:
        snippet = text  # A reader's snippet: must not reach Sentry.
        raise RuntimeError(f"induced failure ({len(snippet)} chars)")

    client = TestClient(app, raise_server_exceptions=False)
    assert client.get("/boom", params={"text": "secret snippet"}).status_code == 500
    sentry_sdk.flush()

    events = [e for e in transport.events if "induced failure" in str(e.get("exception"))]
    assert len(events) == 1
    event = events[0]
    assert event["release"] == "0123abcd"
    assert event["environment"] == "test"
    assert event["tags"]["commit"] == "0123abcd"
    assert event["tags"]["service"] == "worker-http"
    # The snippet travels in the query string and a local variable: neither is sent.
    # (Context lines are: they quote this file's source, which names it.)
    assert "secret snippet" not in str(event.get("request", {}))
    frames = [f for v in event["exception"]["values"] for f in v["stacktrace"]["frames"]]
    assert frames
    assert all("vars" not in f for f in frames)
