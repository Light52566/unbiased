from datetime import UTC, datetime
from pathlib import Path

import pytest

from worker.clean import clean_summary, clean_title
from worker.fetch import Source, parse_feed

FEEDS = Path(__file__).parent / "fixtures" / "feeds"


def test_tags_and_entities_become_plain_text() -> None:
    summary = (
        "<p>Senate passes <b>budget</b>&nbsp;bill &amp; adjourns.</p><p>Vote was 51&#8211;49.</p>"
    )
    assert (
        clean_summary(summary, "Budget") == "Senate passes budget bill & adjourns. Vote was 51–49."
    )


def test_images_and_line_breaks_leave_no_markup() -> None:
    summary = '<img alt="Headline" src="https://x/1.jpg" /><br />Body starts here.'
    assert clean_summary(summary, "Headline") == "Body starts here."


def test_script_and_style_content_is_dropped() -> None:
    summary = "<style>p{color:red}</style><script>track()</script><p>Real text.</p>"
    assert clean_summary(summary, "Title") == "Real text."


def test_double_escaped_entities_are_decoded() -> None:
    assert clean_title("Türkiye&amp;#8217;ye dönüş") == "Türkiye’ye dönüş"


def test_wordpress_link_footer_is_dropped() -> None:
    summary = (
        "<p>Özel, belediye başkanının Ankara&#8217;ya götürüldüğünü söyledi.</p>\n"
        '<p><a href="https://m.example/a">Özel: “Emrivakiyle getirdiler”</a> '
        '<a href="https://m.example">Medya</a></p>'
    )
    assert clean_summary(summary, "Özel: “Emrivakiyle getirdiler”") == (
        "Özel, belediye başkanının Ankara’ya götürüldüğünü söyledi."
    )


def test_summary_that_is_only_a_link_is_kept() -> None:
    assert clean_summary('<a href="https://x">The whole lede.</a>', "Title") == "The whole lede."


@pytest.mark.parametrize(
    "summary",
    [
        "First line of the story [&#8230;]"
        "<p>The post Big story appeared first on Example News.</p>",
        "First line of the story […] Continue reading…",
        "First line of the story [...] Read more »",
    ],
)
def test_footers_and_bracketed_ellipsis(summary: str) -> None:
    assert clean_summary(summary, "Big story") == "First line of the story…"


def test_turkish_read_more_tail_is_dropped() -> None:
    assert clean_summary("Görüşmeler sürüyor. Devamını oku »", "Başlık") == "Görüşmeler sürüyor."


@pytest.mark.parametrize(
    ("summary", "title"),
    [
        (
            "Cumhurbaşkanlığı atamaları Resmi Gazete'de",
            "Cumhurbaşkanlığı atamaları Resmi Gazete’de",
        ),
        ("<p>İSTANBUL'DA KAR YAĞIŞI</p>", "İstanbul'da kar yağışı"),
        ("", "Anything"),
        (None, "Anything"),
        ("<p> </p>", "Anything"),
    ],
)
def test_summary_that_only_repeats_the_title_is_dropped(summary: str | None, title: str) -> None:
    assert clean_summary(summary, title) is None


def test_title_at_the_start_of_the_summary_is_removed() -> None:
    summary = "Senate passes budget bill — Lawmakers voted 51-49 after an overnight session."
    assert clean_summary(summary, "Senate passes budget bill") == (
        "Lawmakers voted 51-49 after an overnight session."
    )


@pytest.mark.parametrize(
    ("summary", "title"),
    [
        ("Aircraft crash near Ankara", "AI"),
        ("Ankara'da deprem oldu, hasar tespiti sürüyor.", "Ankara"),
        ("İstanbul’daki toplantı ertelendi.", "İstanbul"),
        ("Title—body without spaces", "Title"),
    ],
)
def test_title_is_only_cut_at_a_word_boundary(summary: str, title: str) -> None:
    assert clean_summary(summary, title) == summary


def test_title_followed_by_punctuation_and_space_is_cut() -> None:
    assert clean_summary("Ankara: deprem oldu.", "Ankara") == "deprem oldu."


def test_item_whose_title_is_only_markup_is_skipped() -> None:
    body = (
        b'<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>'
        b"<item><title>&lt;b&gt;&lt;/b&gt;</title><link>https://x.example/1</link></item>"
        b"</channel></rss>"
    )
    source = Source(id="s", feed_url="https://x.example/rss", country="TR", language="tr")
    assert parse_feed(body, source, datetime(2026, 12, 10, tzinfo=UTC)) == []


def test_title_in_the_middle_of_the_summary_is_kept() -> None:
    summary = "Reuters reports: Senate passes budget bill, ending a long standoff."
    assert clean_summary(summary, "Senate passes budget bill") == summary


def test_plain_text_is_unchanged_apart_from_whitespace() -> None:
    assert clean_summary("  Genel Kurul'da  görüşmeler\nsürecek. ", "Başlık") == (
        "Genel Kurul'da görüşmeler sürecek."
    )
    assert clean_summary("a < b and c > d", "Başlık") == "a < b and c > d"


def test_parse_feed_stores_clean_titles_and_summaries() -> None:
    source = Source(
        id="tr-1", feed_url="https://haber.example.com.tr/rss", country="TR", language="tr"
    )
    items = parse_feed(
        (FEEDS / "tr_html_rss.xml").read_bytes(), source, datetime(2026, 12, 10, tzinfo=UTC)
    )

    assert [(i.title, i.summary) for i in items] == [
        (
            "SON DAKİKA | Suç örgütü üyesi Türkiye’ye iade edildi",
            "İçişleri Bakanlığı, Sırbistan’da yakalanan şüphelinin"
            " Türkiye’ye getirildiğini açıkladı.",
        ),
        (
            "Özel: “Emrivakiyle Ankara’ya getirdiler”",
            "Özel, belediye başkanının Ankara’ya götürüldüğünü söyledi.",
        ),
        ("Cumhurbaşkanlığı atamaları Resmi Gazete’de", None),
    ]
