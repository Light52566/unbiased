"""Worker heartbeats: when each scheduled job last finished (`worker_heartbeats`, #319).

The API's GET /health/worker reads the newest row, so an outside monitor sees a worker
that stopped running its jobs. A job records its beat only after it finished without an
error; the time is the database's `now()`, so worker and API clocks never disagree.
"""

from typing import Protocol


class HeartbeatStore(Protocol):
    async def beat(self, job: str) -> None:
        """Record that `job` just finished."""
        ...
