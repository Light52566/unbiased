from datetime import UTC, datetime

import feedparser
import pytest

from worker.clean import clean_summary, clean_title
from worker.encoding import fix_mojibake, repair_utf8
from worker.extract import extract_html
from worker.fetch import Source, parse_feed
from worker.reclean import cleaned
from worker.sitemap import parse_sitemap

NOW = datetime(2026, 12, 22, 7, 28, tzinfo=UTC)
TR = Source(id="tr", feed_url="https://haber.example.com.tr/rss", country="TR", language="tr")
PL = Source(id="pl", feed_url="https://gazeta.example.pl/rss", country="PL", language="pl")

TITLE = "Kuzey Kore, nükleer müdahale kapasitesini artırmak için ek önlemler alacağını duyurdu"
SUMMARY = "Şirket, ülkenin nükleer müdahale kapasitesinin genişletilmesine karar verildi."
#: As in TRT Haber's feed on 2026-12-22: the "é" of "Timothée" lost its second byte.
BROKEN = "Kostüm tasarımcısı Timoth".encode() + b"\xc3" + "e Chalamet'yi anlattı".encode()
REPAIRED = "Kostüm tasarımcısı Timothe Chalamet'yi anlattı"


def rss(encoding: str, *items: tuple[bytes, bytes]) -> bytes:
    body = b"".join(
        b"<item><title>%s</title><link>https://x.example/%d</link><description>%s</description>"
        b"</item>" % (title, n, summary)
        for n, (title, summary) in enumerate(items)
    )
    head = f'<?xml version="1.0" encoding="{encoding}"?><rss version="2.0"><channel>'
    return head.encode() + body + b"</channel></rss>"


def test_one_broken_letter_does_not_garble_the_feed() -> None:
    body = rss("UTF-8", (TITLE.encode(), SUMMARY.encode()), (b"Dune", BROKEN))

    items = parse_feed(body, TR, NOW)

    assert [(i.title, i.summary) for i in items] == [(TITLE, SUMMARY), ("Dune", REPAIRED)]


def test_feed_in_another_encoding_is_read_as_declared() -> None:
    title, summary = "Późną nocą w Łodzi", "Prezydent złożył oświadczenie."
    body = rss("ISO-8859-2", (title.encode("iso-8859-2"), summary.encode("iso-8859-2")))

    assert repair_utf8(body) == body
    assert [(i.title, i.summary) for i in parse_feed(body, PL, NOW)] == [(title, summary)]


def test_one_broken_letter_does_not_fail_a_sitemap() -> None:
    body = (
        b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'
        b' xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">'
        b"<url><loc>https://x.example/1</loc><news:news><news:title>" + BROKEN +
        b"</news:title></news:news></url></urlset>"
    )  # fmt: skip

    assert [e.title for e in parse_sitemap(body).entries] == [REPAIRED]


def test_one_broken_letter_does_not_garble_a_page() -> None:
    paragraph = f"<p>{SUMMARY} {TITLE}.</p>".encode()
    body = (
        b"<html><head><title>Dune</title></head><body><article>"
        + paragraph * 5 + b"<p>" + BROKEN + b"</p></article></body></html>"
    )  # fmt: skip

    page = extract_html(body, "https://x.example/1")

    assert page is not None
    assert SUMMARY in page.text
    assert REPAIRED in page.text


def misread(body: bytes) -> list[tuple[str, str]]:
    """Titles and summaries as stored before the fix: feedparser on the raw body."""
    stored = []
    for entry in feedparser.parse(body).entries:
        title = clean_title(entry.title)
        stored.append((title, clean_summary(entry.summary, title) or ""))
    return stored


@pytest.mark.parametrize(
    ("other", "encoding"),
    # "”" has a byte Windows-1252 leaves undefined, so feedparser takes the next encoding.
    [("Düz metin", "windows-1252"), ("“Tırnak” içinde", "iso-8859-2")],
)
def test_reclean_restores_what_feedparser_misread(other: str, encoding: str) -> None:
    body = rss("UTF-8", (TITLE.encode(), SUMMARY.encode()), (other.encode(), BROKEN))
    assert feedparser.parse(body).encoding == encoding
    stored = misread(body)
    assert stored[0] != (TITLE, SUMMARY)

    assert cleaned(*stored[0]) == (TITLE, SUMMARY)
    assert cleaned(*stored[1])[0] == other


def test_reclean_keeps_correct_punctuation_in_garbled_text() -> None:
    summary = "Türkiye&amp;#8217;ye &amp;#8220;ek önlem&amp;#8221; çağrısı sürüyor [&amp;hellip;]"
    [stored, _] = misread(rss("UTF-8", (b"Haber", summary.encode()), (b"Dune", BROKEN)))
    assert "Ã" in stored[1] and "’" in stored[1]

    assert cleaned(*stored) == ("Haber", "Türkiye’ye “ek önlem” çağrısı sürüyor…")


def test_fix_mojibake_repairs_a_single_letter() -> None:
    assert fix_mojibake("Fed, sermaye gerekliliÄŸini") == "Fed, sermaye gerekliliğini"


def test_fix_mojibake_leaves_a_broken_letter() -> None:
    assert fix_mojibake("TimothÃe Chalamet Ã¶dÃ¼l aldÄ±") == "TimothÃe Chalamet ödül aldı"


@pytest.mark.parametrize(
    "text",
    [
        TITLE,
        "MENÜ’de",  # "Ü’" is valid UTF-8 (a Syriac letter) when read as Windows-1252.
        "“TÜRKÜ” gecesi",
        "“AMANHÔ",
        "Partei: „Ä“",
        "“CASĂ”",
        "Âşıkken canınız sıkılabiliyor",
        "ÂŞIK VEYSEL",
        "Ăştia pleacă",
        "Über „Ä“ und „Ö“",
        "São Paulo à noite",
        "Późną nocą w Łodzi",
        "Senate passes the bill",
        "",
    ],
)
def test_fix_mojibake_keeps_correct_text(text: str) -> None:
    assert fix_mojibake(text) == text
