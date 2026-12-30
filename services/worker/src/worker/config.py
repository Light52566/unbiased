"""Runtime settings, read from environment variables (see /.env.example)."""

import os
import re
from datetime import time
from functools import lru_cache
from pathlib import Path
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_SLOT = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


def parse_slot_times(spec: str) -> tuple[time, ...]:
    """Sorted local times from "07:00,12:00" (HH:MM, no offset; the zone is separate).
    Raises ValueError for anything else."""
    parts = [p.strip() for p in spec.split(",") if p.strip()]
    for part in parts:
        if not _SLOT.fullmatch(part):
            raise ValueError(f"budget slot {part!r} is not a local time like 07:00")
    return tuple(sorted({time.fromisoformat(p) for p in parts}))


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    redis_url: str = "redis://localhost:6379"
    database_url: str = "postgresql://unbiased:unbiased@localhost:5432/unbiased"
    #: The API's base URL on the internal network (e.g. http://api:3000). After each
    #: fetch run the Sentry check-in asks its /health/ready; empty = worker only (#960).
    api_internal_url: str | None = None
    #: Feeds fetched at once by the fetch job (also the size of its DB pool).
    fetch_concurrency: int = Field(default=8, ge=1, le=64)
    #: Text scorer: `llm` (the rubric scorer, needs the API key) or `dummy` (a deterministic
    #: fake for exercising the pipeline without an LLM; its scores mean nothing).
    scorer: Literal["llm", "dummy"] = "llm"
    #: Anthropic API key (the SDK reads it from the env too). Empty = the score_articles
    #: job blends the source prior only and POST /score answers 503.
    anthropic_api_key: str | None = Field(default=None, repr=False)
    #: Claude model used by the LLM rubric scorer (part of its scorer_version).
    llm_model: str = "claude-haiku-5-5"
    #: USD per million tokens, only used to log the cost of each LLM call.
    llm_input_usd_per_mtok: float = Field(default=0.10, ge=0)
    llm_output_usd_per_mtok: float = Field(default=0.50, ge=0)
    #: Gemini API key. Set = the Gemini rubric scorer runs next to the Claude one and the
    #: score step blends both; empty = Claude only.
    gemini_api_key: str | None = Field(default=None, repr=False)
    #: Gemini model used by the Gemini rubric scorer (part of its scorer_version).
    gemini_model: str = "gemini-3.5-flash-lite"
    #: USD per million tokens for the Gemini model; thinking tokens are billed as output.
    gemini_input_usd_per_mtok: float = Field(default=0.30, ge=0)
    gemini_output_usd_per_mtok: float = Field(default=2.50, ge=0)
    #: Share of LLM_DAILY_BUDGET_USD the Gemini scorer may use in the score step when both
    #: keys are set; Claude gets the rest. Each share is counted on that model's own spend
    #: (#583). A family that reaches its share pauses until the next UTC day and articles
    #: get a blend of the other family's scores (#523).
    gemini_budget_share: float = Field(default=0.5, gt=0, le=1)
    #: Trained classifier model folders (`training/train_classifier.py`), comma-separated,
    #: e.g. "/models/clf-berturk". Each runs in the score step next to the LLM scorers on
    #: the axes where it beat the baseline, for the languages it was trained on, and stands
    #: in for them in the blend when no LLM answered (#694).
    #: Empty = none. A folder that fails to load is logged and skipped.
    classifier_model_dirs: str = ""
    #: Category model folder (`training/train_category.py`), e.g. "/models/cat-xlmr": the
    #: fallback category for stories with no outlet section, no LLM score and no event
    #: majority (#850). Empty = off.
    category_model_dir: str = ""
    #: Held-out accuracy the category model must reach at its probability cut-off; the
    #: lowest cut-off in its model.json that reaches it is used. None reaches it = off.
    category_min_accuracy: float = Field(default=0.8, gt=0, le=1)
    #: Most USD spent on LLM calls (Claude and Gemini together) per UTC day, summed from
    #: the logged cost. Empty = no cap.
    llm_daily_budget_usd: float | None = Field(default=None, ge=0)
    #: Local times ("07:00,12:00,16:00,19:00") at which the score step's LLM budget opens
    #: in equal parts (#604): after the k-th of N slots, k/N of the day's budget may be
    #: spent, so later stories still get scored. Empty = the whole budget from the reset.
    llm_budget_slots: str = ""
    #: Spend tiers (#315), shares of the day's budget measured on the day's total spend.
    #: At LLM_ALERT_SHARE a warning is logged; at LLM_CUSTOM_SOURCES_SHARE articles of custom
    #: (not curated) sources stop being scored; at LLM_SNIPPETS_SHARE POST /score answers 503.
    #: Curated feeds go on to the whole budget. 1 = that tier never pauses before the cap.
    llm_alert_share: float = Field(default=0.8, gt=0, le=1)
    llm_custom_sources_share: float = Field(default=0.9, gt=0, le=1)
    llm_snippets_share: float = Field(default=0.95, gt=0, le=1)
    #: Most articles of one custom (reader-added) source the score step takes on per UTC
    #: day (#314). The rest wait, unscored, for a later day while they are still within
    #: the scoring window. Curated sources are not capped.
    custom_source_daily_articles: int = Field(default=30, ge=1)
    #: Hours between two Batch API runs for articles of custom sources (#888): they are sent
    #: to Claude and Gemini (#911), one batch each, at most this often and scored once the
    #: batch returns, at the batch price. 0 = score them in real time like curated feeds.
    custom_batch_hours: float = Field(default=6, ge=0, le=24)
    #: Batch price as a share of the live price, for the recorded cost of batch answers.
    llm_batch_discount: float = Field(default=0.5, gt=0, le=1)
    #: IANA time zone of LLM_BUDGET_SLOTS.
    llm_budget_timezone: str = "Europe/Istanbul"
    #: Most Claude input tokens the score step sends per minute (#867). Keep it below the
    #: organization's own limit, which other uses of the key share. 0 = no pacing.
    llm_input_tokens_per_minute: int = Field(default=400_000, ge=0)
    #: Failed scoring attempts per article, axis and scorer version before the score step
    #: gives up on the pair (#374). Attempts are 10, 20, 40, ... minutes apart.
    score_max_attempts: int = Field(default=4, ge=1, le=20)
    #: Least cosine similarity between an article and an open event's centroid for the
    #: cluster step to attach it; below it the article opens a new event (#45).
    cluster_similarity_threshold: float = Field(default=0.70, gt=0, le=1)
    #: Least cosine similarity between two open events' centroids for the nightly merge
    #: to join them, if they also share enough named entities (#491).
    event_merge_threshold: float = Field(default=0.70, gt=0, le=1)
    #: Named entities two open events must share for the nightly merge to join them.
    event_merge_min_shared_entities: int = Field(default=2, ge=1)
    #: Comma-separated topics (from data/topics/topics.yaml) whose stories the extract
    #: step drops before they are stored or scored (#605). Empty = keep everything.
    skip_topics: str = "magazine,horoscope"
    #: Comma-separated topics whose stories are stored but never scored, so they use no LLM
    #: budget (#846). A topic also in SKIP_TOPICS is dropped. Empty = score everything.
    unscored_topics: str = "sports"
    #: Days the nightly prune keeps `client_activity` rows (hashed install id per day, for
    #: the admin's active-device count) before deleting them (#733). Default 12 months.
    client_activity_retention_days: int = Field(default=365, ge=1)
    #: Days the nightly prune keeps pasted `snippets` before deleting them (#733).
    snippet_retention_days: int = Field(default=30, ge=1)
    #: Days the nightly prune keeps feedback sent without an account (#904). Default 12
    #: months; signed-in feedback stays until the account is deleted.
    feedback_retention_days: int = Field(default=365, ge=1)
    #: Days the nightly prune keeps consented `usage_events` rows (#320). Default 12 months.
    usage_event_retention_days: int = Field(default=365, ge=1)

    @field_validator("llm_daily_budget_usd", "gemini_api_key", mode="before")
    @classmethod
    def _empty_is_none(cls, value: object) -> object:
        return None if isinstance(value, str) and not value.strip() else value

    @field_validator("llm_budget_slots")
    @classmethod
    def _slots_are_times(cls, value: str) -> str:
        parse_slot_times(value)
        return value

    @field_validator("llm_budget_timezone")
    @classmethod
    def _known_timezone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (KeyError, ValueError) as e:  # ZoneInfoNotFoundError is a KeyError
            raise ValueError(f"unknown time zone {value!r}") from e
        return value


#: The repository root in a source checkout (services/worker/src/worker/config.py).
REPO_ROOT = Path(__file__).resolve().parents[4]


def data_dir(env_var: str, repo_relative: str) -> Path:
    """A data folder the worker reads: `env_var` when set (the worker image sets
    RUBRICS_DIR and ANCHORS_DIR, #366), else the folder in the source checkout."""
    value = os.environ.get(env_var)
    return Path(value) if value else REPO_ROOT / repo_relative


@lru_cache
def get_settings() -> Settings:
    return Settings()
