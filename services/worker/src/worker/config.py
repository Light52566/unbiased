"""Runtime settings, read from environment variables (see /.env.example)."""

from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    redis_url: str = "redis://localhost:6379"
    database_url: str = "postgresql://unbiased:unbiased@localhost:5432/unbiased"
    #: Feeds fetched at once by the fetch job (also the size of its DB pool).
    fetch_concurrency: int = Field(default=8, ge=1, le=64)


@lru_cache
def get_settings() -> Settings:
    return Settings()
