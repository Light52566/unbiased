"""Error tracking: an induced error reaches Sentry with release and commit tags (#59)."""

from typing import Any

import httpx
import pytest
import sentry_sdk
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sentry_sdk.envelope import Envelope
from sentry_sdk.transport import Transport

from worker import __version__, jobs, monitoring
from worker.monitoring import CRON_MONITOR_SLUG, check_in, init_monitoring, release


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
    # A closed client still counts as active: put back the no-op one, as with no DSN.
    sentry_sdk.get_global_scope().set_client(None)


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


# --- Cron check-in for the worker, API and database (#960) ---------------------------

DSN_ENV = {"SENTRY_DSN": "https://public@o0.ingest.sentry.io/0"}
API = "http://api:3000"


class CheckInTransport(Transport):
    """Keeps the cron check-ins Sentry would have sent."""

    def __init__(self, options: dict[str, Any] | None = None) -> None:
        super().__init__(options)
        self.check_ins: list[dict[str, Any]] = []

    def capture_envelope(self, envelope: Envelope) -> None:
        for item in envelope.items:
            if item.type == "check_in" and item.payload.json is not None:
                self.check_ins.append(item.payload.json)


def api(status: int, seen: list[str] | None = None) -> httpx.MockTransport:
    def handle(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(str(request.url))
        return httpx.Response(status, json={"status": "ok" if status == 200 else "unavailable"})

    return httpx.MockTransport(handle)


def sent(transport: CheckInTransport) -> list[dict[str, Any]]:
    sentry_sdk.flush()
    return transport.check_ins


@pytest.fixture
def sentry() -> CheckInTransport:
    transport = CheckInTransport()
    assert init_monitoring("worker-jobs", env=DSN_ENV, transport=transport)
    return transport


async def test_api_ready_sends_ok_with_monitor_config(sentry: CheckInTransport) -> None:
    seen: list[str] = []
    assert await check_in(API + "/", transport=api(200, seen)) == "ok"
    assert seen == [API + "/health/ready"]
    [checkin] = sent(sentry)
    assert checkin["monitor_slug"] == CRON_MONITOR_SLUG
    assert checkin["status"] == "ok"
    config = checkin["monitor_config"]
    assert config["schedule"] == {"type": "crontab", "value": "*/5 * * * *"}
    # Several bad check-ins in a row before an issue, so a deploy doesn't alert.
    assert config["failure_issue_threshold"] >= 2


async def test_api_not_ready_sends_error(sentry: CheckInTransport) -> None:
    assert await check_in(API, transport=api(503)) == "error"
    assert [c["status"] for c in sent(sentry)] == ["error"]


async def test_api_unreachable_sends_error(sentry: CheckInTransport) -> None:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    assert await check_in(API, transport=httpx.MockTransport(refuse)) == "error"
    assert [c["status"] for c in sent(sentry)] == ["error"]


async def test_no_api_url_covers_the_worker_only(sentry: CheckInTransport) -> None:
    assert await check_in(None) == "ok"
    assert [c["status"] for c in sent(sentry)] == ["ok"]


async def test_no_dsn_sends_nothing_and_skips_the_api() -> None:
    assert init_monitoring("worker-jobs", env={}) is False
    seen: list[str] = []
    assert await check_in(API, transport=api(200, seen)) is None
    assert seen == []


async def test_a_check_in_that_throws_is_logged_not_raised(
    sentry: CheckInTransport, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def boom(**_: Any) -> None:
        raise RuntimeError("sentry down")

    monkeypatch.setattr(monitoring, "capture_checkin", boom)
    assert await check_in(API, transport=api(200)) is None
    assert "Sentry check-in failed" in caplog.text


async def test_fetch_feeds_checks_in_after_a_successful_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str | None] = []

    async def fake_check_in(api_url: str | None) -> str:
        calls.append(api_url)
        return "ok"

    async def no_extract(*_: Any, **__: Any) -> dict[str, int]:
        return {}

    class Store:
        async def list_sources(self) -> list[Any]:
            return []

    class Fetcher:
        store = Store()
        max_concurrency = 1

        async def fetch_due(self, sources: list[Any]) -> list[Any]:
            return []

        def clock(self) -> None:
            return None

    monkeypatch.setattr(jobs, "check_in", fake_check_in)
    monkeypatch.setattr(jobs, "extract_pending", no_extract)
    await jobs.fetch_feeds({"fetcher": Fetcher(), "extractor": None, "api_url": API})
    assert calls == [API]
