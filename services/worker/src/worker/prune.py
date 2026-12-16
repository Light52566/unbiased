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


class PruneStore(Protocol):
    async def delete_events_last_seen_before(self, cutoff: datetime) -> int:
        """Delete events last seen before `cutoff`, with their `event_articles` rows
        and the redirects that point at them. Returns the number of events deleted."""
        ...

    async def delete_fetch_outcomes_before(self, day: date) -> int:
        """Delete `fetch_outcomes` rows of days before `day`; return how many."""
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
