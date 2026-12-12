"""Runtime settings, read from environment variables (see /.env.example)."""

import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    redis_url: str = "redis://localhost:6379"
    database_url: str = "postgresql://unbiased:unbiased@localhost:5432/unbiased"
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
    #: Most USD spent on LLM calls (Claude and Gemini together) per UTC day, summed from
    #: the logged cost. Empty = no cap.
    llm_daily_budget_usd: float | None = Field(default=None, ge=0)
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
    skip_topics: str = "sports,magazine,horoscope"

    @field_validator("llm_daily_budget_usd", "gemini_api_key", mode="before")
    @classmethod
    def _empty_is_none(cls, value: object) -> object:
        return None if isinstance(value, str) and not value.strip() else value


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
