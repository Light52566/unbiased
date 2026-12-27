"""Claude rate limits: a 429 makes a story wait, and the score step paces its calls (#867).

The organization has a cap on input tokens per minute, shared by everything that uses its
key. Going over it is not the story's fault, so `RateLimited` is a `BudgetExhausted`: the
story stays pending and no scoring attempt is counted.

The score step also passes each call through a `RateGate`. It refuses a call at once instead
of sleeping, because the job runs every five minutes and has a time limit: what does not
fit now is tried again by the next run.
"""

import logging
import math
import time
from collections.abc import Callable

from anthropic import RateLimitError

from worker.budget import BudgetExhausted

log = logging.getLogger(__name__)

#: Pause after a 429 that carries no usable `retry-after` header.
DEFAULT_PAUSE_SECONDS = 60.0
#: Characters per token, for estimating a prompt before it is sent. The real count replaces
#: the estimate after the call.
CHARS_PER_TOKEN = 3


class RateLimited(BudgetExhausted):
    """The provider's rate limit is reached; the call can be made again shortly."""

    code = "llm_rate_limited"


def retry_after_seconds(error: RateLimitError) -> float:
    """The 429's `retry-after` in seconds, or `DEFAULT_PAUSE_SECONDS` without a usable one."""
    try:
        seconds = float(error.response.headers.get("retry-after", ""))
    except ValueError:
        return DEFAULT_PAUSE_SECONDS
    return seconds if math.isfinite(seconds) and seconds > 0 else DEFAULT_PAUSE_SECONDS


def estimate_tokens(*parts: str) -> int:
    return math.ceil(sum(map(len, parts)) / CHARS_PER_TOKEN)


class RateGate:
    """A token bucket of `tokens_per_minute` input tokens (0 = no pacing), plus a pause
    after a 429 during which every call is refused."""

    def __init__(
        self, tokens_per_minute: int, *, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self._capacity = float(tokens_per_minute)
        self._clock = clock
        self._available = self._capacity
        self._updated = clock()
        self._paused_until = -math.inf
        self._limited = False

    def acquire(self, tokens: int) -> None:
        """Take `tokens` from the bucket, or raise `RateLimited`. A prompt larger than the
        whole bucket passes when the bucket is full, so it is not refused forever."""
        now = self._clock()
        if now < self._paused_until:
            raise RateLimited("paused after a Claude rate limit error")
        if not self._capacity:
            return
        refill = (now - self._updated) * self._capacity / 60
        self._available = min(self._capacity, self._available + refill)
        self._updated = now
        if self._available < min(tokens, self._capacity):
            if not self._limited:
                self._limited = True
                log.warning(
                    "Claude calls reached %d input tokens per minute; the rest wait",
                    self._capacity,
                )
            raise RateLimited("LLM_INPUT_TOKENS_PER_MINUTE reached")
        self._limited = False
        self._available -= tokens

    def settle(self, estimated: int, actual: int) -> None:
        """Replace a call's estimate with the input tokens it really used."""
        if self._capacity:
            self._available = min(self._capacity, self._available + estimated - actual)

    def pause(self, seconds: float) -> None:
        now = self._clock()
        if now >= self._paused_until:
            log.warning("Claude rate limit reached; no calls for %.0f s", seconds)
        self._paused_until = max(self._paused_until, now + seconds)
