"""One broken byte costs that letter, not the whole document (#794)."""

from datetime import UTC, datetime
from pathlib import Path

import pytest

from worker.encoding import fix_mojibake, repair_utf8
from worker.extract import extract_html
from worker.fetch import Source, parse_feed
from worker.sitemap import parse_sitemap

FIXTURES = Path(__file__).parent / "fixtures"
FEEDS = FIXTURES / "feeds"
NOW = datetime(2026, 12, 22, 7, 0, tzinfo=UTC)
TR = Source(id="tr", feed_url="https://haber.example.com.tr/rss", country="TR", language="tr")
PL = Source(id="pl", feed_url="https://gazeta.example.pl/rss", country="PL", language="pl")
NUKLEER = "Bakan: nükleer müdahale kapasitesini artırmak için çalışıyoruz"


def test_feed_with_one_broken_byte_is_read_as_utf8() -> None:
    items = parse_feed((FEEDS / "tr_rss_broken_byte.xml").read_bytes(), TR, NOW)

    assert [i.title for i in items] == [
        NUKLEER,
        "Timoth� Chalamet ödül töreninde konuştu",
        "Şiddetli yağış uyarısı: Ege'de sağanak bekleniyor",
    ]
    assert items[0].summary == "Açıklama İstanbul'da yapıldı; görüşmeler sürüyor."


def test_feed_in_iso_8859_2_is_read_as_before() -> None:
    body = (FEEDS / "pl_rss_iso8859_2.xml").read_bytes()
    assert repair_utf8(body) is body

    [item] = parse_feed(body, PL, NOW)

    assert item.title == "Sejm przyjął ustawę o łączności; opozycja żąda zmian"
    assert item.summary == "Głosowanie odbyło się późnym wieczorem w Warszawie."


def test_news_sitemap_with_one_broken_byte_parses() -> None:
    parsed = parse_sitemap((FEEDS / "tr_news_sitemap_broken_byte.xml").read_bytes())

    assert [e.title for e in parsed.entries] == [
        NUKLEER,
        "Timoth� Chalamet ödül töreninde konuştu",
    ]


def test_article_page_with_one_broken_byte_is_read_as_utf8() -> None:
    page = (FIXTURES / "pages" / "tr_butce.html").read_bytes()
    broken = page.replace("bugün".encode(), b"bug\xfcn", 1)
    assert broken != page

    extracted = extract_html(broken, "https://haber.example.com.tr/politika/butce")

    assert extracted is not None
    assert extracted.title == "Meclis'te bütçe görüşmeleri başladı"
    assert "Türkiye Büyük Millet Meclisi" in extracted.text
    assert "bug�n" in extracted.text


@pytest.mark.parametrize(
    "body",
    [
        "Türkçe metin".encode(),
        b"plain ascii",
        "Zażółć gęślą jaźń".encode("iso-8859-2"),
        "Ça coûte très cher à Noël".encode("cp1252"),
        "Şiddetli yağış".encode("cp1254"),
    ],
)
def test_repair_leaves_valid_utf8_and_other_encodings_alone(body: bytes) -> None:
    assert repair_utf8(body) is body


def test_repair_needs_mostly_valid_utf8() -> None:
    # Two broken bytes against a single good letter is not "mostly UTF-8".
    assert repair_utf8("ü".encode() + b" \xc3 \xc3") == "ü".encode() + b" \xc3 \xc3"
    assert repair_utf8("çok güzel bir gün".encode() + b" \xc3") == "çok güzel bir gün �".encode()


@pytest.mark.parametrize(
    ("garbled", "fixed"),
    [
        (
            "nÃ¼kleer mÃ¼dahale kapasitesini artÄ±rmak iÃ§in",
            "nükleer müdahale kapasitesini artırmak için",
        ),
        ("ÅžiddetliÂ\u00a0yaÄŸÄ±ÅŸ uyarÄ±sÄ±", "Şiddetli yağış uyarısı"),
        ("Bakanâ€™Ä±n aÃ§Ä±klamasÄ±", "Bakan’ın açıklaması"),
        # The broken letter stays broken; the rest is repaired.
        ("TimothÃe Chalamet Ã¶dÃ¼l aldÄ±", "TimothÃe Chalamet ödül aldı"),
    ],
)
def test_fix_mojibake_repairs_utf8_read_as_windows_1252(garbled: str, fixed: str) -> None:
    assert fix_mojibake(garbled) == fixed


@pytest.mark.parametrize(
    "text",
    [
        "nükleer müdahale kapasitesini artırmak için",
        "Ça coûte très cher à Noël",
        "Zażółć gęślą jaźń",
        "plain ascii",
        # Correctly decoded text that only happens to contain a lead-like pair.
        "ÖĞRETMEN “Ö” dedi",
    ],
)
def test_fix_mojibake_leaves_correct_text_alone(text: str) -> None:
    assert fix_mojibake(text) == text
