"""Off-topic filter: celebrity and horoscope stories are dropped at extraction, and
sports stories are stored but never scored.

The bias axes don't measure them, so scoring them only spends the LLM budget (#605).
Topic terms live in `data/topics/topics.yaml` (see the comment there for the format);
`SKIP_TOPICS` picks which topics are dropped and `UNSCORED_TOPICS` which are kept
unscored (#846). The same `TopicFilter` serves both.

An item is off-topic when a whole segment of its URL path, or a whole feed category
(or one part of a `Sports/Football` style category), equals a term. Whole segments
only: `/spor/` matches `spor`, `/siyaset/sporcu-vekil` does not.
"""

import re
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

import yaml

from worker.config import data_dir

#: Separators inside one hierarchical category, e.g. "Sports > Football".
_CATEGORY_PARTS = re.compile(r"\s*[/>|]\s*")


def topics_file() -> Path:
    """`topics.yaml` in TOPICS_DIR, or `data/topics` in the source checkout."""
    return data_dir("TOPICS_DIR", "data/topics") / "topics.yaml"


def normalise_term(text: str) -> str:
    """Lower case, without accents or surrounding space; Turkish ı and İ become i."""
    text = unicodedata.normalize("NFKD", text.strip().replace("ı", "i")).casefold()
    return "".join(c for c in text if not unicodedata.combining(c))


def load_topics(path: Path) -> dict[str, frozenset[str]]:
    """Terms per topic (all languages together) from a topics file."""
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected a mapping of topic -> language -> terms")
    topics: dict[str, frozenset[str]] = {}
    for topic, by_language in data.items():
        if not isinstance(by_language, dict):
            raise ValueError(f"{path}: topic {topic!r} must map languages to term lists")
        terms: set[str] = set()
        for language, words in by_language.items():
            if not isinstance(words, list) or not all(isinstance(w, str) for w in words):
                raise ValueError(f"{path}: {topic}.{language} must be a list of strings")
            terms.update(normalise_term(w) for w in words if w.strip())
        topics[str(topic)] = frozenset(terms)
    return topics


def parse_skip_topics(value: str) -> tuple[str, ...]:
    """Topic names from a comma-separated SKIP_TOPICS or UNSCORED_TOPICS value; empty = none."""
    return tuple(t for t in (part.strip().lower() for part in value.split(",")) if t)


@dataclass(frozen=True)
class TopicFilter:
    """Says which skipped topic, if any, a feed item belongs to."""

    #: Term -> topic, for the skipped topics only.
    terms: Mapping[str, str]

    @classmethod
    def build(cls, topics: Mapping[str, frozenset[str]], skip: Iterable[str]) -> "TopicFilter":
        """A filter for the `skip` topics. Raises ValueError on a topic not in `topics`."""
        skip = list(skip)
        unknown = sorted(set(skip) - topics.keys())
        if unknown:
            raise ValueError(f"unknown topics {unknown} in settings; known: {sorted(topics)}")
        return cls({term: topic for topic in skip for term in topics[topic]})

    def match(self, url: str, categories: Iterable[str] = ()) -> str | None:
        """The skipped topic `url`'s path or one of `categories` belongs to, else None."""
        if not self.terms:
            return None
        for segment in urlsplit(url).path.split("/"):
            topic = self.terms.get(normalise_term(unquote(segment)))
            if topic:
                return topic
        for category in categories:
            for part in [category, *_CATEGORY_PARTS.split(category)]:
                topic = self.terms.get(normalise_term(part))
                if topic:
                    return topic
        return None
