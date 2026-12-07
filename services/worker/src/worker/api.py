"""HTTP surface of the worker. `/score` lands here in a later issue."""

from typing import Literal

from fastapi import FastAPI
from pydantic import BaseModel

from worker import __version__

app = FastAPI(title="Unbiased worker", version=__version__)


class Health(BaseModel):
    status: Literal["ok"]
    version: str


@app.get("/health")
def health() -> Health:
    return Health(status="ok", version=__version__)
