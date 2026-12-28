"""Nightly event prune: delete events that have gone quiet.

An event takes new articles for `CLUSTER_WINDOW` (7 days) after it was last seen, so a
late story can bring it back with its full coverage. Once that window has passed no
article can join it any more, and this step deletes it. Its `event_articles` rows go
with it, and so do the redirects (`event_redirects`) of events merged into it, so
GET /events/{id} answers 404 rather than a redirect to a missing event (both tables
cascade on delete). The articles, their scores and everything else stay: an article
freed this way is in no event again, so the cluster step may put it in a new one.

The same nightly job deletes `fetch_outcomes` rows (daily fetch counts per source and
status, for the admin dashboard) older than `FETCH_OUTCOME_RETENTION` (90 days).

It also enforces the retention periods in the privacy policy (#733): `client_activity`
rows (a hashed install id per day) older than CLIENT_ACTIVITY_RETENTION_DAYS (12 months)
and pasted `snippets` older than SNIPPET_RETENTION_DAYS (30 days) are deleted.

Feedback sent without an account is deleted after FEEDBACK_RETENTION_DAYS (12 months,
#904). Feedback sent signed in is never touched here: it stays until the account is
deleted, when it goes with it (`feedback.user_id` cascades on delete).

Consented `usage_events` rows (#320) of days older than USAGE_EVENT_RETENTION_DAYS
(12 months) are deleted.
"""

import logging
from datetime import UTC, date, datetime, timedelta
from typing import Protocol

from worker.cluster import CLUSTER_WINDOW

log = logging.getLogger(__name__)

#: How long after it was last seen an event is kept: as long as it takes new articles.
EVENT_RETENTION = CLUSTER_WINDOW
#: How long daily fetch outcomes are kept for the dashboard's success rate.
FETCH_OUTCOME_RETENTION = timedelta(days=90)
#: Defaults agreed for the privacy policy (#733); configurable in `worker.config`.
CLIENT_ACTIVITY_RETENTION = timedelta(days=365)
SNIPPET_RETENTION = timedelta(days=30)
#: Feedback sent without an account (#904); signed-in feedback goes with the account.
FEEDBACK_RETENTION = timedelta(days=365)
#: Consented usage events (#320): a hashed install id, an event name and a day.
USAGE_EVENT_RETENTION = timedelta(days=365)


class PruneStore(Protocol):
    async def delete_events_last_seen_before(self, cutoff: datetime) -> int:
        """Delete events last seen before `cutoff`, with their `event_articles` rows
        and the redirects that point at them. Returns the number of events deleted."""
        ...

    async def delete_fetch_outcomes_before(self, day: date) -> int:
        """Delete `fetch_outcomes` rows of days before `day`; return how many."""
        ...

    async def delete_client_activity_before(self, day: date) -> int:
        """Delete `client_activity` rows of days before `day`; return how many."""
        ...

    async def delete_snippets_created_before(self, cutoff: datetime) -> int:
        """Delete `snippets` created before `cutoff`; return how many."""
        ...

    async def delete_anonymous_feedback_created_before(self, cutoff: datetime) -> int:
        """Delete `feedback` sent without an account (no `user_id`) created before
        `cutoff`; return how many. Feedback of signed-in readers stays."""
        ...

    async def delete_usage_events_before(self, day: date) -> int:
        """Delete `usage_events` rows of days before `day`; return how many."""
        ...


async def prune_quiet_events(
    store: PruneStore, *, now: datetime, retention: timedelta = EVENT_RETENTION
) -> int:
    """Delete the events last seen more than `retention` before `now`."""
    deleted = await store.delete_events_last_seen_before(now - retention)
    log.info("deleted %d events last seen more than %s ago", deleted, retention)
    return deleted


async def prune_fetch_outcomes(
    store: PruneStore, *, now: datetime, retention: timedelta = FETCH_OUTCOME_RETENTION
) -> int:
    """Delete the fetch outcomes of UTC days more than `retention` before `now`."""
    cutoff = (now.astimezone(UTC) - retention).date()
    deleted = await store.delete_fetch_outcomes_before(cutoff)
    log.info("deleted %d fetch outcome rows of days before %s", deleted, cutoff)
    return deleted


async def prune_client_activity(
    store: PruneStore, *, now: datetime, retention: timedelta = CLIENT_ACTIVITY_RETENTION
) -> int:
    """Delete the client activity of UTC days more than `retention` before `now`."""
    cutoff = (now.astimezone(UTC) - retention).date()
    deleted = await store.delete_client_activity_before(cutoff)
    log.info("deleted %d client activity rows of days before %s", deleted, cutoff)
    return deleted


async def prune_snippets(
    store: PruneStore, *, now: datetime, retention: timedelta = SNIPPET_RETENTION
) -> int:
    """Delete the pasted snippets created more than `retention` before `now`."""
    deleted = await store.delete_snippets_created_before(now - retention)
    log.info("deleted %d snippets older than %s", deleted, retention)
    return deleted


async def prune_feedback(
    store: PruneStore, *, now: datetime, retention: timedelta = FEEDBACK_RETENTION
) -> int:
    """Delete the feedback sent without an account more than `retention` before `now`."""
    deleted = await store.delete_anonymous_feedback_created_before(now - retention)
    log.info("deleted %d anonymous feedback messages older than %s", deleted, retention)
    return deleted


async def prune_usage_events(
    store: PruneStore, *, now: datetime, retention: timedelta = USAGE_EVENT_RETENTION
) -> int:
    """Delete the usage events of UTC days more than `retention` before `now`."""
    cutoff = (now.astimezone(UTC) - retention).date()
    deleted = await store.delete_usage_events_before(cutoff)
    log.info("deleted %d usage event rows of days before %s", deleted, cutoff)
    return deleted
