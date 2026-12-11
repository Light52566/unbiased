"""A stand-in for `AsyncAnthropic` so LLM scorer tests never call the API."""

import json
import re
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

from anthropic import AsyncAnthropic

from worker.llm_scorer import LLMRubricScorer, Pricing
from worker.scoring import Scorer, ScorerRegistry

ANCHORS = Path(__file__).parent / "fixtures" / "anchors"
PRICING = Pricing(input_usd_per_mtok=3.0, output_usd_per_mtok=15.0)


def article(request: dict[str, Any]) -> str:
    """The article text inside the user message of a `messages.create` request."""
    content = request["messages"][0]["content"]
    match = re.search(r"<(article-[0-9a-f]{16})>\n(.*)\n</\1>", content, re.S)
    assert match is not None
    return match.group(2)


def first_sentence_reply(request: dict[str, Any]) -> str:
    """A valid answer quoting the article's first sentence plus one made-up quote."""
    first = re.split(r"(?<=[.!?])\s", article(request), maxsplit=1)[0]
    return json.dumps(
        {
            "score": -0.4,
            "confidence": 0.7,
            "evidence": [first, "a quote the article never contains"],
            "rationale": "Test.",
        }
    )


class FakeMessages:
    def __init__(self, reply: Callable[[dict[str, Any]], str], stop_reason: str) -> None:
        self.reply = reply
        self.stop_reason = stop_reason
        self.calls: list[dict[str, Any]] = []

    async def create(self, **request: Any) -> SimpleNamespace:
        self.calls.append(request)
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text=self.reply(request))],
            usage=SimpleNamespace(input_tokens=1000, output_tokens=200),
            stop_reason=self.stop_reason,
        )


class FakeClient:
    def __init__(
        self,
        reply: Callable[[dict[str, Any]], str] = first_sentence_reply,
        stop_reason: str = "end_turn",
    ) -> None:
        self.messages = FakeMessages(reply, stop_reason)


def registry_of(*scorers: Scorer) -> ScorerRegistry:
    """A registry with `scorers` enabled on every axis they support, e.g. for `get_scorers`."""
    registry = ScorerRegistry()
    for scorer in scorers:
        registry.enable(scorer)
    return registry


def fake_scorer(client: FakeClient | None = None, **kwargs: Any) -> LLMRubricScorer:
    kwargs.setdefault("model", "claude-test")
    kwargs.setdefault("pricing", PRICING)
    kwargs.setdefault("anchors_dir", ANCHORS)
    return LLMRubricScorer(cast(AsyncAnthropic, client or FakeClient()), **kwargs)
