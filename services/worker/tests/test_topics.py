"""Off-topic filter: celebrity and horoscope stories are dropped (#605); sports stories
are kept but never scored (#846)."""

from datetime import UTC, datetime
from pathlib import Path

import pytest

from worker.config import Settings
from worker.fetch import Source, parse_feed
from worker.topics import TopicFilter, load_topics, parse_skip_topics, topics_file

FEEDS = Path(__file__).parent / "fixtures" / "feeds"
NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)
TR = Source(id="tr", feed_url="https://haber.example.com.tr/rss.xml", country="TR", language="tr")
EN = Source(id="en", feed_url="https://news.example.com/atom.xml", country="US", language="en")
TOPICS = load_topics(topics_file())


def default_filter() -> TopicFilter:
    """Both default settings together: the topics dropped and the topics kept unscored."""
    settings = Settings()
    return TopicFilter.build(
        TOPICS, parse_skip_topics(f"{settings.skip_topics},{settings.unscored_topics}")
    )


def test_data_file_has_english_and_turkish_terms() -> None:
    assert {"sports", "magazine", "horoscope"} <= TOPICS.keys()
    assert {"sport", "sports", "spor"} <= TOPICS["sports"]
    assert {"magazin", "celebrity"} <= TOPICS["magazine"]
    assert {"astroloji", "horoscope"} <= TOPICS["horoscope"]


def test_parse_feed_keeps_categories() -> None:
    items = parse_feed((FEEDS / "tr_rss_topics.xml").read_bytes(), TR, NOW)
    assert [i.categories for i in items] == [(), ("Magazin",), ("Yaşam", "Burçlar"), ("Siyaset",)]


def test_turkish_feed_by_url_path_and_category() -> None:
    items = parse_feed((FEEDS / "tr_rss_topics.xml").read_bytes(), TR, NOW)
    topics = default_filter()
    assert [topics.match(i.url, i.categories) for i in items] == [
        "sports",  # /spor/futbol/...
        "magazine",  # category "Magazin"
        "horoscope",  # category "Burçlar", accents and case ignored
        None,  # "sporcu" inside a politics slug is not the /spor/ section
    ]


def test_english_feed_by_url_path_and_category() -> None:
    items = parse_feed((FEEDS / "en_atom_topics.xml").read_bytes(), EN, NOW)
    topics = default_filter()
    assert [topics.match(i.url, i.categories) for i in items] == [
        "sports",  # /Sports/..., case ignored
        "magazine",  # part of the hierarchical category "Entertainment > Celebrity"
        None,  # "sportsmanship" in a politics slug
    ]


@pytest.mark.parametrize(
    "url",
    [
        "https://haber.example.com.tr/siyaset/sporcu",
        "https://haber.example.com.tr/spora-destek-paketi",
        "https://haber.example.com.tr/ekonomi/magazinsel-bir-butce",
        "https://haber.example.com.tr/siyaset?kategori=spor",
        "https://spor.example.com.tr/siyaset/haber",
    ],
)
def test_only_whole_path_segments_match(url: str) -> None:
    assert default_filter().match(url) is None


def test_path_segments_are_url_decoded() -> None:
    assert default_filter().match("https://haber.example.com.tr/bur%C3%A7lar/koc") == "horoscope"


def test_skip_topics_picks_the_topics_dropped() -> None:
    sports_only = TopicFilter.build(TOPICS, parse_skip_topics(" Sports , "))
    assert sports_only.match("https://news.example.com/sport/x") == "sports"
    assert sports_only.match("https://news.example.com/x", ["Magazin"]) is None


def test_empty_skip_topics_keeps_everything() -> None:
    keep_all = TopicFilter.build(TOPICS, parse_skip_topics(""))
    assert keep_all.match("https://haber.example.com.tr/spor/derbi", ["Spor"]) is None


def test_unknown_skip_topic_is_an_error() -> None:
    with pytest.raises(ValueError, match="weather"):
        TopicFilter.build(TOPICS, ["sports", "weather"])


def test_skip_topics_setting_defaults_and_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SKIP_TOPICS", raising=False)
    monkeypatch.delenv("UNSCORED_TOPICS", raising=False)
    # Sports stories are kept, unscored (#846); celebrity and horoscope ones are dropped.
    assert parse_skip_topics(Settings().skip_topics) == ("magazine", "horoscope")
    assert parse_skip_topics(Settings().unscored_topics) == ("sports",)
    monkeypatch.setenv("SKIP_TOPICS", "")
    monkeypatch.setenv("UNSCORED_TOPICS", "")
    assert parse_skip_topics(Settings().skip_topics) == ()
    assert parse_skip_topics(Settings().unscored_topics) == ()


def test_malformed_topics_file_is_rejected(tmp_path: Path) -> None:
    path = tmp_path / "topics.yaml"
    path.write_text("sports:\n  en: sport\n", encoding="utf-8")
    with pytest.raises(ValueError, match="sports.en"):
        load_topics(path)
